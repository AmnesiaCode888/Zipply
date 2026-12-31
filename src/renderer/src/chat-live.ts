import { TurnTiming } from '../../shared/turnTiming'
import { actionResult } from './services/timelineRecords'
import { deliverReply, type ReplyResult } from './services/interactionReply'
import { createApprovalCard, type ApprovalCardController } from './approval-card'
import { createQuestionCard, type QuestionCardController } from './question-card'
import { formatModelPerformance } from '../../shared/auth'
import { getCachedAuthState } from './services/authService'
import { watchFunding } from './services/fundingPause'
import { createWalletButton } from './services/topUp'
import { showPlanSnapshot } from './agent-plan'
import { formatDisplayErrorMessage } from '../../shared/apiError'
import { reservedNativeId } from '../../shared/native'
import { chooseHistory, selectedModel } from './model-handoff'
import { resolveHistorySnapshots } from '../../shared/historySnapshots'
import { isSubagentActiveStatus } from '../../shared/subagents'
import type { AgentContextStatus, AgentEvent, AgentHistoryMessage, AgentSteerPayload } from '../../shared/agentEvents'
import type { AgentContentPart, ChatAttachment, UserMessageSegment } from '../../shared/attachments'
import { isAgentContextStatus } from '../../shared/chatValidation'
import { setChatLiveStatus } from './services/chatStatusStore'
import {
  clearWorkspaceLiveFileStreams,
  finishLiveFileStream,
  upsertLiveFileStream
} from './services/liveFileStreams'
import { addTrustedFolder, loadSettings, toChatConfig } from './services/settingsService'
import { normalizeToWorkspaceRelative } from './services/workspaceContext'
import { createSubagentView } from './subagent-view'
import {
  appendChatEntry,
  appendReplyFooter,
  bubble,
  createAssistantAttachmentsReply,
  createAssistantMessageReply,
  createPendingPlaceholder,
  createReplyStream,
  createStageView,
  createTime,
  createUserMessageView,
  setReplyAttachments,
  type PendingPlaceholderController,
  type ReplyStreamController,
  type StageCommentaryStream,
  type StageView,
  type TimelineActionDetails,
  type TimelineActionRow
} from './chat-timeline'

export interface UserTurnPayloadOptions {
  attachments?: readonly ChatAttachment[]
  segments?: readonly UserMessageSegment[]
  contentParts?: readonly AgentContentPart[]
  previewUrls?: ReadonlyMap<string, string>
  folderPath?: string
}

export interface ChatTurnHandle {
  readonly requestId?: string
  readonly turn?: HTMLElement
  readonly decision?: 'approval' | 'question'
  readonly decisionKey?: string
  readonly answering?: boolean
  readonly failed?: boolean
  readonly startUnsent?: () => ChatTurnHandle
  addToWork: (text: string, options?: UserTurnPayloadOptions) => boolean
  cancel?: (source?: 'stop') => void
  finished: Promise<void>
}

export interface LiveTurnOptions {
  planMode?: boolean
  retryTurn?: HTMLElement
  resumeRunId?: string
  continueStopped?: boolean
  partialText?: string
  onRestart?: (start: () => ChatTurnHandle) => void
  list: Element
  text?: string
  attachments?: readonly ChatAttachment[]
  segments?: readonly UserMessageSegment[]
  contentParts?: readonly AgentContentPart[]
  previewUrls?: ReadonlyMap<string, string>
  sessionId: string
  workspacePath?: string
  prepareWorkspace?: () => Promise<string | undefined>
  scheduledTaskId?: string
  history: readonly AgentHistoryMessage[]
  onHistory?: (messages: AgentHistoryMessage[]) => void
  onContext?: (status: AgentContextStatus) => void
  onSubagentChange?: () => void
}

export function isLiveAgentAvailable(): boolean {
  return typeof window !== 'undefined' && typeof window.api?.agent?.chat === 'function'
}

function nextRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
}

const TOOL_ICON_MAP: Record<string, string> = {
  web_search: 'icon-search',
  web_fetch: 'icon-preview',
  ask_user: 'icon-thinking',
  read_file: 'icon-document',
  write_file: 'icon-edit',
  edit_file: 'icon-patch',
  list_dir: 'icon-folder',
  find_files: 'icon-search',
  grep_files: 'icon-search',
  delete_file: 'icon-close',
  move_file: 'icon-folder',
  terminal: 'icon-terminal',
  code_intel: 'icon-code',
  workspace_diff: 'icon-branch',
  update_plan: 'icon-plan',
  verify: 'icon-terminal',
  load_skill: 'icon-plugins',
  tool_search: 'icon-search'
}

const WORKING_STATUS_PHRASES = [
  'Я всё ещё работаю',
  'Проверяю детали',
  'Собираю ответ',
  'Продолжаю работу',
  'Уточняю детали'
] as const

function pickNextWorkingPhrase(previous: string, recent: Set<string>): string {
  const pool = WORKING_STATUS_PHRASES.filter(p => p !== previous && !recent.has(p))
  if (pool.length === 0) recent.clear()
  const candidates = pool.length > 0 ? pool : WORKING_STATUS_PHRASES.filter(p => p !== previous)
  const chosen = candidates[Math.floor(Math.random() * candidates.length)] ?? WORKING_STATUS_PHRASES[0]
  recent.add(chosen)
  return chosen
}

function formatMcpStreamingLabel(toolName: string): string {
  const rest = toolName.slice(5)
  const sep = rest.indexOf('__')
  if (sep <= 0) return 'MCP'
  return `${rest.slice(0, sep)} · ${rest.slice(sep + 2)}`
}

function resolveToolIcon(toolName: string, data?: unknown): string {
  const customIcon = (data as { toolIcon?: unknown } | undefined)?.toolIcon
  if (typeof customIcon === 'string' && customIcon.trim()) return `icon-${customIcon.trim()}`
  if (toolName.startsWith('mcp__')) return 'icon-plugins'
  return TOOL_ICON_MAP[toolName] ?? 'icon-code'
}

function streamingToolLabel(toolName: string): string {
  if (toolName.startsWith('mcp__')) return formatMcpStreamingLabel(toolName)
  switch (toolName) {
    case 'write_file': return 'Создаю'
    case 'edit_file': return 'Редактирую'
    case 'delete_file': return 'Удаляю'
    case 'move_file': return 'Перемещаю'
    case 'read_file': return 'Читаю'
    case 'list_dir': return 'Смотрю папку'
    case 'find_files': return 'Ищу файлы'
    case 'grep_files': return 'Ищу в файлах'
    case 'terminal': return 'Выполняю команду'
    case 'code_intel': return 'Изучаю код'
    case 'workspace_diff': return 'Смотрю изменения'
    case 'update_plan': return 'Обновляю план'
    case 'verify': return 'Проверяю результат'
    case 'load_skill': return 'Читаю навык'
    case 'web_search': return 'Ищу в сети'
    case 'web_fetch': return 'Читаю страницу'
    case 'ask_user': return 'Уточняю'
    case 'tool_search': return 'Ищу инструменты MCP'
    default: return toolName || 'Подготовка'
  }
}

const TOOL_STATUS: ReadonlyMap<string, string> = new Map([
  ['web_search', 'Ищет в интернете…'],
  ['web_fetch', 'Читает страницу…'],
  ['read_file', 'Читает файл…'],
  ['write_file', 'Пишет файлы…'],
  ['edit_file', 'Редактирует…'],
  ['list_dir', 'Просматривает папку…'],
  ['find_files', 'Ищет файлы…'],
  ['grep_files', 'Ищет в файлах…'],
  ['delete_file', 'Удаляет файл…'],
  ['move_file', 'Перемещает файл…'],
  ['terminal', 'Выполняет команду…'],
  ['code_intel', 'Изучает код…'],
  ['workspace_diff', 'Смотрит изменения…'],
  ['update_plan', 'Обновляет план…'],
  ['verify', 'Проверяет результат…'],
  ['load_skill', 'Читает навык…'],
  ['ask_user', 'Уточняет…'],
  ['tool_search', 'Ищет инструменты MCP…']
])

// Background updates from a subagent or a preview can arrive while the
// primary operation is still offline.
const OPERATION_PROGRESS = new Set<AgentEvent['type']>([
  'context_status', 'native_queue', 'token', 'reasoning', 'round_end', 'steer_applied',
  'tool_call_stream', 'tool_start', 'tool_result', 'stage_start', 'stage_rewrite',
  'assistant_message', 'assistant_commentary', 'assistant_attachments', 'answer_committed',
  'approval_request', 'question_request', 'history', 'plan_progress'
])

function resolveToolStatus(toolName: string): string {
  if (toolName.startsWith('mcp__')) return 'Выполняет MCP…'
  return TOOL_STATUS.get(toolName) ?? 'Работает…'
}

export function startLiveTurn({
  planMode,
  onRestart,
  retryTurn,
  resumeRunId,
  continueStopped,
  partialText,
  list,
  text,
  attachments,
  segments,
  contentParts,
  previewUrls,
  sessionId,
  workspacePath,
  prepareWorkspace,
  scheduledTaskId,
  history,
  onHistory,
  onContext,
  onSubagentChange
}: LiveTurnOptions): ChatTurnHandle {
  const turn = retryTurn ?? document.createElement('article')
  if (retryTurn) turn.querySelectorAll('[data-retry-notice]').forEach(entry => entry.remove())
  list.querySelector('.chat-restart-row')?.remove()
  turn.className = 'chat-turn'
  delete turn.dataset.stoppedRequestId
  const hasUserPayload = Boolean(text) || Boolean(attachments?.length)
  if (hasUserPayload) {
    appendChatEntry(turn, createUserMessageView(text ?? '', {
      attachments,
      segments,
      folderPath: workspacePath,
      previewUrls
    }))
  }
  if (!retryTurn) list.append(turn)

  const agent = window.api!.agent
  const requestId = nextRequestId()
  const timing = new TurnTiming()
  let measuredPaint = false
  if (!retryTurn) {
    turn.dataset.checkpointId = requestId
    turn.dataset.historyLength = String(history.length)
  }
  const baseHistory: AgentHistoryMessage[] = contentParts?.length
    ? [...history, { role: 'user', content: [...contentParts] }]
    : text
      ? [...history, { role: 'user', content: text }]
      : [...history]

  type StageRecord = { view: StageView; queue: Promise<void>; state: 'working' | 'done'; completedLabel?: string }
  const stages = new Map<string, StageRecord>()
  let latestPlanRevision = -1
  const showCurrentPlan = (stage: HTMLElement, plan: unknown, revision?: number, totals?: unknown): boolean => {
    if ((revision ?? -1) < latestPlanRevision) return true
    if (!showPlanSnapshot(stage, plan, totals)) return false
    latestPlanRevision = revision ?? -1
    return true
  }
  const subagents = new Map<string, ReturnType<typeof createSubagentView>>()
  let subagentSaveTimer: number | undefined
  const toolRows = new Map<string, { row: TimelineActionRow; label: string; target?: string; toolName: string; stage: StageRecord }>()
  const pendingVerification = new Map<string, string>()
  const runningTools = new Map<string, { name: string; startedAt: number }>()
  const streamingTools = new Map<string, {
    toolName: string
    targetPath?: string
    additions: number
    deletions: number
    hasBaseline?: boolean
  }>()
  const pendingApprovals = new Map<string, ApprovalCardController>()
  const pendingQuestions = new Map<string, QuestionCardController>()
  const handledInteractions = new Set<string>()
  const changedInteraction = (): void => {
    timing.waiting(pendingApprovals.size + pendingQuestions.size > 0)
    resetStageWorkingStatus()
    syncHeaderStatus()
    onSubagentChange?.()
  }
  const reminders = new Map<string, number>()
  const streams = new Map<string, ReplyStreamController>()
  const commentaryStreams = new Map<string, { stream: StageCommentaryStream; stageRecord: StageRecord }>()
  const pendingCommentary = new Map<string, string[]>()
  const commentaryFoldedRounds = new Set<string>()
  let pendingReplyAttachments: ChatAttachment[] = []
  let streamedAttachments: ChatAttachment[] = []
  let previewStage: StageRecord | undefined
  let lastStageId: string | undefined
  let phaseStartedAt = performance.now()
  let progressClock: { at: number; elapsed: number } | undefined
  let lastSlowElapsed = 0
  let lastPhraseBucket = -1
  let activeSlowPhrase: string = WORKING_STATUS_PHRASES[0]
  const recentSlowPhrases = new Set<string>()
  let heartbeatTimer: number | undefined
  let livePhaseHint = 'Думает…'
  let operationWait: string | undefined
  const animations: Promise<unknown>[] = []
  let settled = false
  let started = false
  let prefix = resumeRunId ? partialText || '' : ''
  let resumedRound: string | undefined
  const queuedSteers: AgentSteerPayload[] = []
  let turnModel = selectedModel()
  let restartHistory = [...baseHistory]
  let stoppedReply: HTMLElement | undefined
  if (prefix) {
    // IPC may have queued the last tokens just before Stop. Restore the journal's
    // exact Markdown, including whitespace lost during session serialization.
    const previous = Array.from(turn.querySelectorAll<HTMLElement>('.chat-reply .chat-message-assistant[data-markdown]')).at(-1)
    const shown = previous?.dataset.markdown?.trim()
    const last = restartHistory.at(-1)
    if (shown && prefix.trimStart().startsWith(shown)) {
      stoppedReply = previous?.closest<HTMLElement>('.chat-reply') ?? undefined
      if (last?.role === 'assistant' && typeof last.content === 'string' && last.content.trim() === shown) {
        restartHistory[restartHistory.length - 1] = { ...last, content: prefix }
      }
    }
    if (!stoppedReply || previous?.dataset.markdown !== prefix) {
      const restored = createReplyStream(turn, prefix, undefined, { resumeReply: stoppedReply })
      restored.finish()
      stoppedReply = restored.reply
    }
  }
  let hasProgress = false
  const createWaitingCard = (): PendingPlaceholderController => {
    const state = getCachedAuthState()
    const model = state.authMode === 'zipply' ? state.models.find(m => m.id === turnModel) : undefined
    return createPendingPlaceholder(turn, formatModelPerformance(model))
  }
  let pending: PendingPlaceholderController | undefined = createWaitingCard()
  let unsubscribe = (): void => {}
  let resolveFinished = (): void => {}

  const consumePendingInto = (item: HTMLElement, stamp?: HTMLTimeElement, surface?: HTMLElement): HTMLElement => {
    if (pending) {
      const target = pending
      pending = undefined
      return target.replaceWith(item, stamp, surface)
    }
    return appendChatEntry(turn, item, stamp)
  }

  const clearPending = (): void => {
    if (!pending) return
    pending.remove()
    pending = undefined
  }

  const finished = new Promise<void>(resolve => {
    resolveFinished = resolve
  })

  let lastDecisionKey: string | undefined
  const decisionKey = (): string | undefined => pendingApprovals.size || pendingQuestions.size
    ? JSON.stringify([[...pendingApprovals.keys()], [...pendingQuestions.keys()]]) : undefined
  let failed = false
  const currentDecision = (): ChatTurnHandle['decision'] =>
    pendingApprovals.size ? 'approval' : pendingQuestions.size ? 'question' : undefined

  const syncHeaderStatus = (): void => {
    const nextDecisionKey = decisionKey()
    if (lastDecisionKey !== nextDecisionKey) {
      lastDecisionKey = nextDecisionKey
      window.dispatchEvent(new CustomEvent('zipply:turn-decision', { detail: { sessionId, requestId } }))
    }
    if (settled) {
      setChatLiveStatus(sessionId, false, 'Зипли отдыхает')
      return
    }
    if (pendingApprovals.size > 0 || pendingQuestions.size > 0) {
      setChatLiveStatus(sessionId, true, 'Ждёт решения…')
      return
    }
    if (operationWait) {
      setChatLiveStatus(sessionId, true, operationWait)
      return
    }
    const toolStatuses = new Set<string>()
    for (const tool of streamingTools.values()) {
      toolStatuses.add(resolveToolStatus(tool.toolName))
    }
    for (const { name } of runningTools.values()) {
      toolStatuses.add(resolveToolStatus(name))
    }
    const status = toolStatuses.size > 1 ? 'Выполняет действия…' : toolStatuses.values().next().value
    setChatLiveStatus(sessionId, true, status ?? livePhaseHint)
  }

  syncHeaderStatus()

  const resolvePendingApprovals = (state: 'cancelled'): void => {
    for (const card of pendingApprovals.values()) {
      card.resolve(state)
    }
    pendingApprovals.clear()
    for (const card of pendingQuestions.values()) {
      card.cancel()
    }
    pendingQuestions.clear()
    timing.waiting(false)
    syncHeaderStatus()
  }

  const hasActiveTools = (): boolean => runningTools.size > 0 || streamingTools.size > 0

  const resetStageWorkingStatus = (): void => {
    phaseStartedAt = performance.now()
    progressClock = undefined
    if (lastSlowElapsed === 0) return
    lastSlowElapsed = 0
    lastPhraseBucket = -1
    activeSlowPhrase = WORKING_STATUS_PHRASES[0]
    pending?.setElapsed(undefined)
    for (const rec of stages.values()) {
      if (rec.state === 'working') {
        rec.view.setStatusText('В работе')
      }
    }
  }

  const updateSlowStatus = (): void => {
    if (settled || pendingApprovals.size > 0 || pendingQuestions.size > 0) return
    const now = performance.now()
    const elapsed = Math.max(now - phaseStartedAt, progressClock ? progressClock.elapsed + now - progressClock.at : 0)
    const secs = Math.floor(elapsed / 1000)
    pending?.setElapsed(secs)
    if (secs < 4 || secs <= lastSlowElapsed) return
    lastSlowElapsed = secs
    const bucket = Math.floor((secs - 4) / 5)
    if (bucket !== lastPhraseBucket) {
      lastPhraseBucket = bucket
      activeSlowPhrase = bucket === 0
        ? WORKING_STATUS_PHRASES[0]
        : pickNextWorkingPhrase(activeSlowPhrase, recentSlowPhrases)
    }
    for (const rec of stages.values()) {
      if (rec.state === 'working') {
        rec.view.setStatusText(activeSlowPhrase, secs)
      }
    }
  }

  heartbeatTimer = window.setInterval(updateSlowStatus, 1000)

  const enqueueStageRewrite = (
    stageId: string,
    message: string | undefined,
    state: 'working' | 'done'
  ): void => {
    let record = stages.get(stageId)
    if (!record) {
      const view = createStageView(message || '', state)
      view.entry = appendChatEntry(turn, view.stageItem, view.stamp)
      record = { view, queue: Promise.resolve(), state }
      stages.set(stageId, record)
      return
    }
    record.state = state
    const next = record.queue.then(() => record!.view.rewrite(message, state, new Date()))
    record.queue = next
    animations.push(next)
  }

  const closeWorkingStages = (): void => {
    for (const [stageId, record] of stages) {
      if (record.state === 'working') {
        enqueueStageRewrite(stageId, stageId === '__fallback__' ? record.completedLabel : undefined, 'done')
      }
    }
  }

  // Completed rows keep their own stage reference for late tool results.
  const endActivityGroup = (): void => {
    closeWorkingStages()
    // Explicit stages may still receive attachments addressed by ID.
    stages.delete('__fallback__')
    lastStageId = undefined
    pendingCommentary.clear()
    previewStage = undefined
  }

  const commitCommentaryStream = (roundKey: string): void => {
    const entry = commentaryStreams.get(roundKey)
    if (!entry) return
    commentaryStreams.delete(roundKey)
    entry.stream.finish()
    if (entry.stream.hasContent()) {
      commentaryFoldedRounds.add(roundKey)
    } else {
      entry.stream.discard()
    }
  }

  const promoteCommentaryStreamToReply = (roundKey: string, completedAt?: Date): boolean => {
    const entry = commentaryStreams.get(roundKey)
    if (!entry) return false
    commentaryStreams.delete(roundKey)
    entry.stream.finish()
    const content = entry.stream.getText()
    entry.stream.discard()
    if (!content.trim()) return true
    const attachments = pendingReplyAttachments.length ? pendingReplyAttachments.splice(0) : undefined
    const reply = createReplyStream(turn, content, undefined, attachments ? { attachments, folderPath: workspacePath } : undefined)
    reply.finish(completedAt)
    return true
  }

  const finishStreams = (completedAt?: Date): void => {
    for (const roundKey of [...commentaryStreams.keys()]) {
      commitCommentaryStream(roundKey)
    }
    for (const [roundKey, stream] of [...streams]) {
      if (stream.hasContent()) stream.finish(completedAt)
      else stream.removeIfEmpty()
      streams.delete(roundKey)
    }
  }

  const clearInterruptedStreamingTools = (discard = false): void => {
    for (const [callId, info] of streamingTools) {
      const tracked = toolRows.get(callId)
      tracked?.row.setStreaming(false)
      tracked?.row.setProgressBadge(undefined)
      if (discard && tracked) {
        tracked.stage.view.removeAction(tracked.row)
        toolRows.delete(callId)
      }
      if (info.targetPath && (info.toolName === 'write_file' || info.toolName === 'edit_file') && !/^(?:[a-zA-Z]:[\\/]|\/)/.test(info.targetPath)) {
        finishLiveFileStream(workspacePath, info.targetPath, 'error', requestId)
      }
    }
    streamingTools.clear()
    if (discard && previewStage && stages.get('__fallback__') === previewStage) {
      previewStage.view.entry?.remove()
      stages.delete('__fallback__')
      lastStageId = [...stages.keys()].at(-1)
    }
    previewStage = undefined
  }

  const resolveWorkingStageRecord = (includeFallback = true): StageRecord | undefined => {
    return [...stages].findLast(([id, stage]) => stage.state === 'working' && (includeFallback || id !== '__fallback__'))?.[1]
  }

  const resolveStageRecord = (stageId?: string): StageRecord | undefined => {
    if (stageId && stages.has(stageId)) return stages.get(stageId)
    const working = resolveWorkingStageRecord()
    if (working) return working
    if (lastStageId && stages.has(lastStageId)) return stages.get(lastStageId)
    return undefined
  }

  const flushPendingCommentaryTo = (record: StageRecord, preferredRoundKey?: string): void => {
    if (preferredRoundKey && pendingCommentary.has(preferredRoundKey)) {
      for (const note of pendingCommentary.get(preferredRoundKey)!) record.view.addCommentary(note)
      pendingCommentary.delete(preferredRoundKey)
    }
    for (const [key, notes] of pendingCommentary) {
      for (const note of notes) record.view.addCommentary(note)
      pendingCommentary.delete(key)
    }
  }

  const attachCommentary = (roundKey: string, text: string, targetStageId?: string): void => {
    const clean = text.trim()
    if (!clean) return
    commentaryFoldedRounds.add(roundKey)
    const record = resolveStageRecord(targetStageId)
    if (record) {
      record.view.addCommentary(clean)
      return
    }
    const listForRound = pendingCommentary.get(roundKey) ?? []
    listForRound.push(clean)
    pendingCommentary.set(roundKey, listForRound)
  }

  const foldRoundStream = (roundKey: string, targetStageId?: string): void => {
    commitCommentaryStream(roundKey)
    const stream = streams.get(roundKey)
    if (!stream) return
    streams.delete(roundKey)
    if (roundKey === resumedRound && stream.getText() === prefix) {
      stream.finish()
      return
    }
    const text = stream.getText().trim()
    stream.discard()
    pendingReplyAttachments.unshift(...streamedAttachments)
    streamedAttachments = []
    if (text) attachCommentary(roundKey, text, targetStageId)
  }

  const appendErrorNotice = (message: string, topUp?: 'wallet' | 'subscription'): void => {
    failed = true
    const clean = topUp === 'subscription'
      ? 'Лимит исчерпан.'
      : topUp === 'wallet'
        ? 'Недостаточно средств на балансе.'
        : formatDisplayErrorMessage(message)
    if (!clean) return
    const reply = document.createElement('div')
    reply.className = 'chat-reply'
    const stamp = createTime()
    const errorBubble = bubble(clean, 'assistant')
    const wallet = topUp === 'wallet' && createWalletButton()
    if (wallet) {
      const notice = document.createElement('div')
      notice.className = 'chat-funds-notice'
      notice.append(errorBubble, wallet)
      reply.append(notice, stamp)
    } else {
      reply.append(errorBubble, stamp)
    }
    consumePendingInto(reply, stamp, errorBubble).dataset.retryNotice = ''
  }

  const offerRestart = (pendingOperation = false, paused = false): void => {
    if (!onRestart || scheduledTaskId || (!hasUserPayload && !retryTurn)) return
    const row = document.createElement('div')
    row.className = 'chat-restart-row'
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = pendingOperation || hasProgress ? 'Продолжить' : 'Повторить запрос'
    button.title = pendingOperation ? 'Сначала проверим, сохранился ли ответ на сервере.'
      : 'Продолжить с последнего сохранённого шага с учётом уточнений.'
    button.addEventListener('click', async () => {
      if (!row.isConnected || turn.nextElementSibling) return
      let savedRunId: string | undefined
      let savedPrefix: string | undefined
      if (started && agent.getJournal && agent.resume) {
        button.disabled = true
        try {
          let record = await agent.getJournal(sessionId)
          for (let i = 0; record?.active && i < 20 && row.isConnected; i++) {
            button.textContent = 'Завершается…'
            await new Promise(resolve => window.setTimeout(resolve, 150))
            record = await agent.getJournal(sessionId)
          }
          if (record?.active) {
            button.textContent = 'Продолжить'
            button.disabled = false
            return
          }
          if (record?.requestId === requestId && record.canResume) {
            savedRunId = record.runId
            savedPrefix = record.partialText
            pendingOperation ||= !!record.pending
          }
        } catch {
          button.textContent = 'Повторить'
          button.disabled = false
          return
        }
        button.disabled = false
        if (!row.isConnected || turn.nextElementSibling) return
      }
      if ((pendingOperation || paused) && !savedRunId) {
        button.textContent = 'Повторить'
        return
      }
      const nextModel = selectedModel()
      let nextHistory = restartHistory
      if (!pendingOperation && turnModel && nextModel && turnModel !== nextModel) {
        const chosen = await chooseHistory(restartHistory, true)
        if (!chosen || selectedModel() !== nextModel || !row.isConnected || turn.nextElementSibling) return
        if (chosen !== restartHistory) {
          nextHistory = [...chosen]
          savedRunId = undefined
        }
      }
      onRestart(() => {
        row.remove()
        return startLiveTurn({
          list: turn.parentElement!, retryTurn: turn, sessionId, history: nextHistory,
          resumeRunId: savedRunId, partialText: savedPrefix,
          workspacePath, prepareWorkspace: workspacePath ? undefined : prepareWorkspace,
          planMode, onHistory, onContext, onSubagentChange, onRestart
        })
      })
    })
    row.append(button)
    if (reservedNativeId(turnModel) && !pendingOperation && !paused) {
      const choose = document.createElement('button')
      choose.type = 'button'
      choose.textContent = 'Сменить модель'
      choose.title = 'Внешняя модель использует подписку или кошелёк. Передача истории требует подтверждения.'
      choose.onclick = () => {
        document.querySelector<HTMLButtonElement>('.composer-model-trigger')?.click()
        document.querySelector<HTMLButtonElement>('.model-picker-select')?.click()
      }
      row.append(choose)
    }
    turn.append(row)
    if (paused) watchFunding(sessionId, requestId, row, button)
  }

  const settle = (interrupted = false): void => {
    if (settled) return
    settled = true
    for (const view of subagents.values()) {
      const snapshot = view.getSnapshot()
      if (isSubagentActiveStatus(snapshot.status)) {
        view.update({
          ...snapshot,
          status: 'cancelled',
          currentActivity: 'Остановлен',
          result: snapshot.result || 'Остановлен.'
        })
      }
    }
    if (subagentSaveTimer !== undefined) window.clearTimeout(subagentSaveTimer)
    onSubagentChange?.()
    if (pendingReplyAttachments.length > 0) {
      createAssistantAttachmentsReply(turn, pendingReplyAttachments.splice(0), workspacePath, pending)
      pending = undefined
    }
    clearPending()
    if (reminders.size) {
      const sortedTimes = [...new Set(reminders.values())].sort((a, b) => a - b)
      const now = new Date()
      const times = sortedTimes.map(timestamp => {
        const scheduled = new Date(timestamp)
        return scheduled.toLocaleString('ru-RU', scheduled.toDateString() === now.toDateString()
          ? { timeStyle: 'medium' }
          : { dateStyle: 'medium', timeStyle: 'medium' })
      })
      appendReplyFooter(turn, `**${reminders.size === 1 ? 'Напоминание' : 'Напоминания'} · ${times.join(' · ')}**`)
    }
    if (heartbeatTimer !== undefined) {
      window.clearInterval(heartbeatTimer)
      heartbeatTimer = undefined
    }
    for (const callId of [...streamingTools.keys(), ...runningTools.keys()]) {
      const tracked = toolRows.get(callId)
      tracked?.row.setStreaming(false)
      tracked?.row.setProgressBadge(undefined)
    }
    queuedSteers.length = 0
    streamingTools.clear()
    runningTools.clear()
    if (started) clearWorkspaceLiveFileStreams(workspacePath, requestId)
    syncHeaderStatus()
    unsubscribe()
    if (interrupted || document.hidden || animations.length === 0) {
      resolveFinished()
      return
    }
    void Promise.race([
      Promise.allSettled(animations),
      new Promise<void>(resolve => window.setTimeout(resolve, 1000))
    ]).then(() => resolveFinished())
  }

  const updateCheck = (callId: string, label: string, failed: boolean, sessionId?: string): void => {
    const check = toolRows.get(callId)
    if (!check || check.toolName !== 'verify' || check.row.element.dataset.toolLabel === label) return
    // Keep distinct failures visible if another command succeeds later in the same stage.
    const results = [...toolRows.values()].filter(r => r.stage === check.stage && r.toolName === 'verify' && r.target)
      .map(r => r === check ? label : r.row.element.dataset.toolLabel)
    check.stage.completedLabel = results.find(text => text?.startsWith('Ошибка:'))
      ?? results.find(text => text === 'Проверка устарела' || text === 'Нет подтверждения' || text === 'Проверка выполняется')
      ?? (results.length > 1 ? 'Проверки пройдены' : label)
    const terminalSessionId = sessionId || check.row.element.dataset.terminalSessionId
    if (terminalSessionId) check.row.element.dataset.terminalSessionId = terminalSessionId
    const status = failed ? 'error' : label === 'Проверка выполняется' ? 'running' : 'completed'
    animations.push(check.row.rewrite({ label, target: check.target, status }, failed ? 'icon-close' : 'icon-terminal')
      .then(() => check.row.setResultDetails({ terminalSessionId, status })))
  }

  const receivedEvents = new Set<string>()
  const handleEvent = (event: AgentEvent): void => {
    if (event.requestId !== requestId || settled) return
    if ('eventId' in event && event.eventId) {
      if (receivedEvents.has(event.eventId)) return
      receivedEvents.add(event.eventId)
    }

    const reconnected = operationWait && OPERATION_PROGRESS.has(event.type)
    if (reconnected) {
      operationWait = undefined
      livePhaseHint = 'Думает…'
    }
    switch (event.type) {
      case 'subagent_update': {
        let view = subagents.get(event.agent.id)
        if (!view) {
          view = createSubagentView(event.agent, agent.cancelSubagent
            ? () => agent.cancelSubagent?.(requestId, event.agent.id) : undefined)
          subagents.set(event.agent.id, view)
          consumePendingInto(view.element, view.stamp, view.bubble)
        } else view.update(event.agent)
        if (subagentSaveTimer !== undefined) window.clearTimeout(subagentSaveTimer)
        subagentSaveTimer = window.setTimeout(() => { subagentSaveTimer = undefined; onSubagentChange?.() }, 500)
        break
      }
      case 'run_summary': {
        const fallback = stages.get('__fallback__')
        let fallbackChecks = 0
        for (const result of event.summary.checks) {
          if (!result.sourceCallId || (result.toolName !== 'verify' && result.toolName !== 'terminal')) continue
          const reasons: Record<string, string> = {
            workspace_snapshot_file_limit: 'превышен лимит файлов',
            workspace_snapshot_byte_limit: 'превышен лимит объёма',
            workspace_snapshot_cancelled: 'снимок отменён',
            workspace_snapshot_read_error: 'ошибка чтения снимка',
            workspace_snapshot_unavailable: 'снимок недоступен'
          }
          const reason = result.staleReason && reasons[result.staleReason]
          const label = reason
            ? `${result.passed ? 'Команда прошла' : 'Команда завершилась с ошибкой'}; состояние проекта не подтверждено: ${reason}`
            : result.stale ? 'Проверка устарела' : result.passed ? 'Проверка пройдена' : 'Ошибка: проверка не прошла'
          updateCheck(result.sourceCallId, label, !result.passed)
          if (!result.stale && toolRows.get(result.sourceCallId)?.stage === fallback) fallbackChecks++
        }
        // Keep individual attempts in the history. The runner resolves retries by command and cwd.
        if (fallback && fallbackChecks) {
          if (event.summary.verificationStatus === 'verified') {
            fallback.completedLabel = fallbackChecks === 1 ? 'Проверка пройдена' : 'Проверки пройдены'
          } else if (event.summary.verificationStatus === 'failed') {
            fallback.completedLabel = 'Ошибка: проверка не прошла'
          }
        }
        break
      }
      case 'native_queue': {
        const q = event.queue
        pending?.setQueue(q?.position)
        livePhaseHint = q ? (q.flex ? 'Flex' : 'Очередь') + ' · №' + q.position + ' · ' + q.waitSeconds + ' с'
          : 'Думает…'
        syncHeaderStatus()
        break
      }
      case 'operation_wait': {
        operationWait = 'Переподключение…'
        syncHeaderStatus()
        break
      }
      case 'context_status': {
        const { estimatedTokens, promptTokens, limit, compacted } = event
        const status = { estimatedTokens, promptTokens, limit, compacted, modelId: event.modelId || turnModel || undefined }
        if (isAgentContextStatus(status)) {
          turnModel = status.modelId || turnModel
          onContext?.(status)
        }
        break
      }
      case 'plan_progress': {
        if ((event.planRevision ?? -1) < latestPlanRevision) break
        let record = [...stages.values()].find(s => s.view.card.querySelector('.agent-plan')) ?? resolveWorkingStageRecord()
        if (!record) {
          const view = createStageView('Ход работы', 'working')
          view.stageItem.dataset.autoStage = 'true'
          view.entry = consumePendingInto(view.stageItem, view.stamp, view.card)
          record = { view, queue: Promise.resolve(), state: 'working' }
          stages.set('__fallback__', record)
          lastStageId = '__fallback__'
        }
        showCurrentPlan(record.view.stageItem, event.plan, event.planRevision, event.planTotals)
        break
      }
      case 'stage_start': {
        livePhaseHint = 'Работает…'
        const roundKey = event.roundId || '__default__'
        foldRoundStream(roundKey, event.stageId)
        const fallback = stages.get('__fallback__')
        if (fallback && fallback.state === 'working') {
          stages.delete('__fallback__')
          delete fallback.view.stageItem.dataset.autoStage
          stages.set(event.stageId, fallback)
          lastStageId = event.stageId
          flushPendingCommentaryTo(fallback, roundKey)
          if (event.attachments?.length) fallback.view.addAttachments(event.attachments, workspacePath)
          enqueueStageRewrite(event.stageId, event.message, 'working')
          syncHeaderStatus()
          break
        }
        resetStageWorkingStatus()
        const view = createStageView(event.message, 'working')
        if (event.attachments?.length) view.addAttachments(event.attachments, workspacePath)
        view.entry = consumePendingInto(view.stageItem, view.stamp, view.card)
        const record: StageRecord = { view, queue: Promise.resolve(), state: 'working' }
        stages.set(event.stageId, record)
        lastStageId = event.stageId
        flushPendingCommentaryTo(record, roundKey)
        syncHeaderStatus()
        break
      }
      case 'stage_rewrite': {
        if (event.state === 'working') lastStageId = event.stageId
        enqueueStageRewrite(event.stageId, event.message, event.state)
        if (event.attachments?.length) {
          stages.get(event.stageId)?.view.addAttachments(event.attachments, workspacePath)
        }
        break
      }
      case 'assistant_message': {
        const roundKey = event.roundId || '__default__'
        foldRoundStream(roundKey)
        finishStreams(new Date())
        const cleanText = typeof event.message === 'string' ? event.message.trim() : ''
        const msgAttachments = event.attachments?.length ? event.attachments : undefined
        if (!cleanText && !msgAttachments) break
        endActivityGroup()
        createAssistantMessageReply(turn, {
          text: cleanText || undefined,
          attachments: msgAttachments,
          folderPath: workspacePath,
          pending,
          completedAt: new Date()
        })
        pending = undefined
        break
      }
      case 'assistant_attachments': {
        if (!event.attachments.length) break
        const roundKey = event.roundId || '__default__'
        const activeReply = streams.get(roundKey)
        if (activeReply) {
          setReplyAttachments(activeReply.reply, event.attachments, workspacePath)
        } else {
          pendingReplyAttachments.push(...event.attachments)
        }
        break
      }
      case 'tool_call_stream': {
        const toolName = event.toolName || streamingTools.get(event.callId)?.toolName || ''
        if (!toolName || toolName === 'stage_message' || runningTools.has(event.callId)) break
        if (!hasActiveTools()) resetStageWorkingStatus()
        // Keep the draft reversible until round_end confirms the tool calls.

        const prevStream = streamingTools.get(event.callId)
        const targetPath = event.targetPath ?? prevStream?.targetPath
        const displayTarget = targetPath && workspacePath
          ? normalizeToWorkspaceRelative(targetPath, workspacePath)
          : targetPath
        const additions = event.additions ?? prevStream?.additions ?? 0
        const deletions = event.deletions ?? prevStream?.deletions ?? 0
        streamingTools.set(event.callId, {
          toolName,
          targetPath: displayTarget,
          additions,
          deletions,
          hasBaseline: prevStream?.hasBaseline
        })

        let record = toolRows.get(event.callId)?.stage ?? resolveWorkingStageRecord()
        if (!record) {
          const view = createStageView(
            toolName === 'write_file' || toolName === 'edit_file' ? 'Пишу код' : streamingToolLabel(toolName),
            'working'
          )
          view.entry = consumePendingInto(view.stageItem, view.stamp, view.card)
          record = { view, queue: Promise.resolve(), state: 'working' }
          view.stageItem.dataset.autoStage = 'true'
          stages.set('__fallback__', record)
          previewStage = record
          lastStageId = '__fallback__'
        }

        const label = streamingToolLabel(toolName)
        let tracked = toolRows.get(event.callId)
        if (!tracked) {
          const row = record.view.addAction({ id: event.callId, toolName, status: 'running', label, target: displayTarget }, resolveToolIcon(toolName))
          row.setStreaming(true)
          tracked = { row, label, target: displayTarget, toolName, stage: record }
          toolRows.set(event.callId, tracked)
        } else {
          if (displayTarget && tracked.target !== displayTarget) {
            tracked.target = displayTarget
            void tracked.row.rewrite({ status: 'running', label: tracked.label, target: displayTarget }, resolveToolIcon(toolName))
          }
        }

        if (additions > 0 || deletions > 0) {
          tracked.row.setResultDetails({ diff: { additions, deletions }, animateDiff: false })
        }

        if ((toolName === 'write_file' || toolName === 'edit_file') && displayTarget && workspacePath && !/^(?:[a-zA-Z]:[\\/]|\/)/.test(displayTarget)) {
          upsertLiveFileStream(workspacePath, displayTarget, {
            requestId,
            toolName,
            ...(event.previewContent !== undefined ? { content: event.previewContent } : {}),
            additions,
            deletions,
            status: 'streaming'
          })
        }
        syncHeaderStatus()
        break
      }
      case 'tool_baseline': {
        const existing = streamingTools.get(event.callId)
        if (existing) {
          existing.hasBaseline = true
        }
        break
      }
      case 'tool_start': {
        // Earlier event payloads used name/label instead of toolName/displayLabel.
        const legacy = event as { name?: unknown; label?: unknown }
        const toolName = event.toolName || (typeof legacy.name === 'string' ? legacy.name : 'tool')
        if (!hasActiveTools()) resetStageWorkingStatus()
        const prevStream = streamingTools.get(event.callId)
        streamingTools.delete(event.callId)
        runningTools.set(event.callId, { name: toolName, startedAt: performance.now() })
        const roundKey = event.roundId || '__default__'
        foldRoundStream(roundKey, event.stageId)
        const label = event.displayLabel || (typeof legacy.label === 'string' ? legacy.label : toolName)
        const target = event.displayTarget
        const targetStageId = event.stageId || '__fallback__'
        let record = event.stageId ? stages.get(event.stageId) : resolveWorkingStageRecord()
        if (!record) {
          const fallbackTitle = target ? `${label} ${target}` : label
          const view = createStageView(fallbackTitle, 'working')
          if (!event.stageId) view.stageItem.dataset.autoStage = 'true'
          view.entry = consumePendingInto(view.stageItem, view.stamp, view.card)
          record = { view, queue: Promise.resolve(), state: 'working' }
          stages.set(targetStageId, record)
          lastStageId = targetStageId
        }
        flushPendingCommentaryTo(record, roundKey)

        const existingRow = toolRows.get(event.callId)
        if (existingRow) {
          existingRow.row.setStreaming(false)
          if (existingRow.stage !== record) {
            existingRow.stage.view.removeAction(existingRow.row)
            record.view.appendAction(existingRow.row, resolveToolIcon(toolName))
            existingRow.stage = record
          }
          if (existingRow.label !== label || existingRow.target !== target) {
            void existingRow.row.rewrite({ label, target, toolName, status: 'running' }, resolveToolIcon(toolName))
          }
          existingRow.label = label
          existingRow.target = target
          existingRow.toolName = toolName
        } else {
          const row = record.view.addAction({ id: event.callId, toolName, status: 'running', label, target }, resolveToolIcon(toolName))
          toolRows.set(event.callId, { row, label, target, toolName, stage: record })
        }

        const editTarget = target || prevStream?.targetPath
        if ((event.toolName === 'write_file' || event.toolName === 'edit_file') && editTarget && workspacePath && !/^(?:[a-zA-Z]:[\\/]|\/)/.test(editTarget)) {
          upsertLiveFileStream(workspacePath, editTarget, {
            requestId,
            toolName: event.toolName,
            status: 'applying'
          })
        }
        syncHeaderStatus()
        break
      }
      case 'tool_progress': {
        const tool = runningTools.get(event.callId)
        const tracked = toolRows.get(event.callId)
        if (tool && typeof event.elapsedSeconds === 'number' && event.elapsedSeconds >= 2) {
          tracked?.row.setProgressBadge(event.elapsedSeconds)
          if (tool.startedAt >= phaseStartedAt && pendingApprovals.size === 0 && pendingQuestions.size === 0) {
            const at = performance.now()
            const elapsed = tool.startedAt - phaseStartedAt + event.elapsedSeconds * 1000
            if (elapsed > at - phaseStartedAt && (!progressClock || elapsed > progressClock.elapsed + at - progressClock.at)) {
              progressClock = { at, elapsed }
            }
            updateSlowStatus()
          }
        }
        break
      }
      case 'assistant_commentary': {
        const roundKey = event.roundId || '__default__'
        if (event.itemId) {
          if (receivedEvents.has(event.itemId)) break
          receivedEvents.add(event.itemId)
          const record = resolveWorkingStageRecord()
          if (record) record.view.addCommentary(event.content)
          else {
            const view = createStageView('Ход работы', 'working')
            view.stageItem.dataset.autoStage = 'true'
            view.entry = consumePendingInto(view.stageItem, view.stamp, view.card)
            view.addCommentary(event.content)
            stages.set('__fallback__', { view, queue: Promise.resolve(), state: 'working' })
            lastStageId = '__fallback__'
          }
          break
        }
        if (commentaryStreams.has(roundKey)) {
          commitCommentaryStream(roundKey)
        } else if (streams.has(roundKey)) {
          foldRoundStream(roundKey)
        } else if (!commentaryFoldedRounds.has(roundKey)) {
          attachCommentary(roundKey, event.content)
        }
        break
      }
      case 'tool_result': {
        streamingTools.delete(event.callId)
        runningTools.delete(event.callId)
        if (!hasActiveTools()) {
          resetStageWorkingStatus()
          livePhaseHint = 'Думает…'
        }
        const tracked = toolRows.get(event.callId)
        if (!tracked) {
          syncHeaderStatus()
          break
        }
        tracked.row.setStreaming(false)
        tracked.row.setProgressBadge(undefined)
        if (tracked.target && (tracked.toolName === 'write_file' || tracked.toolName === 'edit_file') && !/^(?:[a-zA-Z]:[\\/]|\/)/.test(tracked.target)) {
          finishLiveFileStream(workspacePath, tracked.target, event.error ? 'error' : 'done', requestId)
        }
        const info = event.data as {
          plan?: unknown; planUpdated?: boolean; planRevision?: number; planTotals?: unknown; commandId?: string; terminalSessionId?: string; status?: string; exitCode?: number; checkStatus?: string
        } | undefined
        if (tracked.toolName === 'update_plan' && (info?.planUpdated ?? !event.error) &&
            showCurrentPlan(tracked.stage.view.stageItem, info?.plan, info?.planRevision, info?.planTotals)) {
          const { view } = tracked.stage
          view.removeAction(tracked.row)
          toolRows.delete(event.callId)
          if (view.stageItem.dataset.autoStage) {
            if (!view.actions.childElementCount && !view.card.querySelector('.agent-plan')) {
              view.entry?.remove()
              stages.delete('__fallback__')
              lastStageId = [...stages.keys()].at(-1)
            } else if (view.card.querySelector('.agent-plan') && view.stageItem.dataset.stageTitle !== 'Ход работы') {
              enqueueStageRewrite('__fallback__', 'Ход работы', 'working')
            }
          }
          syncHeaderStatus()
          break
        }
        const commandId = info?.commandId
        const checkId = tracked.toolName === 'verify' ? event.callId
          : tracked.toolName === 'terminal' && commandId ? pendingVerification.get(commandId) : undefined
        if (checkId && info) {
          const running = ['starting', 'running'].includes(info.status ?? info.checkStatus ?? '')
          if (commandId && running) pendingVerification.set(commandId, checkId)
          if (commandId && !running) pendingVerification.delete(commandId)
          const failed = Boolean(event.error || info.checkStatus === 'failed' || info.status === 'stopped' ||
            (typeof info.exitCode === 'number' && info.exitCode !== 0))
          const label = failed ? 'Ошибка: проверка не прошла' : running ? 'Проверка выполняется'
            : info.checkStatus === 'verified' || info.exitCode === 0 ? 'Проверка пройдена' : 'Нет подтверждения'
          updateCheck(checkId, label, failed, info.terminalSessionId)
        }
        if (info && checkId === event.callId) {
          syncHeaderStatus()
          break
        }
        if (event.error) {
          void tracked.row.rewrite({ status: 'error', label: `Ошибка: ${tracked.label}`, target: tracked.target }, 'icon-close')
          syncHeaderStatus()
          break
        }
        tracked.row.setResultDetails({ status: 'completed' })
        const payload = event.data as {
          isImage?: boolean
          filePath?: string
          imagePaths?: string[]
          toolIcon?: unknown
          diff?: TimelineActionDetails['diff']
          diagnosticsCount?: unknown
          terminalSessionId?: unknown
        } | undefined
        if (payload) {
          const iconClass = typeof payload.toolIcon === 'string' && payload.toolIcon.trim()
            ? `icon-${payload.toolIcon.trim()}`
            : undefined
          const diagnosticsCount = typeof payload.diagnosticsCount === 'number' ? payload.diagnosticsCount : undefined
          const terminalSessionId = typeof payload.terminalSessionId === 'string' && payload.terminalSessionId.trim()
            ? payload.terminalSessionId.trim()
            : undefined
          const imagePaths = tracked.toolName === 'read_file'
            ? payload.isImage && payload.filePath ? [payload.filePath] : payload.imagePaths
            : undefined
          tracked.row.setResultDetails({
            ...actionResult(tracked.toolName, payload),
            imagePaths,
            folderPath: workspacePath,
            diff: payload.diff,
            diagnosticsCount,
            iconClass,
            terminalSessionId
          })
          if (iconClass) {
            if (tracked.stage.state === 'working') {
              tracked.stage.view.message.setIcon(iconClass)
            }
          }
        }
        syncHeaderStatus()
        break
      }
      case 'approval_cancelled': {
        const card = pendingApprovals.get(event.approvalId)
        if (!card) break
        pendingApprovals.delete(event.approvalId)
        card.resolve('cancelled')
        timing.waiting(pendingApprovals.size + pendingQuestions.size > 0)
        resetStageWorkingStatus()
        syncHeaderStatus()
        break
      }
      case 'approval_request': {
        const id = event.approvalId
        if (!id || handledInteractions.has('a:' + id)) break
        handledInteractions.add('a:' + id)
        resetStageWorkingStatus()
        const card = createApprovalCard(event, async (approved, folder, remember): Promise<ReplyResult> => {
          if (settled || pendingApprovals.get(id) !== card) return { state: 'expired' }
          const result = await deliverReply(() => agent.approve(requestId, id, approved, folder, remember))
          if (settled || pendingApprovals.get(id) !== card) return { state: 'expired' }
          if (result.state === 'failed') return result
          pendingApprovals.delete(id)
          if (folder && approved && result.state !== 'expired') {
            // The folder grant is an explicit, separate preference selected in the modal.
            addTrustedFolder(folder)
            if (!loadSettings().trustedFolders.includes(folder)) {
              return { ...result, message: 'Решение отправлено. Доверие к папке не сохранено.' }
            }
          }
          return result
        }, changedInteraction)
        pendingApprovals.set(id, card)
        consumePendingInto(card.element)
        changedInteraction()
        break
      }
      case 'question_request': {
        const id = event.questionId
        if (!id || handledInteractions.has('q:' + id)) break
        handledInteractions.add('q:' + id)
        resetStageWorkingStatus()
        const card = createQuestionCard(id, event, async answer => {
          if (settled || pendingQuestions.get(id) !== card) return { state: 'expired' }
          const result = await deliverReply(() => agent.answer(requestId, id, answer))
          if (settled || pendingQuestions.get(id) !== card) return { state: 'expired' }
          if (result.state !== 'failed') pendingQuestions.delete(id)
          return result
        }, changedInteraction)
        pendingQuestions.set(id, card)
        consumePendingInto(card.element)
        changedInteraction()
        break
      }
      case 'reasoning': {
        if (event.content && streamingTools.size === 0 && runningTools.size === 0) {
          livePhaseHint = 'Думает…'
          syncHeaderStatus()
        }
        break
      }
      case 'steer_applied': {
        finishStreams(new Date())
        endActivityGroup()
        resolvePendingApprovals('cancelled')
        clearInterruptedStreamingTools()
        resetStageWorkingStatus()
        livePhaseHint = 'Думает…'
        syncHeaderStatus()
        break
      }
      case 'token': {
        if (!event.content) break
        if (!measuredPaint && event.content.trim()) {
          measuredPaint = true
          if (!document.hidden) requestAnimationFrame(() => requestAnimationFrame(() => {
            if (!document.hidden && turn.isConnected) {
              const { ms, approvalMs } = timing.sample()
              window.api?.telemetry?.paint?.(ms, !history.length, approvalMs)
            }
          }))
        }
        if (!hasActiveTools()) {
          resetStageWorkingStatus()
          livePhaseHint = 'Печатает…'
          syncHeaderStatus()
        }
        const roundKey = event.roundId || '__default__'
        const existingCommentary = commentaryStreams.get(roundKey)
        if (existingCommentary) {
          existingCommentary.stream.appendToken(event.content)
          break
        }
        const workingStage = !prefix && !streams.has(roundKey) ? resolveWorkingStageRecord(false) : undefined
        if (workingStage) {
          for (const [key, existing] of streams) {
            if (key !== roundKey) existing.finish()
          }
          const cStream = workingStage.view.startCommentaryStream()
          commentaryStreams.set(roundKey, { stream: cStream, stageRecord: workingStage })
          cStream.appendToken(event.content)
          break
        }
        for (const [key, existing] of streams) {
          if (key !== roundKey) existing.finish()
        }
        let stream = streams.get(roundKey)
        if (!stream) {
          streamedAttachments = pendingReplyAttachments.splice(0)
          const resumeReply = prefix && !resumedRound ? stoppedReply : undefined
          if (resumeReply) clearPending()
          if (prefix && !resumedRound) resumedRound = roundKey
          stream = createReplyStream(turn, (resumedRound === roundKey ? prefix : '') + event.content, pending, {
            attachments: streamedAttachments, folderPath: workspacePath, resumeReply
          })
          pending = undefined
          streams.set(roundKey, stream)
          if (livePhaseHint !== 'Отвечает…') {
            livePhaseHint = 'Отвечает…'
            syncHeaderStatus()
          }
        } else {
          stream.appendToken(event.content)
        }
        break
      }
      case 'round_retry': {
        const retried = streams.get(event.roundId)
        retried?.retry(resumedRound === event.roundId ? prefix.length : 0)
        commentaryStreams.get(event.roundId)?.stream.retry()
        clearInterruptedStreamingTools(true)
        if (!retried && !pending && !resolveWorkingStageRecord()) pending = createWaitingCard()
        resetStageWorkingStatus()
        operationWait = event.waitingForFunds ? 'Ждём завершения другого запроса…' : 'Переподключение…'
        syncHeaderStatus()
        break
      }
      case 'round_end': {
        if (event.discardDraft) {
          streams.get(event.roundId)?.discard()
          streams.delete(event.roundId)
          commentaryStreams.get(event.roundId)?.stream.discard()
          commentaryStreams.delete(event.roundId)
          pendingReplyAttachments.unshift(...streamedAttachments)
          streamedAttachments = []
          clearInterruptedStreamingTools(true)
          break
        }
        const roundKey = event.roundId || '__default__'
        if (event.hasToolCalls) foldRoundStream(roundKey)
        prefix = ''
        resumedRound = undefined
        previewStage = undefined
        streamedAttachments = []
        if (event.hasToolCalls) break
        if (promoteCommentaryStreamToReply(roundKey, new Date())) break
        const stream = streams.get(roundKey)
        if (!stream) break
        if (stream.hasContent()) stream.finish(new Date())
        else {
          stream.removeIfEmpty()
          streams.delete(roundKey)
        }
        break
      }
      case 'history': {
        restartHistory = resolveHistorySnapshots([...baseHistory, ...event.messages])
        hasProgress = true
        onHistory?.([...restartHistory])
        break
      }
      case 'reminder_schedule': {
        if (event.runAt === undefined) reminders.delete(event.taskId)
        else reminders.set(event.taskId, event.runAt)
        break
      }
      case 'error': {
        resolvePendingApprovals('cancelled')
        closeWorkingStages()
        finishStreams(new Date())
        if (!event.fundingPaused) appendErrorNotice(event.message, event.topUp)
        else failed = true
        settle(true)
        offerRestart(event.pendingOperation, event.fundingPaused)
        break
      }
      case 'done': {
        resolvePendingApprovals('cancelled')
        for (const roundKey of [...commentaryStreams.keys()]) {
          promoteCommentaryStreamToReply(roundKey, new Date())
        }
        closeWorkingStages()
        finishStreams(new Date())
        settle()
        if (event.pendingSteers) offerRestart()
        break
      }
      default:
        break
    }
    if (reconnected) syncHeaderStatus()
  }

  const launch = (): void => {
    if (settled) return
    if (continueStopped && (!resumeRunId || !agent.resume)) {
      appendErrorNotice('Не удалось продолжить остановленный ответ.')
      settle(true)
      return
    }
    unsubscribe = agent.onEvent(handleEvent)
    const chatConfig = {
      ...toChatConfig(loadSettings()),
      ...(reservedNativeId(turnModel) && document.getElementById('composer-model')?.dataset.nativeTier === 'flex'
        ? { nativeTier: 'flex' } : {}),
      ...(planMode ? { planMode: true } : {}),
      ...(workspacePath ? { workspacePath } : {})
    }
    started = true
    if (resumeRunId && agent.resume) agent.resume(sessionId, chatConfig, requestId, 'zipply', undefined, resumeRunId)
    else agent.chat(baseHistory, chatConfig, requestId, 'zipply', sessionId, scheduledTaskId)
    for (const steer of queuedSteers.splice(0)) {
      if (!settled) agent.steer?.(requestId, sessionId, steer)
    }
  }
  if (prepareWorkspace) {
    void prepareWorkspace().then(path => {
      if (path) workspacePath = path
      launch()
    }, launch)
  } else {
    launch()
  }

  return {
    requestId,
    turn,
    get decision() { return currentDecision() },
    get decisionKey() { return decisionKey() },
    get answering() {
      return [...pendingApprovals.values(), ...pendingQuestions.values()].some(card => card.element.ariaBusy === 'true')
    },
    get failed() { return failed },
    get startUnsent() {
      if (started || resumeRunId || scheduledTaskId || turn.dataset.stoppedRequestId !== requestId) return undefined
      return () => {
        const next = startLiveTurn({
          list: turn.parentElement!, retryTurn: turn, sessionId, history: restartHistory,
          workspacePath, prepareWorkspace: workspacePath ? undefined : prepareWorkspace,
          planMode, onHistory, onContext, onSubagentChange, onRestart
        })
        if (next.requestId) turn.dataset.checkpointId = next.requestId
        return next
      }
    },
    addToWork: (nextText, workOptions) => {
      if (settled) return false
      finishStreams(new Date())
      clearInterruptedStreamingTools()
      appendChatEntry(turn, createUserMessageView(nextText, {
        attachments: workOptions?.attachments,
        segments: workOptions?.segments,
        folderPath: workOptions?.folderPath ?? workspacePath,
        previewUrls: workOptions?.previewUrls
      }))
      if (pending) turn.append(pending.entry)
      else pending = createWaitingCard()
      resolvePendingApprovals('cancelled')
      operationWait = undefined
      livePhaseHint = 'Учитываю поправку…'
      syncHeaderStatus()
      const steerPayload: AgentSteerPayload = workOptions?.contentParts?.length
        ? { text: nextText, contentParts: [...workOptions.contentParts] }
        : nextText
      restartHistory.push({ role: 'user', content: workOptions?.contentParts?.length ? [...workOptions.contentParts] : nextText })
      if (started) agent.steer?.(requestId, sessionId, steerPayload)
      else queuedSteers.push(steerPayload)
      return true
    },
    cancel: (source) => {
      if (settled) return
      if (started) agent.cancel(requestId, source)
      resolvePendingApprovals('cancelled')
      if (source === 'stop') {
        turn.dataset.stoppedRequestId = requestId
        const commentary = [...commentaryStreams.entries()].at(-1)
        const active = [...streams.values()].findLast(stream => stream.reply.querySelector('[aria-busy="true"]'))
        const content = commentary?.[1].stream.getText() ?? active?.getText()
        if (commentary) promoteCommentaryStreamToReply(commentary[0], new Date())
        if (content?.trim()) {
          const last = restartHistory.at(-1)
          if (content !== prefix && prefix && last?.role === 'assistant' && typeof last.content === 'string'
            && last.content.trim() === prefix.trim()) restartHistory.pop()
          if (last?.role !== 'assistant' || last.content !== content) restartHistory.push({ role: 'assistant', content })
        }
        onHistory?.([...restartHistory])
      }
      closeWorkingStages()
      finishStreams(new Date())
      settle(true)
    },
    finished
  }
}
