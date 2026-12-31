import { withAbort } from '../../../services/withAbort'

export class RequestDeadline {
  readonly signal: AbortSignal
  private readonly controller = new AbortController()
  private timer?: ReturnType<typeof setTimeout>
  private lastProgress = performance.now()

  constructor(parent: AbortSignal | undefined, timeoutMs: number) {
    this.signal = parent ? AbortSignal.any([parent, this.controller.signal]) : this.controller.signal
    if (this.signal.aborted) return
    const checkIdle = (): void => {
      if (this.signal.aborted) return
      const remaining = Math.ceil(this.lastProgress + timeoutMs - performance.now())
      if (remaining > 0) {
        this.timer = setTimeout(checkIdle, remaining)
        this.timer.unref?.()
        return
      }
      this.controller.abort(new Error('Превышено время ожидания ответа от сервера.'))
    }
    checkIdle()
  }

  // Provider parsers choose progress explicitly. Only the authenticated
  // Native queue's own position and alive frames also reset the idle clock.
  progress(): void {
    this.lastProgress = performance.now()
  }

  wait<T>(pending: Promise<T>): Promise<T> {
    return withAbort(pending, this.signal)
  }

  clear(): void {
    clearTimeout(this.timer)
    this.timer = undefined
  }
}
