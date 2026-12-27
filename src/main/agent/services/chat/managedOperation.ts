import type { RequestDeadline } from './requestDeadline'
import { randomUUID } from 'crypto'
import { checkOperation } from '../../../services/operationStatus'
import { ZIPPLY_CODE_API_BASE_URL } from '../../../../shared/auth'
import type { ChatConfig, ChatResponse } from './types'

// One generation key spans cache repair, wallet consent and explicit admission retries.
// Only generation POSTs are journaled. AgentRunner clears a successful key atomically
// with the response. Ambiguous failures keep it for read-only recovery after restart.
export class ManagedOperation {
  private inFlight = false

  private readonly key = randomUUID()

  constructor(private readonly config: ChatConfig) {}

  applyHeaders(headers: Record<string, string>, streaming: boolean): void {
    headers['Idempotency-Key'] = this.key
    const task = this.config.taskBudget
    if (!task) return
    headers['X-Zipply-Task'] = task.cap === null ? 'auto:' + task.id : task.id
    headers['X-Zipply-Budget'] = task.cap === null ? 'auto' : String(task.cap)
    if (task.cap !== null && task.walletApproved) headers['X-Zipply-Wallet'] = String(task.cap)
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
    // These are explicit refusals. Clear the key before prompting for money or
    // waiting for Retry-After, so a restart never polls an unadmitted request.
    if ([400, 401, 402, 403, 404, 413, 422, 429].includes(response.status)) await this.declined()
    return response
  }

  async declined(): Promise<void> {
    if (!this.inFlight) return
    this.inFlight = false
    await this.checkpoint(null)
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

export async function requestWalletApproval(args: {
  config: ChatConfig; task: ChatConfig['taskBudget']; model: string; headers: Record<string,string>;
  deadline: RequestDeadline; send: () => Promise<Response>
}): Promise<Response> {
  const { config, task, model, headers, deadline, send } = args
  const { signal } = deadline
  const response = await send()
  if (response.status !== 402 || !task || (task.cap !== null && task.walletApproved) || task.scheduled || config.backgroundRequest || !config.askUser) return response
  const error = await response.clone().json().then(v => v?.error).catch(() => undefined)
  if (error?.code !== 'wallet_approval_required' || !Number.isSafeInteger(error.wallet) ||
      error.wallet <= 0 || (task.cap !== null && error.wallet > task.cap)) return response
  const usd = (nano: number) => '$' + (Math.ceil(nano / 10000) / 100000).toFixed(5)
  const once = 'Разрешить один запрос'
  const all = 'Разрешить на всю задачу'
  signal.throwIfAborted()
  let answer
  deadline.clear()
  config.onWalletWait?.(true)
  try {
    answer = await config.askUser({
      question: `Разрешить модели ${model} потратить до ${usd(error.wallet)} из API-кошелька на этот запрос? ` +
        (task.cap === null ? 'Следующая доплата потребует отдельного разрешения.'
          : `Бюджет всей задачи с учётом подписки и фоновых вызовов — ${usd(task.cap)}.`),
      options: task.cap === null ? ['Остановиться', once] : ['Остановиться', once, all]
    })
  } catch (cause) {
    // The operation has been declined. A broken dialog must not trigger
    // another POST or another prompt through transport backoff.
    throw Object.assign(new Error('Не удалось получить разрешение на оплату.', { cause }), { permanent: true })
  } finally {
    config.onWalletWait?.(false)
    deadline.restart()
  }
  if (answer !== once && !(answer === all && task.cap !== null)) {
    throw Object.assign(new Error('Оплата из кошелька отменена. Этот запрос не отправлен. Предыдущие ответы оплачиваются отдельно.'), { permanent:true, name:'WalletApprovalCancelled' })
  }
  signal.throwIfAborted()
  if (answer === all) task.walletApproved = true
  headers['X-Zipply-Wallet'] = String(answer === all ? task.cap : error.wallet)
  return send()
}
