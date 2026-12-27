const HTML_START_RE = /^\s*(?:<!doctype\s+html\b|<!--\[if\b|<html[\s>]|<head[\s>]|<body[\s>])/i
const HTML_TAG_RE = /<(?:html|head|body|title|h1|h2|div|p|section|script|style)\b[^>]*>/i
const API_HTTP_ERROR_RE = /^(API error HTTP|Embeddings API error HTTP)\s+(\d{3}):\s*([\s\S]+)$/i

const HTTP_STATUS_DESCRIPTIONS: Record<number, string> = {
  408: 'Превышено время ожидания запроса (Request Timeout)',
  429: 'Лимит запросов исчерпан (Too Many Requests)',
  500: 'Внутренняя ошибка сервера провайдера (Internal Server Error)',
  502: 'Сервер провайдера временно недоступен — ошибка шлюза (Bad Gateway)',
  503: 'Сервис провайдера временно недоступен или перегружен (Service Unavailable)',
  504: 'Превышено время ожидания ответа от сервера провайдера (Gateway Timeout)',
  520: 'Временная ошибка прокси-сервера провайдера',
  521: 'Сервер провайдера недоступен (Web Server Is Down)',
  522: 'Превышено время подключения к серверу провайдера',
  523: 'Сервер провайдера недостижим',
  524: 'Превышено время ожидания ответа через прокси'
}

// Only call for the built-in Zipply transport. A custom provider may use 402 for unrelated errors.
export function zipplyFundingFailure(message: string): 'wallet' | 'subscription' | undefined {
  const reason = message.trim().toLowerCase().replace(/_/g, ' ')
  if (reason === 'api error http 402: insufficient balance' || reason === 'api error http 402: context budget exceeded') return 'wallet'
  if (reason.startsWith('лимит подписки исчерпан') || reason === 'quota exhausted' || reason === 'api error http 429: quota exhausted') return 'subscription'
  return undefined
}

export function isHtmlPayload(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  return HTML_START_RE.test(trimmed) || HTML_TAG_RE.test(trimmed)
}

export function describeHttpStatus(status: number): string | null {
  if (HTTP_STATUS_DESCRIPTIONS[status]) return HTTP_STATUS_DESCRIPTIONS[status]
  if (status >= 500 && status < 600) return 'Временная ошибка сервера провайдера'
  return null
}

function extractHtmlTitle(html: string): string | null {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  if (!match) return null
  const clean = match[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  if (!clean || /^(just a moment|attention required|cloudflare)/i.test(clean)) return null
  return clean.slice(0, 120)
}

function extractJsonErrorMessage(rawBody: string): string | null {
  try {
    const parsed = JSON.parse(rawBody) as {
      error?: { message?: unknown }
      message?: unknown
      detail?: unknown
    }
    const candidates = [parsed?.error?.message, parsed?.message, parsed?.detail]
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim()) {
        return candidate.trim()
      }
    }
  } catch {
    /* not JSON */
  }
  return null
}

/**
 * Extracts a concise, human-readable error message from an HTTP error body,
 * replacing raw HTML error pages (e.g. Cloudflare 502/503/504) with a clear description.
 */
export function extractApiErrorMessage(status: number, rawBody: string): string {
  const jsonMessage = extractJsonErrorMessage(rawBody)
  if (jsonMessage) {
    if (!isHtmlPayload(jsonMessage)) {
      return jsonMessage.replace(/\s+/g, ' ').slice(0, 300)
    }
  }

  const trimmed = rawBody.trim()
  if (!trimmed || isHtmlPayload(trimmed)) {
    const statusDesc = describeHttpStatus(status)
    if (statusDesc) return statusDesc
    const title = extractHtmlTitle(trimmed)
    return title
      ? `Сервер вернул HTML-страницу ошибки (${title})`
      : 'Сервер вернул HTML-страницу ошибки'
  }

  return trimmed.replace(/\s+/g, ' ').slice(0, 300)
}

export function formatHttpApiError(status: number, rawBody: string, prefix = 'API error HTTP'): string {
  const message = extractApiErrorMessage(status, rawBody)
  if (status === 429 && prefix === 'API error HTTP') {
    try {
      const error = JSON.parse(rawBody)?.error
      if (error?.code === 'quota_exhausted' && typeof error.resetsAt === 'string') {
        const date = new Date(error.resetsAt)
        const period = error.window === 'week' ? 'неделя' : error.window === 'cycle' ? 'период' : 'тариф'
        if (Number.isFinite(date.getTime())) return 'Лимит подписки исчерпан (' + period + '). Обновление ' + date.toLocaleString('ru-RU') + '.'
      }
      const labels: Record<string, string> = {
        shared_ip: 'Достигнут общий лимит запросов с этого IP-адреса.',
        provider_rate_limit: 'Провайдер модели временно ограничил запросы.',
        key_tpm: 'Достигнут минутный лимит токенов ключа.',
        plan_tpm: 'Достигнут минутный лимит токенов подписки.',
        key_rpm: 'Достигнут минутный лимит запросов ключа.',
        plan_rpm: 'Достигнут минутный лимит запросов подписки.',
        key_parallel: 'Уже выполняется максимум запросов для этого ключа. Дождитесь завершения одного из них.',
        plan_parallel: 'Уже выполняется максимум запросов для этой подписки. Дождитесь завершения одного из них.'
      }
      if (typeof error?.reason === 'string' && Object.hasOwn(labels, error.reason)) {
        const seconds = error.retryAfter
        return labels[error.reason] + (Number.isSafeInteger(seconds) && seconds > 0 ? ' Повторите через ' + seconds + ' с.' : '')
      }
    } catch { /* Non-JSON response */ }
    const jsonMessage = extractJsonErrorMessage(rawBody)
    if (jsonMessage && !isHtmlPayload(jsonMessage)) return jsonMessage.replace(/\s+/g, ' ').slice(0, 300)
    return 'Лимит запросов исчерпан (HTTP 429).'
  }
  return `${prefix} ${status}: ${message}`
}

/**
 * Normalizes an error string before showing it in the chat UI so raw HTML
 * payloads are never rendered in assistant error bubbles.
 */
export function formatDisplayErrorMessage(rawMessage: string): string {
  const trimmed = rawMessage.trim()
  if (!trimmed) return ''

  const match = trimmed.match(API_HTTP_ERROR_RE)
  const status = match ? Number(match[2]) : undefined
  const reason = (match?.[3] ?? trimmed).toLowerCase().replace(/[_-]+/g, ' ')
  if (/funds in use/.test(reason)) return 'Средства временно заняты другим запросом. Дождитесь его завершения и повторите.'
  if (/task budget exceeded/.test(reason)) return 'Для этого запроса не хватает бюджета задачи. Сократите историю или выберите более дешёвую модель.'
  if (/invalid task budget/.test(reason)) return 'Сервер отклонил настройки бюджета. Проверьте версию сервера или задайте лимит в настройках и начните новую задачу.'
  if (/task budget changed/.test(reason)) return 'У этой задачи уже зафиксирован лимит расходов. Новый лимит применяется со следующей задачи.'
  if (/wallet approval required/.test(reason)) return 'Нужно разрешение на расход из API-кошелька. Списание не выполнено.'
  if (/request released/.test(reason)) return 'Резерв снят. Запрос можно отправить заново.'
  if (/idempotency conflict/.test(reason)) return 'Содержимое запроса изменилось. Автоматический повтор остановлен.'
  if (/request confirmed/.test(reason)) return 'Этот запрос уже оплачен. Автоматический повтор остановлен.'
  if (/request (reserved|pending)/.test(reason)) return 'Запрос уже в работе. Дождитесь его завершения.'
  if (/route busy|route circuit open|provider unavailable/.test(reason)) return 'Маршрут модели временно недоступен. Выберите другую модель или повторите позже.'
  if (/provider budget/.test(reason)) return 'Бюджет провайдера исчерпан. Выберите другую модель.'
  if (/images unsupported|too many images/.test(reason)) return 'Маршрут не принимает эти изображения. Уменьшите их количество или смените модель.'
  if (/context (?:length|window)|too many tokens|prompt too long|context exceeded/.test(reason))
    return 'Диалог не помещается в контекст модели. Начните новый чат или сократите вложения.'
  if (/quota exhausted|plan limit|weekly limit|subscription limit/.test(reason))
    return 'Лимит тарифа исчерпан. Проверьте дату обновления лимита в разделе «Использование».'
  if (/context budget exceeded/.test(reason))
    return 'Остатка подписки и средств на балансе недостаточно для такой длинной истории. Начните новый чат или выберите более доступную модель.'
  if (status === 402 || /insufficient (?:balance|funds|credits|quota)|balance too low/.test(reason))
    return 'Недостаточно средств для этого запроса. Пополните баланс или выберите более доступную модель.'
  if (/invalid api key|incorrect api key|api key revoked/.test(reason))
    return 'Ключ API недействителен. Проверьте его в настройках провайдера.'
  if (status === 401 || /token expired|invalid token|session expired/.test(reason))
    return 'Не удалось подтвердить вход. Войдите в аккаунт заново или проверьте ключ провайдера.'
  if (/model (?:unavailable|not found|disabled|not allowed)|unknown model/.test(reason))
    return 'Эта модель сейчас недоступна. Обновите список моделей или выберите другую.'
  if (status === 403) return 'Нет доступа к запросу. Проверьте права ключа и доступность модели на вашем тарифе.'
  if (status === 404) return 'Модель или адрес API не найдены. Проверьте настройки подключения.'
  if (status === 413 || /payload too large|file too large/.test(reason))
    return 'Запрос не помещается целиком. Сократите сообщение или вложения. Если чат длинный, начните новый с кратким описанием задачи.'
  if (reason === 'billing limit exceeded')
    return 'Достигнут лимит ключа или одновременных запросов. Дождитесь окончания других задач и проверьте настройки ключа.'
  if (reason === 'rate limit' || reason === 'rate limit exceeded' || reason === 'rate limited')
    return 'Слишком много запросов или токенов за минуту. Повторите попытку через минуту.'
  if (status === 429 || /rate limit|too many requests|concurrency limit|лимит запросов исчерпан/.test(reason))
    return 'Слишком много запросов. Дождитесь окончания других задач и повторите попытку.'
  if (status === 408 || status === 504 || /timed? out|timeout/.test(reason))
    return 'Модель не ответила вовремя. Повторите запрос или выберите другую модель.'
  if (/fetch failed|failed to fetch|econnreset|enotfound|econnrefused|network error|err internet disconnected/.test(reason))
    return 'Нет связи с сервером. Проверьте подключение к интернету и повторите запрос.'
  if (/maintenance|service maintenance/.test(reason))
    return 'На сервере идут технические работы. Попробуйте позже.'
  if (status === 400 || status === 422) return 'Модель отклонила формат запроса. Проверьте вложения и параметры модели.'
  if (status === 409) return 'Запрос уже обрабатывается. Дождитесь результата перед повторной отправкой.'
  if (status && status >= 500) return 'Сервис временно недоступен. Повторите запрос позже или смените модель.'
  if (status || isHtmlPayload(trimmed)) return 'Не удалось выполнить запрос. Повторите попытку или обратитесь в поддержку @zipplyhelp.'
  return trimmed
}
