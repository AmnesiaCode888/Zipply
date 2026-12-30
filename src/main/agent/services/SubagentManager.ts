import { EventEmitter } from 'events'
import { randomUUID } from 'crypto'
import type { AgentEvent, AgentHistoryMessage, AgentRunSummary } from '../../../shared/agentEvents'
import {
  isSubagentActiveStatus,
  SUBAGENT_PALETTE_SIZE,
  SUBAGENT_ROLE_LABELS,
  type SubagentMailboxMessage,
  type SubagentRole,
  type SubagentSnapshot
} from '../../../shared/subagents'
import { AgentBase, type AgentContext } from '../core/AgentBase'
import { AgentRunner } from '../core/AgentRunner'
import { Blackboard } from '../core/Blackboard'
import { RunBudget } from '../core/RunBudget'
import { SystemPromptPipeline } from '../core/SystemPromptPipeline'
import { ToolBase, type ToolApprovalRequest, type ToolExecutionPolicy, type ToolParameterDef, type ToolResult } from '../core/ToolBase'
import type { ChatConfig } from './chat/types'
import type { HarnessExperiments } from '../core/HarnessExperiments'
import type { WorkerOwner } from '../core/RunJournal'
import { captureAccess, shareAccessPolicy } from '../core/RunAccess'
import { attachWorker, releaseWorker, reserveWorker } from '../core/TeamExecution'

const DEFAULT_MAX_ACTIVE = 3
const MAX_AGENTS = 24
const MAX_SUBAGENT_DEPTH = 2
const MAX_MESSAGES = 100
const MAX_QUEUE_PER_AGENT = 12
const MAX_PAIR_EXCHANGES = 12
const MAX_MESSAGE_LENGTH = 4000
const MAX_ACTIVITIES = 250
const SAFE_TOOLS = new Set([
  'read_file',
  'list_dir',
  'find_files',
  'grep_files',
  'code_intel',
  'workspace_diff'
])
const AUDITOR_TOOLS = new Set([
  ...SAFE_TOOLS,
  'terminal',
  'web_search',
  'web_fetch'
])
const WORKER_TOOLS = new Set([
  'read_file',
  'edit_file',
  'write_file',
  'list_dir',
  'find_files',
  'grep_files',
  'code_intel',
  'workspace_diff',
  'terminal',
  'verify'
])

const VALID_ROLES = new Set<SubagentRole>(['explorer', 'reviewer', 'auditor', 'worker'])

function roleAllowedTools(role: SubagentRole, parentReadOnly: boolean): Set<string> {
  if (role === 'auditor') return AUDITOR_TOOLS
  if (role === 'worker' && !parentReadOnly) return WORKER_TOOLS
  return SAFE_TOOLS
}

export interface SubagentManagerOptions {
  rootRunId?: string
  parentId?: string
  depth?: number
  maxActive?: number
  treeState?: { spawned: number; maxTotal: number }
  onSnapshotsChange?: (snapshots: SubagentSnapshot[]) => void
}

export interface SubagentSpawnOptions {
  writePaths?: string[]
  name?: string
  constraints?: string[]
  context?: string
  tokenLimit?: number
}

export interface TeamWaitOutcome {
  timedOut: boolean
  deadlock: boolean
  message: string
  agents: SubagentSnapshot[]
  recentMessages: SubagentMailboxMessage[]
}

export interface ChildWaitOutcome {
  timedOut: boolean
  deadlock: boolean
  message: string
}

type RecordState = {
  owner: WorkerOwner
  writePaths?: string[]
  origin?: string
  snapshot: SubagentSnapshot
  controller: AbortController
  inbox: SubagentMailboxMessage[]
  history: AgentHistoryMessage[]
  finalizing: boolean
  startedAt: number
  pendingStart?: { config: ChatConfig; tools: ToolBase[]; budget?: RunBudget; tokenLimit?: number }
  running?: Promise<void>
  nestedTeam?: SubagentManager
}

function workerOwner(board: Blackboard, rootRunId: string, workerId: string): WorkerOwner {
  const task = board.getTaskState?.()
  const stepId = task?.plan?.find(step => step.status === 'in_progress')?.id
  return { rootRunId, workerId, stepId, planRevision: task?.planRevision ?? 0 }
}

function stepOrigin(owner: WorkerOwner): string | undefined {
  return owner.stepId ? `[Шаг ${owner.stepId}, версия ${owner.planRevision}] ` : undefined
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}::${b}` : `${b}::${a}`
}

export function mergeChildHistory(
  initialHistory: readonly AgentHistoryMessage[],
  outputHistory: readonly AgentHistoryMessage[]
): AgentHistoryMessage[] {
  const snapIdx = outputHistory.findLastIndex(msg => msg.name === 'zipply_context_snapshot')
  if (snapIdx !== -1) {
    const raw = outputHistory[snapIdx].content
    if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw)
        if (Array.isArray(parsed)) {
          return [...(parsed as AgentHistoryMessage[]), ...outputHistory.slice(snapIdx + 1)]
        }
      } catch { /* fall back to standard merge */ }
    }
  }
  return [...initialHistory, ...outputHistory]
}

function rolePromptInstructions(role: SubagentRole): string {
  if (role === 'reviewer') {
    return 'Role: Zipply Code Reviewer (read-only). Audit logic, architecture, edge cases, access checks, and risks from source files. List inspected files and verification limits; report key findings via team_message.'
  }
  if (role === 'auditor') {
    return 'Role: Zipply Auditor. Inspect source, web references and existing terminal output only. You cannot start commands. Cite exact paths and evidence, and share findings via team_message.'
  }
  if (role === 'worker') {
    return 'Role: Zipply Worker. Implement only the assigned scoped changes using edit_file/write_file, verify with the narrowest relevant check, report touched files and check status via team_message.'
  }
  return 'Role: Zipply Researcher (read-only). Inspect code, dependencies, and project facts; cite exact file paths, symbols, and verified observations. Share key findings or queries via team_message.'
}

/** A run-scoped team. No state or ownership identifiers come from the renderer. */
export class SubagentManager extends EventEmitter {
  private readonly records = new Map<string, RecordState>()
  private readonly mailbox: SubagentMailboxMessage[] = []
  private readonly mailboxById = new Map<string, SubagentMailboxMessage>()
  private readonly parentInbox: SubagentMailboxMessage[] = []
  private readonly parentObservations: string[] = []
  private readonly pairCounts = new Map<string, number>()
  private readonly waitingOn = new Map<string, Set<string>>()
  private readonly rootRunId: string
  private readonly parentId: string
  private readonly currentDepth: number
  private readonly maxActive: number
  private readonly treeState: { spawned: number; maxTotal: number }
  private readonly onSnapshotsChange?: (snapshots: SubagentSnapshot[]) => void
  private closed = false
  private messageCount = 0
  private readonly onAbort = (): void => {
    this.closed = true
    this.cancelAll()
  }

  constructor(
    private readonly emitUpdate: (event: AgentEvent) => void,
    private readonly signal: AbortSignal,
    options?: SubagentManagerOptions
  ) {
    super()
    this.rootRunId = options?.rootRunId || randomUUID()
    this.parentId = options?.parentId || 'parent'
    this.currentDepth = typeof options?.depth === 'number' && options.depth >= 1 ? Math.floor(options.depth) : 1
    this.maxActive = typeof options?.maxActive === 'number' && options.maxActive >= 1 ? Math.floor(options.maxActive) : DEFAULT_MAX_ACTIVE
    this.treeState = options?.treeState ?? { spawned: 0, maxTotal: MAX_AGENTS }
    this.onSnapshotsChange = options?.onSnapshotsChange
    signal.addEventListener('abort', this.onAbort, { once: true })
    if (signal.aborted) this.closed = true
  }

  private publish(record: RecordState): void {
    record.snapshot.updatedAt = Date.now()
    this.emitUpdate({ type: 'subagent_update', agent: structuredClone(record.snapshot) })
    this.onSnapshotsChange?.(this.list())
    this.emit('update')
  }

  private activity(record: RecordState, activity: SubagentSnapshot['activities'][number]): void {
    record.snapshot.activities.push({ createdAt: Date.now(), ...activity })
    if (record.snapshot.activities.length > MAX_ACTIVITIES) record.snapshot.activities.shift()
    if (activity.kind === 'tool') {
      record.snapshot.currentActivity = activity.text
    } else if (activity.kind === 'message') {
      record.snapshot.currentActivity = activity.text.slice(0, 140)
    }
    this.publish(record)
  }

  list(): SubagentSnapshot[] {
    return [...this.records.values()].map(item => structuredClone(item.snapshot))
  }

  listRecentMessages(limit = 20): SubagentMailboxMessage[] {
    return this.mailbox.slice(-Math.max(1, limit)).map(item => structuredClone(item))
  }

  consumeParentMessages(): string[] {
    const now = Date.now()
    const touched = new Set<RecordState>()
    const incoming = this.parentInbox.splice(0).map(msg => {
      this.markDelivered(msg.id, now, touched)
      return `${this.records.get(msg.fromId)?.origin ?? ''}${msg.fromName} (${msg.fromId}): ${msg.content}`
    })
    for (const record of touched) this.publish(record)
    const observations = this.parentObservations.splice(0)
    return [...incoming, ...observations]
  }

  private markDelivered(messageId: string, deliveredAt: number, touched: Set<RecordState>): void {
    const canonical = this.mailboxById.get(messageId)
    if (canonical && !canonical.delivered) {
      canonical.delivered = true
      canonical.deliveredAt = deliveredAt
    }
    for (const record of this.records.values()) {
      const entry = record.snapshot.messages?.find(item => item.id === messageId)
      if (entry && !entry.delivered) {
        entry.delivered = true
        entry.deliveredAt = deliveredAt
        touched.add(record)
      }
    }
  }

  private runningOrWaitingCount(): number {
    return [...this.records.values()].filter(
      item => item.snapshot.status === 'running' || item.snapshot.status === 'waiting_reply'
    ).length
  }

  hasRunning(): boolean {
    return [...this.records.values()].some(item => isSubagentActiveStatus(item.snapshot.status))
  }

  private drainQueue(): void {
    if (this.closed || this.signal.aborted) return
    for (const record of this.records.values()) {
      if (this.runningOrWaitingCount() >= this.maxActive) break
      if (record.snapshot.status !== 'queued' || !record.pendingStart) continue
      const pending = record.pendingStart
      record.pendingStart = undefined
      record.snapshot.status = 'running'
      record.snapshot.currentActivity = 'Начинает работу…'
      record.startedAt = Date.now()
      this.publish(record)
      this.start(record, pending.config, pending.tools, pending.budget, pending.tokenLimit)
    }
  }

  spawn(task: string, role: SubagentRole, board: Blackboard, options?: SubagentSpawnOptions): SubagentSnapshot {
    if (this.closed) throw new Error('Запуск команды уже завершён.')
    if (this.records.size >= MAX_AGENTS || this.treeState.spawned >= this.treeState.maxTotal) {
      throw new Error('Достигнут лимит сабагентов для этого запуска.')
    }
    if (this.currentDepth > MAX_SUBAGENT_DEPTH) {
      throw new Error(`Достигнута максимальная глубина вложенности сабагентов (${MAX_SUBAGENT_DEPTH}).`)
    }
    if (this.currentDepth >= 2 && (role === 'auditor' || role === 'worker')) {
      throw new Error('Вложенные сабагенты глубины 2 могут использовать только read-only роли explorer или reviewer.')
    }
    const config = board.getArtifact<ChatConfig>('config') || {}
    if (config.harnessExperiments?.team === 'solo') throw new Error('Включён режим одного агента.')
    if (role === 'worker' && config.harnessExperiments?.team === 'parallel-read') {
      throw new Error('В режиме параллельного чтения запись доступна только родителю.')
    }
    const tools = board.getArtifact<ToolBase[]>('parentAgentTools') || []
    const budget = board.getArtifact<RunBudget>('runBudget')
    const id = randomUUID()
    const now = Date.now()
    const roleLabel = SUBAGENT_ROLE_LABELS[role]
    const cleanName = typeof options?.name === 'string' && options.name.trim()
      ? options.name.trim().slice(0, 60)
      : roleLabel
    const constraints = Array.isArray(options?.constraints)
      ? options.constraints.map(item => String(item).trim()).filter(Boolean).slice(0, 12)
      : undefined
    const extraContext = typeof options?.context === 'string' && options.context.trim()
      ? `\n\n<parent_context>\n${options.context.trim().slice(0, 4000)}\n</parent_context>`
      : ''
    const tokenLimit = typeof options?.tokenLimit === 'number' && Number.isFinite(options.tokenLimit) && options.tokenLimit > 0
      ? Math.floor(options.tokenLimit)
      : undefined
    const shouldQueue = this.runningOrWaitingCount() >= this.maxActive
    const owner = workerOwner(board, this.rootRunId, id)
    const record: RecordState = {
      owner, origin: stepOrigin(owner),
      writePaths: options?.writePaths?.slice(),
      snapshot: {
        id,
        parentId: this.parentId,
        rootRunId: this.rootRunId,
        depth: this.currentDepth,
        role,
        roleLabel,
        name: cleanName,
        task,
        ...(constraints?.length ? { constraints } : {}),
        color: this.records.size % SUBAGENT_PALETTE_SIZE,
        status: shouldQueue ? 'queued' : 'running',
        currentActivity: shouldQueue ? 'Ожидает свободного слота…' : 'Подключается к задаче…',
        activities: [],
        messages: [],
        createdAt: now,
        updatedAt: now
      },
      controller: new AbortController(),
      inbox: [],
      history: [{ role: 'user', content: `${task}${extraContext}` }],
      finalizing: false,
      startedAt: now
    }
    this.records.set(id, record)
    this.treeState.spawned++
    this.publish(record)
    if (shouldQueue) {
      record.pendingStart = { config, tools, budget, tokenLimit }
    } else {
      this.start(record, config, tools, budget, tokenLimit)
    }
    return structuredClone(record.snapshot)
  }

  private consumeChildMessages(record: RecordState): string[] {
    if (!record.inbox.length) return []
    const now = Date.now()
    const touched = new Set<RecordState>()
    const drained = record.inbox.splice(0).map(msg => {
      this.markDelivered(msg.id, now, touched)
      return `${msg.fromName} (${msg.fromId}): ${msg.content}`
    })
    for (const item of touched) this.publish(item)
    return drained
  }

  private start(
    record: RecordState,
    parentConfig: ChatConfig,
    parentTools: ToolBase[],
    budget?: RunBudget,
    tokenLimit?: number
  ): void {
    const reservation = budget?.tryReserveChild(tokenLimit, tokenLimit)
    if (budget && !reservation) {
      record.snapshot.status = 'failed'
      record.snapshot.currentActivity = 'Бюджет исчерпан'
      record.snapshot.result = 'Общий бюджет команды исчерпан.'
      this.publish(record)
      this.drainQueue()
      return
    }
    const role = record.snapshot.role
    const constraints = record.snapshot.constraints
    const team = this
    const parentReadOnly = !captureAccess(parentConfig).canWrite()
    const effectiveReadOnly = role === 'worker' ? parentReadOnly : true
    const partitioned = parentConfig.harnessExperiments?.team === 'partitioned'
    if (!effectiveReadOnly) {
      try {
        reserveWorker(parentConfig, record.snapshot.id, record.writePaths)
      } catch (error) {
        reservation?.release()
        record.snapshot.status = 'failed'
        record.snapshot.currentActivity = 'Область записи недоступна'
        record.snapshot.result = error instanceof Error ? error.message : String(error)
        this.publish(record)
        this.drainQueue()
        return
      }
    }
    const allowNestedSpawn = this.currentDepth < MAX_SUBAGENT_DEPTH && (role === 'auditor' || role === 'worker')
    const nestedTeam = allowNestedSpawn
      ? new SubagentManager(this.emitUpdate, record.controller.signal, {
          rootRunId: this.rootRunId,
          parentId: record.snapshot.id,
          depth: this.currentDepth + 1,
          maxActive: Math.min(2, this.maxActive),
          treeState: this.treeState,
          onSnapshotsChange: this.onSnapshotsChange
        })
      : undefined
    record.nestedTeam = nestedTeam
    class ChildAgent extends AgentBase {
      get id(): string { return `subagent_${role}` }
      get name(): string { return record.snapshot.name }
      get isReadOnly(): boolean { return effectiveReadOnly }
      getRoleInstructions() {
        return {
          role,
          instructions: role === 'worker' && partitioned
            ? 'Role: Zipply Worker. Edit only assigned write_paths. Report touched files to the parent for integration and verification.'
            : rolePromptInstructions(role),
          ...(constraints?.length ? { constraints } : {})
        }
      }
      getSystemPrompt(context: AgentContext): string { return SystemPromptPipeline.compile(this.id, context).systemPromptPrefix }
    }
    const child = new ChildAgent()
    const allowedSet = roleAllowedTools(role, parentReadOnly)
    for (const tool of parentTools) {
      if (partitioned && role === 'worker' && (tool.name === 'terminal' || tool.name === 'verify')) continue
      if (allowedSet.has(tool.name)) child.addTool(tool)
    }
    child.addTool(new TeamMessageTool(team, record.snapshot.id))
    child.addTool(new TeamControlTool(nestedTeam ?? team, !nestedTeam, Boolean(nestedTeam)))
    child.addTool(new TeamWaitTool(team, record.snapshot.id))
    const parentBoard = new Blackboard()
    if (reservation) parentBoard.setArtifact('runBudget', reservation.budget, false)
    const initialHistory = [...record.history]
    let outputHistory: AgentHistoryMessage[] = []
    let summary: AgentRunSummary | undefined
    let error = ''
    let finalText = ''
    const startedAt = Date.now()
    record.startedAt = startedAt
    const childSignal = record.controller.signal
    const confirm = parentConfig.confirmAction as ((action: ToolApprovalRequest, signal?: AbortSignal) => Promise<boolean>) | undefined
    const config: ChatConfig = {
      ...parentConfig,
      get accessMode() {
        return effectiveReadOnly || parentConfig.planMode || parentConfig.sandbox?.profile === 'read-only'
          ? 'read-only' : (parentConfig.accessMode || 'confirm')
      },
      planMode: false,
      sandbox: role === 'auditor'
        ? { profile: 'read-only', network: parentConfig.sandbox?.network ?? 'off', writableRoots: [] }
        : effectiveReadOnly ? undefined : parentConfig.sandbox,
      taskState: {
        goal: record.snapshot.task,
        constraints: [effectiveReadOnly ? 'Read-only' : partitioned
          ? 'write_paths: ' + JSON.stringify(record.writePaths) : 'Scoped edits only', ...(constraints || [])],
        acceptanceCriteria: [],
        confirmedFacts: [],
        nextStep: ''
      },
      askUser: undefined,
      confirmAction: effectiveReadOnly || !confirm ? undefined : (action: ToolApprovalRequest, signal?: AbortSignal) =>
        confirm(action, signal ? AbortSignal.any([childSignal, signal]) : childSignal),
      // Parent steering must not abort an independent child generation.
      consumeSteers: undefined, subscribeSteer: undefined,
      consumeAgentMessages: () => [...this.consumeChildMessages(record), ...(nestedTeam ? nestedTeam.consumeParentMessages() : [])],
      beforeTeamFinal: nestedTeam ? () => nestedTeam.beforeFinal(childSignal) : undefined,
      hasRunningTeam: nestedTeam ? () => nestedTeam.hasRunning() : undefined,
      closeTeam: nestedTeam ? () => nestedTeam.close() : undefined,
      onFinalizing: finalizing => { record.finalizing = finalizing },
      trainingWorker: record.snapshot.id, onFundingPause: undefined,
      trackOperation: undefined, onRunCheckpoint: undefined, onMutationStart: undefined, onMutationResult: undefined,
      // Capture the original in the parent's turn. attachWorker forwards mutation
      // receipts only, never child history, prompts or model checkpoints.
      onBeforeMutate: effectiveReadOnly ? undefined : parentConfig.onBeforeMutate,
      userPromptPath: undefined, onUserPromptUpdated: undefined,
      resumeContext: undefined, resumePartialText: undefined, resumeHasAppliedMutation: undefined, resumeMutatedPaths: undefined,
      runLimits: { ...parentConfig.runLimits, rounds: 20 }
    }
    shareAccessPolicy(parentConfig, config)
    if (!effectiveReadOnly) attachWorker(parentConfig, config, record.owner)
    record.running = (async () => {
      try {
        await AgentRunner.run(child, initialHistory, config, event => {
          if (event.type === 'tool_start' && event.toolName !== 'team_message' && event.toolName !== 'team_list' && event.toolName !== 'team_wait') {
            const text = [event.displayLabel || event.toolName, event.displayTarget].filter(Boolean).join(' · ')
            this.activity(record, {
              id: event.callId,
              kind: 'tool',
              text,
              toolName: event.toolName,
              label: event.displayLabel || event.toolName,
              ...(event.displayTarget ? { target: event.displayTarget } : {}),
              status: 'running'
            })
          } else if (event.type === 'tool_result') {
            const item = record.snapshot.activities.find(activity => activity.id === event.callId)
            const toolIcon = (event.data as { toolIcon?: unknown } | undefined)?.toolIcon
            if (reservation) record.snapshot.usage = reservation.budget.getDisplayUsage()
            record.snapshot.elapsedMs = Math.max(0, Date.now() - startedAt)
            if (item) {
              item.status = event.error ? 'error' : 'completed'
              item.detail = event.result.slice(0, 4000)
              if (typeof toolIcon === 'string' && toolIcon.trim()) item.toolIcon = toolIcon.trim()
              this.publish(record)
            }
          } else if (event.type === 'history') {
            outputHistory = event.messages
            const last = [...event.messages].reverse().find(item => item.role === 'assistant' && !item.tool_calls?.length && typeof item.content === 'string')
            if (last && typeof last.content === 'string') finalText = last.content
          } else if (event.type === 'run_summary') {
            summary = event.summary
            record.snapshot.rounds = event.summary.rounds
            record.snapshot.elapsedMs = event.summary.elapsedMs
            record.snapshot.usage = reservation ? reservation.budget.getDisplayUsage() : event.summary.usage
          } else if (event.type === 'error') {
            error = event.message
          }
        }, record.controller.signal, parentBoard)
      } catch (err) {
        error = err instanceof Error ? err.message : String(err)
      } finally {
        releaseWorker(parentConfig, record.snapshot.id)
        await nestedTeam?.close()
        record.nestedTeam = undefined
        record.finalizing = false
        this.waitingOn.delete(record.snapshot.id)
        reservation?.release()
        record.history = mergeChildHistory(initialHistory, outputHistory)
        const runSummary = summary as AgentRunSummary | undefined
        const cancelled = record.controller.signal.aborted
        record.snapshot.elapsedMs = runSummary?.elapsedMs ?? Math.max(0, Date.now() - startedAt)
        if (reservation) record.snapshot.usage = reservation.budget.getDisplayUsage()
        else if (runSummary?.usage) record.snapshot.usage = runSummary.usage
        record.snapshot.status = cancelled ? 'cancelled' : error || (runSummary && runSummary.reason !== 'completed') ? 'failed' : 'completed'
        record.snapshot.currentActivity = record.snapshot.status === 'completed'
          ? 'Работа завершена'
          : record.snapshot.status === 'cancelled'
            ? 'Остановлен'
            : 'Завершён с ошибкой'
        record.snapshot.result = (cancelled ? 'Остановлен.' : error || finalText || runSummary?.message || 'Агент не вернул итоговый текст.').slice(0, 12000)
        if (record.inbox.length > 0 && !cancelled && !this.closed) {
          const unread = record.inbox.map(m => `${m.fromName}: ${m.content}`).join('; ')
          this.parentObservations.push(`Входящие сообщения для ${record.snapshot.name} (${record.snapshot.id}) остались необработанными перед завершением (${unread}). При необходимости используйте followup.`)
        }
        this.activity(record, { id: randomUUID(), kind: 'result', text: record.snapshot.result, status: record.snapshot.status === 'failed' ? 'error' : 'completed' })
        if (!this.closed) {
          this.parentObservations.push(`${record.origin ?? ''}Сабагент ${record.snapshot.name} (${record.snapshot.id}) — ${record.snapshot.status}: ${record.snapshot.result}`)
        }
        this.drainQueue()
      }
    })()
  }

  send(from: string, toOrMany: string | string[], content: string): SubagentMailboxMessage[] {
    if (this.closed) throw new Error('Запуск команды уже завершён.')
    const targets = [...new Set(Array.isArray(toOrMany) ? toOrMany : [toOrMany])].filter(Boolean)
    if (!targets.length) throw new Error('Укажите хотя бы одного получателя.')
    const cleanContent = content.trim()
    if (!cleanContent || cleanContent.length > MAX_MESSAGE_LENGTH) {
      throw new Error(`Укажите сообщение длиной до ${MAX_MESSAGE_LENGTH} символов.`)
    }
    const source = from === 'parent' ? undefined : this.records.get(from)
    if (from !== 'parent' && (!source || !isSubagentActiveStatus(source.snapshot.status))) {
      throw new Error('Отправитель недоступен.')
    }
    if (this.messageCount + targets.length > MAX_MESSAGES) {
      throw new Error('Достигнут лимит сообщений команды.')
    }
    for (const to of targets) {
      if (from === to) throw new Error('Нельзя отправить сообщение самому себе.')
      if (to !== 'parent') {
        const target = this.records.get(to)
        if (!target || !isSubagentActiveStatus(target.snapshot.status) || target.finalizing) {
          throw new Error('Получатель не работает или уже завершается. Родитель может продолжить завершённого агента.')
        }
        if (target.inbox.length >= MAX_QUEUE_PER_AGENT) {
          throw new Error('Очередь входящих сообщений получателя переполнена.')
        }
      }
      if ((this.pairCounts.get(pairKey(from, to)) ?? 0) >= MAX_PAIR_EXCHANGES) {
        throw new Error('Достигнут лимит обменов между этими участниками.')
      }
    }

    const now = Date.now()
    const sourceLabel = source ? source.snapshot.name : 'Родитель'
    const sent: SubagentMailboxMessage[] = []
    for (const to of targets) {
      const target = to === 'parent' ? undefined : this.records.get(to)
      const targetLabel = target ? target.snapshot.name : 'Родитель'
      const msg: SubagentMailboxMessage = {
        id: randomUUID(),
        fromId: from,
        fromName: sourceLabel,
        toId: to,
        toName: targetLabel,
        content: cleanContent,
        createdAt: now,
        delivered: false
      }
      this.messageCount++
      const key = pairKey(from, to)
      this.pairCounts.set(key, (this.pairCounts.get(key) ?? 0) + 1)
      this.mailbox.push(msg)
      this.mailboxById.set(msg.id, msg)
      if (source) {
        source.snapshot.messages = [...(source.snapshot.messages || []), structuredClone(msg)]
      }
      if (target) {
        target.snapshot.messages = [...(target.snapshot.messages || []), structuredClone(msg)]
        target.inbox.push(msg)
      } else {
        this.parentInbox.push(msg)
      }
      if (from !== 'parent' && to !== 'parent') {
        this.parentObservations.push(`[Команда · ${sourceLabel} → ${targetLabel}]: ${cleanContent}`)
      }
      if (source) {
        this.activity(source, { id: `${msg.id}:out`, kind: 'message', text: `→ ${target ? targetLabel : 'Родителю'}: ${cleanContent}` })
      }
      if (target) {
        this.activity(target, { id: `${msg.id}:in`, kind: 'message', text: `← ${sourceLabel}: ${cleanContent}` })
      }
      sent.push(structuredClone(msg))
      this.emit(`message:${to}`, msg)
      this.emit('update')
    }
    return sent
  }

  private detectWaitCycle(waiterId: string, targetIds: readonly string[]): boolean {
    const visited = new Set<string>()
    const queue = [...targetIds]
    while (queue.length) {
      const current = queue.shift()!
      if (current === waiterId) return true
      if (visited.has(current)) continue
      visited.add(current)
      for (const next of this.waitingOn.get(current) ?? []) {
        if (!visited.has(next)) queue.push(next)
      }
    }
    return false
  }

  async waitForReply(waiterId: string, fromId: string | undefined, timeoutMs: number, signal?: AbortSignal): Promise<ChildWaitOutcome> {
    const waiter = this.records.get(waiterId)
    if (!waiter || !isSubagentActiveStatus(waiter.snapshot.status)) {
      return { timedOut: false, deadlock: false, message: 'Ожидающий агент недоступен.' }
    }
    const matchesSender = (msg: SubagentMailboxMessage): boolean => !fromId || msg.fromId === fromId
    if (waiter.inbox.some(matchesSender)) {
      return { timedOut: false, deadlock: false, message: 'Новое сообщение уже получено в очередь.' }
    }
    const targetIds = fromId
      ? [fromId]
      : ['parent', ...[...this.records.values()].filter(r => r.snapshot.id !== waiterId && isSubagentActiveStatus(r.snapshot.status)).map(r => r.snapshot.id)]
    if (fromId && fromId !== 'parent') {
      const sender = this.records.get(fromId)
      if (!sender || !isSubagentActiveStatus(sender.snapshot.status)) {
        return { timedOut: false, deadlock: false, message: 'Адресат уже завершил работу и не пришлёт новых сообщений.' }
      }
    }
    if (this.detectWaitCycle(waiterId, targetIds)) {
      return { timedOut: false, deadlock: true, message: 'Обнаружено взаимное ожидание между агентами.' }
    }

    const prevStatus = waiter.snapshot.status
    const prevActivity = waiter.snapshot.currentActivity
    waiter.snapshot.status = 'waiting_reply'
    waiter.snapshot.currentActivity = fromId === 'parent'
      ? 'Ожидает ответа родителя…'
      : fromId && this.records.get(fromId)
        ? `Ожидает ответа от ${this.records.get(fromId)!.snapshot.name}…`
        : 'Ожидает ответа команды…'
    this.waitingOn.set(waiterId, new Set(targetIds))
    this.publish(waiter)

    const effectiveTimeout = Math.min(Math.max(0, timeoutMs), 15000)
    let gotReply = false
    let senderEnded = false
    if (effectiveTimeout > 0 && !signal?.aborted && !waiter.controller.signal.aborted) {
      await new Promise<void>(resolve => {
        const finish = (): void => {
          clearTimeout(timer)
          this.removeListener(`message:${waiterId}`, onMsg)
          this.removeListener('update', onUpdate)
          signal?.removeEventListener('abort', finish)
          waiter.controller.signal.removeEventListener('abort', finish)
          resolve()
        }
        const onMsg = (msg: SubagentMailboxMessage): void => {
          if (matchesSender(msg)) {
            gotReply = true
            finish()
          }
        }
        const onUpdate = (): void => {
          if (waiter.inbox.some(matchesSender)) {
            gotReply = true
            finish()
            return
          }
          if (fromId && fromId !== 'parent') {
            const sender = this.records.get(fromId)
            if (!sender || !isSubagentActiveStatus(sender.snapshot.status)) {
              senderEnded = true
              finish()
            }
          }
        }
        const timer = setTimeout(finish, effectiveTimeout)
        this.on(`message:${waiterId}`, onMsg)
        this.on('update', onUpdate)
        signal?.addEventListener('abort', finish, { once: true })
        waiter.controller.signal.addEventListener('abort', finish, { once: true })
      })
    }

    this.waitingOn.delete(waiterId)
    if (waiter.snapshot.status === 'waiting_reply' && !waiter.controller.signal.aborted && !this.closed) {
      waiter.snapshot.status = prevStatus === 'waiting_reply' ? 'running' : prevStatus
      waiter.snapshot.currentActivity = prevActivity || 'Продолжает работу'
      this.publish(waiter)
    }

    if (gotReply) return { timedOut: false, deadlock: false, message: 'Получено новое сообщение.' }
    if (senderEnded) return { timedOut: false, deadlock: false, message: 'Адресат завершил работу без нового сообщения.' }
    return { timedOut: true, deadlock: false, message: 'ответ пока не получен' }
  }

  followup(id: string, task: string, board: Blackboard): void {
    const record = this.records.get(id)
    if (!record || isSubagentActiveStatus(record.snapshot.status)) throw new Error('Агент не найден или ещё работает.')
    if (this.closed) throw new Error('Запуск команды уже завершён.')
    record.controller = new AbortController()
    record.finalizing = false
    record.history.push({ role: 'user', content: task })
    record.owner = workerOwner(board, this.rootRunId, id)
    record.origin = stepOrigin(record.owner)
    record.snapshot.result = undefined
    const shouldQueue = this.runningOrWaitingCount() >= this.maxActive
    record.snapshot.status = shouldQueue ? 'queued' : 'running'
    record.snapshot.currentActivity = shouldQueue ? 'Ожидает свободного слота…' : 'Продолжает задачу…'
    this.activity(record, { id: randomUUID(), kind: 'message', text: `← Родитель: ${task}` })
    const config = board.getArtifact<ChatConfig>('config') || {}
    const tools = board.getArtifact<ToolBase[]>('parentAgentTools') || []
    const budget = board.getArtifact<RunBudget>('runBudget')
    if (shouldQueue) {
      record.pendingStart = { config, tools, budget, tokenLimit: record.pendingStart?.tokenLimit }
    } else {
      this.start(record, config, tools, budget)
    }
  }

  stop(id: string): boolean {
    const record = this.records.get(id)
    // The renderer receives nested updates on the root request's event channel.
    if (!record) return [...this.records.values()].some(item => item.nestedTeam?.stop(id))
    if (!isSubagentActiveStatus(record.snapshot.status)) return false
    if (record.snapshot.status === 'queued') {
      record.pendingStart = undefined
      record.snapshot.status = 'cancelled'
      record.snapshot.currentActivity = 'Остановлен'
      record.snapshot.result = 'Остановлен до запуска.'
      this.activity(record, { id: randomUUID(), kind: 'result', text: record.snapshot.result, status: 'completed' })
      return true
    }
    record.controller.abort()
    return true
  }

  cancelAll(): void {
    for (const record of this.records.values()) {
      if (isSubagentActiveStatus(record.snapshot.status)) this.stop(record.snapshot.id)
    }
  }

  async close(): Promise<void> {
    this.closed = true
    this.signal.removeEventListener('abort', this.onAbort)
    this.cancelAll()
    await Promise.allSettled([...this.records.values()].map(record => record.running))
  }

  async beforeFinal(signal: AbortSignal): Promise<string | undefined> {
    const hasMessages = this.parentInbox.length > 0 || this.parentObservations.length > 0
    if (!this.hasRunning() && !hasMessages) return undefined
    const outcome = await this.waitForCompletion(undefined, hasMessages ? 0 : 30000, signal)
    if (this.closed) return undefined
    const messages = this.consumeParentMessages()
    const agents = outcome.agents.map(({ id, name, role, status, result }) => ({ id, name, role, status, result }))
    return `Команда ещё работает или только что завершилась (${outcome.message}). Учти результаты и при необходимости дождись остальных через manage_agents.\n${messages.join('\n')}\nСостояние: ${JSON.stringify(agents)}`
  }

  async wait(id: string | undefined, timeoutMs: number, signal?: AbortSignal, wakeOnMessage = false): Promise<SubagentSnapshot[]> {
    if (id && !this.records.has(id)) throw new Error('Сабагент не найден в этой команде.')
    const done = (): boolean => {
      if (wakeOnMessage && this.parentInbox.some(msg => !id || msg.fromId === id)) return true
      if (id) {
        const item = this.records.get(id)
        return !item || !isSubagentActiveStatus(item.snapshot.status)
      }
      return !this.hasRunning()
    }
    if (!done() && !signal?.aborted && timeoutMs > 0) {
      await new Promise<void>(resolve => {
        const finish = (): void => {
          clearTimeout(timer)
          this.removeListener('update', onUpdate)
          signal?.removeEventListener('abort', finish)
          resolve()
        }
        const onUpdate = (): void => { if (done()) finish() }
        const timer = setTimeout(finish, Math.min(timeoutMs, 30000))
        this.on('update', onUpdate)
        signal?.addEventListener('abort', finish, { once: true })
        if (done() || signal?.aborted) finish()
      })
    }
    return this.list().filter(item => !id || item.id === id)
  }

  async waitForCompletion(id: string | undefined, timeoutMs: number, signal?: AbortSignal): Promise<TeamWaitOutcome> {
    if (id && !this.records.has(id)) throw new Error('Сабагент не найден в этой команде.')
    const targets = id
      ? [id]
      : [...this.records.values()].filter(r => isSubagentActiveStatus(r.snapshot.status)).map(r => r.snapshot.id)
    if (targets.length && this.detectWaitCycle('parent', targets)) {
      return {
        timedOut: false,
        deadlock: true,
        message: 'Обнаружено взаимное ожидание: выбранный агент ожидает ответа от родителя.',
        agents: this.list().filter(item => !id || item.id === id),
        recentMessages: this.listRecentMessages(20)
      }
    }
    this.waitingOn.set('parent', new Set(targets))
    let agents: SubagentSnapshot[]
    try {
      agents = await this.wait(id, timeoutMs, signal, true)
    } finally {
      this.waitingOn.delete('parent')
    }
    const stillActive = agents.some(item => isSubagentActiveStatus(item.status))
    const received = this.parentInbox.some(msg => !id || msg.fromId === id)
    return {
      timedOut: stillActive && !received,
      deadlock: false,
      message: !stillActive ? 'все выбранные задачи завершены' : received ? 'получено сообщение от агента' : 'ответ пока не получен',
      agents,
      recentMessages: this.listRecentMessages(20)
    }
  }
}

export class TeamMessageTool extends ToolBase {
  constructor(private readonly manager: SubagentManager, private readonly sender = 'parent') { super() }
  get name(): string { return 'team_message' }
  get description(): string { return 'Send a message to "parent" or an active teammate ID.' }
  get parameters(): Record<string, ToolParameterDef> {
    return {
      to: { type: 'string', description: 'Recipient ID or parent.', required: true },
      message: { type: 'string', description: 'Max 4000 chars.', required: true }
    }
  }
  getExecutionPolicy(): ToolExecutionPolicy { return { domain: 'agent', mutates: false, parallelSafe: false, cacheable: false, skipApproval: true, hideFromActivity: true } }
  async execute(raw: string): Promise<ToolResult> {
    try {
      const args = JSON.parse(raw) as Record<string, unknown>
      if (typeof args.to !== 'string' || typeof args.message !== 'string' || !args.message.trim() || args.message.length > MAX_MESSAGE_LENGTH) {
        throw new Error(`Укажите получателя и сообщение до ${MAX_MESSAGE_LENGTH} символов.`)
      }
      this.manager.send(this.sender, args.to, args.message.trim())
      return { formattedContent: 'Сообщение поставлено в очередь.', success: true }
    } catch (error) {
      return { formattedContent: error instanceof Error ? error.message : String(error), error: true }
    }
  }
}

export class TeamWaitTool extends ToolBase {
  constructor(private readonly manager: SubagentManager, private readonly waiterId: string) { super() }
  get name(): string { return 'team_wait' }
  get description(): string { return 'Wait briefly for reply from parent or teammate.' }
  get parameters(): Record<string, ToolParameterDef> {
    return {
      from_id: { type: 'string', description: 'Sender ID (optional).' },
      timeout_ms: { type: 'integer', description: 'Max 15000 ms.' }
    }
  }
  getExecutionPolicy(): ToolExecutionPolicy { return { domain: 'agent', mutates: false, parallelSafe: false, cacheable: false, skipApproval: true, hideFromActivity: true } }
  async execute(raw: string, _board: Blackboard, signal?: AbortSignal): Promise<ToolResult> {
    try {
      const args = JSON.parse(raw || '{}') as Record<string, unknown>
      const fromId = typeof args.from_id === 'string' && args.from_id.trim() ? args.from_id.trim() : undefined
      const timeoutMs = typeof args.timeout_ms === 'number' && Number.isFinite(args.timeout_ms) ? Math.max(0, args.timeout_ms) : 10000
      const outcome = await this.manager.waitForReply(this.waiterId, fromId, timeoutMs, signal)
      return { formattedContent: JSON.stringify(outcome), success: !outcome.deadlock, ...(outcome.deadlock ? { error: true } : {}) }
    } catch (error) {
      return { formattedContent: error instanceof Error ? error.message : String(error), error: true }
    }
  }
}

export class TeamControlTool extends ToolBase {
  constructor(
    private readonly manager: SubagentManager,
    private readonly child = false,
    private readonly nestedOnlyReadOnly = false,
    private readonly mode?: HarnessExperiments['team']
  ) { super() }
  get name(): string { return this.child ? 'team_list' : 'manage_agents' }
  get description(): string {
    if (this.child) return 'List teammates, IDs, and statuses.'
    return this.nestedOnlyReadOnly
      ? 'Spawn read-only helper subagents (explorer/reviewer, depth 2). Actions: spawn(task,role), list, wait, send, followup, stop.'
      : 'Manage independent tasks: explorer/reviewer (read-only), auditor (web + existing terminal output)' +
        (this.mode === 'parallel-read' ? '.' : this.mode === 'partitioned'
          ? ', worker (requires disjoint write_paths, parent verifies).' : ', worker (one writer at a time).')
  }
  getReadOnlyDefinition() {
    if (this.child || this.nestedOnlyReadOnly) return { description: this.description, parameters: this.parameters }
    const parameters = this.parameters
    delete parameters.write_paths
    parameters.role = { type: 'string', enum: ['explorer', 'reviewer', 'auditor'] }
    return { description: 'Manage read-only helpers. Auditors may inspect web and existing terminal output.', parameters }
  }
  get parameters(): Record<string, ToolParameterDef> {
    return this.child
      ? {}
      : {
          action: { type: 'string', enum: ['spawn', 'list', 'wait', 'send', 'followup', 'stop'], required: true },
          task: { type: 'string', description: 'For spawn/followup.' },
          role: { type: 'string', enum: this.nestedOnlyReadOnly ? ['explorer', 'reviewer']
            : this.mode === 'parallel-read' ? ['explorer', 'reviewer', 'auditor'] : ['explorer', 'reviewer', 'auditor', 'worker'] },
          ...(this.mode === 'partitioned' ? {
            write_paths: { type: 'array', minItems: 1, maxItems: 16, items: { type: 'string' }, description: 'Required for worker. Relative files or folders.' }
          } : {}),
          name: { type: 'string' },
          constraints: { type: 'array', items: { type: 'string' } },
          context: { type: 'string', description: 'Parent context (spawn).' },
          token_limit: { type: 'integer' },
          agent_id: { type: 'string', description: 'Omit to wait on all.' },
          agent_ids: { type: 'array', items: { type: 'string' } },
          message: { type: 'string' },
          timeout_ms: { type: 'integer', description: 'Max 30000 ms.' }
        }
  }
  getExecutionPolicy(): ToolExecutionPolicy { return { domain: 'agent', mutates: false, parallelSafe: false, cacheable: false, skipApproval: true, hideFromActivity: true } }
  async execute(raw: string, board: Blackboard, signal?: AbortSignal): Promise<ToolResult> {
    try {
      const a = JSON.parse(raw || '{}') as Record<string, unknown>
      const action = this.child ? 'list' : a.action
      let value: unknown
      const id = typeof a.agent_id === 'string' && a.agent_id.trim() ? a.agent_id.trim() : undefined
      const task = typeof a.task === 'string' ? a.task.trim() : ''
      if (action === 'spawn') {
        const requestedRole = a.role === undefined ? 'explorer' : String(a.role)
        if (!task || task.length > MAX_MESSAGE_LENGTH || !VALID_ROLES.has(requestedRole as SubagentRole)) {
          throw new Error(`Укажите задачу до ${MAX_MESSAGE_LENGTH} символов и роль explorer, reviewer, auditor или worker.`)
        }
        const constraints = Array.isArray(a.constraints) ? a.constraints.map(item => String(item).trim()).filter(Boolean) : undefined
        value = this.manager.spawn(task, requestedRole as SubagentRole, board, {
          writePaths: Array.isArray(a.write_paths) ? a.write_paths : undefined,
          name: typeof a.name === 'string' ? a.name : undefined,
          constraints,
          context: typeof a.context === 'string' ? a.context : undefined,
          tokenLimit: typeof a.token_limit === 'number' ? a.token_limit : undefined
        })
      } else if (action === 'list') {
        const agents = this.manager.list().map(({ activities, messages, ...agent }) => ({
          ...agent,
          lastActivity: activities.at(-1)?.text,
          messageCount: messages?.length ?? 0
        }))
        value = this.child ? agents : { agents, recentMessages: this.manager.listRecentMessages(20) }
      } else if (action === 'wait') {
        const timeoutMs = typeof a.timeout_ms === 'number' && Number.isFinite(a.timeout_ms) ? Math.max(0, a.timeout_ms) : 30000
        const outcome = await this.manager.waitForCompletion(id, timeoutMs, signal)
        value = {
          ...outcome,
          agents: outcome.agents.map(({ activities, messages, ...agent }) => ({
            ...agent,
            lastActivity: activities.at(-1)?.text,
            messageCount: messages?.length ?? 0
          }))
        }
      } else if (action === 'send') {
        const recipients = Array.isArray(a.agent_ids)
          ? a.agent_ids.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(item => item.trim())
          : id ? [id] : []
        if (!recipients.length || typeof a.message !== 'string' || !a.message.trim() || a.message.length > MAX_MESSAGE_LENGTH) {
          throw new Error(`Укажите agent_id или agent_ids и сообщение до ${MAX_MESSAGE_LENGTH} символов.`)
        }
        const sent = this.manager.send('parent', recipients, a.message.trim())
        value = `Сообщение поставлено в очередь (${sent.length}).`
      } else if (action === 'followup') {
        if (!id || !task || task.length > MAX_MESSAGE_LENGTH) {
          throw new Error(`Укажите agent_id и задачу до ${MAX_MESSAGE_LENGTH} символов.`)
        }
        this.manager.followup(id, task, board)
        value = 'Агент продолжает работу.'
      } else if (action === 'stop') {
        if (!id || !this.manager.stop(id)) throw new Error('Активный агент не найден.')
        value = 'Агент останавливается.'
      } else {
        throw new Error('Неизвестное действие команды.')
      }
      return { formattedContent: typeof value === 'string' ? value : JSON.stringify(value), success: true }
    } catch (error) {
      return { formattedContent: error instanceof Error ? error.message : String(error), error: true }
    }
  }
}
