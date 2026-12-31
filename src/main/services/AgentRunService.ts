import { messageText, trainingRecorder } from './Training'
import { zipplyFundingFailure } from '../../shared/apiError'
import { RENDERER_INTERRUPTED, stopByUser, wasStoppedByUser } from '../agent/core/runTelemetry'
import { checkOperation, GatewayRecovery, hasSavedAnswer, ReconnectWindow } from './operationStatus'
import { validSummary } from '../agent/core/CompactionSummary'
import { TurnMessages } from '../agent/core/TurnMessages'
import * as fs from 'fs'
import * as path from 'path'
import { randomUUID } from 'crypto'
import { runAgent } from '../agent/index'
import type { AgentEvent, AgentHistoryMessage, AgentRunSummary, AgentSteerPayload } from '../../shared/agentEvents'
import { scheduledTaskMessage } from '../../shared/scheduledTasks'
import { processManager } from '../agent/services/ProcessManager'
import { terminalSessionManager } from '../agent/services/TerminalSessionManager'
import type { ProviderSettings } from './ProviderSettings'
import { resolveSessionWorkspaceDir } from './PlatformPaths'
import type { ChatConfig } from '../agent/services/chat/types'
import type { SandboxAccessMode } from '../../shared/sandbox'
import { isAgentProfileId } from '../../shared/agentProfiles'
import { repeatsPendingTurn } from '../agent/core/journalHistory'
import { newSteer, steerPayload, versionSteer, type JournalSteer } from '../agent/core/journalSteers'
import { identifyCalls, type JournalReconciliation, type RunJournalRecord, type RunJournalStore } from '../agent/core/RunJournal'
import type { WorkspaceChangesService } from './changes/WorkspaceChangesService'
import type { AgentEventSink, AgentInteractionBroker } from '../ipc/AgentInteractionBroker'
import type { ScheduledTaskStore } from './ScheduledTaskStore'
import { SubagentManager, TeamControlTool } from '../agent/services/SubagentManager'
import { updateAccessMode } from '../agent/core/RunAccess'
import { restoreWorkerChanges } from '../agent/core/TeamExecution'
import { harnessExperiments } from '../agent/core/HarnessExperiments'
import type { ToolBase } from '../agent/core/ToolBase'
import type { UserPromptStore } from './UserPromptStore'
import type { McpConfigStore } from './mcp/McpConfigStore'
import type { McpRuntimeService } from './mcp/McpRuntimeService'
import type { McpTrustStore } from './mcp/McpTrustStore'

export interface McpIntegrationServices {
  store: McpConfigStore
  runtime: McpRuntimeService
  trustStore: McpTrustStore
}

export interface AgentRunObserver {
  onRunStarted?: (params: { sessionId?: string; requestId: string; folderPath?: string }) => void
  onRunStage?: (params: { sessionId?: string; requestId: string; label: string }) => void
  onRunFinished?: (params: {
    sessionId?: string
    requestId: string
    status: 'completed' | 'error' | 'cancelled' | 'incomplete'
    summaryText?: string
    errorMessage?: string
  }) => void
}

export class AgentRunService {
  constructor(
    private readonly interactions: AgentInteractionBroker,
    private readonly provider?: ProviderSettings,
    private readonly journal?: RunJournalStore,
    private readonly changes?: WorkspaceChangesService,
    private readonly tasks?: ScheduledTaskStore,
    private readonly onReplyCompleted?: (sender: AgentEventSink, sessionId?: string) => void,
    private readonly userPrompt?: UserPromptStore,
    private readonly observer?: AgentRunObserver,
    private readonly mcpServices?: McpIntegrationServices
  ) {}

  private activeControllers: Map<string, AbortController> = new Map()
  private activeRunConfigs = new Map<string, { senderId: number; config: ChatConfig; scheduled: boolean }>()
  private activeSessionSteers = new Map<string, {
    sessionId: string
    requestId: string
    runId: string
    controller: AbortController
    queue: AgentSteerPayload[]
    sealed?: boolean
    persist: (entry: JournalSteer) => void
    steerListeners: Set<() => void>
  }>()
  private watchedSenders = new Set<number>()
  private readonly teams = new Map<string, SubagentManager>()

  private extractUserText(message: { content?: unknown } | undefined): string {
    if (!message) return ''
    if (typeof message.content === 'string') return message.content
    if (!Array.isArray(message.content)) return ''
    return message.content
      .map(part => {
        if (!part || typeof part !== 'object') return ''
        const text = (part as { text?: unknown }).text
        if (typeof text !== 'string' || text.startsWith('zipply-document:')) return ''
        return text
      })
      .filter(Boolean)
      .join(' ')
  }

  async execute(
    sender: AgentEventSink,
    params: {
      history?: any[]
      settings?: any
      requestId: string
      agentId?: string
      sessionId?: string
      scheduledTaskId?: string
      resume?: { record: RunJournalRecord; reconciliation: JournalReconciliation }
    },
    controller = new AbortController()
  ): Promise<void> {
    if (sender.isDestroyed()) return
    const { settings, requestId, agentId, sessionId, scheduledTaskId } = params
    let { resume } = params
    let { history } = params
    let scheduledInput: AgentHistoryMessage | undefined
    const selectedAgent = isAgentProfileId(agentId) ? agentId : 'zipply'
    const {
      subagentOwner: _ignoredSubagentOwner,
      subagentDependencyPaths: _ignoredSubagentDeps,
      processOwner: _ignoredProcessOwner,
      userPromptPath: _ignoredUserPromptPath,
      onUserPromptUpdated: _ignoredOnUserPromptUpdated,
      taskBudget: _ignoredTaskBudget,
      taskBudgetCents: _ignoredTaskBudgetCents,
      training: _ignoredTraining, trainingWorker: _ignoredWorker, onFundingPause: _ignoredPause,
      billing: _ignoredBilling,
      native: _ignoredNative,
      onNativeQueue: _ignoredNativeQueue,
      nativeTier,
      overageAccount: _legacyOverage,
      authMode: _ignoredAuthMode,
      baseUrl: _ignoredBaseUrl,
      apiKey: _ignoredApiKey,
      apiMode: _ignoredApiMode,
      model: _ignoredModel,
      fastModel: _ignoredFastModel,
      voiceModel: _ignoredVoiceModel,
      fallbackModel: _ignoredFallbackModel,
      cacheAccount: _ignoredCacheAccount,
      reasoningEffort: _ignoredReasoningEffort,
      reasoningAdapter: _ignoredReasoningAdapter,
      disableStreamUsage: _ignoredDisableStreamUsage,
      redactTerminalSecrets: _ignoredRedactTerminalSecrets,
      requestTransport: _ignoredTransport,
      restoredTurn: _ignoredTurn,
      restoredBatch: _ignoredBatch,
      turnRecovery: _ignoredRecovery,
      currentAccount: _ignoredAccountGuard,
      cancelTurn: _ignoredCancel,
      tavilyKey: _ignoredTavilyKey,
      mcpServersSummary: _ignoredMcpServersSummary,
      ...safeRendererSettings
    } = (settings && typeof settings === 'object' ? settings : {}) as Record<string, unknown>
    const explicitWorkspace = resume?.record.workspacePath?.trim()
      || (typeof safeRendererSettings.workspacePath === 'string' ? safeRendererSettings.workspacePath.trim() : '')
    const workspacePath = path.resolve(explicitWorkspace || resolveSessionWorkspaceDir(sessionId))
    const scheduled = scheduledTaskId !== undefined
    if (scheduled) {
      if (!this.tasks || !sessionId || typeof scheduledTaskId !== 'string' || this.hasActiveRun(sessionId)) {
        throw new Error('Этот чат пока не может запустить отложенную задачу.')
      }
      const task = this.tasks.claim(sessionId, scheduledTaskId, workspacePath)
      if (!task) throw new Error('Отложенная задача уже запущена, отменена или её срок ещё не наступил.')
      if (task.kind === 'reminder') {
        const content = task.prompt ? `Напоминание. ${task.prompt}` : 'Напоминание. Время вышло.'
        sender.send('agent:event', { type: 'token', content, requestId })
        sender.send('agent:event', { type: 'history', messages: [{ role: 'assistant', content }], requestId })
        sender.send('agent:event', { type: 'done', requestId })
        return
      }
      scheduledInput = { role: 'user', content: scheduledTaskMessage(task) }
      history = [...(history || []), scheduledInput]
    }
    let providerConfig: ChatConfig | undefined
    try { providerConfig = this.provider?.getChatConfig() }
    catch (error) {
      if (!sender.isDestroyed()) sender.send('agent:event', {
        type: 'error',
        message: error instanceof Error ? error.message : 'Некорректные настройки роутера.',
        requestId
      })
      return
    }
    const runTrustedFolders = Array.isArray(safeRendererSettings.trustedFolders)
      ? safeRendererSettings.trustedFolders
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .map((item) => path.resolve(item.trim()))
      : []
    const runSettings: ChatConfig = { ...safeRendererSettings, ...providerConfig, trustedFolders: runTrustedFolders,
      harnessExperiments: harnessExperiments() }
    if (runSettings.native && nativeTier === 'flex' && runSettings.native.allowFlex) {
      runSettings.native = { ...runSettings.native, tier: 'flex' }
    }
    if (resume?.record.taskState.planMode) runSettings.planMode = true
    if (scheduled) {
      if (runSettings.accessMode !== 'read-only') runSettings.accessMode = 'confirm'
      runSettings.sandbox = undefined
    }

    if (!this.watchedSenders.has(sender.id)) {
      const senderId = sender.id
      this.watchedSenders.add(senderId)
      sender.once('destroyed', () => {
        this.watchedSenders.delete(senderId)
        void processManager.stopSender(senderId)
      })
    }

    const requestKey = `${sender.id}:${requestId}`
    const sessionKey = typeof sessionId === 'string' && sessionId ? `${sender.id}:${sessionId}` : undefined
    const previous = this.activeControllers.get(requestKey)
    const previousSession = sessionKey ? this.activeSessionSteers.get(sessionKey) : undefined
    // The disk journal is shared by all windows and the Telegram bridge. Only
    // the sender that owns a run can supersede it with another one.
    if (sessionId && this.journal && !previousSession && this.hasActiveRun(sessionId)) {
      sender.send('agent:event', { type: 'error', requestId, message: 'Запуск этого чата ещё выполняется.' })
      return
    }
    const runId = `run_${randomUUID()}`
    if (providerConfig?.authMode === 'zipply' && !providerConfig.native) {
      const account = providerConfig.cacheAccount
      runSettings.billing = {
        id: runId,
        source: account ? `overage:${account}` : 'balance'
      }
    }
    this.activeControllers.set(requestKey, controller)
    this.activeRunConfigs.set(requestKey, { senderId: sender.id, config: runSettings, scheduled })
    const steerQueue: AgentSteerPayload[] = []
    const steerListeners = new Set<() => void>()
    const startupSteers: JournalSteer[] = []
    let journalReady = false
    const persist = (entry: JournalSteer): void => {
      if (!sessionId || !this.journal) return
      if (!journalReady) { startupSteers.push(entry); return }
      // appendSteer and checkpoint share the same per-session queue. The
      // matching checkpoint must commit before steer_applied is emitted.
      const store = this.journal
      void journalStep(() => store.appendSteer(sessionId, entry, runId)).catch(() => {
        send({ type: 'assistant_commentary', content: 'Не удалось сохранить уточнение. Проверьте его перед продолжением.' })
      })
    }
    if (sessionKey && sessionId) {
      this.activeSessionSteers.set(sessionKey, { sessionId, requestId, runId, controller, queue: steerQueue, persist, steerListeners })
    }
    try { previous?.abort() } catch {}
    try { previousSession?.controller.abort() } catch {}
    const isCurrent = (): boolean => this.activeControllers.get(requestKey) === controller &&
      (!sessionKey || this.activeSessionSteers.get(sessionKey)?.runId === runId)
    const onSenderDestroyed = (): void => controller.abort(RENDERER_INTERRUPTED)
    sender.once('destroyed', onSenderDestroyed)

    if (!resume?.record.operationOwner) {
      try { fs.mkdirSync(workspacePath, { recursive: true }) } catch {}
    }
    const journal = typeof sessionId === 'string' && sessionId ? this.journal : undefined
    const checkpointId = resume?.record.checkpointId || resume?.record.requestId || requestId
    let lastSummary: AgentRunSummary | undefined
    let finalReply = ''
    let fundingPaused = false
    let hadError = false
    let lastErrorMessage = ''
    let terminalEvent: AgentEvent | undefined
    let terminalSent = false
    let replyCompleted = false
    try { this.observer?.onRunStarted?.({ sessionId, requestId, folderPath: workspacePath }) }
    catch { /* Tray updates cannot interrupt a registered run. */ }
    const send = (agentEvent: AgentEvent): void => {
      try {
        if (isCurrent() && !sender.isDestroyed()) {
          const topUp = agentEvent.type === 'error' && providerConfig?.authMode === 'zipply' && !providerConfig.native
            ? zipplyFundingFailure(agentEvent.message) : undefined
          sender.send('agent:event', { ...agentEvent, requestId, ...(fundingPaused && agentEvent.type === 'error' ? { fundingPaused: true } : {}), ...(topUp ? { topUp } : {}) })
          if (agentEvent.type === 'done') replyCompleted = true
        }
      } catch {}
    }

    const operationPending = (summary = false): void => send({ type: 'operation_wait', summary })
    // Keep retries in submission order, including fire-and-forget steers.
    // Otherwise an appliedSteerIds checkpoint can overtake its failed append.
    let journalTail = Promise.resolve()
    let journalRecovery: ReconnectWindow | undefined
    const journalStep = <T>(action: () => Promise<T>, reconnect = true): Promise<T> => {
      if (scheduled || runSettings.maxAttempts !== undefined) return action()
      const next = journalTail.then(async () => {
        // Quota notices and cleanup after terminal errors only need the
        // store's short I/O retries. Never start a second hour of waiting.
        if (!reconnect) return action()
        // A queue of failed writes gets one recovery window, including cleanup.
        journalRecovery ??= new ReconnectWindow(operationPending, runSettings.currentAccount)
        const saved = await journalRecovery.journal(action, controller.signal)
        journalRecovery = undefined
        return saved
      })
      journalTail = next.then(() => {}, () => {})
      return next
    }
    let warnedAboutBackup = false
    const warnBackup = (): void => {
      if (warnedAboutBackup) return
      warnedAboutBackup = true
      send({ type: 'assistant_commentary', content: 'Не удалось сохранить часть исходных файлов. Откат может быть неполным.' })
    }
    if (sessionId && this.changes) {
      void this.changes.ensureSessionBaseline(sessionId, workspacePath).catch(warnBackup)
      if (!resume) await this.changes.createCheckpoint(sessionId, workspacePath, checkpointId).catch(warnBackup)
    }
    const interactionCtx = {
      sender,
      requestId,
      sessionId,
      signal: controller.signal,
      isCurrent,
      onTrustFolder: (folder: string) => {
        const resolved = path.resolve(folder)
        const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
        if (!runTrustedFolders.some((f) => (process.platform === 'win32' ? path.resolve(f).toLowerCase() : path.resolve(f)) === key)) {
          runTrustedFolders.push(resolved)
        }
      }
    }

    let lastSubagentJournalKey = ''
    const team = new SubagentManager(send, controller.signal, {
      rootRunId: runId,
      onSnapshotsChange: journal && sessionId
        ? snapshots => {
            const key = snapshots.map(item => `${item.id}:${item.status}:${item.result?.length ?? 0}`).join('|')
            if (key === lastSubagentJournalKey) return
            lastSubagentJournalKey = key
            void journal.updateSubagents(
              sessionId,
              snapshots.map(item => ({
                id: item.id,
                parentId: item.parentId || 'parent',
                name: item.name,
                role: item.role,
                task: item.task,
                status: item.status,
                ...(item.result ? { result: item.result } : {}),
                updatedAt: item.updatedAt ?? Date.now()
              })),
              runId
            ).catch(() => {})
          }
        : undefined
    })
    this.teams.set(requestKey, team)

    try {
      if (controller.signal.aborted && !wasStoppedByUser(controller.signal)) return
      // Even an immediate Stop needs a resumable request before any async setup.
      let restoredTurn: ChatConfig['restoredTurn']
      let activeKey: string | null = null
      let deliveredKey: string | null = null
      // Only acknowledge after the history/tool checkpoint reached disk.
      const acknowledge = (key?: string | null) => {
        if (!key || !runSettings.requestTransport || !runSettings.baseUrl || !runSettings.currentAccount?.()) return
        void runSettings.requestTransport(runSettings.baseUrl.replace(/\/+$/, '') + '/operation/ack', {
          method:'POST', headers:{'Idempotency-Key':key}, signal:AbortSignal.timeout(6000)
        }).catch(()=>{}) // TTL handles a lost acknowledgement.
      }
      controller.signal.addEventListener('abort', () => {
        if (activeKey && wasStoppedByUser(controller.signal) && runSettings.cacheAccount) {
          try { runSettings.cancelTurn?.(runSettings.cacheAccount, activeKey) }
          catch { send({type:'assistant_commentary',content:'Не удалось сохранить отмену для сервера.'}) }
        }
      }, {once:true})
      let record: RunJournalRecord | undefined
      if (runSettings.native && (!journal || !sessionId || sender.id < 0)) {
        throw new Error('Откройте сохранённый чат в приложении Zipply.')
      }
      if (journal && sessionId) {
        const previousRun = await journalStep(() => journal.load(sessionId))
        let approvedTransferFrom: string | undefined
        if (previousRun?.nativeHistory && !runSettings.native) {
          if (scheduled || sender.id < 0) throw new Error('Перенос истории требует подтверждения в приложении.')
          const funding = runSettings.authMode === 'zipply'
            ? 'Будет использован лимит внешних моделей или денежный баланс Zipply.'
            : 'Используется ваш API-ключ и баланс внешнего провайдера.'
          const approved = await this.interactions.createConfirmAction(interactionCtx)({
            kind: 'network', approvalPolicy: 'always',
            command: 'Передать историю из Native внешней модели ' + runSettings.model + '?',
            target: runSettings.model,
            details: funding + ' Разрешение только на этот запуск и его шаги.'
          })
          if (!approved || !isCurrent() || runSettings.currentAccount?.() === false) {
            throw new Error('История сохранена. Запрос внешней модели не отправлен.')
          }
          approvedTransferFrom = previousRun.runId
        }
        const latestUser = (history || []).findLast(message => message?.role === 'user')
        const goal = this.extractUserText(latestUser) || settings?.taskState?.goal || ''
        const continueRequest = /^(?:продолжай|продолжи|продолжить|дальше|continue|resume)[.!\s]*$/iu.test(goal.trim())
        const managedTurn = runSettings.authMode === 'zipply' && !runSettings.native && !scheduled && !!history?.length
        if (!resume && (continueRequest || managedTurn)) {
          const prior = previousRun
          const previousUser = (items: AgentHistoryMessage[]) => this.extractUserText(items.findLast(m => m.role === 'user' && !m.name))
          const last = previousUser((history ?? []).slice(0, -1))
          // A resubmitted identical history can arrive through chat(), e.g.
          // after a renderer restart. Check the original operation first.
          // Older clients sometimes cleared the operation key on a partial reply.
          const interruptedReply = prior && (prior.pendingOperation ||
            (managedTurn && prior.status !== 'completed' && prior.partialText))
          const sameRequest = managedTurn && interruptedReply && history && repeatsPendingTurn(prior.history, history)
          const unfinished = prior && (interruptedReply || prior.pendingSteers.length ||
            prior.status === 'running' || prior.status === 'interrupted')
          if (prior && prior.agentId === selectedAgent && prior.workspacePath === workspacePath &&
            (unfinished || prior.taskState.plan?.some(s => s.status !== 'completed')) &&
            (sameRequest || (continueRequest && last && previousUser(prior.history) === last)) &&
            !!prior.taskState.planMode === !!runSettings.planMode) {
            if (unfinished) history = prior.history
            runSettings.taskState = prior.taskState
            resume = { record: prior, reconciliation: await journalStep(() => journal.reconcileDiskState(prior)) }
          }
        }
        const resumeInterrupted = !params.resume && !!resume && (resume.record.pendingOperation ||
          (runSettings.authMode === 'zipply' && resume.record.partialText) || resume.record.pendingSteers.length ||
          resume.record.status === 'running' || resume.record.status === 'interrupted')
        if (resume?.record.fundingPause && resume.record.fundingPause.owner !== runSettings.cacheAccount)
          throw new Error('Для продолжения войдите в исходный аккаунт.')
        const owner = resume?.record.operationOwner
        if (owner && !params.resume) throw new Error('В чате есть прерванный запрос. Нажмите «Продолжить», чтобы проверить его.')
        if (owner && (!fs.existsSync(workspacePath) ||
            (typeof safeRendererSettings.workspacePath === 'string' && safeRendererSettings.workspacePath.trim() &&
              path.resolve(safeRendererSettings.workspacePath.trim()) !== workspacePath) || owner !== runSettings.cacheAccount || runSettings.authMode !== 'zipply' ||
            resume?.record.workspacePath !== workspacePath || resume.record.operationAccess !== runSettings.accessMode))
          throw new Error('Для продолжения восстановите исходный аккаунт, папку и режим доступа.')
        if (!isCurrent()) return
        const initial = {
          runId,
          sessionId,
          requestId,
          agentId: selectedAgent,
          workspacePath,
          taskState: {
            ...(runSettings.taskState ?? { goal, constraints: [], acceptanceCriteria: [], confirmedFacts: [], nextStep: '' }),
            ...(runSettings.planMode ? { planMode: true } : {})
          },
          history: history || [],
          resumeRunId: resumeInterrupted ? resume?.record.runId : params.resume?.record.runId,
          continuePlanRunId: !params.resume && !resumeInterrupted ? resume?.record.runId : undefined,
          native: !!runSettings.native, approvedTransferFrom,
          trainingOwner: providerConfig?.authMode === 'zipply' && !runSettings.native && !previousRun?.nativeHistory
            ? providerConfig.cacheAccount : undefined,
          recoverCompaction: managedTurn,
          recall: runSettings.harnessExperiments?.recall,
          recoveredWrites: resume?.reconciliation.recoveredWrites
        }
        record = await journalStep(() => {
          if (!isCurrent()) throw Object.assign(new Error('Запуск заменён.'), { permanent: true })
          return journal.startRun(initial)
        })
        if (record.trainingChat && providerConfig && !record.nativeHistory) {
          runSettings.training = trainingRecorder(providerConfig, record.trainingChat, runId)
          if (latestUser && !resume && !latestUser.name) runSettings.training?.({kind:'user',text:messageText(latestUser)})
        }
        journalReady = true
        for (const entry of startupSteers.splice(0)) persist(entry)
        if (record.pendingSummary || record.compactionSummaries) history = record.history
      }
      if (controller.signal.aborted) return
      if (this.userPrompt) {
        const promptState = await this.userPrompt.readForAgent().catch(() => undefined)
        runSettings.userPromptPath = promptState?.filePath || this.userPrompt.getFilePath()
        runSettings.systemPrompt = promptState?.content ?? ''
        runSettings.onUserPromptUpdated = () => {
          void this.userPrompt?.notifyChanged().catch(() => {})
        }
      }
      if (controller.signal.aborted) return
      const teamMode = runSettings.harnessExperiments?.team
      const tools: ToolBase[] = teamMode === 'solo' ? [] : [new TeamControlTool(team, false, false, teamMode)]
      if (runSettings.harnessExperiments?.recall && sessionId) {
        const { RecallReadTool } = await import('../agent/tools/RecallReadTool')
        tools.push(new RecallReadTool(sessionId, workspacePath, record?.taskState.readIndex))
      }
      if (this.changes && sessionId) {
        const { WorkspaceDiffTool } = await import('../agent/tools/WorkspaceDiffTool')
        tools.push(new WorkspaceDiffTool(this.changes, sessionId, workspacePath))
      }
      if (runSettings.harnessExperiments?.batch === 'code' ||
          (!runSettings.harnessExperiments?.batch && runSettings.enableCodeMode === true)) {
        const { CodeModeTool } = await import('../agent/tools/CodeModeTool')
        tools.push(new CodeModeTool())
      }
      let mcpServersSummary: string | undefined
      if (this.mcpServices) {
        const enabledMcpServers = this.mcpServices.store.listPublic().servers.filter((s) => s.enabled)
        if (enabledMcpServers.length > 0) {
          const [{ formatMcpServersPromptSummary }, { McpToolSearchTool }] = await Promise.all([
            import('../agent/core/PromptProviders'),
            import('../agent/mcp/McpToolSearchTool')
          ])
          mcpServersSummary = formatMcpServersPromptSummary(enabledMcpServers)
          tools.push(
            new McpToolSearchTool({
              runtime: this.mcpServices.runtime,
              getTrustPolicy: (serverId) => this.mcpServices?.store.getResolved(serverId)?.trustPolicy ?? 'ask',
              trustStore: this.mcpServices.trustStore
            })
          )
        }
      }
      if (this.tasks && sessionId && !scheduled) {
        const { ScheduleTaskTool } = await import('../agent/tools/ScheduleTaskTool')
        tools.push(new ScheduleTaskTool(this.tasks, sessionId, workspacePath, (taskId, runAt) => {
          send({ type: 'reminder_schedule', taskId, runAt })
        }))
      }
      if (controller.signal.aborted) return
      if (journal && sessionId && record) {
        // Starting a resume preserves the key, even if checking its status fails.
        // This keeps the retry button tied to the current request without losing the previous charge.
        if (!runSettings.native && (record.pendingOperation || (runSettings.authMode === 'zipply' && record.partialText))) {
          if (runSettings.authMode !== 'zipply' || !runSettings.requestTransport || !runSettings.baseUrl) {
            throw new Error('Войдите в Zipply, чтобы продолжить.')
          }
          activeKey = record.operationOwner ? record.pendingOperation ?? null : null
          const reconnect = scheduled ? undefined : new ReconnectWindow(
            () => send({ type: 'operation_wait', summary: !!record.pendingSummary }), runSettings.currentAccount
          )
          const previous = record.pendingOperation ? await checkOperation(runSettings.requestTransport, runSettings.baseUrl,
            record.pendingOperation, controller.signal, undefined, {
              turns: !!record.operationOwner && !record.pendingSummary,
              recovery: new GatewayRecovery(reconnect)
            }) : undefined
          controller.signal.throwIfAborted()
          if (runSettings.currentAccount?.() === false) throw new Error('Аккаунт изменился. Восстановление остановлено.')
          if (hasSavedAnswer(previous) && !record.pendingSummary) {
            const partial = record.partialText ?? ''
            // The provider saves raw text. The journal tracks what the user
            // actually saw, which may exclude previously delivered paragraphs.
            const reports = new TurnMessages()
            reports.restore(record.taskState?.stageSnapshot?.reports)
            const safe = reports.safeReply(previous.answer)
            const visible = partial && safe.startsWith(partial) ? safe : reports.visibleReply(safe)
            const streamed = visible.startsWith(partial) ? partial : partial.slice(record.operationOffset ?? 0)
            if (!visible.startsWith(streamed)) {
              throw new Error('Сохранённый ответ отличается от показанного текста. Новый запрос не отправлен.')
            }
            const suffix = visible.slice(streamed.length)
            const answer: AgentHistoryMessage = { role: 'assistant', content: partial + suffix || safe }
            const recovered = [...record.history, answer]
            await journalStep(() => journal.updateProgress(sessionId, {
              history: recovered, pendingOperation: null, partialText: null
            }, runId))
            runSettings.training?.({kind:'assistant',text:String(answer.content),status:'recovered',operation:previous.id})
            acknowledge(record.pendingOperation)
            if (suffix) send({ type: 'token', content: suffix })
            send({ type: 'history', messages: [
              { role: 'assistant', name: 'zipply_context_snapshot', content: JSON.stringify(record.history) }, answer
            ] })
            if (record.pendingSteers.length || steerQueue.length) {
              // Deliver the already paid answer first. The follow-up remains
              // resumable without silently starting another paid generation.
              send({ type: 'assistant_commentary', content: 'Ответ восстановлен. В очереди осталось уточнение. Нажмите «Продолжить», чтобы применить его.' })
            }
            terminalEvent = { type: 'done' }
            return
          }
          if (previous?.turn && record.operationOwner && !record.pendingSummary) {
            const batch = record.pendingBatch
            const calls = previous.turn.toolCalls
            const identities = identifyCalls(calls)
            if (batch && (batch.calls.length !== calls.length || batch.calls.some((c,i) =>
                c.id !== calls[i].id || c.name !== calls[i].name || c.digest !== identities[i].digest)))
              throw new Error('Состав команд изменился. Выполнение остановлено.')
            // Only a proven whole-file write can be reconciled after a crash.
            // Other unknown side effects must never be attempted a second time.
            for (const id of batch?.started ?? []) {
              if (!batch || batch.completed.includes(id)) continue
              const call = calls.find(c => c.id === id)
              const journalId = batch.mutations?.find(m => m.id === id)?.journalId
              const tool = record.tools.find(t => t.callId === journalId)
              if (call?.name !== 'write_file' || !tool?.reconciled || !tool.result) continue
              const pair: AgentHistoryMessage[] = [
                { role:'assistant', content:'', tool_calls:[{id, type:'function', function:{name:call.name,arguments:call.argumentsJson}}] },
                { role:'tool', name:call.name, tool_call_id:id, content:tool.result }
              ]
              record.history.push(...pair)
              history = record.history
              batch.completed.push(id)
              await journalStep(() => journal.updateProgress(sessionId,{history,pendingBatch:batch},runId))
            }
            if (batch?.started.some(id => !batch.completed.includes(id)))
              throw new Error('Неизвестен результат прерванной команды. Проверьте изменения перед повтором.')
            const partial = record.partialText?.slice(record.operationOffset ?? 0)
            if (partial && !previous.turn.text.startsWith(partial)) throw new Error('Сохранённый ответ отличается от показанного текста.')
            const remaining = calls.filter(c => !batch?.completed.includes(c.id))
            if (remaining.length) restoredTurn = {status:'completed',content:batch?.completed.length ? '' : previous.turn.text,
              reasoningContent:'',toolCalls:remaining,finishReason:'tool_calls'}
          } else if (record.pendingBatch) {
            throw new Error('Не удалось проверить выполненные команды. Проверьте изменения перед повтором.')
          } else if (record.pendingSummary && hasSavedAnswer(previous) && validSummary(previous.answer)) {
            record.compactionSummaries = {
              ...record.compactionSummaries, [record.pendingSummary]: previous.answer.trim()
            }
          } else if (previous?.next_action === 'wait' || previous?.next_action === 'review') {
            throw new Error('Не удалось проверить запрос. Попробуйте позже.')
          } else if (previous?.status === 'released') {
            // A user-initiated retry already came from Continue or resubmitting
            // the interrupted turn. Never infer a final release from a missing receipt.
            if (scheduled || previous.charge_nano !== 0 || typeof previous.settled !== 'number' ||
                !Number.isSafeInteger(previous.settled) || previous.settled <= 0) {
              throw new Error('Не удалось проверить запрос. Попробуйте позже.')
            }
            const delay = previous.retryAfterMs ?? 0
            if (!Number.isSafeInteger(delay) || delay < 0) throw new Error('Попробуйте продолжить чуть позже.')
            if (delay > 0) await reconnect?.wait(controller.signal, delay)
          } else if ((!previous && record.pendingOperation) || (previous && previous.status !== 'confirmed')) {
            throw new Error('Не удалось проверить запрос. Попробуйте позже.')
          } else if (!params.resume || scheduled) {
            // Identical history can be replayed after reload. Only an explicit
            // Continue can start a follow-up when the prior answer is unavailable.
            throw new Error('Ответ прервался. Нажмите «Продолжить».')
          }
          controller.signal.throwIfAborted()
          if (runSettings.currentAccount?.() === false) throw new Error('Аккаунт изменился. Восстановление остановлено.')
          if (!restoredTurn) {
            const { compactionSummaries } = record
            await journalStep(() => journal.updateProgress(sessionId, { pendingOperation: null, compactionSummaries }, runId))
          }
        }
        const restored: AgentSteerPayload[] = []
        for (const steer of record.pendingSteers) {
          restored.push(steerPayload(await versionSteer(workspacePath, steer, true)))
        }
        steerQueue.unshift(...restored)
      }
      const liveConfig: ChatConfig = {
        ...runSettings,
        restoredTurn,
        restoredBatch: restoredTurn ? record?.pendingBatch : undefined,
        turnRecovery: !!(restoredTurn || (runSettings.turnRecovery && !scheduled && journal && sessionId)),
        sessionId,
        backgroundRequest: scheduled,
        compactionSummaries: record?.compactionSummaries,
        compactionChunkTokens: record?.compactionChunkTokens,
        compactionHistoryLength: record?.compactionHistoryLength,
        onOperationPending: operationPending,
        onNativeQueue: runSettings.native ? queue => send({ type: 'native_queue', queue }) : undefined,
        resumePartialText: record?.partialText,
        resumeContext: resume
          ? (resume.reconciliation.reconciliationNote || '<system_reminder>Продолжи прерванный запуск с сохранённого состояния задачи.</system_reminder>') +
            (/Достигнут лимит длины ответа|\((length|max_tokens|max_output_tokens)\)/.test(resume.record.summary?.message ?? '')
              ? '\n<system_reminder>The last response hit the output limit. Resume where the saved text ends. Do not repeat previous work. Complete only a small portion per round. Split large file changes into small individual edits. Keep reasoning and replies concise. Never assume a partial tool call ran.</system_reminder>'
              : '')
          : undefined,
        resumeHasAppliedMutation: resume?.reconciliation.hasAppliedMutation,
        resumeMutatedPaths: resume?.reconciliation.mutatedPaths,
        workspacePath,
        ...(mcpServersSummary ? { mcpServersSummary } : {}),
        consumeAgentMessages: () => team.consumeParentMessages(),
        hasRunningTeam: () => team.hasRunning(),
        closeTeam: () => team.close(),
        beforeTeamFinal: async () => {
          const steer = new AbortController()
          const onSteer = (): void => steer.abort()
          if (steerQueue.length) onSteer()
          steerListeners.add(onSteer)
          try {
            return await team.beforeFinal(AbortSignal.any([controller.signal, steer.signal]))
          } finally {
            steerListeners.delete(onSteer)
          }
        },
        consumeSteers: () => steerQueue.splice(0),
        subscribeSteer: (listener: () => void) => {
          steerListeners.add(listener)
          return () => steerListeners.delete(listener)
        },
        onFundingPause: !scheduled && journal && sessionId && runSettings.cacheAccount ? async (payload, full) => {
          if (controller.signal.aborted || runSettings.currentAccount?.() === false) return
          await journalStep(() => journal.updateProgress(sessionId, {
            pendingOperation: null, fundingPause: { owner:runSettings.cacheAccount!, payload, full }
          },runId), false)
          fundingPaused = true
        } : undefined,
        trackOperation: journal && sessionId && !runSettings.native
          ? async pendingOperation => {
              if (pendingOperation && runSettings.currentAccount?.() === false)
                throw Object.assign(new Error('Аккаунт изменился. Остановлена отправка запроса.'), { permanent: true })
              if (pendingOperation) fundingPaused = false
              deliveredKey = pendingOperation
              activeKey = runSettings.turnRecovery ? pendingOperation : null
              await journal.updateProgress(sessionId, {pendingOperation, discardOperationDraft: pendingOperation === null,
                operationOwner: activeKey ? runSettings.cacheAccount : undefined,
                operationAccess: activeKey ? runSettings.accessMode : undefined}, runId)
            }
          : undefined,
        onRunCheckpoint: journal && sessionId
          ? async checkpoint => {
              await journalStep(() => journal.updateProgress(sessionId, checkpoint, runId))
              if (checkpoint.pendingOperation === null) {
                if (checkpoint.history && !checkpoint.pendingBatch) acknowledge(deliveredKey ?? activeKey)
                deliveredKey = activeKey = null
              }
            }
          : undefined,
        onMutationStart: journal && sessionId
          ? (call, checkpoint) => journalStep(() => journal.recordToolStart(sessionId, call, runId, checkpoint))
          : undefined,
        onMutationResult: journal && sessionId
          ? async (result, checkpoint) => {
              await journalStep(() => journal.recordToolResult(sessionId, result, runId, checkpoint))
              if (!result.notStarted && (!result.error || result.interrupted)) {
                this.changes?.notifyChanged(workspacePath)
              }
            }
          : undefined,
        processOwner: typeof sessionId === 'string' && sessionId ? { senderId: sender.id, sessionId, workspace: workspacePath } : undefined,
        requestId,
        onBeforeMutate: typeof sessionId === 'string' && sessionId && this.changes
          ? async (targets: string[]) => {
              for (const absTarget of targets) {
                await this.changes!.capturePreEdit(sessionId, workspacePath, absTarget, 'agent', checkpointId).catch(warnBackup)
              }
            }
          : undefined,
        askUser: this.interactions.createAskUser(interactionCtx),
        confirmAction: this.interactions.createConfirmAction(interactionCtx)
      }
      if (controller.signal.aborted) return
      if (resume && record) restoreWorkerChanges(liveConfig, record.tools)
      this.activeRunConfigs.set(requestKey, { senderId: sender.id, config: liveConfig, scheduled })
      await runAgent(
        selectedAgent,
        history || [],
        liveConfig,
        (agentEvent: AgentEvent) => {
          if (agentEvent.type === 'history') {
            const last = agentEvent.messages.at(-1)
            finalReply = last?.role === 'assistant' && !last.tool_calls?.length && !last.isProgressUpdate &&
              typeof last.content === 'string' ? last.content.trim().slice(0, 480) : ''
          }
          if (scheduledInput && agentEvent.type === 'history') {
            send({ ...agentEvent, messages: [scheduledInput, ...agentEvent.messages] })
            return
          }
          if (agentEvent.type === 'stage_start' || agentEvent.type === 'stage_rewrite') {
            if (agentEvent.message?.trim()) {
              this.observer?.onRunStage?.({ sessionId, requestId, label: agentEvent.message.trim() })
            }
          } else if (agentEvent.type === 'assistant_message') {
            const label = agentEvent.message?.trim()
              || (agentEvent.attachments?.length ? `Отправлено вложений: ${agentEvent.attachments.length}` : '')
            if (label) {
              this.observer?.onRunStage?.({ sessionId, requestId, label })
            }
          } else if (agentEvent.type === 'tool_start' && agentEvent.toolName) {
            this.observer?.onRunStage?.({ sessionId, requestId, label: agentEvent.toolName })
          }
          if (agentEvent.type === 'run_summary') lastSummary = agentEvent.summary
          if (agentEvent.type === 'error') {
            hadError = true
            lastErrorMessage = agentEvent.message || ''
          }
          if (agentEvent.type === 'done' || agentEvent.type === 'error') {
            if (journal) terminalEvent = agentEvent
            else if (!terminalSent) {
              terminalSent = true
              send(agentEvent)
            }
          } else send(agentEvent)
        },
        controller.signal,
        tools
      )
    } catch (err: unknown) {
      hadError = true
      const msg = err instanceof Error ? err.message : String(err)
      lastErrorMessage = msg
      terminalEvent = { type: 'error', message: msg }
    } finally {
      await team.close()
      if (this.teams.get(requestKey) === team) this.teams.delete(requestKey)
      const finalStatus = lastSummary?.reason === 'cancelled' || controller.signal.aborted
        ? 'cancelled'
        : lastSummary?.reason === 'error' || (!lastSummary && hadError)
          ? 'error'
          : lastSummary && (lastSummary.reason !== 'completed' || lastSummary.taskOutcome === 'unverified')
            ? 'incomplete'
            : 'completed'
      runSettings.training?.({kind:'run',text:'',status:finalStatus})
      if (journal && sessionId && journalReady) {
        // A steer accepted before this point is queued ahead of finishRun.
        // A later submission would otherwise acknowledge an already closed journal.
        const active = sessionKey && this.activeSessionSteers.get(sessionKey)
        if (active && active.runId === runId) active.sealed = true
        const journalStatus = controller.signal.reason === RENDERER_INTERRUPTED ? 'interrupted' : finalStatus
        const manualStop = wasStoppedByUser(controller.signal) && lastSummary?.reason !== 'completed'
        const saved = await journalStep(
          () => journal.finishRun(sessionId, journalStatus, lastSummary, undefined, runId, manualStop),
          !hadError
        ).catch(() => {
          send({ type: 'assistant_commentary', content: 'Не удалось сохранить итог запуска. При возобновлении проверьте состояние файлов.' })
        })
        if (saved?.pending && terminalEvent?.type === 'error') terminalEvent = { ...terminalEvent, pendingOperation: true }
        if (saved?.pendingSteers && terminalEvent?.type === 'done') {
          terminalEvent = { ...terminalEvent, pendingSteers: saved.pendingSteers }
        }
      }
      sender.removeListener('destroyed', onSenderDestroyed)
      try {
        this.observer?.onRunFinished?.({
          sessionId,
          requestId,
          status: finalStatus,
          summaryText: lastSummary?.message?.trim(),
          errorMessage: lastErrorMessage || (terminalEvent?.type === 'error' ? terminalEvent.message : undefined)
        })
      } catch {
        /* ignore observer errors */
      }
      if (!terminalSent) {
        if (finalStatus === 'cancelled') send({ type: 'done' })
        else if (terminalEvent) send(terminalEvent)
      }
      if (this.activeControllers.get(requestKey) === controller) {
        this.activeRunConfigs.delete(requestKey)
        this.activeControllers.delete(requestKey)
      }
      if (sessionKey && this.activeSessionSteers.get(sessionKey)?.runId === runId) {
        this.activeSessionSteers.delete(sessionKey)
      }
      if (replyCompleted && !hadError && !controller.signal.aborted && !sender.isDestroyed()) {
        this.onReplyCompleted?.(sender, sessionId)
      }
      this.tasks?.refresh()
    }
  }

  setAccessMode(senderId: number, accessMode: SandboxAccessMode): void {
    for (const entry of this.activeRunConfigs.values()) {
      if (entry.senderId === senderId && !entry.scheduled) {
        updateAccessMode(entry.config, accessMode)
      }
    }
  }

  hasActiveRun(sessionId: string): boolean {
    return Array.from(this.activeSessionSteers.values()).some(run => run.sessionId === sessionId)
  }

  steer(senderId: number, sessionId: string, requestId: string, payload: AgentSteerPayload): boolean {
    const active = this.activeSessionSteers.get(`${senderId}:${sessionId}`)
    if (!active || active.sealed || active.requestId !== requestId || active.controller.signal.aborted) return false
    const entry = newSteer(payload)
    active.persist(entry)
    active.queue.push(steerPayload(entry))
    this.interactions.rejectApprovalsForRequest(senderId, requestId)
    this.interactions.rejectQuestionsForRequest(senderId, requestId)
    for (const listener of [...active.steerListeners]) {
      try { listener() } catch {}
    }
    return true
  }

  cancel(senderId: number, requestId: string, reason?: typeof RENDERER_INTERRUPTED | 'stop'): void {
    const controller = this.activeControllers.get(`${senderId}:${requestId}`)
    if (!controller) return
    if (reason === 'stop') stopByUser(controller)
    else controller.abort(reason)
    void processManager.stopSenderRequest(senderId, requestId)
    void terminalSessionManager.stopRequest(senderId, requestId)
  }

  cancelSender(senderId: number): void {
    const prefix = `${senderId}:`
    for (const key of this.activeControllers.keys()) {
      if (key.startsWith(prefix)) this.cancel(senderId, key.slice(prefix.length), RENDERER_INTERRUPTED)
    }
  }

  cancelSubagent(senderId: number, requestId: string, agentId: string): void {
    this.teams.get(`${senderId}:${requestId}`)?.stop(agentId)
  }

  discardSession(senderId: number, sessionId: string): void {
    this.activeSessionSteers.get(`${senderId}:${sessionId}`)?.controller.abort()
    void processManager.stopSession(senderId, sessionId)
    void terminalSessionManager.stopSession(senderId, sessionId)
    this.tasks?.discardSession(sessionId)
  }
}
