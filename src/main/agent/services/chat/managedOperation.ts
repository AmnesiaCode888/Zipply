import { randomUUID } from 'crypto'
import { checkOperation } from '../../../services/operationStatus'
import { ZIPPLY_CODE_API_BASE_URL } from '../../../../shared/auth'
import type { ChatConfig, ChatResponse } from './types'

// One generation key spans cache repair and explicit admission retries.
// Only generation POSTs are journaled. AgentRunner clears a successful key atomically
// with the response. Ambiguous failures keep it for read-only recovery after restart.
export class ManagedOperation {
  private inFlight = false

  private key = randomUUID()

  constructor(private readonly config: ChatConfig) {}

  applyHeaders(headers: Record<string, string>, streaming: boolean): void {
    headers['Idempotency-Key'] = this.key
    const billing = this.config.billing
    if (!billing) return
    headers['X-Zipply-Task'] = 'auto:' + billing.id
    headers['X-Zipply-Budget'] = 'auto'
    if (billing.source !== 'plan') headers['X-Zipply-Wallet'] = billing.source
    if (!this.config.backgroundRequest && streaming) headers['X-Zipply-Recover'] = 'text'
  }

  get pending(): boolean { return this.inFlight }

  private async checkpoint(key: string | null): Promise<void> {
    if (this.config.backgroundRequest) return
    try {
      await this.config.trackOperation?.(key)
    } catch (error) {
      throw Object.assign(new Error('Не удалось сохранить состояние запроса.', { cause: error }), { permanent: true })
    }
  }

  async post(send: () => Promise<Response>): Promise<Response> {
    if (this.inFlight) throw Object.assign(new Error('Предыдущий запрос требует проверки.'), { permanent: true })
    await this.checkpoint(this.key)
    this.inFlight = true
    const response = await send()
    // These are explicit refusals. Clear the key before waiting
    // for Retry-After, so a restart never polls an unadmitted request.
    if ([400, 401, 402, 403, 404, 413, 422, 429].includes(response.status)) await this.declined()
    return response
  }

  async declined(): Promise<void> {
    if (!this.inFlight) return
    this.inFlight = false
    await this.checkpoint(null)
  }

  // The gateway confirms that every attempted route rejected the request and
  // all holds are closed. A new key may then identify the next generation.
  async restartDeclined(): Promise<void> {
    await this.declined()
    this.key = randomUUID()
  }

  async recover(
    signal?: AbortSignal, onContentChunk?: (text: string) => void, prefix = ''
  ): Promise<ChatResponse | undefined> {
    const config = this.config
    if (!config.requestTransport) {
      throw Object.assign(new Error('Нельзя проверить прошлый запрос. Автоматический повтор остановлен.'), { permanent: true })
    }
    const prior = await checkOperation(config.requestTransport, config.baseUrl || ZIPPLY_CODE_API_BASE_URL,
      this.key, signal ?? new AbortController().signal)
    if (!prior) {
      // An absent row does not prove that the original request cannot still arrive.
      throw Object.assign(new Error('Не удалось подтвердить состояние прошлого запроса. Автоматический повтор остановлен.'), { permanent: true })
    }
    if (prior.status === 'confirmed' && typeof prior.answer === 'string' && prior.answer.trim()) {
      if (!prior.answer.startsWith(prefix)) return
      if (prior.answer.length > prefix.length) onContentChunk?.(prior.answer.slice(prefix.length))
      return { status:'completed', content:prior.answer, reasoningContent:'', toolCalls:[], finishReason:'stop' }
    }
    throw Object.assign(new Error(prior.status === 'released'
      ? 'Резерв снят. Запрос можно отправить заново.'
      : 'Запрос уже оплачен. Автоматический повтор остановлен.'), { permanent:true })
  }
}
