// A user's decision is not time spent waiting on the network. The parent
// cancellation signal remains live while the request deadline is paused.
export class RequestDeadline {
  readonly signal: AbortSignal
  private readonly controller = new AbortController()
  private timer?: ReturnType<typeof setTimeout>

  constructor(parent: AbortSignal | undefined, private readonly timeoutMs: number) {
    this.signal = parent ? AbortSignal.any([parent, this.controller.signal]) : this.controller.signal
    this.restart()
  }

  restart(): void {
    this.clear()
    if (this.signal.aborted) return
    this.timer = setTimeout(() => {
      this.controller.abort(new Error('Превышено время ожидания ответа от сервера.'))
    }, this.timeoutMs)
    this.timer.unref?.()
  }

  clear(): void {
    clearTimeout(this.timer)
    this.timer = undefined
  }
}
