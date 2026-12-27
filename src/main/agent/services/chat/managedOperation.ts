import { checkOperation } from '../../../services/operationStatus'
import { ZIPPLY_CODE_API_BASE_URL } from '../../../../shared/auth'
import type { ChatConfig, ChatResponse } from './types'

export async function recoverManagedOperation(
  config: ChatConfig, signal?: AbortSignal, onContentChunk?: (text: string) => void, prefix = ''
): Promise<ChatResponse | undefined> {
  if (config.authMode !== 'zipply') return
  if (!config.requestTransport || !config.operationId) {
    throw Object.assign(new Error('Нельзя проверить прошлый запрос. Автоматический повтор остановлен.'), { permanent: true })
  }
  const prior = await checkOperation(config.requestTransport, config.baseUrl || ZIPPLY_CODE_API_BASE_URL,
    config.operationId, signal ?? new AbortController().signal)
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

export async function requestWalletApproval(args: {
  config: ChatConfig; task: ChatConfig['taskBudget']; model: string; headers: Record<string,string>;
  signal: AbortSignal; send: () => Promise<Response>
}): Promise<Response> {
  const { config, task, model, headers, signal, send } = args
  const response = await send()
  if (response.status !== 402 || !task || task.walletApproved || task.scheduled || config.backgroundRequest || !config.askUser) return response
  const error = await response.clone().json().then(v => v?.error).catch(() => undefined)
  if (error?.code !== 'wallet_approval_required' || !Number.isSafeInteger(error.wallet) ||
      error.wallet <= 0 || error.wallet > task.cap) return response
  const usd = (nano: number) => '$' + (Math.ceil(nano / 10000) / 100000).toFixed(5)
  const once = 'Разрешить один запрос'
  const all = 'Разрешить на всю задачу'
  const answer = await config.askUser({
    question: `Модель ${model}. Для этого запроса потребуется до ${usd(error.wallet)} из API-кошелька. Общий предел задачи с учётом подписки и фоновых вызовов — ${usd(task.cap)}. Если модель вызовет инструмент, ей может понадобиться ещё один запрос. При разовом разрешении я спрошу снова. Разрешить расход?`,
    options:['Остановиться', once, all]
  })
  if (answer !== once && answer !== all) {
    await config.trackOperation?.(null)
    throw Object.assign(new Error('Оплата из кошелька отменена. Этот запрос не отправлен. Предыдущие ответы оплачиваются отдельно.'), { permanent:true, name:'WalletApprovalCancelled' })
  }
  signal.throwIfAborted()
  if (answer === all) task.walletApproved = true
  headers['X-Zipply-Wallet'] = String(answer === all ? task.cap : error.wallet)
  return send()
}
