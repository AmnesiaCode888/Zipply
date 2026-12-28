import type { RequestDeadline } from './requestDeadline'

// A terminal Chat Completions choice may be followed by a usage frame, then
// [DONE]. Some gateways leave that connection open indefinitely.
const TRAILER_WAIT_MS = 5000

// The HTTP status is already known. Do not spend a generation timeout waiting
// for an error page or interpret an incomplete payload as a safe retry.
export async function readErrorBody(response: Response, signal: AbortSignal, waitMs: number): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const cancel = (): void => { void reader.cancel().catch(() => {}) }
  const decoder = new TextDecoder()
  let expired = false
  let text = ''
  const timer = setTimeout(() => { expired = true; cancel() }, waitMs)
  signal.addEventListener('abort', cancel, { once: true })
  try {
    while (waitMs > 0 && !expired && text.length < 65536) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) return expired ? '' : text + decoder.decode()
      text += decoder.decode(value, { stream: true })
    }
    return ''
  } catch {
    signal.throwIfAborted()
    return ''
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}

export async function readProviderStream(
  response: Response,
  processLine: (line: string) => boolean,
  options: {
    deadline?: RequestDeadline
    hasTerminalChoice?: () => boolean
    acceptDisconnect?: (error: unknown) => boolean
  }
): Promise<void> {
  if (!response.body) throw new Error('Response body is empty')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const signal = options.deadline?.signal
  let buffer = ''
  let trailerTimer: ReturnType<typeof setTimeout> | undefined
  let trailerExpired = false
  // Custom transports may ignore the fetch signal. Cancelling the reader
  // settles an outstanding read even if the source's cancel hook hangs.
  const cancel = (): void => { void reader.cancel().catch(() => {}) }
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    while (true) {
      signal?.throwIfAborted()
      let next: ReadableStreamReadResult<Uint8Array>
      try { next = await reader.read() }
      catch (error) {
        signal?.throwIfAborted()
        if (options.acceptDisconnect?.(error)) break
        throw error
      }
      signal?.throwIfAborted()
      if (trailerExpired) break
      if (next.done) {
        buffer += decoder.decode()
        if (buffer.trim()) processLine(buffer.trim())
        break
      }
      buffer += decoder.decode(next.value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''
      for (const line of lines) {
        signal?.throwIfAborted()
        if (processLine(line.trim())) return
      }
      if (!trailerTimer && options.hasTerminalChoice?.()) {
        trailerTimer = setTimeout(() => {
          trailerExpired = true
          cancel()
        }, TRAILER_WAIT_MS)
      }
    }
  } finally {
    clearTimeout(trailerTimer)
    signal?.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}
