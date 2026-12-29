import type { AgentUsage, CompactionUsage, SummaryTrigger } from '../../../shared/agentEvents'
import type { ChatResponseUsage } from '../services/ChatService'
import { SummaryBudgetExceeded } from './CompactionSummary'

interface RootBudgetState {
  startedAt: number
  maxTokens?: number
  maxTimeMs?: number
  deadlineMs?: number
  summaryGenerationLimit?: number
  reservedOutstanding: number
  treeUsage: AgentUsage
}

export interface RunBudgetReservation {
  readonly budget: RunBudget
  readonly reservedTokens: number
  release(): void
}

export class RunBudget {
  private readonly root: RootBudgetState
  private readonly parent: RunBudget | null
  private readonly maxOwnTokens?: number
  private unspentReserve: number
  private pendingSummary = 0
  private readonly ownUsage: AgentUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, complete: true }

  constructor(options: {
    maxTokens?: number
    maxTimeMs?: number
    summaryGenerationLimit?: number
    startedAt?: number
    parent?: RunBudget
    reservedTokens?: number
    maxOwnTokens?: number
  } = {}) {
    this.maxOwnTokens = typeof options.maxOwnTokens === 'number' && Number.isFinite(options.maxOwnTokens) && options.maxOwnTokens > 0
      ? Math.floor(options.maxOwnTokens)
      : undefined
    if (options.parent) {
      this.parent = options.parent
      this.root = options.parent.root
      this.unspentReserve = Math.max(0, options.reservedTokens ?? 0)
    } else {
      this.parent = null
      this.unspentReserve = 0
      const startedAt = options.startedAt ?? Date.now()
      const maxTokens = typeof options.maxTokens === 'number' && options.maxTokens > 0 ? options.maxTokens : undefined
      const maxTimeMs = typeof options.maxTimeMs === 'number' && options.maxTimeMs > 0 ? options.maxTimeMs : undefined
      this.root = {
        startedAt,
        maxTokens,
        maxTimeMs,
        summaryGenerationLimit: options.summaryGenerationLimit !== undefined &&
          Number.isSafeInteger(options.summaryGenerationLimit) && options.summaryGenerationLimit >= 0
          ? options.summaryGenerationLimit : undefined,
        deadlineMs: maxTimeMs !== undefined ? startedAt + maxTimeMs : undefined,
        reservedOutstanding: 0,
        treeUsage: { complete: true, promptTokens: 0, completionTokens: 0, totalTokens: 0 }
      }
    }
  }

  getMaxTokens(): number | undefined {
    if (this.maxOwnTokens !== undefined && this.root.maxTokens !== undefined) {
      return Math.min(this.maxOwnTokens, this.root.maxTokens)
    }
    return this.maxOwnTokens ?? this.root.maxTokens
  }

  getOwnLimitTokens(): number | undefined {
    return this.maxOwnTokens
  }

  getTimeLimitMs(): number | undefined {
    return this.root.maxTimeMs
  }

  remainingTimeMs(now = Date.now()): number | undefined {
    if (this.root.deadlineMs === undefined) return undefined
    return Math.max(0, this.root.deadlineMs - now)
  }

  isTimeLimitExceeded(now = Date.now()): boolean {
    return this.root.deadlineMs !== undefined && now >= this.root.deadlineMs
  }

  isOwnTokenLimitExceeded(): boolean {
    if (this.maxOwnTokens === undefined) return false
    return this.ownUsage.totalTokens >= this.maxOwnTokens
  }

  remainingOwnTokens(): number {
    if (this.maxOwnTokens === undefined) return Number.POSITIVE_INFINITY
    return Math.max(0, this.maxOwnTokens - this.ownUsage.totalTokens)
  }

  isTokenLimitExceeded(): boolean {
    if (this.isOwnTokenLimitExceeded()) return true
    const limit = this.root.maxTokens
    if (typeof limit !== 'number' || limit <= 0) return false
    return this.root.treeUsage.totalTokens >= limit
  }

  remainingTokens(): number {
    const limit = this.root.maxTokens
    if (typeof limit !== 'number' || limit <= 0) return this.remainingOwnTokens()
    const used = this.root.treeUsage.totalTokens
    const rootRemaining = Math.max(0, limit - used - this.root.reservedOutstanding)
    return Math.min(rootRemaining, this.remainingOwnTokens())
  }

  isTreeEstimated(): boolean {
    return this.root.treeUsage.estimated === true
  }

  /** A reservation is available to its owner, never to concurrent siblings. */
  limitReason(): 'limit_time' | 'limit_tokens' | undefined {
    if (this.isTimeLimitExceeded()) return 'limit_time'
    if (this.isTokenLimitExceeded() || (this.remainingTokens() <= 0 && !this.unspentReserve)) return 'limit_tokens'
    for (let ancestor = this.parent; ancestor; ancestor = ancestor.parent) {
      if (ancestor.isOwnTokenLimitExceeded()) return 'limit_tokens'
    }
    return undefined
  }

  assertCanGenerate(): void {
    const reason = this.limitReason()
    if (reason) throw Object.assign(new Error(reason === 'limit_time'
      ? 'Достигнут лимит времени. Новый запрос не отправлен.'
      : 'Исчерпан доступный бюджет токенов. Новый запрос не отправлен.'), { permanent: true })
  }

  private countCompaction(key: keyof CompactionUsage, amount = 1): void {
    const add = (usage: AgentUsage): void => {
      const counters = usage.compaction ??= {}
      counters[key] = (counters[key] ?? 0) + amount
    }
    for (let cursor: RunBudget | null = this; cursor; cursor = cursor.parent) add(cursor.ownUsage)
    add(this.root.treeUsage)
  }

  recordCompaction(before: number, after: number, local = false): void {
    this.countCompaction(local ? 'local' : 'applied')
    this.countCompaction('beforeTokens', before)
    this.countCompaction('afterTokens', after)
  }

  get canSummarize(): boolean {
    return (this.root.treeUsage.compaction?.requests ?? 0) < (this.root.summaryGenerationLimit ?? Infinity)
  }

  /** A child may spend its own reservation but never a sibling's. */
  summaryRoom(primaryReserve: number): number {
    let remaining = (this.root.maxTokens ?? Infinity) - this.root.treeUsage.totalTokens -
      this.root.reservedOutstanding + this.unspentReserve
    for (let cursor: RunBudget | null = this; cursor; cursor = cursor.parent) {
      remaining = Math.min(remaining, cursor.remainingOwnTokens() - cursor.pendingSummary)
    }
    return Math.max(0, Math.floor(remaining - primaryReserve))
  }

  /** Hold the estimated cost only while the request is in flight. Managed
   * admission and status polling do not buy a second generation. */
  summaryRequest(trigger: SummaryTrigger, input: number, output: number, primaryReserve: number) {
    let held = false
    let extra = 0
    let cost = input + output
    const release = (): void => {
      if (!held) return
      held = false
      this.root.reservedOutstanding -= extra
      for (let cursor: RunBudget | null = this; cursor; cursor = cursor.parent) cursor.pendingSummary -= cost
    }
    const beforeGeneration = (phase: 'admission' | 'dispatch', outputLimit?: number): void => {
      release()
      this.assertCanGenerate()
      // Some providers increase the output cap to cover thinking tokens.
      if (outputLimit !== undefined) cost = input + Math.max(output, outputLimit)
      const refused = !this.canSummarize ? 'blockedCount' : cost > this.summaryRoom(primaryReserve) ? 'blockedTokens' : undefined
      if (refused) {
        this.countCompaction(refused)
        throw new SummaryBudgetExceeded(refused)
      }
      if (phase === 'admission') return
      this.countCompaction('requests')
      this.countCompaction(trigger)
      held = true
      extra = Math.max(0, cost - this.unspentReserve)
      this.root.reservedOutstanding += extra
      for (let cursor: RunBudget | null = this; cursor; cursor = cursor.parent) cursor.pendingSummary += cost
    }
    return { beforeGeneration, release }
  }

  recordUsage(usage?: ChatResponseUsage, estimate?: ChatResponseUsage,
    kind?: keyof NonNullable<AgentUsage['generationCounts']>, schemaTokens = 0, summary = kind === 'summary'): void {
    const partial = !usage || usage.complete === false
    const reported = usage?.totalTokens || (usage?.promptTokens ?? 0) + (usage?.completionTokens ?? 0)
    // An authoritative total always wins, even if the provider omitted its breakdown.
    const fill = partial && (!usage?.totalTokens || usage.hasPrompt === false || usage.hasCompletion === false)
    const prompt = usage?.promptTokens || (fill && !usage?.hasPrompt ? estimate?.promptTokens ?? 0 : 0)
    const completion = usage?.completionTokens || (fill && !usage?.hasCompletion ? estimate?.completionTokens ?? 0 : 0)
    const accounted = fill ? prompt + completion : reported
    const missing = Math.max(0, accounted - reported)

    const add = (target: AgentUsage, descendant: boolean): void => {
      target.promptTokens += prompt
      target.completionTokens += completion
      target.totalTokens += accounted
      if (descendant) target.childTokens = (target.childTokens ?? 0) + accounted
      if (schemaTokens > 0) target.cumulativeSchemaTokens = (target.cumulativeSchemaTokens ?? 0) + schemaTokens
      if (usage?.cachedTokens !== undefined) target.cachedTokens = (target.cachedTokens ?? 0) + usage.cachedTokens
      if (usage?.reasoningTokens !== undefined) target.reasoningTokens = (target.reasoningTokens ?? 0) + usage.reasoningTokens
      if (partial) target.complete = false
      if (missing > 0) {
        target.estimated = true
        target.estimatedMissingTokens = (target.estimatedMissingTokens ?? 0) + missing
        target.estimateMethod = 'serialized characters ÷ 3.2'
      }
      if (kind) {
        const counts = target.generationCounts ??= {}
        counts[kind] = (counts[kind] ?? 0) + 1
        if (summary) target.summaryTokens = (target.summaryTokens ?? 0) + accounted
      }
    }
    let outstanding = accounted
    for (let cursor: RunBudget | null = this; cursor; cursor = cursor.parent) {
      add(cursor.ownUsage, cursor !== this)
      const consumed = Math.min(outstanding, cursor.unspentReserve)
      cursor.unspentReserve -= consumed
      this.root.reservedOutstanding -= consumed
      outstanding -= consumed
    }
    add(this.root.treeUsage, !!this.parent)
  }

  private formatUsage(source: AgentUsage): AgentUsage {
    const result = { ...source }
    if (source.generationCounts) result.generationCounts = { ...source.generationCounts }
    if (source.compaction) result.compaction = { ...source.compaction }
    if (source.estimated) result.reportedTokens = source.totalTokens - (source.estimatedMissingTokens ?? 0)
    if (source.promptTokens > 0 && source.cachedTokens !== undefined) {
      result.cacheHitRate = Number(Math.min(1, Math.max(0, source.cachedTokens / source.promptTokens)).toFixed(4))
    }
    return result
  }

  getUsage(): AgentUsage { return this.formatUsage(this.ownUsage) }
  getDisplayUsage(): AgentUsage { return this.getUsage() }
  getTreeUsage(): AgentUsage { return this.formatUsage(this.root.treeUsage) }

  tryReserveChild(requestedReserve?: number, childHardLimitTokens?: number): RunBudgetReservation | null {
    if (this.isTimeLimitExceeded() || this.isTokenLimitExceeded()) return null
    const limit = this.root.maxTokens
    const explicitCap = typeof childHardLimitTokens === 'number' && Number.isFinite(childHardLimitTokens) && childHardLimitTokens > 0
      ? Math.floor(childHardLimitTokens)
      : undefined
    if (typeof limit !== 'number' || limit <= 0) {
      const cap = explicitCap ?? (typeof requestedReserve === 'number' && requestedReserve > 0 ? Math.floor(requestedReserve) : undefined)
      const child = new RunBudget({ parent: this, reservedTokens: 0, maxOwnTokens: cap })
      return { budget: child, reservedTokens: 0, release: () => {} }
    }

    const available = this.remainingTokens()
    if (available <= 0) return null

    let reserve: number
    if (typeof requestedReserve === 'number') {
      if (requestedReserve > available) return null
      reserve = Math.max(0, Math.floor(requestedReserve))
    } else {
      reserve = Math.min(available, Math.max(1, Math.floor(limit * 0.1)))
    }
    const maxOwnTokens = explicitCap !== undefined
      ? Math.min(explicitCap, available)
      : typeof requestedReserve === 'number'
        ? reserve
        : Math.min(available, Math.max(reserve, Math.floor(limit * 0.25)))

    this.root.reservedOutstanding += reserve
    const child = new RunBudget({ parent: this, reservedTokens: reserve, maxOwnTokens })
    let released = false
    return {
      budget: child,
      reservedTokens: reserve,
      release: () => {
        if (released) return
        released = true
        if (child.unspentReserve > 0) {
          this.root.reservedOutstanding = Math.max(0, this.root.reservedOutstanding - child.unspentReserve)
          child.unspentReserve = 0
        }
      }
    }
  }
}
