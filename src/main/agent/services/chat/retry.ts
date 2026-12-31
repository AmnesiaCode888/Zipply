import type { ChatRetry } from '../ChatService'
import type { GatewayRecovery, ReconnectWindow } from '../../../services/operationStatus'
import { exhaustedLimit } from '../../../../shared/apiError'

interface ApiHttpError extends Error { retrySafe?: boolean; status?: number; retryAfterMs?: number; permanent?: boolean; code?: string }

export function isNonTransientApiError(error: ApiHttpError, pendingOperation = false): boolean {
  if (error.name === 'ZipplyAuthExpiredError' || error.status === 402 || exhaustedLimit(error.code)) return true
  // An error inside an accepted stream may have a provider's 4xx or
  // "permanent" classification. It cannot rule out a saved result.
  if (pendingOperation) return error.code === 'idempotency_conflict'
  if (error.permanent) return true
  if (error.status === 409 && error.code === 'funds_in_use') return false
  if (error.status !== undefined && error.status >= 400 && error.status < 500) {
    return ![408, 425, 429, 499].includes(error.status)
  }
  if (error instanceof TypeError && /Invalid URL/i.test(error.message)) return true
  if (error.message.startsWith('Некорректный URL')) return true
  if (error.message.startsWith('Не удалось открыть прикреплённ')) return true
  if (error.message.startsWith('Размер запроса')) return true
  if (/^API error HTTP (?:400|401|402|403|404|413|422):/.test(error.message)) return true
  if (/(context.{0,30}(length|window|limit|exceed|large)|too many tokens|maximum context)/i.test(error.message)) return true
  return false
}

function isGatewayOrRateLimitError(error: ApiHttpError): boolean {
  if (error.status !== undefined && [408, 429, 502, 503, 504, 520, 521, 522, 523, 524].includes(error.status)) {
    return true
  }
  return (
    /\b(?:408|429|502|503|504|520|521|522|523|524)\b/.test(error.message) ||
    error.message.includes('concurrency') ||
    error.message.includes('Дождитесь')
  )
}

async function sleepWithAbort(delayMs: number, abortSignal?: AbortSignal): Promise<void> {
  if (delayMs <= 0) {
    if (abortSignal?.aborted) throw new Error('Cancelled by user.')
    return
  }
  await new Promise<void>((resolve, reject) => {
    let t: NodeJS.Timeout
    const onAbort = (): void => {
      clearTimeout(t)
      reject(new Error('Cancelled by user.'))
    }
    t = setTimeout(() => {
      if (abortSignal) abortSignal.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    if (abortSignal) {
      if (abortSignal.aborted) {
        clearTimeout(t)
        reject(new Error('Cancelled by user.'))
        return
      }
      abortSignal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

export async function retryWithBackoff<T>(
  fn: (lastAttempt: boolean) => Promise<T>,
  options: {
    maxAttempts?: number
    baseDelayMs?: number
    abortSignal?: AbortSignal
    onRetry?: (retry: ChatRetry) => void
    recovery?: GatewayRecovery
    externalReconnect?: ReconnectWindow
    label: string
    canRetry?: () => boolean
  }
): Promise<T> {
  const maxAttempts = typeof options.maxAttempts === 'number' && Number.isFinite(options.maxAttempts) && options.maxAttempts >= 1
    ? Math.floor(options.maxAttempts)
    : 5
  const baseDelayMs = typeof options.baseDelayMs === 'number' && Number.isFinite(options.baseDelayMs) && options.baseDelayMs >= 0
    ? options.baseDelayMs
    : 1500
  let lastError: Error | null = null
  let attemptLimit = maxAttempts

  for (let attempt = 1; attempt <= attemptLimit; attempt++) {
    if (options.abortSignal?.aborted) throw new Error('Cancelled by user.')

    try {
      const result = await fn(attempt === attemptLimit && !options.externalReconnect)
      if (options.abortSignal?.aborted) throw new Error('Cancelled by user.')
      return result
    } catch (err: unknown) {
      const error = (err instanceof Error ? err : new Error(String(err))) as ApiHttpError
      if (options.abortSignal?.aborted || error.message === 'Cancelled by user.') {
        throw new Error('Cancelled by user.')
      }
      lastError = error
      const waitingForFunds = error.status === 409 && error.code === 'funds_in_use'
      // ManagedOperation clears pending only for definitive refusals.
      // An ambiguous POST can only be recovered via the original key.
      const cacheMiss = options.recovery?.reconnect && options.maxAttempts === undefined &&
        error.status === 409 && error.code === 'cache_miss' && error.retrySafe !== false
      if (options.canRetry?.() === false || (!cacheMiss && isNonTransientApiError(error))) throw error
      const reconnect = options.recovery?.reconnect ?? options.externalReconnect
      // Include unknown failures before dispatch, empty 429 bodies and long
      // Retry-After values. A failed external stream also needs a draft reset.
      if (reconnect && options.maxAttempts === undefined) {
        if (options.externalReconnect) options.onRetry?.({
          attempt: attempt + 1, maxAttempts: Math.max(attempt + 1, maxAttempts),
          delayMs: Math.max(15_000, error.retryAfterMs ?? 0),
          ...(error.status === 429 ? { rateLimited: true } : {})
        })
        await reconnect.wait(options.abortSignal, error.retryAfterMs)
        attemptLimit = attempt + 1
        continue
      }
      // A caller with a finite retry policy can decline a long wait, but
      // this must never block status reads for an already submitted POST.
      if ((error.retryAfterMs ?? 0) > 120_000) throw error
      // The explicit temporary refusal has not reached a provider. Interactive
      // callers without a smaller explicit retry limit may wait up to a minute.
      attemptLimit = waitingForFunds && options.maxAttempts === undefined ? Math.max(maxAttempts, 13) : maxAttempts
      if (attempt >= attemptLimit) throw error
      if (error.status === 429 && attempt >= 2) throw error
      // Only a closed, explicitly retryable Zipply 503 can get here. Ambiguous
      // operations stay pending and are recovered with GETs in ChatService.
      const outage = error.status === 503 ? options.recovery : undefined
      if (!outage) console.warn(`[ChatService] ${options.label} attempt ${attempt}/${attemptLimit} failed:`, error.message)

      if (attempt < attemptLimit) {
        let delayMs = 0
        if (typeof error.retryAfterMs === 'number' && error.retryAfterMs >= 0) {
          delayMs = error.retryAfterMs + (!outage && baseDelayMs > 0 ? Math.random() * 250 : 0)
        } else if (baseDelayMs > 0) {
          delayMs = isGatewayOrRateLimitError(error)
            ? Math.min(12_000, baseDelayMs * 2 ** (attempt - 1)) + Math.random() * 400
            : Math.min(8_000, Math.round(baseDelayMs * 0.7) * attempt) + Math.random() * 300
        }
        if (waitingForFunds && baseDelayMs > 0) delayMs = Math.max(5000, delayMs)
        const retry = {
          attempt: attempt + 1,
          maxAttempts: error.status === 429 ? Math.min(attemptLimit, 2) : attemptLimit,
          ...(error.status === 429 ? { rateLimited: true } : {}),
          ...(waitingForFunds ? { waitingForFunds: true } : {}),
          delayMs: Math.ceil(delayMs)
        }
        if (outage) {
          if (!outage.reserveDelay(retry.delayMs)) throw error
        } else options.onRetry?.(retry)
        await sleepWithAbort(retry.delayMs, options.abortSignal)
      }
    }
  }

  throw lastError || new Error('Request failed after max retries.')
}
