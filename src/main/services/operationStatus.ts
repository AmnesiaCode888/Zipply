import { setTimeout as sleep } from 'node:timers/promises'

type Operation = { status?: string; answer?: string }

// Poll the original operation through transient connection failures and
// replication delays. A missing row does not authorize another generation.
export async function checkOperation(transport: typeof fetch, base: string, key: string, signal: AbortSignal,
  delays: readonly number[] = [0, 1000, 2000, 4000, 8000, 12000]) {
  let last: 'missing' | 'unavailable' | 'pending' = 'unavailable'
  for (const delay of delays) {
    if (delay) await sleep(delay, undefined, { signal })
    signal.throwIfAborted()
    let response: Response
    try {
      response = await transport(base.replace(/\/+$/, '') + '/operation', {
        method: 'GET', headers: { 'Idempotency-Key': key, 'X-Zipply-Recover': 'text' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)])
      })
    } catch (error) {
      signal.throwIfAborted()
      last = 'unavailable'
      continue
    }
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
      last = 'unavailable'
      continue
    }
    if (result?.status === 'released' || result?.status === 'confirmed') return result
    if (result?.status !== 'reserved' && result?.status !== 'pending') {
      throw new Error('Стоимость прошлого запроса требует сверки. Новый запрос не отправлен. Поддержка — @zipplyhelp.')
    }
    last = 'pending'
  }
  if (last === 'missing') return undefined
  throw new Error(last === 'pending'
    ? 'Сервер ещё завершает прошлый запрос. Новый запрос не отправлен. Проверьте статус через минуту.'
    : 'Не удалось проверить прошлый запрос. Повторите позже.')
}
