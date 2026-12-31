import { setTimeout as sleep } from 'node:timers/promises'
import { withAbort } from './withAbort'

type Operation = {
  id?: string
  status?: string
  answer?: string
  error_code?: string
  recovery?: {kind:string}
  turn?: {text:string; toolCalls:import('../agent/services/chat/types').ToolCallChunk[]; finishReason:string}
  charge_nano?: number
  settled?: number
  next_action?: string
  retrySafe?: boolean
  retryAfterMs?: number
}

export function hasSavedAnswer(operation?: Operation): operation is Operation & { answer: string } {
  return typeof operation?.answer === 'string' && !!operation.answer.trim()
}

const recoveryDelays = [0, 1000, 2000, 3000, 4000, 4000, 4000, 4000, 4000, 3000]
const recoveryLimitMs = 30_000
const reconnectIntervalMs = 15_000
const reconnectLimitMs = 60 * 60_000

export class ReconnectTimeout extends Error {
  readonly permanent = true
  constructor() { super('Не удалось восстановить соединение.') }
}

// One clock for the whole interruption, including failed reads and safe
// admission retries. An unsuccessful probe must not buy another hour.
export class ReconnectWindow {
  private start?: number
  private wallStart = 0

  constructor(private readonly notify?: () => void, private readonly currentAccount?: () => boolean) {}

  get remainingMs(): number {
    if (this.start === undefined) return reconnectLimitMs
    // Count laptop sleep even on platforms where the monotonic timer pauses.
    const elapsed = Math.max(performance.now() - this.start, Date.now() - this.wallStart)
    return Math.max(0, Math.ceil(reconnectLimitMs - elapsed))
  }

  check(): void {
    if (this.currentAccount?.() === false) {
      throw Object.assign(new Error('Аккаунт изменился. Восстановление остановлено.'), { permanent: true })
    }
    if (!this.remainingMs) throw new ReconnectTimeout()
  }

  // Repeat only the local journal action. Repeating its caller could dispatch
  // a generation, run a tool or acknowledge an answer a second time.
  async journal<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    for (;;) {
      try {
        // Even Stop needs one attempt to save the last draft or clear an unsent key.
        return await action()
      } catch (error) {
        if (signal?.aborted || (error as { permanent?: boolean } | null)?.permanent ||
            (error instanceof Error && error.name === 'ZipplyAuthExpiredError')) throw error
        await this.wait(signal)
      }
    }
  }

  async wait(signal?: AbortSignal, retryAfterMs = 0, spentMs = 0): Promise<void> {
    signal?.throwIfAborted()
    this.check()
    if (this.start === undefined) {
      this.start = performance.now() - spentMs
      this.wallStart = Date.now() - spentMs
      this.notify?.()
    }
    const delay = Math.max(0, reconnectIntervalMs - spentMs, retryAfterMs)
    const remaining = this.remainingMs
    await sleep(Math.min(delay, remaining), undefined, { signal })
    signal?.throwIfAborted()
    if (delay >= remaining) throw new ReconnectTimeout()
    this.check()
  }
}

export function parseRetryAfterMs(response: Response): number | undefined {
  const raw = response.headers?.get('retry-after')?.trim()
  if (!raw) return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds * 1000)
  }
  const timestamp = Date.parse(raw)
  if (Number.isFinite(timestamp)) {
    return Math.max(0, timestamp - Date.now())
  }
  return undefined
}

async function lookup(transport: typeof fetch, url: string, headers: Record<string, string>, signal: AbortSignal) {
  const response = await transport(url, { method: 'GET', cache: 'no-store', headers, signal })
  if (!response.ok) {
    void response.body?.cancel().catch(() => {})
    return { status: response.status, result: undefined, retryAfterMs: parseRetryAfterMs(response) }
  }
  const result = await response.json() as Operation
  const delay = result?.retryAfterMs
  const retryAfterMs = parseRetryAfterMs(response) ??
    (typeof delay === 'number' && Number.isSafeInteger(delay) && delay >= 0 ? delay : undefined)
  return { status: response.status, result, retryAfterMs }
}

// Every attempt is abortable, including a transport that ignores its signal.
async function probe(transport: typeof fetch, url: string, headers: Record<string, string>, signal: AbortSignal, remainingMs: number) {
  const timeout = AbortSignal.timeout(Math.min(4000, remainingMs))
  const attempt = AbortSignal.any([signal, timeout])
  const response = await withAbort(lookup(transport, url, headers, attempt), attempt).catch(error => {
    if (error?.name === 'ZipplyAuthExpiredError') throw error
    return undefined
  })
  signal.throwIfAborted()
  return response
}

// Background tasks keep the short budget so the queue does not stall.
export class GatewayRecovery {
  private budget = recoveryLimitMs
  constructor(readonly reconnect?: ReconnectWindow) {}

  get remainingMs(): number { return this.reconnect?.remainingMs ?? this.budget }

  reserveDelay(ms: number): boolean {
    if (this.reconnect) return ms < this.remainingMs
    if (!this.budget || ms > this.budget) return false
    this.budget -= ms
    return true
  }

  async *checks(transport: typeof fetch, url: string, headers: Record<string, string>,
    signal: AbortSignal, delays?: readonly number[]) {
    if (this.reconnect && !delays) {
      // Read immediately, then keep probe starts 15s apart. The reader can
      // return at any yield, so successful requests never show a retry hint.
      for (let i = 0; i < reconnectLimitMs / reconnectIntervalMs; i++) {
        signal.throwIfAborted()
        this.reconnect.check()
        const started = performance.now()
        const response = await probe(transport, url, headers, signal, this.remainingMs)
        this.reconnect.check()
        yield response
        await this.reconnect.wait(signal, response?.retryAfterMs, Math.floor(performance.now() - started))
      }
      throw new ReconnectTimeout()
    }
    const deadline = performance.now() + this.budget
    const remainingMs = () => Math.max(0, Math.ceil(deadline - performance.now()))
    for (const delay of delays ?? recoveryDelays) {
      signal.throwIfAborted()
      const left = remainingMs()
      if (left <= 0) break
      // Leave room for a final check when earlier reads were slow.
      if (delay) await sleep(Math.min(delay, Math.max(0, left - 500)), undefined, { signal })
      signal.throwIfAborted()
      const remaining = remainingMs()
      if (!remaining) break
      const response = await probe(transport, url, headers, signal, remaining)
      this.budget = remainingMs()
      if (!this.budget) break
      yield response
      if (remaining <= 500) break
    }
  }

  async waitUntilReady(transport: typeof fetch, base: string, signal: AbortSignal, customOrigin = false): Promise<void> {
    const initial = this.budget
    let first = true
    for await (const response of this.checks(transport, new URL('/health', base).href, {}, signal)) {
      // A custom proxy can expose only /api/code. A 404 after a transient
      // failure is still part of the outage, not evidence of a missing route.
      if (response?.result?.status === 'ok' || (first && customOrigin && response?.status === 404)) {
        if (first) this.budget = initial
        return
      }
      first = false
    }
    throw Object.assign(new Error('Сервер Zipply временно недоступен. Запрос не отправлен. Попробуйте позже.'), { permanent: true })
  }
}

function validTurn(turn: NonNullable<Operation['turn']>): boolean {
  const { text, toolCalls, finishReason } = turn
  if (typeof text !== 'string' || finishReason !== 'tool_calls' || !Array.isArray(toolCalls) || !toolCalls.length) return false
  const ids = new Set<string>()
  return toolCalls.every(call => {
    if (!call || typeof call.id !== 'string' || !call.id || ids.has(call.id) ||
        typeof call.name !== 'string' || !call.name || typeof call.argumentsJson !== 'string') return false
    ids.add(call.id)
    try {
      const args = JSON.parse(call.argumentsJson)
      return !!args && typeof args === 'object' && !Array.isArray(args)
    } catch { return false }
  })
}

// Poll the original operation through transient connection failures and
// replication delays. A missing row does not authorize another generation.
export async function checkOperation(transport: typeof fetch, base: string, key: string, signal: AbortSignal,
  delays?: readonly number[], options: {
    turns?: boolean
    live?: boolean
    recovery?: GatewayRecovery
    onPending?: () => void
    currentAccount?: () => boolean
  } = {}) {
  const { onPending } = options
  const recovery = options.recovery ?? new GatewayRecovery(
    delays ? undefined : new ReconnectWindow(onPending, options.currentAccount)
  )
  let last: 'missing' | 'unavailable' | 'pending' = 'unavailable'
  let seenPending = false
  const headers = { 'Idempotency-Key': key, 'X-Zipply-Recover': options.turns ? 'turn-v2' : 'text' }
  const url = base.replace(/\/+$/, '') + '/operation'
  for await (const response of recovery.checks(transport, url, headers, signal, delays)) {
    if (!response || [408, 425, 429, 499].includes(response.status) || response.status >= 500) {
      last = 'unavailable'
      continue
    }
    if (response.status === 404) {
      last = 'missing'
      continue
    }
    if (response.status >= 300) {
      if (recovery.reconnect && ![401, 402, 403].includes(response.status)) continue
      throw new Error('Не удалось проверить прошлый запрос. Повторите позже.')
    }
    const { result } = response
    // A proxy can return a successful HTTP status with a partial or unrelated
    // JSON body. Read the same key again, never trust fragments as tool calls.
    if (!result || typeof result.status !== 'string' ||
        (result.answer != null && typeof result.answer !== 'string')) {
      last = 'unavailable'
      continue
    }
    // Older servers saved raw deltas. Match the live stream's visible text,
    // including whitespace, before checking any already displayed prefix.
    if (typeof result?.answer === 'string') result.answer = result.answer.replace(/<think>[\s\S]*?(?:<\/think>|$)/g, '')
    if (options.turns && result.turn != null) {
      if (!validTurn(result.turn)) {
        if (!recovery.reconnect) throw new Error('Сохранённые команды повреждены.')
        last = 'unavailable'
        continue
      }
      if (['confirmed','released','reserved','pending'].includes(result.status ?? '')) return result
    } else if (result) delete result.turn
    // Settlement can precede publication of the receipt. Keep reading the
    // live operation when the server explicitly asks us to wait.
    if (options.live && result.next_action === 'wait' && !hasSavedAnswer(result) &&
        (result.status === 'confirmed' || (result.status === 'released' && !result.charge_nano))) {
      last = 'pending'
      seenPending = true
      continue
    }
    if (result?.status === 'confirmed') return result
    if (result?.status === 'released' && (result.charge_nano == null || result.charge_nano === 0)) return result
    if (result?.status !== 'reserved' && result?.status !== 'pending') {
      throw new Error('Не удалось проверить запрос. Попробуйте позже.')
    }
    if (hasSavedAnswer(result)) return result
    last = 'pending'
    if (!seenPending && !recovery.reconnect) onPending?.()
    seenPending = true
  }
  if (!seenPending && last === 'missing') return undefined
  throw new Error(seenPending
    ? 'Проверка статуса остановлена. Повторный запрос не отправлен.'
    : 'Не удалось проверить прошлый запрос. Повторите позже.')
}
