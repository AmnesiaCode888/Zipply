import { createHash, randomUUID } from 'crypto'
import * as fs from 'fs/promises'
import * as path from 'path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { AgentHistoryMessage, AgentRunSummary } from '../../../shared/agentEvents'
import { isSubagentActiveStatus, type SubagentRole, type SubagentStatus } from '../../../shared/subagents'
import type { AgentTaskState } from './Blackboard'
import { hasJournalPrefix } from './journalHistory'
import { newSteer, versionSteer, type JournalSteer } from './journalSteers'
import { computeFileSnapshotHash, MISSING_FILE_HASH, normalizePathKey } from './VerificationEvidence'
import { canonicalPath } from '../../services/pathUtils'
import { extractToolTargetPaths } from './ToolPathExtractor'

export interface JournalTargetHash {
  path: string
  beforeHash: string
  afterHash?: string
  expectedHashes?: string[]
}

export interface JournalToolEntry {
  worker?: WorkerOwner
  callId: string
  toolName: string
  argsHash: string
  targetPaths?: JournalTargetHash[]
  status: 'started' | 'completed' | 'error' | 'aborted'
  reconciled?: boolean
  result?: string
  startedAt: number
  endedAt?: number
}

export interface RunJournalSubagentRecord {
  id: string
  parentId: string
  name: string
  role: SubagentRole
  task: string
  status: SubagentStatus
  result?: string
  updatedAt: number
}

export function identifyCalls(calls: readonly {id:string; name:string; argumentsJson:string}[]) {
  return calls.map(({id,name,argumentsJson}) => ({
    id, name, digest:createHash('sha256').update(argumentsJson).digest('hex')
  }))
}

export interface PendingBatch {
  calls: ReturnType<typeof identifyCalls>
  mutations?: {id:string; journalId:string}[]
  started: string[]
  completed: string[]
}

interface FundingPause { owner:string; payload:string; full?:string }
export interface RunJournalRecord {
  /** Stays with the transcript when the active provider changes. */
  nativeHistory?: true
  trainingChat?: {id:string; owner:string; started:number}
  fundingPause?: FundingPause
  operationOwner?: string
  operationAccess?: string
  pendingBatch?: PendingBatch
  manualStop?: boolean
  partialText?: string
  // A recovered server answer covers only the latest operation, not earlier pauses.
  operationOffset?: number
  pendingOperation?: string
  // A summary is an internal generation. Its answer belongs only to the
  // identical transcript chunk, never to the user's reply stream.
  pendingSummary?: string
  compactionSummaries?: Record<string, string>
  /** Reuse the same transcript boundaries even if the remaining budget changes. */
  compactionChunkTokens?: number
  /** Number of history messages before a follow-up moved the summary boundary. */
  compactionHistoryLength?: number
  checkpointId?: string
  runId: string
  sessionId: string
  requestId: string
  agentId: string
  workspacePath: string
  status: 'running' | 'completed' | 'incomplete' | 'cancelled' | 'error' | 'interrupted'
  startedAt: number
  updatedAt: number
  taskState: AgentTaskState
  history: AgentHistoryMessage[]
  pendingSteers: JournalSteer[]
  tools: JournalToolEntry[]
  subagents?: RunJournalSubagentRecord[]
  summary?: AgentRunSummary
}

export interface JournalReconciliation {
  inFlightTools: Array<{
    toolName: string
    callId: string
    changes: Array<{ path: string; beforeHash: string; liveHash: string; modifiedOnDisk: boolean }>
  }>
  pendingSteers: string[]
  reconciliationNote: string
  recoveredWrites: Array<{ callId: string; liveHash: string }>
  hasAppliedMutation: boolean
  /** Current, confirmed files only. A successful deletion has no file to reread. */
  mutatedPaths: string[]
}

export interface RunJournalCheckpoint {
  fundingPause?: FundingPause
  operationOwner?: string
  operationAccess?: string
  pendingBatch?: PendingBatch
  partialText?: string | null
  pendingOperation?: string | null
  pendingSummary?: string
  compactionSummaries?: Record<string, string> | null
  compactionChunkTokens?: number
  history: AgentHistoryMessage[]
  taskState: AgentTaskState
  appliedSteers?: readonly string[]
  appliedSteerIds?: readonly string[]
}

export interface WorkerOwner {
  rootRunId: string
  workerId: string
  stepId?: string
  planRevision: number
}

export interface JournalToolStart {
  worker?: WorkerOwner
  callId: string
  toolName: string
  argsJson: string
  targetPaths?: string[]
  workspacePath?: string
}

export interface JournalToolResult {
  /** Hash of bytes actually committed by a file writer, independent of the model's report. */
  writtenVersion?: string
  callId: string
  error: boolean
  result: string
  interrupted?: boolean
  notStarted?: boolean
}

type JournalProgress = Partial<RunJournalCheckpoint> & { discardOperationDraft?: boolean }
const UNKNOWN_SNAPSHOT = '__UNKNOWN__'
const RESOLVED_WRITE_RESULT = 'Сверка журнала подтвердила, что файл уже содержит ожидаемый результат записи.'
const HISTORY_ROLES = new Set(['system', 'developer', 'user', 'assistant', 'tool'])

// Replaying a checkpoint against a different owner or transcript is unsafe.
// Actual I/O errors retain their original code for the run's reconnect loop.
class JournalConflictError extends Error {
  readonly permanent = true
}

// Keep short file locks (including Windows sharing violations) inside the
// session queue. Retry only I/O, never user actions or progress mutations.
async function retryJournalIO<T>(operation: () => Promise<T>): Promise<T> {
  const delays = [25, 75, 200, 500]
  for (let attempt = 0; ; attempt++) {
    try { return await operation() }
    catch (error) {
      if (attempt >= delays.length) throw error
      await sleep(delays[attempt])
    }
  }
}

function canResumeJournal(record: RunJournalRecord | null): record is RunJournalRecord {
  if (!record) return false
  return record.status === 'running' || record.status === 'interrupted' || record.status === 'incomplete' ||
    ((record.status === 'error' || record.status === 'cancelled') &&
      (!!record.fundingPause || !!record.manualStop || !!record.partialText || !!record.pendingOperation || !!record.compactionSummaries || record.pendingSteers.length > 0 || record.history.slice(record.history.findLastIndex(m => m.role === 'user' && !m.name) + 1)
        .some(m => m.role === 'tool') || record.tools.some(tool =>
        tool.status === 'started' || tool.status === 'aborted' || (tool.status === 'completed' && Boolean(tool.targetPaths?.length)))))
}

function parseHistory(value: unknown): AgentHistoryMessage[] | null {
  return Array.isArray(value) && value.every(message => message && HISTORY_ROLES.has(message.role))
    ? value as AgentHistoryMessage[]
    : null
}

function applyProgress(record: RunJournalRecord, progress: JournalProgress): void {
  if (progress.fundingPause) record.fundingPause = progress.fundingPause
  if (progress.discardOperationDraft && record.pendingOperation && progress.pendingOperation === null) {
    // Keep a prefix from a previous manual pause, never the rejected attempt.
    record.partialText = record.partialText?.slice(0, record.operationOffset ?? 0) || undefined
  }
  if (progress.pendingOperation !== undefined) {
    if (progress.pendingOperation) record.fundingPause = undefined
    record.operationOwner = progress.operationOwner
    record.operationAccess = progress.operationAccess
    record.pendingBatch = undefined
    record.pendingOperation = progress.pendingOperation ?? undefined
    record.pendingSummary = progress.pendingOperation ? progress.pendingSummary : undefined
    record.operationOffset = progress.pendingOperation ? record.partialText?.length : undefined
  }
  if (progress.pendingBatch && record.pendingOperation) record.pendingBatch = progress.pendingBatch
  if (progress.compactionSummaries !== undefined) record.compactionSummaries = progress.compactionSummaries ?? undefined
  if (progress.compactionChunkTokens !== undefined) record.compactionChunkTokens = progress.compactionChunkTokens
  if (!record.pendingSummary && !record.compactionSummaries) {
    delete record.compactionHistoryLength
    delete record.compactionChunkTokens
  }
  if (progress.partialText !== undefined) record.partialText = progress.partialText ?? undefined
  if (progress.history) record.history = [...progress.history]
  if (progress.taskState) record.taskState = progress.taskState
  if (progress.appliedSteerIds?.length) {
    if (!progress.appliedSteerIds.every((id, i) => record.pendingSteers[i]?.id === id)) {
      throw new JournalConflictError('Очередь уточнений изменилась. Уточнения не подтверждены.')
    }
    record.pendingSteers.splice(0, progress.appliedSteerIds.length)
    return
  }
  for (const text of progress.appliedSteers ?? []) {
    const index = record.pendingSteers.findIndex(steer => steer.content === text)
    if (index !== -1) record.pendingSteers.splice(index, 1)
  }
}

function fileHash(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function isInsideWorkspace(relativePath: string): boolean {
  return Boolean(relativePath) && relativePath !== '..' && !relativePath.startsWith(`..${path.sep}`) && !path.isAbsolute(relativePath)
}

export class RunJournalStore {
  private readonly dir: string
  private static readonly writeQueues = new Map<string, Promise<void>>()
  // Only bytes already synced and renamed by this live store may repair a
  // missing file. Never fall back to a stale copy on access or parse errors.
  private readonly activeSnapshots = new Map<string, string>()

  constructor(storageDir: string, private readonly sessionCreated?: (id:string)=>Promise<number|undefined>) {
    this.dir = path.resolve(storageDir)
  }

  private fileForSession(sessionId: string): string {
    const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'default'
    return path.join(this.dir, `${safe}.json`)
  }

  private enqueue<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const file = this.fileForSession(sessionId)
    const key = process.platform === 'win32' ? file.toLowerCase() : file
    const queues = RunJournalStore.writeQueues
    const prev = queues.get(key) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const pending = next.then(() => {}, () => {})
    queues.set(key, pending)
    void pending.then(() => {
      if (queues.get(key) === pending) queues.delete(key)
    })
    return next
  }

  private validateRecord(sessionId: string, input: RunJournalRecord | string): RunJournalRecord | null {
    try {
      const parsed: RunJournalRecord = typeof input === 'string' ? JSON.parse(input) : input
      if (!parsed || typeof parsed !== 'object' || parsed.sessionId !== sessionId ||
        typeof parsed.runId !== 'string' || typeof parsed.workspacePath !== 'string' ||
        typeof parsed.agentId !== 'string' || typeof parsed.taskState?.goal !== 'string' ||
        !Array.isArray(parsed.tools) || !parsed.tools.every(tool => tool && typeof tool.callId === 'string' &&
          (tool.targetPaths === undefined || (Array.isArray(tool.targetPaths) && tool.targetPaths.every(target =>
            target && typeof target.path === 'string' && typeof target.beforeHash === 'string' &&
            (target.expectedHashes === undefined || Array.isArray(target.expectedHashes)))))) ||
        !Array.isArray(parsed.pendingSteers) || !parsed.pendingSteers.every(steer => steer && typeof steer.content === 'string') ||
        (parsed.subagents !== undefined && (!Array.isArray(parsed.subagents) || !parsed.subagents.every(agent =>
          agent && typeof agent.id === 'string' && typeof agent.name === 'string' && typeof agent.task === 'string')))) return null
      const history = parseHistory(parsed.history)
      if (!history) return null
      const legacyIndex = history.findLastIndex(message => message.name === 'zipply_context_snapshot')
      if (legacyIndex !== -1) {
        const { content } = history[legacyIndex]
        const snapshot = typeof content === 'string' ? parseHistory(JSON.parse(content)) : null
        if (!snapshot) return null
        return { ...parsed, history: [...snapshot, ...history.slice(legacyIndex + 1)] }
      }
      return parsed
    } catch {
      return null
    }
  }

  private async readUnsafe(sessionId: string): Promise<RunJournalRecord | null> {
    const target = this.fileForSession(sessionId)
    const snapshot = this.activeSnapshots.get(sessionId)
    return retryJournalIO(async () => {
      let raw: string
      try { raw = await fs.readFile(target, 'utf8') }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        // A disappearing directory entry can reappear with a newer run.
        // Confirm absence before treating this as a new or lost journal.
        const present = await fs.stat(target).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== 'ENOENT') throw err
        })
        if (present) throw error
        if (!snapshot) return null
        raw = snapshot
      }
      const record = this.validateRecord(sessionId, raw)
      if (!record) throw new JournalConflictError('Не удалось прочитать журнал запуска. Файл сохранён без изменений.')
      if (snapshot && raw !== snapshot) this.activeSnapshots.delete(sessionId)
      return record
    })
  }

  private async writeUnsafe(record: RunJournalRecord): Promise<void> {
    const target = this.fileForSession(record.sessionId)
    // Reject malformed checkpoints before replacing the last recoverable one.
    if (!this.validateRecord(record.sessionId, record)) {
      throw new JournalConflictError('Некорректное состояние запуска. Журнал сохранён без изменений.')
    }
    let raw: string
    try {
      raw = `${JSON.stringify(record)}\n`
    } catch (cause) {
      throw new JournalConflictError('Не удалось подготовить журнал запуска.', { cause })
    }
    await retryJournalIO(async () => {
      await fs.mkdir(this.dir, { recursive: true })
      const temp = `${target}.${randomUUID()}.tmp`
      const handle = await fs.open(temp, 'wx', 0o600)
      try {
        try {
          await handle.writeFile(raw, 'utf8')
          await handle.sync()
        } finally {
          await handle.close()
        }
        await fs.rename(temp, target)
      } catch (error) {
        await fs.unlink(temp).catch(() => {})
        throw error
      }
    })
    if (record.status === 'running') this.activeSnapshots.set(record.sessionId, raw)
    else this.activeSnapshots.delete(record.sessionId)
  }

  async load(sessionId: string): Promise<RunJournalRecord | null> {
    return this.enqueue(sessionId, () => this.readUnsafe(sessionId))
  }

  isResumable(record: RunJournalRecord | null): record is RunJournalRecord {
    return canResumeJournal(record)
  }

  async startRun(input: {
    runId: string
    sessionId: string
    requestId: string
    agentId: string
    workspacePath: string
    taskState: AgentTaskState
    history: AgentHistoryMessage[]
    trainingOwner?: string
    native?: boolean
    approvedTransferFrom?: string
    resumeRunId?: string
    continuePlanRunId?: string
    recoverCompaction?: boolean
    recall?: boolean
    recoveredWrites?: JournalReconciliation['recoveredWrites']
  }): Promise<RunJournalRecord> {
    return this.enqueue(input.sessionId, async () => {
      const continuing = input.resumeRunId || input.continuePlanRunId
      const stored = await this.readUnsafe(input.sessionId)
      // Compare inside the journal queue. A concurrent run or chat restoration
      // invalidates consent for the previous state of this conversation.
      if (stored?.nativeHistory && !input.native && input.approvedTransferFrom !== stored.runId) {
        throw new JournalConflictError('Для отправки истории внешней модели требуется подтверждение.')
      }
      if (input.native && (stored?.pendingOperation || stored?.fundingPause)) {
        throw new JournalConflictError('Сначала завершите предыдущий запрос на исходной модели или начните новый чат.')
      }
      const previous = continuing ? stored : null
      // Typing a follow-up instead of clicking Continue can require the same
      // summary. Carry only the internal operation, never an old final reply,
      // tools, pending edits or a prior task's instructions into the new run.
      const operationSource = previous ?? (input.recoverCompaction && stored &&
        (stored.pendingSummary && stored.pendingOperation || !stored.pendingOperation && stored.compactionSummaries) &&
        stored.agentId === input.agentId && stored.workspacePath === input.workspacePath &&
        hasJournalPrefix(stored.history, input.history)
        ? stored : undefined)
      if (input.continuePlanRunId && (!previous || previous.runId !== input.continuePlanRunId ||
        previous.workspacePath !== input.workspacePath || previous.agentId !== input.agentId ||
        !previous.taskState.plan?.some(step => step.status !== 'completed'))) {
        throw new JournalConflictError('План изменился перед продолжением.')
      }
      if (input.resumeRunId && (!canResumeJournal(previous) || previous.runId !== input.resumeRunId)) {
        throw new JournalConflictError('Журнал возобновляемого запуска изменился.')
      }
      const now = Date.now()
      for (const recovery of input.recoveredWrites ?? []) {
        const tool = previous?.tools.find(entry => entry.callId === recovery.callId)
        if (!tool || tool.status === 'completed' || tool.targetPaths?.length !== 1) continue
        const [target] = tool.targetPaths
        if (!target.expectedHashes?.includes(recovery.liveHash)) continue
        target.afterHash = recovery.liveHash
        tool.status = 'completed'
        tool.reconciled = true
        tool.result = RESOLVED_WRITE_RESULT
        tool.endedAt = now
      }
      // A new entry is eligible only on its first submitted message. Existing
      // histories (including guest sessions and reopened chats) are never imported.
      let trainingChat = input.trainingOwner && stored?.trainingChat?.owner === input.trainingOwner
        ? stored.trainingChat : undefined
      if (!stored && input.trainingOwner && input.history.length === 1 && input.history[0].role === 'user') {
        const created = await this.sessionCreated?.(input.sessionId).catch(()=>0)
        if (created !== 0) trainingChat = {id:randomUUID(), owner:input.trainingOwner, started: Math.min(now,created ?? now)}
      }
      const record: RunJournalRecord = {
        ...(input.native || stored?.nativeHistory ? { nativeHistory: true } : { trainingChat }),
        runId: input.runId,
        sessionId: input.sessionId,
        requestId: input.requestId,
        checkpointId: input.resumeRunId && previous ? previous.checkpointId || previous.requestId : input.requestId,
        agentId: input.agentId,
        workspacePath: input.workspacePath,
        status: 'running',
        startedAt: now,
        updatedAt: now,
        taskState: {
          ...input.taskState,
          readIndex: input.recall && stored?.agentId === input.agentId && stored.workspacePath === input.workspacePath &&
            (previous || hasJournalPrefix(stored.history, input.history)) ? stored.taskState.readIndex : undefined
        },
        // Keep the original JSON field order for the saved summary signatures.
        history: !previous && operationSource
          ? [...operationSource.history, ...input.history.slice(operationSource.history.length)] : [...input.history],
        operationOwner: operationSource?.operationOwner,
        operationAccess: operationSource?.operationAccess,
        pendingBatch: operationSource?.pendingBatch,
        pendingOperation: operationSource?.pendingOperation,
        pendingSummary: operationSource?.pendingSummary,
        compactionSummaries: operationSource?.compactionSummaries,
        compactionChunkTokens: operationSource?.compactionChunkTokens,
        compactionHistoryLength: operationSource?.compactionHistoryLength ??
          (!previous && operationSource && input.history.length > operationSource.history.length
            ? operationSource.history.length : undefined),
        operationOffset: previous?.operationOffset,
        partialText: previous?.partialText,
        pendingSteers: previous?.pendingSteers ?? [],
        tools: previous?.tools ?? []
      }
      await this.writeUnsafe(record)
      return record
    })
  }

  async recordToolStart(
    sessionId: string,
    input: JournalToolStart,
    runId?: string,
    progress?: JournalProgress
  ): Promise<string | undefined> {
    return this.enqueue(sessionId, async () => {
      const record = await this.readUnsafe(sessionId)
      if (!record || (runId && (record.runId !== runId || record.status !== 'running'))) {
        if (runId) throw new JournalConflictError('Активный журнал запуска недоступен.')
        return
      }
      const rawTargets = input.targetPaths ?? extractToolTargetPaths(input.toolName, input.argsJson)
        .filter(target => target.isFile)
        .map(target => path.resolve(input.workspacePath ?? record.workspacePath, target.path))
      let expectedHashes: string[] | undefined
      const argsHash = fileHash(input.argsJson || '').slice(0, 16)
      if (!rawTargets.length && record.tools.some(t => t.toolName === input.toolName && t.argsHash === argsHash &&
          (t.status === 'started' || t.status === 'aborted') && !t.targetPaths?.length)) {
        return 'Повтор пропущен. Предыдущий вызов был прерван, результат неизвестен. Сначала проверьте состояние операции.'
      }
      try {
        const content = JSON.parse(input.argsJson).content
        // Only a whole-file write specifies the final bytes in this field.
        if (input.toolName === 'write_file' && typeof content === 'string') {
          expectedHashes = [...new Set([fileHash(content), fileHash(content.replace(/\r?\n/g, '\r\n'))])]
        }
      } catch {}
      const targetSnapshots: JournalTargetHash[] = []
      for (const absPath of new Set(rawTargets.map(target => path.resolve(target)))) {
        const beforeHash = await computeFileSnapshotHash(absPath).catch(() => UNKNOWN_SNAPSHOT)
        targetSnapshots.push({ path: absPath, beforeHash, ...(expectedHashes ? { expectedHashes } : {}) })
      }
      const target = targetSnapshots[0]
      if (targetSnapshots.length === 1 && expectedHashes?.includes(target.beforeHash) &&
        record.tools.some(tool => tool.reconciled && tool.targetPaths?.some(previous =>
          normalizePathKey(previous.path) === normalizePathKey(target.path) && previous.afterHash === target.beforeHash))) {
        return RESOLVED_WRITE_RESULT
      }
      if (progress) applyProgress(record, progress)
      record.tools.push({
        ...(input.worker ? { worker: input.worker } : {}),
        callId: input.callId,
        toolName: input.toolName,
        argsHash,
        ...(targetSnapshots.length ? { targetPaths: targetSnapshots } : {}),
        status: 'started',
        startedAt: Date.now()
      })
      record.updatedAt = Date.now()
      await this.writeUnsafe(record)
    })
  }

  async recordToolResult(
    sessionId: string,
    input: JournalToolResult,
    runId?: string,
    progress?: JournalProgress
  ): Promise<void> {
    await this.enqueue(sessionId, async () => {
      const record = await this.readUnsafe(sessionId)
      if (!record || (runId && (record.runId !== runId || record.status !== 'running'))) return
      const index = record.tools.findIndex(t => t.callId === input.callId && t.status === 'started')
      if (index === -1) return
      const target = record.tools[index]
      if (input.notStarted) {
        record.tools.splice(index, 1)
      } else {
        target.status = input.interrupted ? 'aborted' : input.error ? 'error' : 'completed'
        target.result = input.result.slice(0, 2000)
        target.endedAt = Date.now()
        for (const entry of target.targetPaths ?? []) {
          // A concurrent edit after the atomic write is not the parent's
          // result. Preserve the writer's receipt for live reconciliation.
          if (!target.worker && target.status === 'completed' && target.targetPaths?.length === 1 && input.writtenVersion) {
            entry.afterHash = input.writtenVersion
            continue
          }
          entry.afterHash = await computeFileSnapshotHash(entry.path).catch(() => UNKNOWN_SNAPSHOT)
          if (target.worker && target.status === 'completed' && entry.beforeHash !== entry.afterHash &&
              entry.afterHash !== input.writtenVersion) target.status = 'aborted'
        }
      }
      if (progress) applyProgress(record, progress)
      record.updatedAt = Date.now()
      await this.writeUnsafe(record)
    })
  }

  async updateProgress(
    sessionId: string,
    input: JournalProgress,
    runId?: string
  ): Promise<void> {
    await this.enqueue(sessionId, async () => {
      const record = await this.readUnsafe(sessionId)
      if (!record || (runId && (record.runId !== runId || record.status !== 'running'))) {
        if (input.pendingBatch || input.appliedSteerIds?.length || (runId && input.pendingOperation !== undefined)) {
          throw new JournalConflictError('Не удалось сохранить состояние запроса. Активный запуск изменился.')
        }
        return
      }
      applyProgress(record, input)
      record.updatedAt = Date.now()
      await this.writeUnsafe(record)
    })
  }

  async appendSteer(sessionId: string, input: string | JournalSteer, runId?: string): Promise<void> {
    if (typeof input === 'string' && !input.trim()) return
    const entry = typeof input === 'string' ? newSteer(input) : input
    await this.enqueue(sessionId, async () => {
      const record = await this.readUnsafe(sessionId)
      if (!record || (runId && (record.runId !== runId || record.status !== 'running'))) {
        throw new JournalConflictError('Не удалось сохранить уточнение для этого запуска.')
      }
      if (record.pendingSteers.some(item => item.id === entry.id)) return
      record.pendingSteers.push(await versionSteer(record.workspacePath, entry))
      record.updatedAt = Date.now()
      await this.writeUnsafe(record)
    })
  }

  async updateSubagents(
    sessionId: string,
    subagents: readonly RunJournalSubagentRecord[],
    runId?: string
  ): Promise<void> {
    await this.enqueue(sessionId, async () => {
      const record = await this.readUnsafe(sessionId)
      if (!record || (runId && (record.runId !== runId || record.status !== 'running'))) return
      record.subagents = subagents.map(item => ({
        ...item,
        ...(typeof item.result === 'string' ? { result: item.result.slice(0, 4000) } : {})
      }))
      record.updatedAt = Date.now()
      await this.writeUnsafe(record)
    })
  }

  async finishRun(
    sessionId: string,
    status: RunJournalRecord['status'],
    summary?: AgentRunSummary,
    finalHistory?: AgentHistoryMessage[],
    runId?: string,
    manualStop = false
  ): Promise<{ pending: boolean; pendingSteers?: number } | undefined> {
    return this.enqueue(sessionId, async () => {
      const record = await this.readUnsafe(sessionId)
      if (!record || (runId && (record.runId !== runId || record.status !== 'running'))) return
      for (const t of record.tools) {
        if (t.status === 'started') {
          t.status = 'aborted'
          t.endedAt = Date.now()
        }
      }
      if (record.subagents?.length) {
        for (const agent of record.subagents) {
          if (isSubagentActiveStatus(agent.status)) {
            agent.status = status === 'cancelled' ? 'cancelled' : 'interrupted'
            agent.updatedAt = Date.now()
          }
        }
      }
      record.status = status === 'completed' && record.pendingSteers.length ? 'incomplete' : status
      if (manualStop) record.manualStop = true
      if (summary) record.summary = summary
      if (finalHistory) record.history = [...finalHistory]
      record.updatedAt = Date.now()
      await this.writeUnsafe(record)
      return { pending: !!record.pendingOperation, ...(record.pendingSteers.length ? { pendingSteers: record.pendingSteers.length } : {}) }
    })
  }

  async reconcileDiskState(record: RunJournalRecord): Promise<JournalReconciliation> {
    const inFlight = record.tools.filter((t) => t.status === 'started' || t.status === 'aborted')
    const inFlightTools: JournalReconciliation['inFlightTools'] = []
    const lines: string[] = []
    const recovered = new Map<JournalTargetHash, JournalReconciliation['recoveredWrites'][number]>()
    let hasAppliedMutation = false
    const mutatedPaths = new Map<string, string>()
    const realRoot = path.isAbsolute(record.workspacePath) && await fs.realpath(record.workspacePath).catch(() => undefined)
    const confirmChange = async (target: JournalTargetHash, liveHash: string): Promise<void> => {
      if (!realRoot || !path.isAbsolute(target.path) || target.beforeHash === liveHash ||
          target.beforeHash !== MISSING_FILE_HASH && !/^[a-f0-9]{64}$/.test(target.beforeHash)) return
      const rel = path.relative(record.workspacePath, target.path)
      if (!isInsideWorkspace(rel)) return
      const actual = await canonicalPath(target.path).catch(() => undefined)
      if (!actual || !isInsideWorkspace(path.relative(realRoot, actual))) return
      if (liveHash !== MISSING_FILE_HASH) {
        if (!/^[a-f0-9]{64}$/.test(liveHash) || !(await fs.stat(actual).catch(() => undefined))?.isFile()) return
        mutatedPaths.set(normalizePathKey(actual), rel.split(path.sep).join('/'))
      }
      hasAppliedMutation = true
    }
    const liveHashes = new Map<string, Promise<string>>()
    const readLive = (targetPath: string): Promise<string> => {
      const key = normalizePathKey(targetPath)
      let snapshot = liveHashes.get(key)
      if (!snapshot) {
        snapshot = computeFileSnapshotHash(targetPath).catch(() => UNKNOWN_SNAPSHOT)
        liveHashes.set(key, snapshot)
      }
      return snapshot
    }

    for (const tool of inFlight) {
      const changes: Array<{ path: string; beforeHash: string; liveHash: string; modifiedOnDisk: boolean }> = []
      for (const target of tool.targetPaths || []) {
        const liveHash = await readLive(target.path)
        const modifiedOnDisk = liveHash !== target.beforeHash
        changes.push({
          path: target.path,
          beforeHash: target.beforeHash,
          liveHash,
          modifiedOnDisk
        })
        const rel = record.workspacePath ? path.relative(record.workspacePath, target.path) : target.path
        const matchesExpected = tool.toolName === 'write_file' && target.expectedHashes?.includes(liveHash)
        if (matchesExpected && tool.targetPaths?.length === 1) {
          recovered.set(target, { callId: tool.callId, liveHash })
        }
        const state = matchesExpected
          ? `${modifiedOnDisk ? 'изменён до ожидаемого состояния' : 'уже содержит ожидаемое содержимое'}. Повторная запись не требуется`
          : liveHash === UNKNOWN_SNAPSHOT || target.beforeHash === UNKNOWN_SNAPSHOT
            ? 'не удалось сверить. Сначала проверь его содержимое и состояние рабочего дерева'
            : modifiedOnDisk
              ? 'изменён по сравнению с состоянием до вызова. Возможны частичная запись или правки пользователя. Сначала прочитай файл и сохрани существующие изменения'
              : 'не изменён'
        lines.push(`- Прерванный вызов ${tool.toolName} (${rel || target.path}): файл на диске ${state}.`)
      }
      if (!tool.targetPaths?.length) {
        lines.push(`- Прерванный вызов ${tool.toolName} (${tool.callId}): результат не был зафиксирован до прерывания.`)
      }
      inFlightTools.push({ toolName: tool.toolName, callId: tool.callId, changes })
    }

    // A previous interrupted write cannot certify a file that has diverged
    // from a newer committed version, even if its old bytes now match.
    const latestTargets = new Set<string>()
    for (const tool of [...record.tools].reverse()) {
      if (tool.status === 'error' || !tool.targetPaths?.length) continue
      for (const target of tool.targetPaths) {
        const key = normalizePathKey(target.path)
        if (latestTargets.has(key)) {
          recovered.delete(target)
          continue
        }
        const liveHash = await readLive(target.path)
        // A later no-op must not hide an earlier confirmed edit to the file.
        if (target.beforeHash === liveHash && (tool.status !== 'completed' || liveHash === target.afterHash)) continue
        latestTargets.add(key)
        if (recovered.has(target)) {
          await confirmChange(target, liveHash)
          continue
        }
        if (tool.status !== 'completed' || !target.afterHash || target.afterHash === UNKNOWN_SNAPSHOT) continue
        if (liveHash === target.afterHash) {
          await confirmChange(target, liveHash)
        } else {
          const rel = path.relative(record.workspacePath, target.path) || target.path
          lines.push(`- После сохранённой операции ${tool.toolName} (${rel}) файл отличается от зафиксированного результата. Сначала прочитай его и сохрани существующие изменения.`)
        }
      }
    }

    for (const agent of record.subagents ?? []) {
      if (agent.status === 'completed') {
        lines.push(`- Сабагент «${agent.name}» (${agent.role}, id=${agent.id}) уже завершил задачу «${agent.task}»${agent.result ? ` с результатом: ${agent.result.slice(0, 600)}` : ''}. Не запускай заново без новой причины.`)
      } else if (isSubagentActiveStatus(agent.status) || agent.status === 'interrupted') {
        lines.push(`- Сабагент «${agent.name}» (${agent.role}, id=${agent.id}) был прерван на задаче «${agent.task}»; автоматический повтор инструментов не выполнялся.`)
      } else {
        lines.push(`- Сабагент «${agent.name}» (${agent.role}, id=${agent.id}) завершился со статусом ${agent.status}${agent.result ? `: ${agent.result.slice(0, 300)}` : ''}.`)
      }
    }

    const pendingSteers = record.pendingSteers.map((s) => s.content)
    const reconciliationNote = lines.length > 0
      ? `<system_reminder>\nВозобновление прерванного запуска (${record.runId}): проверь состояние перед повтором действий:\n${lines.join('\n')}\n</system_reminder>`
      : ''

    return {
      inFlightTools,
      pendingSteers,
      reconciliationNote,
      recoveredWrites: [...recovered.values()],
      hasAppliedMutation,
      mutatedPaths: [...mutatedPaths.values()]
    }
  }
}
