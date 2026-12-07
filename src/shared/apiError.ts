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
  if (match) {
    const status = Number(match[2])
    const body = match[3]
    if (isHtmlPayload(body)) {
      const desc = describeHttpStatus(status) ?? extractApiErrorMessage(status, body)
      return `${desc} (HTTP ${status}).`
    }
    if (status >= 500 && status < 600) {
      return `${body} (HTTP ${status}).`
    }
    return trimmed
  }

  if (isHtmlPayload(trimmed)) {
    return 'Сервер вернул HTML-страницу ошибки вместо ожидаемого ответа.'
  }

  return trimmed
}
