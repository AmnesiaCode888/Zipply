import { setTimeout as sleep } from 'node:timers/promises'

type Operation = { status?: string; answer?: string }

const initialDelays = [0, 1000, 2000, 4000, 8000, 12000]
const recoveryDelays = [...initialDelays, ...Array<number>(8).fill(12000)]
const recoveryLimitMs = 130_000

// Poll the original operation through transient connection failures and
// replication delays. A missing row does not authorize another generation.
export async function checkOperation(transport: typeof fetch, base: string, key: string, signal: AbortSignal,
  delays?: readonly number[]) {
  let last: 'missing' | 'unavailable' = 'unavailable'
  let seenPending = false
  const deadline = performance.now() + recoveryLimitMs
  for (const [index, delay] of (delays ?? recoveryDelays).entries()) {
    // Extend only known operations. A later replica miss cannot undo acceptance.
    if (!delays && !seenPending && index >= initialDelays.length) break
    if (performance.now() + delay >= deadline) break
    if (delay) await sleep(delay, undefined, { signal })
    signal.throwIfAborted()
    const remaining = Math.ceil(deadline - performance.now())
    if (remaining <= 0) break
    let response: Response
    try {
      response = await transport(base.replace(/\/+$/, '') + '/operation', {
        method: 'GET', headers: { 'Idempotency-Key': key, 'X-Zipply-Recover': 'text' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(Math.min(8000, remaining))])
      })
    } catch (error) {
      signal.throwIfAborted()
      last = 'unavailable'
      continue
    }
    signal.throwIfAborted()
    if (!response.ok) void response.body?.cancel().catch(() => {})
    if (response.status === 404) {
      last = 'missing'
      continue
    }
    if (response.status === 429 || response.status >= 500) {
      last = 'unavailable'
      continue
    }
    if (!response.ok) throw new Error('Не удалось проверить прошлый запрос. Повторите позже.')
    let result: Operation
    try { result = await response.json() as Operation }
    catch {
      signal.throwIfAborted()
      last = 'unavailable'
      continue
    }
    signal.throwIfAborted()
    if (result?.status === 'released' || result?.status === 'confirmed') return result
    if (result?.status !== 'reserved' && result?.status !== 'pending') {
      throw new Error('Стоимость прошлого запроса требует сверки. Новый запрос не отправлен. Поддержка — @zipplyhelp.')
    }
    seenPending = true
  }
  if (!seenPending && last === 'missing') return undefined
  throw new Error(seenPending
    ? 'Сервер пока не подтвердил завершение запроса. Проверка статуса остановлена. Повторный запрос не отправлен.'
    : 'Не удалось проверить прошлый запрос. Повторите позже.')
}
