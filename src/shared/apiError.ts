const HTML_START_RE = /^\s*(?:<!doctype\s+html\b|<!--\[if\b|<html[\s>]|<head[\s>]|<body[\s>])/i
const HTML_TAG_RE = /<(?:html|head|body|title|h1|h2|div|p|section|script|style)\b[^>]*>/i
const API_HTTP_ERROR_RE = /^(API error HTTP|Embeddings API error HTTP)\s+(\d{3}):\s*([\s\S]+)$/i

export function exhaustedLimit(code?: string): boolean {
  return /^(?:insufficient_balance|insufficient_quota|quota_exhausted|context_budget_exceeded|billing_limit_exceeded|task_budget_exceeded|native_quota_exhausted)$/i.test(code ?? '')
}

// Some gateways use error: "quota_exhausted". Never treat a free-form
// message as a machine code, since codes are also used in run telemetry.
export function apiErrorCode(error: unknown, fallback?: unknown): string | undefined {
  const fields = error as { code?: unknown; type?: unknown } | null
  for (const candidate of [fields?.code, fallback, fields?.type, error]) {
    if (typeof candidate === 'string' && /^[a-z0-9_.-]{1,96}$/i.test(candidate)) return candidate.toLowerCase()
  }
  return undefined
}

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
  if (reason.startsWith('лимит подписки исчерпан') || reason === 'quota exhausted' || reason === 'api error http 402: quota exhausted' || reason === 'api error http 429: quota exhausted') return 'subscription'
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
      const data = JSON.parse(rawBody)
      const error = data?.error ?? data
      const code = apiErrorCode(error, data?.code)
      if (code === 'quota_exhausted' || code === 'billing_limit_exceeded' || code === 'insufficient_quota') return 'Лимит подписки исчерпан.'
      if (code === 'insufficient_balance' || code === 'context_budget_exceeded') return 'Недостаточно средств на балансе.'
    } catch { /* Non-JSON response */ }
    return 'Слишком много запросов. Попробуйте чуть позже.'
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
  // Keep the original run reason for resume and diagnostics, including
  // failures wrapped by the context compactor. The chat has its own button.
  if (/не удалось восстановить соединение|проверка статуса остановлена/.test(reason))
    return 'Не удалось восстановить соединение.'
  if (/^достигнут лимит длины ответа/.test(reason)) return 'Ответ не поместился целиком.'
  if (/поток (?:ответа модели оборвался|резюме прервался)|ответ модели прерван до завершения/.test(reason))
    return 'Ответ прервался.'
  if (/ответ модели не получен\. резерв снят|request released/.test(reason)) return 'Ответ прервался.'
  if (/уже оплачен|request confirmed/.test(reason)) return 'Ответ недоступен.'
  if (/модель временно недоступна/.test(reason))
    return reason.includes('с изображениями') ? 'Модель временно недоступна с изображениями.' : 'Модель временно недоступна.'
  if ((status === 429 && !/quota exhausted|billing limit/.test(reason)) || /rate limit|too many requests|concurrency limit/.test(reason)) return 'Слишком много запросов. Попробуйте чуть позже.'
  if (/quota exhausted|plan limit|weekly limit|subscription limit|billing limit exceeded|rate limit|too many requests|concurrency limit|лимит (?:подписки |запросов |тарифа )?исчерпан/.test(reason))
    return 'Лимит исчерпан.'
  if (/funds in use/.test(reason)) return 'Дождитесь завершения другого запроса.'
  if (/task budget (exceeded|changed)|invalid task budget/.test(reason))
    return 'Не удалось начать задачу. Проверьте обновления Zipply.'
  if (/wallet approval required/.test(reason)) return 'Проверьте обновления Zipply.'
  if (/idempotency conflict/.test(reason)) return 'Запрос изменился. Проверьте сообщение перед отправкой.'
  if (/request (reserved|pending)/.test(reason)) return 'Запрос уже в работе. Дождитесь его завершения.'
  if (/route busy|route circuit open|provider unavailable/.test(reason)) return 'Маршрут модели временно недоступен. Выберите другую модель или повторите позже.'
  if (/provider budget/.test(reason)) return 'Бюджет провайдера исчерпан. Выберите другую модель.'
  if (/images unsupported|too many images/.test(reason)) return 'Маршрут не принимает эти изображения. Уменьшите их количество или смените модель.'
  if (/context (?:length|window)|too many tokens|prompt too long|context exceeded/.test(reason))
    return 'Диалог не помещается в контекст модели. Начните новый чат или сократите вложения.'
  if (/context budget exceeded|insufficient (?:balance|funds|credits)|balance too low/.test(reason))
    return 'Недостаточно средств на балансе.'
  if (status === 402 || /insufficient quota/.test(reason)) return 'Лимит исчерпан.'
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
