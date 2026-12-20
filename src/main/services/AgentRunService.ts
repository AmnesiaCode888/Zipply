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
import type { JournalReconciliation, RunJournalRecord, RunJournalStore } from '../agent/core/RunJournal'
import type { WorkspaceChangesService } from './changes/WorkspaceChangesService'
import type { AgentEventSink, AgentInteractionBroker } from '../ipc/AgentInteractionBroker'
import type { ScheduledTaskStore } from './ScheduledTaskStore'
import { SubagentManager, TeamControlTool, TeamMessageTool } from '../agent/services/SubagentManager'
import type { ToolBase } from '../agent/core/ToolBase'
import type { CodeContextService } from './context/CodeContextService'
import type { UserPromptStore } from './UserPromptStore'
import type { McpConfigStore } from './mcp/McpConfigStore'
import type { McpRuntimeService } from './mcp/McpRuntimeService'
import type { McpTrustStore } from './mcp/McpTrustStore'
import {
  classifyCybersecurityRequest,
  CYBERSECURITY_MODEL_REQUIRED_MESSAGE,
  isCybersecurityChatModel,
  listAvailableCybersecurityModels
} from './CybersecurityClassifier'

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
    private readonly codeContext?: CodeContextService,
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
    }
  ): Promise<void> {
    if (sender.isDestroyed()) return
    const { settings, requestId, agentId, sessionId, resume, scheduledTaskId } = params
    let { history } = params
    let scheduledInput: AgentHistoryMessage | undefined
    const selectedAgent = isAgentProfileId(agentId) ? agentId : 'zipply'
    const {
      subagentOwner: _ignoredSubagentOwner,
      subagentDependencyPaths: _ignoredSubagentDeps,
      processOwner: _ignoredProcessOwner,
      userPromptPath: _ignoredUserPromptPath,
      onUserPromptUpdated: _ignoredOnUserPromptUpdated,
      authMode: _ignoredAuthMode,
      baseUrl: _ignoredBaseUrl,
      apiKey: _ignoredApiKey,
      apiMode: _ignoredApiMode,
      model: _ignoredModel,
      fastModel: _ignoredFastModel,
      classifierModel: _ignoredClassifierModel,
      embeddingModel: _ignoredEmbeddingModel,
      voiceModel: _ignoredVoiceModel,
      reasoningEffort: _ignoredReasoningEffort,
      requestTransport: _ignoredTransport,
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
    const runSettings: ChatConfig = { ...safeRendererSettings, ...providerConfig, trustedFolders: runTrustedFolders }
    if (resume?.record.taskState.planMode) runSettings.planMode = true
    if (this.userPrompt) {
      const promptState = await this.userPrompt.readForAgent().catch(() => undefined)
      runSettings.userPromptPath = promptState?.filePath || this.userPrompt.getFilePath()
      runSettings.systemPrompt = promptState?.content ?? ''
      runSettings.onUserPromptUpdated = () => {
        void this.userPrompt?.notifyChanged().catch(() => {})
      }
    }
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
    const controller = new AbortController()
    const runId = `run_${randomUUID()}`
    this.activeControllers.set(requestKey, controller)
    const steerQueue: AgentSteerPayload[] = []
    const steerListeners = new Set<() => void>()
    if (sessionKey && sessionId) {
      this.activeSessionSteers.set(sessionKey, { sessionId, requestId, runId, controller, queue: steerQueue, steerListeners })
    }
    try { previous?.abort() } catch {}
    try { previousSession?.controller.abort() } catch {}
    const isCurrent = (): boolean => this.activeControllers.get(requestKey) === controller &&
      (!sessionKey || this.activeSessionSteers.get(sessionKey)?.runId === runId)
    const onSenderDestroyed = (): void => controller.abort()
    sender.once('destroyed', onSenderDestroyed)

    try { fs.mkdirSync(workspacePath, { recursive: true }) } catch {}
    const journal = typeof sessionId === 'string' && sessionId ? this.journal : undefined
    if (typeof sessionId === 'string' && sessionId && this.changes) {
      void this.changes.ensureSessionBaseline(sessionId, workspacePath).catch(() => {})
      if (!resume) {
        await this.changes.createCheckpoint(sessionId, workspacePath, requestId).catch(() => {})
      }
    }
    let lastSummary: AgentRunSummary | undefined
    let finalReply = ''
    let hadError = false
    let lastErrorMessage = ''
    let terminalEvent: AgentEvent | undefined
    let replyCompleted = false
    this.observer?.onRunStarted?.({ sessionId, requestId, folderPath: workspacePath })
    const send = (agentEvent: AgentEvent): void => {
      try {
        if (isCurrent() && !sender.isDestroyed()) {
          sender.send('agent:event', { ...agentEvent, requestId })
          if (agentEvent.type === 'done') replyCompleted = true
        }
      } catch {}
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
      if (!scheduled && !resume && providerConfig?.authMode === 'zipply') {
        const latestUser = (history || []).findLast(message => message?.role === 'user')
        const latestUserText = this.extractUserText(latestUser).trim()
        const zipplyCatalog = this.provider?.getStatus?.().models ?? []
        if (latestUserText && !isCybersecurityChatModel(providerConfig.model, zipplyCatalog)) {
          const isCybersec = await classifyCybersecurityRequest(latestUserText, providerConfig, {
            abortSignal: controller.signal
          })
          if (controller.signal.aborted || !isCurrent()) {
            return
          }
          if (isCybersec) {
            send({
              type: 'cybersecurity_model_required',
              message: CYBERSECURITY_MODEL_REQUIRED_MESSAGE,
              currentModel: providerConfig.model,
              suggestedModels: listAvailableCybersecurityModels(zipplyCatalog)
            })
            send({ type: 'done' })
            return
          }
        }
      }

      const tools: ToolBase[] = [new TeamControlTool(team), new TeamMessageTool(team)]
      if (this.changes && sessionId) {
        const { WorkspaceDiffTool } = await import('../agent/tools/WorkspaceDiffTool')
        tools.push(new WorkspaceDiffTool(this.changes, sessionId, workspacePath))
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
      let codeContextSummary: string | undefined
      if (this.codeContext?.getSettings().enabled) {
        void this.codeContext.ensureIndexed(workspacePath).catch(() => {})
        try {
          const status = await this.codeContext.getStatus(workspacePath)
          if (status.state === 'indexing') {
            codeContextSummary = `indexing (${status.fileCount} files)`
          }
        } catch {}
        const [
          { ContextSearchTool },
          { ProjectMemoryTool }
        ] = await Promise.all([
          import('../agent/tools/context/ContextSearchTool'),
          import('../agent/tools/context/SessionMemoryTools')
        ])
        const sid = sessionId || 'default'
        tools.push(
          new ContextSearchTool(this.codeContext, workspacePath, sid),
          new ProjectMemoryTool(this.codeContext, workspacePath, sid)
        )
      }
      if (this.tasks && sessionId && !scheduled) {
        const { ScheduleTaskTool } = await import('../agent/tools/ScheduleTaskTool')
        tools.push(new ScheduleTaskTool(this.tasks, sessionId, workspacePath, (taskId, runAt) => {
          send({ type: 'reminder_schedule', taskId, runAt })
        }))
      }
      if (journal && sessionId) {
        const latestUser = (history || []).findLast(message => message?.role === 'user')
        const goal = this.extractUserText(latestUser) || settings?.taskState?.goal || ''
        const record = await journal.startRun({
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
          resumeRunId: resume?.record.runId,
          recoveredWrites: resume?.reconciliation.recoveredWrites
        })
        steerQueue.unshift(...record.pendingSteers.map(steer => steer.content))
      }
      const liveConfig: ChatConfig = {
        ...runSettings,
        resumeContext: resume
          ? resume.reconciliation.reconciliationNote || '<system_reminder>Продолжи прерванный запуск с сохранённого состояния задачи.</system_reminder>'
          : undefined,
        resumeHasAppliedMutation: resume?.reconciliation.hasAppliedMutation,
        workspacePath,
        codeContextSummary,
        ...(mcpServersSummary ? { mcpServersSummary } : {}),
        consumeAgentMessages: () => team.consumeParentMessages(),
        beforeTeamFinal: async () => {
          let messages = team.consumeParentMessages()
          if (!team.hasRunning() && !messages.length) return undefined
          const waitController = new AbortController()
          const onAbort = (): void => waitController.abort()
          controller.signal.addEventListener('abort', onAbort, { once: true })
          const onSteer = (): void => waitController.abort()
          steerListeners.add(onSteer)
          let outcome
          try {
            outcome = team.hasRunning() && !steerQueue.length
              ? await team.waitForCompletion(undefined, 30000, waitController.signal)
              : { timedOut: false, deadlock: false, message: 'готово', agents: team.list(), recentMessages: team.listRecentMessages(20) }
          } finally {
            controller.signal.removeEventListener('abort', onAbort)
            steerListeners.delete(onSteer)
          }
          messages = [...messages, ...team.consumeParentMessages()]
          return `Команда ещё работает или только что завершилась (${outcome.message}). Учти результаты и при необходимости дождись остальных через manage_agents.\n${messages.join('\n')}\nСостояние: ${JSON.stringify(outcome.agents.map(({ id, name, role, status, result }) => ({ id, name, role, status, result })))}`
        },
        consumeSteers: () => steerQueue.splice(0),
        subscribeSteer: (listener: () => void) => {
          steerListeners.add(listener)
          return () => steerListeners.delete(listener)
        },
        onRunCheckpoint: journal && sessionId
          ? checkpoint => journal.updateProgress(sessionId, checkpoint, runId)
          : undefined,
        onMutationStart: journal && sessionId
          ? (call, checkpoint) => journal.recordToolStart(sessionId, call, runId, checkpoint)
          : undefined,
        onMutationResult: journal && sessionId
          ? async (result, checkpoint) => {
              await journal.recordToolResult(sessionId, result, runId, checkpoint)
              if (!result.notStarted && (!result.error || result.interrupted)) {
                this.changes?.notifyChanged(workspacePath)
                this.codeContext?.notifyChanged(workspacePath)
              }
            }
          : undefined,
        processOwner: typeof sessionId === 'string' && sessionId ? { senderId: sender.id, sessionId, workspace: workspacePath } : undefined,
        requestId,
        onBeforeMutate: typeof sessionId === 'string' && sessionId && this.changes
          ? async (targets: string[]) => {
              for (const absTarget of targets) {
                await this.changes!.capturePreEdit(sessionId, workspacePath, absTarget, 'agent', requestId)
              }
            }
          : undefined,
        askUser: this.interactions.createAskUser(interactionCtx),
        confirmAction: this.interactions.createConfirmAction(interactionCtx)
      }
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
          if (journal && (agentEvent.type === 'done' || agentEvent.type === 'error')) terminalEvent = agentEvent
          else send(agentEvent)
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
        : lastSummary?.reason === 'incomplete'
          ? 'incomplete'
          : lastSummary?.reason === 'completed'
            ? 'completed'
            : hadError || lastSummary?.reason === 'error'
              ? 'error'
              : 'completed'
      if (journal && sessionId) {
        await journal.finishRun(sessionId, finalStatus, lastSummary, undefined, runId).catch(() => {})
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
      if (terminalEvent) send(terminalEvent)
      this.activeRunConfigs.delete(requestKey)
      if (this.activeControllers.get(requestKey) === controller) this.activeControllers.delete(requestKey)
      if (sessionKey && this.activeSessionSteers.get(sessionKey)?.runId === runId) {
        this.activeSessionSteers.delete(sessionKey)
      }
      if (replyCompleted && !hadError && !controller.signal.aborted && !sender.isDestroyed()) {
        this.onReplyCompleted?.(sender, sessionId)
      }
      if (this.codeContext?.getSettings().enabled && sessionId && lastSummary) {
        const turns = (history ?? []).filter(message => message?.role === 'user' && !message.name)
        const goal = this.extractUserText(turns.at(-1)).trim().slice(0, 180)
        const outcome = finalStatus === 'completed' && finalReply || lastSummary.message?.trim().slice(0, 480) || finalStatus
        const checks = lastSummary.checks.slice(-3).map(c =>
          (c.stale ? 'устарела' : c.passed ? 'успех' : 'ошибка') + ' — ' + (c.command || c.toolName).slice(0, 75))
        const summaryText = [goal, outcome, lastSummary.verificationStatus, ...checks].filter(Boolean).join('\n')
        void this.codeContext.recordSessionEvent(workspacePath, sessionId, turns.length || 1, summaryText,
          lastSummary.filesTouched ?? []).catch(() => {})
      }
      this.tasks?.refresh()
    }
  }

  setAccessMode(senderId: number, accessMode: SandboxAccessMode): void {
    for (const entry of this.activeRunConfigs.values()) {
      if (entry.senderId === senderId && !entry.scheduled) {
        entry.config.accessMode = accessMode
      }
    }
  }

  hasActiveRun(sessionId: string): boolean {
    return Array.from(this.activeSessionSteers.values()).some(run => run.sessionId === sessionId)
  }

  steer(senderId: number, sessionId: string, requestId: string, payload: AgentSteerPayload): void {
    const active = this.activeSessionSteers.get(`${senderId}:${sessionId}`)
    if (!active || active.requestId !== requestId || active.controller.signal.aborted) return
    active.queue.push(payload)
    const journalText = typeof payload === 'string' ? payload : (payload.text || '[Вложение]')
    void this.journal?.appendSteer(sessionId, journalText, active.runId).catch(() => {})
    this.interactions.rejectApprovalsForRequest(senderId, requestId)
    this.interactions.rejectQuestionsForRequest(senderId, requestId)
    for (const listener of [...active.steerListeners]) {
      try { listener() } catch {}
    }
  }

  cancel(senderId: number, requestId: string): void {
    const controller = this.activeControllers.get(`${senderId}:${requestId}`)
    if (!controller) return
    controller.abort()
    void processManager.stopSenderRequest(senderId, requestId)
    void terminalSessionManager.stopRequest(senderId, requestId)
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
