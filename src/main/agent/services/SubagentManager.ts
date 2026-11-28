import { EventEmitter } from 'events'
import { randomUUID } from 'crypto'
import * as fs from 'fs/promises'
import * as fsSync from 'fs'
import * as path from 'path'
import type { AgentEvent, AgentRunCheck, AgentUsage, AgentVerificationStatus } from '../../../shared/agentEvents'
import type { SubagentEvent, SubagentRole, SubagentSnapshot, SubagentStatus } from '../../../shared/subagents'

export type { SubagentRole, SubagentSnapshot, SubagentStatus } from '../../../shared/subagents'

export interface SubagentScope {
  rootRunId?: string
  senderId?: number
  sessionId?: string
}

export interface SubagentRunResult {
  summary?: string
  error?: string
  rounds?: number
  toolCallsCount?: number
  usage?: AgentUsage
  verificationStatus?: AgentVerificationStatus
  checks?: AgentRunCheck[]
  resultData?: Record<string, unknown>
}

export interface SubagentSpawnInput {
  rootRunId: string
  parentId?: string
  senderId?: number
  sessionId?: string
  role: SubagentRole
  task: string
  parentAbortSignal?: AbortSignal
  run: (context: {
    id: string
    signal: AbortSignal
    consumeSteers: () => string[]
  }) => Promise<SubagentRunResult>
  onTerminal?: (status: SubagentStatus, result?: SubagentRunResult) => Promise<SubagentRunResult | void> | SubagentRunResult | void
}

interface InternalSubagent {
  snapshot: SubagentSnapshot
  senderId?: number
  intent?: 'interrupt' | 'stop'
  parentAbortSignal?: AbortSignal
  parentAbortListener?: () => void
  controller?: AbortController
  run: SubagentSpawnInput['run']
  onTerminal?: SubagentSpawnInput['onTerminal']
  steers: string[]
  events: AgentEvent[]
  persisted?: boolean
  finalized: boolean
}

interface PersistedSessionSubagents {
  version: 1
  sessionId: string
  items: Array<{
    snapshot: SubagentSnapshot
    events: AgentEvent[]
  }>
}

const TERMINAL = new Set<SubagentStatus>(['completed', 'failed', 'cancelled'])
const ACTIVE = new Set<SubagentStatus>(['queued', 'running', 'stopping'])
const RECORDED_SUBAGENT_EVENTS = new Set<AgentEvent['type']>([
  'reasoning',
  'token',
  'round_end',
  'tool_call_stream',
  'tool_baseline',
  'tool_start',
  'tool_progress',
  'tool_result',
  'run_summary',
  'done',
  'error'
])
const DEFAULT_MAX_PER_ROOT = 4
const DEFAULT_MAX_GLOBAL = 12
const MAX_RETAINED_PER_OWNER = 80
const MAX_SUBAGENT_EVENTS = 1000

function isTerminal(status: SubagentStatus): boolean {
  return TERMINAL.has(status)
}

function appendCompactEvent(events: AgentEvent[], event: AgentEvent): void {
  const last = events[events.length - 1]
  if ((event.type === 'token' || event.type === 'reasoning') && last?.type === event.type && last.roundId === event.roundId) {
    events[events.length - 1] = { ...last, content: last.content + event.content }
    return
  }
  if (event.type === 'tool_call_stream') {
    for (let i = events.length - 1; i >= 0; i--) {
      const candidate = events[i]
      if (candidate.type === 'tool_start' || candidate.type === 'tool_result') {
        if (candidate.callId === event.callId) break
        continue
      }
      if (candidate.type === 'tool_call_stream' && candidate.callId === event.callId) {
        const mergedBuffer = event.argsBuffer ?? `${candidate.argsBuffer ?? candidate.argsDelta ?? ''}${event.argsDelta ?? ''}`
        events[i] = {
          ...candidate,
          toolName: event.toolName || candidate.toolName,
          roundId: event.roundId ?? candidate.roundId,
          argsBuffer: mergedBuffer,
          argsDelta: undefined
        }
        return
      }
    }
  }
  if (event.type === 'tool_progress' && last?.type === 'tool_progress' && last.callId === event.callId) {
    events[events.length - 1] = { ...event }
    return
  }
  events.push({ ...event })
  if (events.length > MAX_SUBAGENT_EVENTS) {
    events.splice(0, events.length - MAX_SUBAGENT_EVENTS)
  }
}

/** Owns child-run lifecycle and keeps user-visible snapshots separate from child transcripts. */
export class SubagentManager extends EventEmitter {
  private readonly records = new Map<string, InternalSubagent>()
  private readonly maxConcurrentPerRoot: number
  private readonly maxConcurrentGlobal: number
  private storageDir?: string
  private readonly loadedSessions = new Set<string>()
  private readonly persistTimers = new Map<string, NodeJS.Timeout>()
  private readonly writeQueues = new Map<string, Promise<void>>()

  constructor(options: { maxConcurrentPerRoot?: number; maxConcurrentGlobal?: number; storageDir?: string } = {}) {
    super()
    this.setMaxListeners(0)
    this.maxConcurrentPerRoot = Math.max(1, Math.floor(options.maxConcurrentPerRoot ?? DEFAULT_MAX_PER_ROOT))
    this.maxConcurrentGlobal = Math.max(1, Math.floor(options.maxConcurrentGlobal ?? DEFAULT_MAX_GLOBAL))
    if (options.storageDir) this.storageDir = path.resolve(options.storageDir)
  }

  setStorageDirectory(dir?: string): void {
    this.storageDir = dir ? path.resolve(dir) : undefined
    this.loadedSessions.clear()
  }

  async flushAll(): Promise<void> {
    const pendingSessions = [...this.persistTimers.keys()]
    for (const sessionId of pendingSessions) {
      const timer = this.persistTimers.get(sessionId)
      if (timer) clearTimeout(timer)
      this.persistTimers.delete(sessionId)
      void this.persistSession(sessionId)
    }
    await Promise.allSettled([...this.writeQueues.values()])
  }

  async deleteSession(sessionId: string): Promise<void> {
    if (!sessionId) return
    const timer = this.persistTimers.get(sessionId)
    if (timer) {
      clearTimeout(timer)
      this.persistTimers.delete(sessionId)
    }
    for (const [id, record] of this.records.entries()) {
      if (record.snapshot.sessionId === sessionId) {
        if (ACTIVE.has(record.snapshot.status)) {
          record.intent = 'stop'
          record.controller?.abort()
        }
        this.records.delete(id)
      }
    }
    this.loadedSessions.delete(sessionId)
    if (!this.storageDir) return
    const target = this.sessionFilePath(sessionId)
    await this.enqueueWrite(sessionId, async () => {
      await fs.rm(target, { force: true })
    })
  }

  spawn(input: SubagentSpawnInput): SubagentSnapshot {
    const rootRunId = input.rootRunId.trim()
    const task = input.task.trim()
    if (!rootRunId) throw new Error('Не задан корневой запуск субагентов.')
    if (!task) throw new Error('Поручение субагенту не может быть пустым.')
    if (typeof input.run !== 'function') throw new Error('Не задан исполнитель субагента.')
    this.ensureSessionLoaded(input.sessionId)

    const active = [...this.records.values()].filter(record => ACTIVE.has(record.snapshot.status))
    const activeForRoot = active.filter(record => record.snapshot.rootRunId === rootRunId).length
    if (activeForRoot >= this.maxConcurrentPerRoot) {
      throw new Error(`Достигнут лимит субагентов для запуска (${this.maxConcurrentPerRoot}).`)
    }
    if (active.length >= this.maxConcurrentGlobal) {
      throw new Error(`Достигнут общий лимит активных субагентов (${this.maxConcurrentGlobal}).`)
    }

    const now = Date.now()
    const id = randomUUID()
    const record: InternalSubagent = {
      snapshot: {
        id,
        ...(input.parentId ? { parentId: input.parentId } : {}),
        rootRunId,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        role: input.role,
        task,
        status: 'queued',
        createdAt: now,
        updatedAt: now,
        toolCallsCount: 0
      },
      senderId: input.senderId,
      parentAbortSignal: input.parentAbortSignal,
      run: input.run,
      onTerminal: input.onTerminal,
      steers: [],
      events: [],
      finalized: false
    }
    this.records.set(id, record)
    this.publish(record)

    if (input.parentAbortSignal?.aborted) {
      record.intent = 'stop'
      record.snapshot.status = 'cancelled'
      record.snapshot.error = 'Корневой запуск отменён до начала субагента.'
      this.publish(record)
      void this.finish(record, undefined)
    } else {
      if (input.parentAbortSignal) {
        record.parentAbortListener = () => { void this.stop({ rootRunId }, id, { recursive: true }) }
        input.parentAbortSignal.addEventListener('abort', record.parentAbortListener, { once: true })
      }
      void this.execute(record)
    }

    return this.toSnapshot(record)
  }

  list(scope: SubagentScope, parentId?: string): SubagentSnapshot[] {
    this.validateScope(scope)
    this.ensureSessionLoaded(scope.sessionId)
    return [...this.records.values()]
      .filter(record => this.matches(record, scope))
      .filter(record => !parentId || this.isDescendant(record, parentId))
      .sort((a, b) => a.snapshot.createdAt - b.snapshot.createdAt)
      .map(record => this.toSnapshot(record))
  }

  listForOwner(senderId: number, sessionId: string): SubagentSnapshot[] {
    return this.list({ senderId, sessionId })
  }

  get(scope: SubagentScope, id: string): SubagentSnapshot {
    const record = this.require(scope, id)
    return this.toSnapshot(record)
  }

  getEvents(scope: SubagentScope, id: string): AgentEvent[] {
    const record = this.require(scope, id)
    return record.events.map(event => ({ ...event }))
  }

  getEventsForOwner(senderId: number, sessionId: string, id: string): AgentEvent[] {
    return this.getEvents({ senderId, sessionId }, id)
  }

  recordEvent(id: string, event: AgentEvent): void {
    const record = this.records.get(id)
    if (!record || isTerminal(record.snapshot.status) || !RECORDED_SUBAGENT_EVENTS.has(event.type)) return
    appendCompactEvent(record.events, event)
    this.schedulePersist(record.snapshot.sessionId, false)
    const payload: SubagentEvent = {
      type: 'agent_event',
      ...(record.snapshot.sessionId ? { sessionId: record.snapshot.sessionId } : {}),
      subagentId: id,
      event
    }
    try { this.emit('agent_event', payload, record.senderId) } catch {}
  }

  async wait(scope: SubagentScope, id: string, timeoutMs = 30_000, signal?: AbortSignal): Promise<SubagentSnapshot> {
    const record = this.require(scope, id)
    if (isTerminal(record.snapshot.status) || record.snapshot.status === 'interrupted') return this.toSnapshot(record)
    const boundedTimeout = Math.min(120_000, Math.max(0, Math.floor(timeoutMs)))
    if (boundedTimeout === 0 || signal?.aborted) return this.toSnapshot(record)

    return new Promise(resolve => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.removeListener('update', onUpdate)
        signal?.removeEventListener('abort', finish)
        resolve(this.toSnapshot(record))
      }
      const onUpdate = (snapshot: SubagentSnapshot): void => {
        if (snapshot.id === id && (isTerminal(snapshot.status) || snapshot.status === 'interrupted')) finish()
      }
      const timer = setTimeout(finish, boundedTimeout)
      this.on('update', onUpdate)
      signal?.addEventListener('abort', finish, { once: true })
      if (isTerminal(record.snapshot.status) || record.snapshot.status === 'interrupted') finish()
    })
  }

  steer(scope: SubagentScope, id: string, message: string): SubagentSnapshot {
    const record = this.require(scope, id)
    const text = message.trim()
    if (!text) throw new Error('Инструкция для субагента не может быть пустой.')
    if (record.snapshot.status !== 'running') throw new Error('Направить инструкцию можно только работающему субагенту.')
    record.steers.push(text)
    this.update(record.snapshot.id, { activity: 'Получена инструкция; применится на следующем безопасном шаге.' })
    return this.toSnapshot(record)
  }

  consumeSteers(id: string): string[] {
    const record = this.records.get(id)
    if (!record || record.steers.length === 0) return []
    const messages = record.steers.splice(0)
    this.update(id, { activity: 'Инструкция применена.' })
    return messages
  }

  update(id: string, patch: Partial<Omit<SubagentSnapshot, 'id' | 'rootRunId' | 'parentId' | 'sessionId' | 'role' | 'task' | 'createdAt'>>): SubagentSnapshot | undefined {
    const record = this.records.get(id)
    if (!record || isTerminal(record.snapshot.status)) return undefined
    Object.assign(record.snapshot, patch)
    this.publish(record)
    return this.toSnapshot(record)
  }

  async interrupt(scope: SubagentScope, id: string, recursive = true): Promise<SubagentSnapshot> {
    const record = this.require(scope, id)
    if (!isTerminal(record.snapshot.status) && record.snapshot.status !== 'interrupted') {
      record.intent = 'interrupt'
      if (record.snapshot.status !== 'queued') record.snapshot.status = 'stopping'
      record.snapshot.activity = 'Прерывание запрошено.'
      this.publish(record)
      record.controller?.abort()
      if (!record.controller) {
        record.snapshot.status = 'interrupted'
        record.snapshot.activity = 'Прервано до запуска; можно продолжить в этом запуске.'
        this.publish(record)
      }
    }
    if (recursive) await this.interruptDescendants(scope, id)
    return this.toSnapshot(record)
  }

  async stop(scope: SubagentScope, id: string, options: { recursive?: boolean } = {}): Promise<SubagentSnapshot> {
    const record = this.require(scope, id)
    if (!isTerminal(record.snapshot.status) && record.snapshot.status !== 'interrupted') {
      record.intent = 'stop'
      record.snapshot.status = 'stopping'
      record.snapshot.activity = 'Остановка запрошена.'
      this.publish(record)
      record.controller?.abort()
      if (!record.controller) await this.finish(record, { summary: 'Операция остановлена до запуска.' })
    } else if (record.snapshot.status === 'interrupted') {
      record.intent = 'stop'
      await this.finish(record, { summary: record.snapshot.summary, error: record.snapshot.error })
    }
    if (options.recursive !== false) await this.stopDescendants(scope, id)
    return this.toSnapshot(record)
  }

  resume(scope: SubagentScope, id: string): SubagentSnapshot {
    const record = this.require(scope, id)
    if (record.snapshot.status !== 'interrupted') throw new Error('Продолжить можно только прерванного субагента.')
    if (scope.rootRunId && record.snapshot.rootRunId !== scope.rootRunId) throw new Error('Продолжение доступно только в исходном запуске. Запустите новую задачу, чтобы создать новый субагент.')
    const active = [...this.records.values()].filter(candidate => ACTIVE.has(candidate.snapshot.status))
    if (active.filter(candidate => candidate.snapshot.rootRunId === record.snapshot.rootRunId).length >= this.maxConcurrentPerRoot) {
      throw new Error(`Достигнут лимит субагентов для запуска (${this.maxConcurrentPerRoot}).`)
    }
    if (active.length >= this.maxConcurrentGlobal) throw new Error(`Достигнут общий лимит активных субагентов (${this.maxConcurrentGlobal}).`)
    record.intent = undefined
    record.controller = undefined
    this.update(id, { status: 'queued', error: undefined, activity: 'Продолжение поставлено в очередь.' })
    void this.execute(record)
    return this.toSnapshot(record)
  }

  controlForOwner(senderId: number, sessionId: string, id: string, action: 'stop' | 'interrupt' | 'resume'): Promise<SubagentSnapshot> | SubagentSnapshot {
    const scope = { senderId, sessionId }
    if (action === 'stop') return this.stop(scope, id, { recursive: true })
    if (action === 'interrupt') return this.interrupt(scope, id, true)
    return this.resume(scope, id)
  }

  async stopForOwner(senderId: number, sessionId?: string): Promise<void> {
    const owned = [...this.records.values()].filter(record =>
      record.senderId === senderId && (!sessionId || record.snapshot.sessionId === sessionId)
    )
    const ownedIds = new Set(owned.map(record => record.snapshot.id))
    const roots = owned.filter(record => !record.snapshot.parentId || !ownedIds.has(record.snapshot.parentId))
    await Promise.all(roots.map(record => {
      const scope: SubagentScope = {
        senderId,
        ...(sessionId ? { sessionId } : record.snapshot.sessionId ? { sessionId: record.snapshot.sessionId } : { rootRunId: record.snapshot.rootRunId })
      }
      return this.stop(scope, record.snapshot.id, { recursive: true }).catch(() => undefined)
    }))
  }

  private async execute(record: InternalSubagent): Promise<void> {
    if (record.intent === 'stop' || isTerminal(record.snapshot.status)) return
    const controller = new AbortController()
    record.controller = controller
    record.snapshot.status = 'running'
    record.snapshot.activity = record.snapshot.activity || 'Запуск субагента.'
    this.publish(record)
    let result: SubagentRunResult | undefined
    try {
      result = await record.run({
        id: record.snapshot.id,
        signal: controller.signal,
        consumeSteers: () => this.consumeSteers(record.snapshot.id)
      })
    } catch (error) {
      result = { error: error instanceof Error ? error.message : String(error) }
    }

    if (record.intent === 'interrupt') {
      record.snapshot.status = 'interrupted'
      record.snapshot.activity = 'Прервано; можно продолжить в этом запуске.'
      record.snapshot.error = result?.error
      this.applyResult(record, result)
      this.ensureTerminalEvent(record, false)
      this.publish(record)
      record.controller = undefined
      this.prune()
      return
    }
    await this.finish(record, result)
  }

  private async finish(record: InternalSubagent, result?: SubagentRunResult): Promise<void> {
    if (record.finalized) return
    if (result) this.applyResult(record, result)
    const wasStopped = record.intent === 'stop'
    record.snapshot.status = wasStopped ? 'cancelled' : result?.error ? 'failed' : 'completed'
    record.snapshot.activity = wasStopped ? 'Остановлено.' : result?.error ? 'Завершилось с ошибкой.' : 'Завершено.'
    record.snapshot.error = result?.error
    record.controller = undefined
    if (record.parentAbortSignal && record.parentAbortListener) {
      record.parentAbortSignal.removeEventListener('abort', record.parentAbortListener)
      record.parentAbortListener = undefined
    }
    this.ensureTerminalEvent(record, !wasStopped)
    record.finalized = true
    try {
      const enrichment = await record.onTerminal?.(record.snapshot.status, result)
      if (enrichment) {
        result = { ...result, ...enrichment }
        this.applyResult(record, enrichment)
      }
    } catch {}
    this.publish(record)
    this.prune()
  }

  private applyResult(record: InternalSubagent, result?: SubagentRunResult): void {
    if (!result) return
    if (result.summary !== undefined) record.snapshot.summary = result.summary
    if (result.rounds !== undefined) record.snapshot.rounds = result.rounds
    if (result.toolCallsCount !== undefined) record.snapshot.toolCallsCount = result.toolCallsCount
    if (result.usage !== undefined) record.snapshot.usage = result.usage
    if (result.verificationStatus !== undefined) record.snapshot.verificationStatus = result.verificationStatus
    if (result.checks !== undefined) record.snapshot.checks = result.checks
    if (result.resultData !== undefined) record.snapshot.resultData = result.resultData
  }

  private async stopDescendants(scope: SubagentScope, id: string): Promise<void> {
    for (const child of this.descendants(scope, id).reverse()) await this.stop(scope, child.snapshot.id, { recursive: false })
  }

  private async interruptDescendants(scope: SubagentScope, id: string): Promise<void> {
    for (const child of this.descendants(scope, id).reverse()) await this.interrupt(scope, child.snapshot.id, false)
  }

  private descendants(scope: SubagentScope, parentId: string): InternalSubagent[] {
    const candidates = [...this.records.values()].filter(record => this.matches(record, scope))
    const found: InternalSubagent[] = []
    const queue = [parentId]
    while (queue.length) {
      const parent = queue.shift()!
      for (const record of candidates) {
        if (record.snapshot.parentId === parent && !found.includes(record)) {
          found.push(record)
          queue.push(record.snapshot.id)
        }
      }
    }
    return found
  }

  private isDescendant(record: InternalSubagent, parentId: string): boolean {
    let current = record.snapshot.parentId
    while (current) {
      if (current === parentId) return true
      current = this.records.get(current)?.snapshot.parentId
    }
    return false
  }

  private require(scope: SubagentScope, id: string): InternalSubagent {
    this.validateScope(scope)
    this.ensureSessionLoaded(scope.sessionId)
    const record = this.records.get(id)
    if (!record || !this.matches(record, scope)) throw new Error('Субагент не найден в текущем запуске или чате.')
    return record
  }

  private validateScope(scope: SubagentScope): void {
    if (!scope || (!scope.rootRunId && !(typeof scope.senderId === 'number' && scope.sessionId))) {
      throw new Error('Недостаточно данных владельца для управления субагентом.')
    }
  }

  private matches(record: InternalSubagent, scope: SubagentScope): boolean {
    return (!scope.rootRunId || record.snapshot.rootRunId === scope.rootRunId) &&
      (scope.senderId === undefined || record.persisted || record.senderId === scope.senderId) &&
      (!scope.sessionId || record.snapshot.sessionId === scope.sessionId)
  }

  private ensureTerminalEvent(record: InternalSubagent, emitErrorIfFailed: boolean): void {
    const last = record.events[record.events.length - 1]
    if (last?.type === 'done' || last?.type === 'error') return
    const terminalEvent: AgentEvent = emitErrorIfFailed && record.snapshot.error
      ? { type: 'error', message: record.snapshot.error }
      : { type: 'done', ...(record.snapshot.usage ? { usage: { ...record.snapshot.usage } } : {}) }
    appendCompactEvent(record.events, terminalEvent)
    const payload: SubagentEvent = {
      type: 'agent_event',
      ...(record.snapshot.sessionId ? { sessionId: record.snapshot.sessionId } : {}),
      subagentId: record.snapshot.id,
      event: terminalEvent
    }
    try { this.emit('agent_event', payload, record.senderId) } catch {}
  }

  private toSnapshot(record: InternalSubagent): SubagentSnapshot {
    return { ...record.snapshot, ...(record.snapshot.usage ? { usage: { ...record.snapshot.usage } } : {}), ...(record.snapshot.checks ? { checks: record.snapshot.checks.map(check => ({ ...check })) } : {}) }
  }

  private publish(record: InternalSubagent): void {
    record.snapshot.updatedAt = Date.now()
    this.schedulePersist(record.snapshot.sessionId, isTerminal(record.snapshot.status) || record.snapshot.status === 'interrupted')
    try { this.emit('update', this.toSnapshot(record), record.senderId) } catch {}
  }

  private sessionFilePath(sessionId: string): string {
    const safe = encodeURIComponent(sessionId).replace(/\./g, '%2E') || 'default'
    return path.join(this.storageDir!, `${safe}.json`)
  }

  private ensureSessionLoaded(sessionId?: string): void {
    if (!this.storageDir || !sessionId || this.loadedSessions.has(sessionId)) return
    this.loadedSessions.add(sessionId)
    let raw: string
    try {
      raw = fsSync.readFileSync(this.sessionFilePath(sessionId), 'utf8')
    } catch {
      return
    }
    try {
      const parsed = JSON.parse(raw) as PersistedSessionSubagents
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.items)) return
      for (const item of parsed.items) {
        const snapshot = item?.snapshot
        if (!snapshot || typeof snapshot.id !== 'string' || typeof snapshot.task !== 'string' || typeof snapshot.role !== 'string') continue
        if (this.records.has(snapshot.id)) continue
        const normalizedSnapshot: SubagentSnapshot = {
          ...snapshot,
          sessionId: snapshot.sessionId || sessionId
        }
        const events: AgentEvent[] = Array.isArray(item.events) ? item.events.map(event => ({ ...event })) : []
        if (!isTerminal(normalizedSnapshot.status)) {
          normalizedSnapshot.status = 'cancelled'
          normalizedSnapshot.activity = 'Прервано при перезапуске.'
          const last = events[events.length - 1]
          if (last?.type !== 'done' && last?.type !== 'error') {
            events.push({ type: 'done' })
          }
        }
        this.records.set(normalizedSnapshot.id, {
          snapshot: normalizedSnapshot,
          steers: [],
          events,
          persisted: true,
          finalized: true,
          run: async () => ({})
        })
      }
    } catch {
      // Ignore corrupted persisted subagent state for a single session.
    }
  }

  private enqueueWrite(sessionId: string, operation: () => Promise<void>): Promise<void> {
    const previous = this.writeQueues.get(sessionId) ?? Promise.resolve()
    const current = previous.then(operation, operation)
    this.writeQueues.set(sessionId, current)
    void current.finally(() => {
      if (this.writeQueues.get(sessionId) === current) this.writeQueues.delete(sessionId)
    }).catch(() => {})
    return current
  }

  private schedulePersist(sessionId?: string, immediate = false): void {
    if (!this.storageDir || !sessionId) return
    const existing = this.persistTimers.get(sessionId)
    if (immediate) {
      if (existing) {
        clearTimeout(existing)
        this.persistTimers.delete(sessionId)
      }
      void this.persistSession(sessionId)
      return
    }
    if (existing) return
    const timer = setTimeout(() => {
      this.persistTimers.delete(sessionId)
      void this.persistSession(sessionId)
    }, 350)
    timer.unref?.()
    this.persistTimers.set(sessionId, timer)
  }

  private persistSession(sessionId: string): Promise<void> {
    if (!this.storageDir || !sessionId) return Promise.resolve()
    const target = this.sessionFilePath(sessionId)
    const items = [...this.records.values()]
      .filter(record => record.snapshot.sessionId === sessionId)
      .sort((a, b) => b.snapshot.updatedAt - a.snapshot.updatedAt)
      .slice(0, MAX_RETAINED_PER_OWNER)
      .sort((a, b) => a.snapshot.createdAt - b.snapshot.createdAt)
      .map(record => ({
        snapshot: this.toSnapshot(record),
        events: record.events.map(event => ({ ...event }))
      }))
    const payload: PersistedSessionSubagents = { version: 1, sessionId, items }
    const serialized = `${JSON.stringify(payload)}\n`
    return this.enqueueWrite(sessionId, async () => {
      await fs.mkdir(path.dirname(target), { recursive: true })
      const temp = `${target}.${randomUUID()}.tmp`
      try {
        await fs.writeFile(temp, serialized, 'utf8')
        await fs.rename(temp, target)
      } finally {
        await fs.unlink(temp).catch(() => {})
      }
    })
  }

  private prune(): void {
    const inactive = [...this.records.values()].filter(record => !ACTIVE.has(record.snapshot.status))
    const byOwner = new Map<string, InternalSubagent[]>()
    for (const record of inactive) {
      const ownerKey = `${record.senderId ?? 'cli'}:${record.snapshot.sessionId ?? record.snapshot.rootRunId}`
      const list = byOwner.get(ownerKey) ?? []
      list.push(record)
      byOwner.set(ownerKey, list)
    }
    for (const records of byOwner.values()) {
      records.sort((a, b) => b.snapshot.updatedAt - a.snapshot.updatedAt)
      for (const record of records.slice(MAX_RETAINED_PER_OWNER)) this.records.delete(record.snapshot.id)
    }
  }
}

export const subagentManager = new SubagentManager()
