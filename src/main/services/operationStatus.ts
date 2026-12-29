import { setTimeout as sleep } from 'node:timers/promises'
import { withAbort } from './withAbort'

type Operation = {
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
const settlementDelays = Array<number>(22).fill(15_000)

async function lookup(transport: typeof fetch, url: string, headers: Record<string, string>, signal: AbortSignal) {
  const response = await transport(url, { method: 'GET', cache: 'no-store', headers, signal })
  if (!response.ok) {
    void response.body?.cancel().catch(() => {})
    return { status: response.status, result: undefined }
  }
  return { status: response.status, result: await response.json() as Operation }
}

// Count only recovery time. Normal generation between two outages can take minutes.
export class GatewayRecovery {
  constructor(private budget = recoveryLimitMs) {}

  get remainingMs(): number { return this.budget }

  reserveDelay(ms: number): boolean {
    if (!this.budget || ms > this.budget) return false
    this.budget -= ms
    return true
  }

  async *checks(transport: typeof fetch, url: string, headers: Record<string, string>,
    signal: AbortSignal, delays: readonly number[] = recoveryDelays) {
    const deadline = performance.now() + this.budget
    const remainingMs = () => Math.max(0, Math.ceil(deadline - performance.now()))
    for (const delay of delays) {
      signal.throwIfAborted()
      const left = remainingMs()
      if (left <= 0) break
      // Leave room for a final check when earlier reads were slow.
      if (delay) await sleep(Math.min(delay, Math.max(0, left - 500)), undefined, { signal })
      signal.throwIfAborted()
      const remaining = remainingMs()
      if (!remaining) break
      const timeout = AbortSignal.timeout(Math.min(4000, remaining))
      const attempt = AbortSignal.any([signal, timeout])
      const response = await withAbort(lookup(transport, url, headers, attempt), attempt).catch(error => {
        if (error?.name === 'ZipplyAuthExpiredError') throw error
        return undefined
      })
      signal.throwIfAborted()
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

// Poll the original operation through transient connection failures and
// replication delays. A missing row does not authorize another generation.
export async function checkOperation(transport: typeof fetch, base: string, key: string, signal: AbortSignal,
  delays?: readonly number[], options: { turns?: boolean; recovery?: GatewayRecovery; onPending?: () => void } = {}) {
  const { recovery = new GatewayRecovery(), onPending } = options
  let last: 'missing' | 'unavailable' | 'pending' = 'unavailable'
  let seenPending = false
  let misses = 0
  const headers = { 'Idempotency-Key': key, 'X-Zipply-Recover': options.turns ? 'turn-v2' : 'text' }
  const url = base.replace(/\/+$/, '') + '/operation'
  async function* checks() {
    yield* recovery.checks(transport, url, headers, signal, delays)
    if (options.turns && !delays && (last !== 'missing' || seenPending)) {
      onPending?.()
      // At most ten minutes of generation plus ten minutes of result retention.
      const reconnect = new GatewayRecovery(20 * 60_000)
      for await (const response of reconnect.checks(transport, url, headers, signal, Array<number>(240).fill(5000))) {
        yield response
        if (response?.status === 404 && misses >= 2) break
      }
      return
    }
    // A single replica miss at the deadline must not erase a known hold.
    if (!seenPending || misses >= 2 || !onPending) return
    // The Worker checks stale holds every minute. Allow several ticks for
    // delayed receipts, only while the original operation is known to exist.
    const settlement = new GatewayRecovery(335_000)
    for await (const response of settlement.checks(transport, url, headers, signal, settlementDelays)) {
      yield response
      if (misses >= 2) break
    }
  }
  for await (const response of checks()) {
    if (!response || response.status === 408 || response.status === 429 || response.status >= 500) {
      if (options.turns && !seenPending && !misses) onPending?.()
      misses++
      last = 'unavailable'
      continue
    }
    if (response.status === 404) {
      misses++
      last = 'missing'
      continue
    }
    if (response.status >= 300) throw new Error('Не удалось проверить прошлый запрос. Повторите позже.')
    const { result } = response
    // Older servers saved raw deltas. Match the live stream's visible text,
    // including whitespace, before checking any already displayed prefix.
    if (typeof result?.answer === 'string') result.answer = result.answer.replace(/<think>[\s\S]*?(?:<\/think>|$)/g, '')
    if (options.turns && result?.turn) {
      const {text,toolCalls,finishReason} = result.turn
      const ids = new Set<string>()
      if (typeof text !== 'string' || finishReason !== 'tool_calls' || !Array.isArray(toolCalls) || !toolCalls.length ||
          toolCalls.some(c => {
            if (!c || typeof c.id !== 'string' || !c.id || ids.has(c.id) || typeof c.name !== 'string' || !c.name || typeof c.argumentsJson !== 'string') return true
            ids.add(c.id)
            const args = JSON.parse(c.argumentsJson)
            return !args || typeof args !== 'object' || Array.isArray(args)
          })) throw new Error('Сохранённые команды повреждены.')
      if (['confirmed','released','reserved','pending'].includes(result.status ?? '')) return result
    } else if (result) delete result.turn
    if (result?.status === 'confirmed') return result
    if (result?.status === 'released' && (result.charge_nano == null || result.charge_nano === 0)) return result
    if (result?.status !== 'reserved' && result?.status !== 'pending') {
      throw new Error('Стоимость прошлого запроса требует сверки. Новый запрос не отправлен. Поддержка — @zipplyhelp.')
    }
    if (hasSavedAnswer(result)) return result
    misses = 0
    last = 'pending'
    if (!seenPending) onPending?.()
    seenPending = true
  }
  if (!seenPending && last === 'missing') return undefined
  throw new Error(seenPending
    ? 'Сервер ещё не закрыл операцию. Проверка статуса остановлена. Повторный запрос не отправлен. При продолжении сначала проверим тот же запрос.'
    : 'Не удалось проверить прошлый запрос. Повторите позже.')
}
