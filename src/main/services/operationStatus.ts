import { setTimeout as sleep } from 'node:timers/promises'

// Poll only the read-only status endpoint. Never replay a generation here.
export async function checkOperation(transport: typeof fetch, base: string, key: string, signal: AbortSignal,
  delays: readonly number[] = [0, 1500, 3000, 5000]) {
  for (const delay of delays) {
    if (delay) await sleep(delay, undefined, { signal })
    signal.throwIfAborted()
    const response = await transport(base.replace(/\/+$/, '') + '/operation', {
      method: 'GET', headers: { 'Idempotency-Key': key, 'X-Zipply-Recover': 'text' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)])
    })
    if (response.status === 404) return undefined
    if (!response.ok) throw new Error('Не удалось проверить прошлый запрос. Повторите позже.')
    const result = await response.json() as { status?: string; answer?: string }
    if (result?.status === 'released' || result?.status === 'confirmed') return result
    if (result?.status !== 'reserved' && result?.status !== 'pending') {
      throw new Error('Стоимость прошлого запроса требует сверки. Новый запрос не отправлен. Поддержка — @zipplyhelp.')
    }
  }
  throw new Error('Сервер ещё завершает прошлый запрос. Новый запрос не отправлен. Проверьте статус через минуту.')
}
