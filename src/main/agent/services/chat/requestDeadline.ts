export class RequestDeadline {
  readonly signal: AbortSignal
  private readonly controller = new AbortController()
  private timer?: ReturnType<typeof setTimeout>

  constructor(parent: AbortSignal | undefined, timeoutMs: number) {
    this.signal = parent ? AbortSignal.any([parent, this.controller.signal]) : this.controller.signal
    if (this.signal.aborted) return
    this.timer = setTimeout(() => {
      this.controller.abort(new Error('Превышено время ожидания ответа от сервера.'))
    }, timeoutMs)
    this.timer.unref?.()
  }

  clear(): void {
    clearTimeout(this.timer)
    this.timer = undefined
  }
}
