// Exclude human decisions from first-text latency. Several approval cards may
// overlap, so measure the union of pending intervals, not a sum per card.
export class TurnTiming {
  private readonly start: number
  private waitingSince?: number
  private waited = 0

  constructor(private readonly clock: () => number = () => performance.now()) {
    this.start = clock()
  }

  waiting(active: boolean): void {
    if (active) {
      this.waitingSince ??= this.clock()
    } else if (this.waitingSince !== undefined) {
      this.waited += this.clock() - this.waitingSince
      this.waitingSince = undefined
    }
  }

  sample(): { ms: number; approvalMs: number } {
    const now = this.clock()
    const paused = this.waited + (this.waitingSince === undefined ? 0 : now - this.waitingSince)
    return { ms: Math.max(1, Math.round(now - this.start - paused)), approvalMs: Math.round(paused) }
  }
}
