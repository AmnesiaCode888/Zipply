import { randomUUID } from 'node:crypto'
import * as path from 'node:path'
import {
  DEFAULT_TRAY_SETTINGS,
  normalizeTraySettings,
  parseTraySettingsFromJson,
  type AppSection,
  type TrayAgentChatItem,
  type TrayAgentRendererItem,
  type TrayAgentRunStatus,
  type TrayBehaviorSettings,
  type TrayCodingCommandResult,
  type TrayCommand,
  type TrayProjectSummary,
  type TrayRendererStatePayload,
  type TrayStateSnapshot,
  type TrayVoiceSnapshot
} from '../../shared/tray'

const APP_SETTINGS_KEY = 'zipply_app_settings_v1'
const TRAY_HINT_SHOWN_KEY = 'zipply_tray_hint_shown_v1'
const RECENT_TERMINAL_TTL_MS = 10 * 60 * 1000
const MAX_TRACKED_RUNS = 24
const CODING_COMMAND_TIMEOUT_MS = 6000

export interface TrayStorageLike {
  get(key: string): { exists: boolean; value: string | null }
  set(key: string, value: string | null): void
}

export interface TrayNotificationOptions {
  title: string
  body: string
  sessionId?: string
  urgency?: 'normal' | 'critical'
  onClick: () => void
}

export interface MainRunTrackedState {
  sessionId: string
  requestId: string
  title?: string
  folderPath?: string
  status: TrayAgentRunStatus
  statusLabel?: string
  detail?: string
  updatedAt: number
}

export interface TrayCoordinatorDeps {
  storage?: TrayStorageLike
  isWindowBackgrounded: () => boolean
  showMainWindow: () => void
  hideMainWindow: () => void
  toggleMainWindow: () => void
  sendCommand: (command: TrayCommand) => boolean
  sendSettingsToRenderer?: (settings: TrayBehaviorSettings) => void
  applyLoginItemSettings?: (launchAtStartup: boolean) => void
  showDesktopNotification?: (options: TrayNotificationOptions) => void
  requestQuit: () => void
  now?: () => number
  notificationsEnabledInEnv?: boolean
}

const STATUS_PRIORITY: Record<TrayAgentRunStatus, number> = {
  waiting_approval: 0,
  waiting_question: 1,
  working: 2,
  error: 3,
  completed: 4
}

function defaultVoiceSnapshot(backgroundEnabled: boolean): TrayVoiceSnapshot {
  return {
    status: backgroundEnabled ? 'listening' : 'disabled',
    micMuted: false,
    speakerMuted: false,
    backgroundEnabled,
    wakePhrase: 'Jarvis'
  }
}

function truncateText(text: string | undefined, max = 140): string {
  const clean = (text ?? '').replace(/\s+/gu, ' ').trim()
  if (!clean) return ''
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean
}

function fallbackTitleFromPath(folderPath?: string): string {
  if (!folderPath) return 'Чат'
  const base = path.basename(folderPath.trim())
  return base || 'Чат'
}

export class TrayCoordinator {
  private settings: TrayBehaviorSettings
  private voice: TrayVoiceSnapshot
  private rendererChats = new Map<string, TrayAgentRendererItem>()
  private projects: TrayProjectSummary[] = []
  private activeSessionId: string | undefined
  private activeSection: AppSection = 'workspace'
  private mainRuns = new Map<string, MainRunTrackedState>()
  private pendingApprovals = new Map<string, { sessionId: string; requestId: string; command: string }>()
  private pendingQuestions = new Map<string, { sessionId: string; requestId: string; title: string }>()
  private notifiedEvents = new Set<string>()
  private snapshotListeners = new Set<(snapshot: TrayStateSnapshot) => void>()
  private pendingCodingCommands = new Map<
    string,
    {
      resolve: (res: TrayCodingCommandResult) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  private readonly now: () => number
  private readonly notificationsEnabledInEnv: boolean

  constructor(private readonly deps: TrayCoordinatorDeps) {
    this.now = deps.now ?? Date.now
    this.notificationsEnabledInEnv = deps.notificationsEnabledInEnv ?? true
    this.settings = { ...DEFAULT_TRAY_SETTINGS }
    try {
      const stored = deps.storage?.get(APP_SETTINGS_KEY)
      if (stored?.exists) this.settings = parseTraySettingsFromJson(stored.value)
    } catch {
      console.warn('[TrayCoordinator] Не удалось прочитать настройки трея.')
    }
    this.voice = defaultVoiceSnapshot(this.settings.backgroundVoiceEnabled)
    try {
      this.deps.applyLoginItemSettings?.(this.settings.launchAtStartup)
    } catch {
      /* ignore login item errors on restricted hosts */
    }
  }

  public getSettings(): TrayBehaviorSettings {
    return { ...this.settings }
  }

  public getActiveSection(): AppSection {
    return this.activeSection
  }

  public shouldHideOnClose(): boolean {
    return this.settings.closeToTray
  }

  public shouldHideOnMinimize(): boolean {
    return this.settings.minimizeToTray
  }

  public subscribe(listener: (snapshot: TrayStateSnapshot) => void): () => void {
    listener(this.getSnapshot())
    this.snapshotListeners.add(listener)
    return () => this.snapshotListeners.delete(listener)
  }

  private emitSnapshot(): void {
    const snap = this.getSnapshot()
    for (const listener of this.snapshotListeners) {
      try {
        listener(snap)
      } catch {
        /* ignore subscriber errors */
      }
    }
  }

  public syncSettingsFromRenderer(raw: unknown): TrayBehaviorSettings {
    const next = normalizeTraySettings(raw)
    const prevStartup = this.settings.launchAtStartup
    const prevBg = this.settings.backgroundVoiceEnabled
    this.settings = next
    this.voice.backgroundEnabled = next.backgroundVoiceEnabled
    if (!next.backgroundVoiceEnabled && this.voice.status === 'listening') {
      this.voice.status = 'disabled'
    }
    if (prevStartup !== next.launchAtStartup) {
      try {
        this.deps.applyLoginItemSettings?.(next.launchAtStartup)
      } catch {
        /* ignore */
      }
    }
    if (prevBg !== next.backgroundVoiceEnabled) {
      this.deps.sendCommand({ type: 'toggle_background_voice', enabled: next.backgroundVoiceEnabled })
    }
    this.emitSnapshot()
    return this.getSettings()
  }

  public updateSettingsFromMain(patch: Partial<TrayBehaviorSettings>): TrayBehaviorSettings {
    const next = normalizeTraySettings({ ...this.settings, ...patch })
    const prevStartup = this.settings.launchAtStartup
    const prevBg = this.settings.backgroundVoiceEnabled
    this.settings = next
    this.voice.backgroundEnabled = next.backgroundVoiceEnabled
    this.persistSettingsPatch(next)
    if (prevStartup !== next.launchAtStartup) {
      try {
        this.deps.applyLoginItemSettings?.(next.launchAtStartup)
      } catch {
        /* ignore */
      }
    }
    if (prevBg !== next.backgroundVoiceEnabled) {
      this.deps.sendCommand({ type: 'toggle_background_voice', enabled: next.backgroundVoiceEnabled })
    }
    this.deps.sendSettingsToRenderer?.(next)
    this.emitSnapshot()
    return this.getSettings()
  }

  private persistSettingsPatch(next: TrayBehaviorSettings): void {
    if (!this.deps.storage) return
    try {
      const existing = this.deps.storage.get(APP_SETTINGS_KEY)
      const parsed = existing.exists && existing.value ? (JSON.parse(existing.value) as Record<string, unknown>) : {}
      const merged = { ...(parsed && typeof parsed === 'object' ? parsed : {}), ...next }
      this.deps.storage.set(APP_SETTINGS_KEY, JSON.stringify(merged))
    } catch {
      /* ignore storage errors */
    }
  }

  public handleHiddenToTray(): void {
    if (!this.notificationsEnabledInEnv || !this.deps.storage || !this.deps.showDesktopNotification) return
    try {
      const shown = this.deps.storage.get(TRAY_HINT_SHOWN_KEY)
      if (shown.exists && shown.value === '1') return
      this.deps.storage.set(TRAY_HINT_SHOWN_KEY, '1')
      this.deps.showDesktopNotification({
        title: 'Zipply работает в фоне',
        body: 'Джарвис и кодинг-агенты активны в системном трее. Нажмите, чтобы вернуть окно.',
        onClick: () => this.deps.showMainWindow()
      })
    } catch {
      /* ignore hint notification errors */
    }
  }

  public syncRendererState(payload: TrayRendererStatePayload): void {
    if (payload.voice) {
      this.voice = {
        status: payload.voice.status,
        micMuted: Boolean(payload.voice.micMuted),
        speakerMuted: Boolean(payload.voice.speakerMuted),
        backgroundEnabled: Boolean(payload.voice.backgroundEnabled),
        wakePhrase: payload.voice.wakePhrase?.trim() || 'Jarvis',
        ...(payload.voice.detail ? { detail: payload.voice.detail } : {})
      }
    }

    this.rendererChats.clear()
    for (const item of payload.chats ?? []) {
      if (!item?.sessionId) continue
      this.rendererChats.set(item.sessionId, item)
      const tracked = this.mainRuns.get(item.sessionId)
      if (tracked) {
        if (item.title) tracked.title = item.title
        if (item.folderPath) tracked.folderPath = item.folderPath
      }
    }

    this.projects = Array.isArray(payload.projects)
      ? payload.projects.filter((p) => Boolean(p?.name && p?.folderPath))
      : []
    this.activeSessionId = payload.activeSessionId?.trim() || undefined
    if (
      payload.activeSection === 'workspace'
      || payload.activeSection === 'voice'
      || payload.activeSection === 'plugins'
      || payload.activeSection === 'settings'
    ) {
      this.activeSection = payload.activeSection
    }

    this.pruneOldTerminalRuns()
    this.emitSnapshot()
  }

  public onAgentRunStarted(params: { sessionId?: string; requestId: string; folderPath?: string }): void {
    const sid = params.sessionId?.trim()
    if (!sid) return
    const chatInfo = this.rendererChats.get(sid)
    this.mainRuns.set(sid, {
      sessionId: sid,
      requestId: params.requestId,
      title: chatInfo?.title || fallbackTitleFromPath(params.folderPath),
      folderPath: params.folderPath || chatInfo?.folderPath,
      status: 'working',
      statusLabel: 'Работает…',
      updatedAt: this.now()
    })
    this.pruneOldTerminalRuns()
    this.emitSnapshot()
  }

  public onAgentRunStage(params: { sessionId?: string; requestId: string; label: string }): void {
    const sid = params.sessionId?.trim()
    if (!sid) return
    const existing = this.mainRuns.get(sid)
    if (!existing || existing.requestId !== params.requestId) return
    if (existing.status === 'waiting_approval' || existing.status === 'waiting_question') return
    existing.status = 'working'
    existing.statusLabel = truncateText(params.label, 80) || 'Работает…'
    existing.updatedAt = this.now()
    this.emitSnapshot()
  }

  public onAgentRunFinished(params: {
    sessionId?: string
    requestId: string
    status: 'completed' | 'error' | 'cancelled' | 'incomplete'
    summaryText?: string
    errorMessage?: string
  }): void {
    const sid = params.sessionId?.trim()
    if (!sid) return

    for (const [id, app] of this.pendingApprovals) {
      if (app.sessionId === sid && app.requestId === params.requestId) this.pendingApprovals.delete(id)
    }
    for (const [id, q] of this.pendingQuestions) {
      if (q.sessionId === sid && q.requestId === params.requestId) this.pendingQuestions.delete(id)
    }

    const existing = this.mainRuns.get(sid)
    if (existing && existing.requestId !== params.requestId) return

    const chatInfo = this.rendererChats.get(sid)
    const title = chatInfo?.title || existing?.title || fallbackTitleFromPath(existing?.folderPath)
    const nextStatus: TrayAgentRunStatus = params.status === 'error' ? 'error' : 'completed'

    if (params.status === 'cancelled') {
      this.mainRuns.delete(sid)
      this.emitSnapshot()
      return
    }

    const statusLabel =
      params.status === 'error'
        ? 'Ошибка'
        : params.status === 'incomplete'
          ? 'Не завершено'
          : 'Готово'
    const detail =
      params.status === 'error'
        ? truncateText(params.errorMessage, 140)
        : truncateText(params.summaryText, 140)

    this.mainRuns.set(sid, {
      sessionId: sid,
      requestId: params.requestId,
      title,
      folderPath: chatInfo?.folderPath || existing?.folderPath,
      status: nextStatus,
      statusLabel,
      ...(detail ? { detail } : {}),
      updatedAt: this.now()
    })

    if (params.status === 'error') {
      this.maybeNotify(
        `err:${params.requestId}`,
        sid,
        `Ошибка агента — ${title}`,
        detail || 'Выполнение прервалось с ошибкой.',
        'normal'
      )
    } else if (params.status === 'completed') {
      this.maybeNotify(
        `done:${params.requestId}`,
        sid,
        `Агент завершил задачу — ${title}`,
        detail || 'Ответ готов.',
        'normal'
      )
    }

    this.pruneOldTerminalRuns()
    this.emitSnapshot()
  }

  public onApprovalRequested(params: {
    sessionId?: string
    requestId: string
    approvalId: string
    command: string
    reason?: string
  }): void {
    const sid = params.sessionId?.trim()
    if (!sid) return
    this.pendingApprovals.set(params.approvalId, {
      sessionId: sid,
      requestId: params.requestId,
      command: params.command
    })
    const existing = this.mainRuns.get(sid)
    const chatInfo = this.rendererChats.get(sid)
    const title = chatInfo?.title || existing?.title || 'Чат'
    const detail = truncateText(params.command || params.reason, 120)
    this.mainRuns.set(sid, {
      sessionId: sid,
      requestId: params.requestId,
      title,
      folderPath: chatInfo?.folderPath || existing?.folderPath,
      status: 'waiting_approval',
      statusLabel: 'Ждёт подтверждения',
      ...(detail ? { detail } : {}),
      updatedAt: this.now()
    })
    this.maybeNotify(
      `appr:${params.approvalId}`,
      sid,
      `Требуется подтверждение — ${title}`,
      detail || 'Агент запрашивает разрешение на действие.',
      'critical'
    )
    this.emitSnapshot()
  }

  public onApprovalResolved(approvalId: string): void {
    const item = this.pendingApprovals.get(approvalId)
    if (!item) return
    this.pendingApprovals.delete(approvalId)
    const run = this.mainRuns.get(item.sessionId)
    if (run && run.requestId === item.requestId && run.status === 'waiting_approval') {
      run.status = 'working'
      run.statusLabel = 'Работает…'
      run.detail = undefined
      run.updatedAt = this.now()
      this.emitSnapshot()
    }
  }

  public onQuestionRequested(params: {
    sessionId?: string
    requestId: string
    questionId: string
    title: string
  }): void {
    const sid = params.sessionId?.trim()
    if (!sid) return
    this.pendingQuestions.set(params.questionId, {
      sessionId: sid,
      requestId: params.requestId,
      title: params.title
    })
    const existing = this.mainRuns.get(sid)
    const chatInfo = this.rendererChats.get(sid)
    const chatTitle = chatInfo?.title || existing?.title || 'Чат'
    const detail = truncateText(params.title, 120)
    this.mainRuns.set(sid, {
      sessionId: sid,
      requestId: params.requestId,
      title: chatTitle,
      folderPath: chatInfo?.folderPath || existing?.folderPath,
      status: 'waiting_question',
      statusLabel: 'Задал вопрос',
      ...(detail ? { detail } : {}),
      updatedAt: this.now()
    })
    this.maybeNotify(
      `q:${params.questionId}`,
      sid,
      `Агент ждёт ответа — ${chatTitle}`,
      detail || 'Откройте чат, чтобы ответить на вопрос.',
      'critical'
    )
    this.emitSnapshot()
  }

  public onQuestionResolved(questionId: string): void {
    const item = this.pendingQuestions.get(questionId)
    if (!item) return
    this.pendingQuestions.delete(questionId)
    const run = this.mainRuns.get(item.sessionId)
    if (run && run.requestId === item.requestId && run.status === 'waiting_question') {
      run.status = 'working'
      run.statusLabel = 'Работает…'
      run.detail = undefined
      run.updatedAt = this.now()
      this.emitSnapshot()
    }
  }

  public onReminderTriggered(params: { id: string; sessionId: string; prompt?: string }): void {
    const chatTitle = this.rendererChats.get(params.sessionId)?.title || 'Напоминание'
    const body = truncateText(params.prompt, 140) || 'Запланированное время наступило.'
    this.maybeNotify(`rem:${params.id}`, params.sessionId, `Напоминание — ${chatTitle}`, body, 'normal')
  }

  private shouldNotifyForSession(sessionId?: string): boolean {
    if (!this.notificationsEnabledInEnv || !this.settings.agentTrayNotifications) return false
    if (!this.deps.showDesktopNotification) return false
    if (this.deps.isWindowBackgrounded()) return true
    if (this.activeSection !== 'workspace') return true
    if (sessionId && this.activeSessionId && sessionId !== this.activeSessionId) return true
    return false
  }

  private maybeNotify(
    dedupKey: string,
    sessionId: string,
    title: string,
    body: string,
    urgency: 'normal' | 'critical'
  ): void {
    if (!this.shouldNotifyForSession(sessionId)) return
    if (this.notifiedEvents.has(dedupKey)) return
    this.notifiedEvents.add(dedupKey)
    if (this.notifiedEvents.size > 400) {
      const oldest = this.notifiedEvents.values().next().value
      if (oldest !== undefined) this.notifiedEvents.delete(oldest)
    }
    this.deps.showDesktopNotification?.({
      title,
      body,
      sessionId,
      urgency,
      onClick: () => this.openChat(sessionId)
    })
  }

  private pruneOldTerminalRuns(): void {
    const cutoff = this.now() - RECENT_TERMINAL_TTL_MS
    for (const [sid, run] of this.mainRuns) {
      if ((run.status === 'completed' || run.status === 'error') && run.updatedAt < cutoff) {
        this.mainRuns.delete(sid)
      }
    }
    while (this.mainRuns.size > MAX_TRACKED_RUNS) {
      const removable = [...this.mainRuns.values()]
        .filter((item) => item.status === 'completed' || item.status === 'error')
        .sort((a, b) => a.updatedAt - b.updatedAt)[0]
      if (!removable) break
      this.mainRuns.delete(removable.sessionId)
    }
  }

  public getSnapshot(): TrayStateSnapshot {
    this.pruneOldTerminalRuns()
    const merged = new Map<string, TrayAgentChatItem>()

    for (const [sid, run] of this.mainRuns) {
      const chatInfo = this.rendererChats.get(sid)
      merged.set(sid, {
        sessionId: sid,
        title: chatInfo?.title || run.title || fallbackTitleFromPath(run.folderPath),
        folderPath: chatInfo?.folderPath || run.folderPath,
        status: run.status,
        statusLabel: chatInfo?.active && run.status === 'working' && chatInfo.statusLabel ? chatInfo.statusLabel : run.statusLabel,
        ...(run.detail ? { detail: run.detail } : {}),
        updatedAt: run.updatedAt
      })
    }

    for (const [sid, chat] of this.rendererChats) {
      if (!chat.active || merged.has(sid)) continue
      merged.set(sid, {
        sessionId: sid,
        title: chat.title || fallbackTitleFromPath(chat.folderPath),
        folderPath: chat.folderPath,
        status: 'working',
        statusLabel: chat.statusLabel || 'Работает…',
        updatedAt: chat.updatedAt ?? this.now()
      })
    }

    const agents = [...merged.values()].sort(
      (a, b) => STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status] || b.updatedAt - a.updatedAt
    )

    return {
      voice: { ...this.voice },
      agents,
      projects: [...this.projects],
      ...(this.activeSessionId ? { activeSessionId: this.activeSessionId } : {})
    }
  }

  public openChat(sessionId: string): void {
    this.deps.showMainWindow()
    this.deps.sendCommand({ type: 'open_chat', sessionId })
  }

  public cancelChat(sessionId: string): void {
    this.deps.sendCommand({ type: 'cancel_chat', sessionId })
  }

  public openVoiceSection(): void {
    this.deps.showMainWindow()
    this.deps.sendCommand({ type: 'open_voice' })
  }

  public toggleVoiceMic(muted?: boolean): void {
    this.deps.sendCommand({ type: 'toggle_voice_mic', ...(typeof muted === 'boolean' ? { muted } : {}) })
  }

  public showMainWindow(): void {
    this.deps.showMainWindow()
  }

  public hideMainWindow(): void {
    this.deps.hideMainWindow()
  }

  public toggleMainWindow(): void {
    this.deps.toggleMainWindow()
  }

  public requestQuit(): void {
    this.deps.requestQuit()
  }

  public handleCommandResult(result: TrayCodingCommandResult): void {
    const pending = this.pendingCodingCommands.get(result.correlationId)
    if (!pending) return
    clearTimeout(pending.timer)
    this.pendingCodingCommands.delete(result.correlationId)
    pending.resolve(result)
  }

  public dispatchCodingCommand(params: {
    op: 'dispatch' | 'steer' | 'stop' | 'open_chat'
    prompt?: string
    targetQuery?: string
    sessionId?: string
    folderPath?: string
    newChat?: boolean
  }): Promise<TrayCodingCommandResult> {
    const correlationId = randomUUID()
    if (params.op === 'open_chat') {
      this.deps.showMainWindow()
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingCodingCommands.delete(correlationId)
        resolve({
          correlationId,
          ok: false,
          op: params.op,
          message: 'Окно приложения ещё не готово принять команду.'
        })
      }, CODING_COMMAND_TIMEOUT_MS)

      this.pendingCodingCommands.set(correlationId, { resolve, timer })
      const sent = this.deps.sendCommand({
        type: 'dispatch_coding_task',
        correlationId,
        ...params
      })
      if (!sent) {
        clearTimeout(timer)
        this.pendingCodingCommands.delete(correlationId)
        resolve({
          correlationId,
          ok: false,
          op: params.op,
          message: 'Не удалось передать команду в рабочую область Zipply.'
        })
      }
    })
  }

  public dispose(): void {
    for (const pending of this.pendingCodingCommands.values()) {
      clearTimeout(pending.timer)
      pending.resolve({
        correlationId: '',
        ok: false,
        op: 'dispatch',
        message: 'Приложение завершает работу.'
      })
    }
    this.pendingCodingCommands.clear()
    this.snapshotListeners.clear()
  }
}
