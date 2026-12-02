import * as dns from 'dns/promises'
import * as net from 'net'
import type { Blackboard } from '../core/Blackboard'
import {
  ToolBase,
  type ToolDisplayInfo,
  type ToolExecutionPolicy,
  type ToolParameterDef,
  type ToolResult
} from '../core/ToolBase'
import { parseToolArgs } from './fs/fsShared'

export type WebFetchTransport = typeof fetch

const FETCH_TIMEOUT_MS = 15_000
const MAX_RESPONSE_BYTES = 1_500_000
const DEFAULT_MAX_CHARS = 12_000
const MAX_ALLOWED_CHARS = 30_000
const MAX_REDIRECTS = 5

const HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  laquo: '«',
  raquo: '»',
  hellip: '…'
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (full, entity: string) => {
    const lower = entity.toLowerCase()
    if (lower in HTML_ENTITIES) return HTML_ENTITIES[lower]
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16)
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10)
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full
    }
    return full
  })
}

function isPrivateIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, '').toLowerCase()
  if (!clean) return true
  if (clean.startsWith('::ffff:')) return isPrivateIp(clean.slice(7))
  if (net.isIPv4(clean)) {
    const [a, b] = clean.split('.').map(Number)
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    return false
  }
  if (net.isIPv6(clean)) {
    if (clean === '::' || clean === '::1') return true
    if (clean.startsWith('fe80:') || clean.startsWith('fc') || clean.startsWith('fd')) return true
    return false
  }
  return true
}

async function assertSafePublicUrl(rawUrl: string, skipDnsCheck = false): Promise<URL> {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Error('Некорректный URL.')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Поддерживаются только http:// и https:// адреса.')
  }
  if (url.username || url.password) {
    throw new Error('URL с логином или паролем не поддерживаются.')
  }
  const host = url.hostname.toLowerCase()
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error(`Доступ к локальному или внутреннему хосту '${url.hostname}' запрещён.`)
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw new Error(`Доступ к приватному IP '${host}' запрещён.`)
    }
    return url
  }
  if (!skipDnsCheck) {
    try {
      const records = await dns.lookup(host, { all: true })
      if (records.some(rec => isPrivateIp(rec.address))) {
        throw new Error(`Хост '${host}' указывает на внутренний IP-адрес.`)
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('указывает на внутренний')) throw err
      // Ignore transient local DNS error and let fetch report real network status
    }
  }
  return url
}

export function extractReadableFromHtml(html: string, baseUrl: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  const title = titleMatch ? decodeEntities(titleMatch[1].replace(/\s+/gu, ' ').trim()) : ''

  let work = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|template|iframe|canvas|head)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, '\n')

  work = work.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner: string) => {
    const cleanCode = decodeEntities(inner.replace(/<[^>]+>/g, ''))
    return `\n\`\`\`\n${cleanCode.trim()}\n\`\`\`\n`
  })
  work = work.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, label: string) => {
    const cleanLabel = decodeEntities(label.replace(/<[^>]+>/g, '').replace(/\s+/gu, ' ').trim())
    if (!cleanLabel || href.startsWith('#') || href.toLowerCase().startsWith('javascript:')) return cleanLabel
    try {
      const resolved = new URL(href, baseUrl).href
      return `[${cleanLabel}](${resolved})`
    } catch {
      return cleanLabel
    }
  })
  for (let lvl = 1; lvl <= 6; lvl++) {
    work = work.replace(
      new RegExp(`<h${lvl}\\b[^>]*>([\\s\\S]*?)<\\/h${lvl}>`, 'gi'),
      (_m, inner: string) => `\n\n${'#'.repeat(lvl)} ${decodeEntities(inner.replace(/<[^>]+>/g, '').replace(/\s+/gu, ' ').trim())}\n\n`
    )
  }
  work = work
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<(?:br|hr)\b[^>]*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|section|article|main|tr|li|blockquote|table|ul|ol)>/gi, '\n')
    .replace(/<td\b[^>]*>|<th\b[^>]*>/gi, ' | ')
    .replace(/<[^>]+>/g, '')

  const decoded = decodeEntities(work)
  const cleanLines: string[] = []
  let prevBlank = false
  for (const rawLine of decoded.split(/\r?\n/u)) {
    const line = rawLine.replace(/[ \t]+/gu, ' ').trim()
    if (!line) {
      if (!prevBlank && cleanLines.length > 0) cleanLines.push('')
      prevBlank = true
      continue
    }
    prevBlank = false
    cleanLines.push(line)
  }
  return { title, text: cleanLines.join('\n').trim() }
}

async function readBoundedText(response: Response): Promise<string> {
  if (!response.body) return await response.text()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (value) {
        const remaining = MAX_RESPONSE_BYTES - total
        if (remaining <= 0) break
        chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value)
        total += Math.min(value.byteLength, remaining)
        if (total >= MAX_RESPONSE_BYTES) break
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return Buffer.concat(chunks.map(c => Buffer.from(c))).toString('utf8')
}

/**
 * WebFetchTool (`web_fetch`) — fetches a public HTTP/HTTPS page and extracts readable text/Markdown.
 */
export class WebFetchTool extends ToolBase {
  constructor(private readonly transport: WebFetchTransport = fetch, private readonly skipDnsCheck = false) {
    super()
  }

  get name(): string {
    return 'web_fetch'
  }

  get description(): string {
    return 'Fetch public http/https URL as text/Markdown (offset/max_chars). Blocks private IPs; prefer over curl.'
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      url: {
        type: 'string',
        description: 'Public http/https URL.',
        minLength: 8,
        required: true
      },
      offset: {
        type: 'number',
        description: 'Char offset.',
        minimum: 0,
        default: 0
      },
      max_chars: {
        type: 'number',
        description: 'Max chars (500-30000).',
        minimum: 500,
        maximum: MAX_ALLOWED_CHARS,
        default: DEFAULT_MAX_CHARS
      }
    }
  }

  getExecutionPolicy(): ToolExecutionPolicy {
    return {
      domain: 'web',
      mutates: false,
      parallelSafe: true,
      cacheable: true,
      skipApproval: true
    }
  }

  getDisplayInfo(args: Record<string, unknown>): ToolDisplayInfo {
    const url = typeof args.url === 'string' ? args.url.trim() : ''
    let host = url
    try {
      host = new URL(url).hostname || url
    } catch { /* ignore */ }
    return {
      label: 'Читаю страницу',
      ...(host ? { targetName: host } : {})
    }
  }

  validate(argumentsJson: string): string | null {
    const args = parseToolArgs(argumentsJson)
    if (!args) return 'Ошибка: аргументы web_fetch должны быть JSON-объектом.'
    if (typeof args.url !== 'string' || !args.url.trim()) {
      return 'Ошибка: поле url обязательно и не должно быть пустым.'
    }
    try {
      const parsed = new URL(args.url.trim())
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return 'Ошибка: url должен начинаться с http:// или https://.'
      }
    } catch {
      return 'Ошибка: некорректный URL.'
    }
    if (args.offset !== undefined && (typeof args.offset !== 'number' || !Number.isInteger(args.offset) || args.offset < 0)) {
      return 'Ошибка: offset должен быть целым числом >= 0.'
    }
    if (args.max_chars !== undefined && (typeof args.max_chars !== 'number' || !Number.isInteger(args.max_chars) || args.max_chars < 500 || args.max_chars > MAX_ALLOWED_CHARS)) {
      return `Ошибка: max_chars должен быть целым числом от 500 до ${MAX_ALLOWED_CHARS}.`
    }
    return null
  }

  async execute(argumentsJson: string, _blackboard: Blackboard, abortSignal?: AbortSignal): Promise<ToolResult> {
    const valErr = this.validate(argumentsJson)
    const args = parseToolArgs(argumentsJson)
    if (!args || valErr) {
      return { formattedContent: valErr || 'Ошибка параметров web_fetch.', error: true }
    }

    const rawUrl = (args.url as string).trim()
    const offset = (args.offset as number | undefined) ?? 0
    const maxChars = (args.max_chars as number | undefined) ?? DEFAULT_MAX_CHARS

    let currentUrl: URL
    try {
      currentUrl = await assertSafePublicUrl(rawUrl, this.skipDnsCheck)
    } catch (err) {
      return { formattedContent: err instanceof Error ? err.message : String(err), error: true }
    }

    const timeoutController = new AbortController()
    const onAbort = (): void => timeoutController.abort()
    abortSignal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => timeoutController.abort(), FETCH_TIMEOUT_MS)

    let response: Response | undefined
    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        response = await this.transport(currentUrl.href, {
          method: 'GET',
          redirect: 'manual',
          headers: {
            Accept: 'text/markdown, text/html, application/json, text/plain;q=0.9, */*;q=0.5',
            'User-Agent': 'ZipplyBot/1.0'
          },
          signal: timeoutController.signal
        })
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location')
          if (!location) break
          currentUrl = await assertSafePublicUrl(new URL(location, currentUrl).href, this.skipDnsCheck)
          continue
        }
        break
      }
    } catch (err) {
      if (abortSignal?.aborted) {
        return { formattedContent: 'Загрузка страницы отменена пользователем.', error: true }
      }
      const message = err instanceof Error && err.name === 'AbortError'
        ? `Превышен таймаут ожидания (${FETCH_TIMEOUT_MS / 1000}с) при загрузке '${currentUrl.href}'.`
        : `Ошибка загрузки '${currentUrl.href}': ${err instanceof Error ? err.message : String(err)}`
      return { formattedContent: message, error: true }
    } finally {
      clearTimeout(timer)
      abortSignal?.removeEventListener('abort', onAbort)
    }

    if (!response) {
      return { formattedContent: `Не удалось получить ответ от '${currentUrl.href}'.`, error: true }
    }
    if (!response.ok) {
      return {
        formattedContent: `HTTP ${response.status} (${response.statusText || 'Error'}) при загрузке '${currentUrl.href}'.`,
        error: true,
        data: { status: response.status, url: currentUrl.href }
      }
    }

    const rawBody = await readBoundedText(response)
    const contentType = (response.headers.get('content-type') || '').toLowerCase()

    let title = ''
    let fullText = rawBody
    if (contentType.includes('application/json')) {
      try {
        fullText = JSON.stringify(JSON.parse(rawBody), null, 2)
      } catch { /* keep raw */ }
    } else if (contentType.includes('html') || (!contentType && /<html|<body|<!doctype/i.test(rawBody.slice(0, 500)))) {
      const extracted = extractReadableFromHtml(rawBody, currentUrl.href)
      title = extracted.title
      fullText = extracted.text
    } else {
      fullText = rawBody.trim()
    }

    if (!fullText) {
      return {
        formattedContent: `Страница '${currentUrl.href}' не содержит извлекаемого текста.`,
        success: true,
        data: { toolIcon: 'preview', url: currentUrl.href, totalChars: 0 }
      }
    }

    if (offset >= fullText.length) {
      return {
        formattedContent: `offset=${offset} выходит за длину страницы '${currentUrl.href}' (${fullText.length} симв.).`,
        error: true
      }
    }

    const slice = fullText.slice(offset, offset + maxChars)
    const endOffset = offset + slice.length
    const hasMore = endOffset < fullText.length
    const header = [
      title ? `# ${title}` : '',
      `URL: ${currentUrl.href} (симв. ${offset}–${endOffset} из ${fullText.length})`
    ].filter(Boolean).join('\n')
    const footer = hasMore ? `\n\n[Показана часть страницы. Продолжение: offset=${endOffset}]` : ''

    return {
      formattedContent: `${header}\n\n${slice}${footer}`,
      success: true,
      noTruncate: true,
      data: {
        toolIcon: 'preview',
        url: currentUrl.href,
        totalChars: fullText.length,
        ...(hasMore ? { nextOffset: endOffset } : {})
      }
    }
  }
}
