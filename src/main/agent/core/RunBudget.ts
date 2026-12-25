import type { AgentUsage } from '../../../shared/agentEvents'
import type { ChatResponseUsage } from '../services/ChatService'

interface RootBudgetState {
  startedAt: number
  maxTokens?: number
  maxTimeMs?: number
  deadlineMs?: number
  reservedOutstanding: number
  treeBudgetTokens: number
  treeComplete: boolean
  treeEstimated: boolean
  treeUsage: {
    promptTokens: number
    completionTokens: number
    totalTokens: number
    cachedTokens?: number
    reasoningTokens?: number
  }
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
  private ownBudgetTokens = 0
  private ownEstimatedPromptTokens = 0
  private ownEstimatedCompletionTokens = 0
  private ownComplete = true
  private ownEstimated = false
  private ownUsage: {
    promptTokens: number
    completionTokens: number
    totalTokens: number
    cachedTokens?: number
    reasoningTokens?: number
  } = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }

  constructor(options: {
    maxTokens?: number
    maxTimeMs?: number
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
        deadlineMs: maxTimeMs !== undefined ? startedAt + maxTimeMs : undefined,
        reservedOutstanding: 0,
        treeBudgetTokens: 0,
        treeComplete: true,
        treeEstimated: false,
        treeUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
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
    return Math.max(this.ownUsage.totalTokens, this.ownBudgetTokens) >= this.maxOwnTokens
  }

  remainingOwnTokens(): number {
    if (this.maxOwnTokens === undefined) return Number.POSITIVE_INFINITY
    return Math.max(0, this.maxOwnTokens - Math.max(this.ownUsage.totalTokens, this.ownBudgetTokens))
  }

  isTokenLimitExceeded(): boolean {
    if (this.isOwnTokenLimitExceeded()) return true
    const limit = this.root.maxTokens
    if (typeof limit !== 'number' || limit <= 0) return false
    return Math.max(this.root.treeUsage.totalTokens, this.root.treeBudgetTokens) >= limit
  }

  remainingTokens(): number {
    const limit = this.root.maxTokens
    if (typeof limit !== 'number' || limit <= 0) return this.remainingOwnTokens()
    const used = Math.max(this.root.treeUsage.totalTokens, this.root.treeBudgetTokens)
    const rootRemaining = Math.max(0, limit - used - this.root.reservedOutstanding)
    return Math.min(rootRemaining, this.remainingOwnTokens())
  }

  isTreeEstimated(): boolean {
    return this.root.treeEstimated
  }

  recordUsage(usage?: ChatResponseUsage, estimate?: ChatResponseUsage): void {
    let addPrompt = 0
    let addCompletion = 0
    let addTotal = 0
    let addCached: number | undefined
    let addReasoning: number | undefined
    let complete = true
    let estimated = false
    let addBudget = 0
    let addEstPrompt = 0
    let addEstCompletion = 0

    if (!usage || usage.complete === false) {
      complete = false
      estimated = true
      if (usage) {
        addPrompt = usage.promptTokens || 0
        addCompletion = usage.completionTokens || 0
        addTotal = usage.totalTokens || addPrompt + addCompletion
        if (typeof usage.cachedTokens === 'number') addCached = usage.cachedTokens
        if (typeof usage.reasoningTokens === 'number') addReasoning = usage.reasoningTokens
      }
      addBudget = usage?.totalTokens || estimate?.totalTokens || 0
      addEstPrompt = usage?.promptTokens || estimate?.promptTokens || 0
      addEstCompletion = usage?.completionTokens || estimate?.completionTokens || Math.max(0, addBudget - addEstPrompt)
    } else {
      addPrompt = usage.promptTokens
      addCompletion = usage.completionTokens
      addTotal = usage.totalTokens
      if (typeof usage.cachedTokens === 'number') addCached = usage.cachedTokens
      if (typeof usage.reasoningTokens === 'number') addReasoning = usage.reasoningTokens
      addBudget = usage.totalTokens
      addEstPrompt = addPrompt
      addEstCompletion = addCompletion
    }

    const addToTotals = (
      target: { promptTokens: number; completionTokens: number; totalTokens: number; cachedTokens?: number; reasoningTokens?: number }
    ): void => {
      target.promptTokens += addPrompt
      target.completionTokens += addCompletion
      target.totalTokens += addTotal
      if (addCached !== undefined || target.cachedTokens !== undefined) {
        target.cachedTokens = (target.cachedTokens || 0) + (addCached || 0)
      }
      if (addReasoning !== undefined || target.reasoningTokens !== undefined) {
        target.reasoningTokens = (target.reasoningTokens || 0) + (addReasoning || 0)
      }
    }

    let cursor: RunBudget | null = this
    while (cursor) {
      addToTotals(cursor.ownUsage)
      cursor.ownBudgetTokens += addBudget
      cursor.ownEstimatedPromptTokens += addEstPrompt
      cursor.ownEstimatedCompletionTokens += addEstCompletion
      if (!complete) cursor.ownComplete = false
      if (estimated) cursor.ownEstimated = true
      if (cursor.unspentReserve > 0 && addBudget > 0) {
        const consume = Math.min(cursor.unspentReserve, addBudget)
        cursor.unspentReserve -= consume
        this.root.reservedOutstanding = Math.max(0, this.root.reservedOutstanding - consume)
      }
      cursor = cursor.parent
    }

    addToTotals(this.root.treeUsage)
    this.root.treeBudgetTokens += addBudget
    if (!complete) this.root.treeComplete = false
    if (estimated) this.root.treeEstimated = true
  }

  private formatUsage(
    source: { promptTokens: number; completionTokens: number; totalTokens: number; cachedTokens?: number; reasoningTokens?: number },
    complete: boolean,
    estimated: boolean
  ): AgentUsage {
    const cacheHitRate = source.promptTokens > 0 && typeof source.cachedTokens === 'number'
      ? Number(Math.min(1, Math.max(0, source.cachedTokens / source.promptTokens)).toFixed(4))
      : undefined
    return {
      ...source,
      ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
      complete,
      ...(estimated ? { estimated: true, estimateMethod: 'serialized characters ÷ 3.2' } : {})
    }
  }

  getUsage(): AgentUsage {
    return this.formatUsage(this.ownUsage, this.ownComplete, this.ownEstimated)
  }

  /** Returns exact usage when reported, or falls back to serialized character estimates for UI display. */
  getDisplayUsage(): AgentUsage {
    if (this.ownUsage.totalTokens > 0 || this.ownBudgetTokens === 0) return this.getUsage()
    return {
      promptTokens: this.ownEstimatedPromptTokens,
      completionTokens: this.ownEstimatedCompletionTokens,
      totalTokens: this.ownBudgetTokens,
      complete: false,
      estimated: true,
      estimateMethod: 'serialized characters ÷ 3.2'
    }
  }

  getTreeUsage(): AgentUsage {
    return this.formatUsage(this.root.treeUsage, this.root.treeComplete, this.root.treeEstimated)
  }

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
