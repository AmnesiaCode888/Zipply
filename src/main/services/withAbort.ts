// Stop waiting without cancelling shared work (e.g. token refresh or a queue predecessor).
export async function withAbort<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: (() => void) | undefined
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason)
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  try { return await Promise.race([cancelled, pending]) }
  finally { if (onAbort) signal.removeEventListener('abort', onAbort) }
}
