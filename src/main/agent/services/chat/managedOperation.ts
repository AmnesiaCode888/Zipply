import { randomUUID } from 'crypto'
import { checkOperation, GatewayRecovery, hasSavedAnswer } from '../../../services/operationStatus'
import { ZIPPLY_CODE_API_BASE_URL } from '../../../../shared/auth'
import type { ChatConfig, ChatResponse } from './types'

export class ReleasedOperationError extends Error {
  readonly permanent = true
  constructor(readonly retrySafe: boolean, noDebit: boolean, readonly retryAfterMs = 0) {
    super(noDebit
      ? 'Ответ модели не получен. Резерв снят. Списание с кошелька за этот запрос — 0 $. Попробуйте позже или смените модель.'
      : 'Ответ модели не получен. Резерв снят. Попробуйте позже или смените модель.')
  }
}

// One generation key spans cache repair and explicit admission retries.
// Only generation POSTs are journaled. AgentRunner clears a successful key atomically
// with the response. Ambiguous failures keep it for read-only recovery after restart.
export class ManagedOperation {
  private inFlight = false
  operationId?: string
  readonly admissionRecovery = new GatewayRecovery()
  private replacementRecovery?: GatewayRecovery
  private checkedHealth = false

  private key = randomUUID()

  constructor(private readonly config: ChatConfig) {}

  applyHeaders(headers: Record<string, string>, streaming: boolean): void {
    headers['Idempotency-Key'] = this.key
    const billing = this.config.billing
    if (!billing) return
    headers['X-Zipply-Task'] = 'auto:' + billing.id
    headers['X-Zipply-Budget'] = 'auto'
    if (billing.source !== 'plan') headers['X-Zipply-Wallet'] = billing.source
    headers['X-Zipply-Operation'] = this.config.recoverSummary ? 'summary' : 'chat'
    if ((!this.config.backgroundRequest && streaming) || this.config.recoverSummary) headers['X-Zipply-Recover'] =
      this.config.turnRecovery && this.config.trackOperation && !this.config.recoverSummary ? 'turn-v2' : 'text'
  }

  get pending(): boolean { return this.inFlight }
  get recovery(): GatewayRecovery { return this.replacementRecovery ?? this.admissionRecovery }

  private async checkpoint(key: string | null): Promise<void> {
    if (this.config.backgroundRequest) return
    try {
      await this.config.trackOperation?.(key)
    } catch (error) {
      throw Object.assign(new Error('Не удалось сохранить состояние запроса.', { cause: error }), { permanent: true })
    }
  }

  async ensureReady(signal: AbortSignal): Promise<void> {
    if (!this.checkedHealth && this.config.healthTransport) {
      const base = this.config.baseUrl || ZIPPLY_CODE_API_BASE_URL
      const customOrigin = new URL(base).origin !== new URL(ZIPPLY_CODE_API_BASE_URL).origin
      await this.admissionRecovery.waitUntilReady(this.config.healthTransport, base, signal, customOrigin)
      this.checkedHealth = true
    }
  }

  async post(send: () => Promise<Response>, signal: AbortSignal): Promise<Response> {
    if (this.inFlight) throw Object.assign(new Error('Предыдущий запрос требует проверки.'), { permanent: true })
    signal.throwIfAborted()
    await this.checkpoint(this.key)
    try {
      // Stop or a budget change may have arrived while persisting the key.
      signal.throwIfAborted()
      this.config.beforeGeneration?.('dispatch')
    } catch (error) {
      await this.checkpoint(null)
      throw error
    }
    this.inFlight = true
    const response = await send()
    this.operationId = response.headers.get('x-operation-id') ?? undefined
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
  async restartDeclined(): Promise<boolean> {
    await this.declined()
    if (this.replacementRecovery) return false
    this.key = randomUUID()
    // Retry-After can consume the whole admission budget. The replacement
    // can still be billed, so its status reads need their own deadline.
    this.replacementRecovery = new GatewayRecovery()
    return true
  }

  async recover(
    signal?: AbortSignal, onContentChunk?: (text: string) => void, prefix = ''
  ): Promise<ChatResponse | undefined> {
    const config = this.config
    if (!config.requestTransport) {
      throw Object.assign(new Error('Войдите в Zipply, чтобы проверить предыдущий запрос.'), { permanent: true })
    }
    if (!config.backgroundRequest && !config.recoverSummary && prefix) await config.beforeOperationRecovery?.()
    const pending = !config.backgroundRequest && config.trackOperation && config.onOperationPending
    const prior = await checkOperation(config.requestTransport, config.baseUrl || ZIPPLY_CODE_API_BASE_URL,
      this.key, signal ?? new AbortController().signal, undefined, {
        turns: !!(config.turnRecovery && config.trackOperation && !config.recoverSummary && !config.backgroundRequest), recovery: this.recovery, onPending: pending ? () => pending(!!config.recoverSummary) : undefined
      })
    if (config.currentAccount?.() === false) throw Object.assign(new Error('Аккаунт изменился. Восстановление остановлено.'), {permanent:true})
    if (!prior) {
      // An absent row does not prove that the original request cannot still arrive.
      throw Object.assign(new Error('Пока нет подтверждения от сервера. Нажмите «Продолжить», чтобы проверить запрос ещё раз.'), { permanent: true })
    }
    if (prior.turn) {
      if (!prior.turn.text.startsWith(prefix)) throw Object.assign(new Error('Сохранённый ответ отличается от показанного.'), {permanent:true})
      return { status:'completed', content:prior.turn.text, reasoningContent:'', toolCalls:prior.turn.toolCalls, finishReason:'tool_calls' }
    }
    if (hasSavedAnswer(prior)) {
      if (!prior.answer.startsWith(prefix)) return
      if (prior.answer.length > prefix.length) onContentChunk?.(prior.answer.slice(prefix.length))
      return { status:'completed', content:prior.answer, reasoningContent:'', toolCalls:[], finishReason:'stop' }
    }
    if (prior.status === 'released') {
      // Keep the key for consent on resume. Only restartDeclined clears it
      // when the live request actually takes a proven safe replacement.
      const noDebit = prior.charge_nano === 0 && typeof prior.settled === 'number' && prior.settled > 0
      const delay = prior.retryAfterMs ?? 0
      const safe = prior.retrySafe === true && noDebit &&
        (prior.next_action === undefined || prior.next_action === 'retry_after') &&
        Number.isSafeInteger(delay) && delay >= 0 && delay <= 30_000
      const error = new ReleasedOperationError(safe, noDebit, delay)
      if (prior.error_code === 'client_disconnected') error.message = 'Связь прервалась до завершения ответа. ' + error.message
      if (prior.recovery?.kind === 'storage_failed') error.message = 'Не удалось сохранить ответ. ' + error.message
      throw error
    }
    throw Object.assign(new Error('Запрос уже оплачен. Повторно его не отправляли.'), { permanent:true })
  }
}
