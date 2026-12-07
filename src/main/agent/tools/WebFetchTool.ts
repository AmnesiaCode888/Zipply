import * as dns from 'dns/promises'
import * as http from 'http'
import * as https from 'https'
import * as net from 'net'
import { Readable } from 'stream'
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

function parseIpv4Int(ip: string): number | null {
  if (!net.isIPv4(ip)) return null
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0)
}

function isBenchmarkIpv4Int(val: number): boolean {
  const b0 = (val >>> 24) & 0xff
  const b1 = (val >>> 16) & 0xff
  return b0 === 198 && (b1 === 18 || b1 === 19)
}

function isPrivateIpv4Int(val: number): boolean {
  const b0 = (val >>> 24) & 0xff
  const b1 = (val >>> 16) & 0xff
  const b2 = (val >>> 8) & 0xff
  if (b0 === 0 || b0 === 10 || b0 === 127) return true
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return true
  if (b0 === 169 && b1 === 254) return true
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return true
  if (b0 === 192 && b1 === 0 && (b2 === 0 || b2 === 2)) return true
  if (b0 === 192 && b1 === 168) return true
  if (isBenchmarkIpv4Int(val)) return true
  if (b0 === 198 && b1 === 51 && b2 === 100) return true
  if (b0 === 203 && b1 === 0 && b2 === 113) return true
  if (b0 >= 224) return true // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false
}

/**
 * TUN/Fake-IP VPN clients (Clash, Mihomo, sing-box, etc.) return virtual IPs
 * from 198.18.0.0/15 when resolving public domains through the system DNS.
 */
export function isFakeIpVpnAddress(ip: string): boolean {
  const v4 = parseIpv4Int(ip.trim())
  return v4 !== null && isBenchmarkIpv4Int(v4)
}

function parseIpv6Groups(ip: string): number[] | null {
  if (!net.isIPv6(ip)) return null
  const clean = ip.split('%')[0]
  let work = clean
  if (work.includes('.')) {
    const lastColon = work.lastIndexOf(':')
    if (lastColon === -1) return null
    const v4 = parseIpv4Int(work.slice(lastColon + 1))
    if (v4 === null) return null
    const hi = ((v4 >>> 16) & 0xffff).toString(16)
    const lo = (v4 & 0xffff).toString(16)
    work = `${work.slice(0, lastColon)}:${hi}:${lo}`
  }
  const halves = work.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null
  const all = [...left, ...Array(missing).fill('0'), ...right]
  if (all.length !== 8) return null
  const groups: number[] = []
  for (const part of all) {
    if (!/^[0-9a-f]{1,4}$/i.test(part)) return null
    groups.push(Number.parseInt(part, 16))
  }
  return groups
}

export function isPrivateIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, '').trim().toLowerCase()
  if (!clean || clean.includes('%')) return true
  const v4 = parseIpv4Int(clean)
  if (v4 !== null) return isPrivateIpv4Int(v4)
  const g = parseIpv6Groups(clean)
  if (!g) return true

  const allZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0
  // ::/128, ::1/128, and ::/96 IPv4-compatible
  if (allZeroPrefix && g[5] === 0) {
    if (g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true
    return isPrivateIpv4Int(((g[6] << 16) | g[7]) >>> 0)
  }
  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (allZeroPrefix && g[5] === 0xffff) {
    return isPrivateIpv4Int(((g[6] << 16) | g[7]) >>> 0)
  }
  // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
  if (g[0] === 0x0064 && g[1] === 0xff9b && ((g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) || g[2] === 0x0001)) {
    return true
  }
  // 100::/64 (discard-only)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true
  // 2001:db8::/32 (documentation)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true
  // 2002::/16 (6to4)
  if (g[0] === 0x2002) {
    return isPrivateIpv4Int(((g[1] << 16) | g[2]) >>> 0)
  }
  // fc00::/7 (ULA)
  if ((g[0] & 0xfe00) === 0xfc00) return true
  // fe80::/10 (link-local)
  if ((g[0] & 0xffc0) === 0xfe80) return true
  // ff00::/8 (multicast)
  if ((g[0] & 0xff00) === 0xff00) return true
  return false
}

export type DnsLookupAll = (host: string) => Promise<Array<{ address: string; family: number }>>

const defaultDnsLookupAll: DnsLookupAll = host => dns.lookup(host, { all: true })

async function resolveAndValidatePublicUrl(
  rawUrl: string,
  skipDnsCheck = false,
  lookupAll: DnsLookupAll = defaultDnsLookupAll
): Promise<{ url: URL; pinnedAddress?: { address: string; family: 4 | 6 } }> {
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
  const rawHostname = url.hostname.toLowerCase()
  const host = rawHostname.replace(/^\[|\]$/g, '')
  if (
    !host ||
    host.includes('%') ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error(`Доступ к локальному или внутреннему хосту '${url.hostname}' запрещён.`)
  }
  const ipFamily = net.isIP(host)
  if (ipFamily === 4 || ipFamily === 6) {
    if (isPrivateIp(host)) {
      throw new Error(`Доступ к приватному IP '${host}' запрещён.`)
    }
    return { url, pinnedAddress: { address: host, family: ipFamily } }
  }
  if (rawHostname.startsWith('[') || rawHostname.endsWith(']')) {
    throw new Error(`Некорректный IPv6-адрес '${url.hostname}'.`)
  }
  if (!skipDnsCheck) {
    let records: Array<{ address: string; family: number }>
    try {
      records = await lookupAll(host)
    } catch {
      throw new Error(`Не удалось разрешить DNS-имя хоста '${host}'.`)
    }
    if (!records.length) {
      throw new Error(`Не удалось разрешить DNS-имя хоста '${host}'.`)
    }
    if (records.some(rec => isPrivateIp(rec.address) && !isFakeIpVpnAddress(rec.address))) {
      throw new Error(`Хост '${host}' указывает на внутренний IP-адрес.`)
    }
    const first = records[0]
    const fam = first.family === 6 ? 6 : 4
    return { url, pinnedAddress: { address: first.address, family: fam } }
  }
  return { url }
}

function pinnedHttpFetch(
  url: URL,
  pinned: { address: string; family: 4 | 6 },
  init: RequestInit
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http
    const headers: Record<string, string> = {}
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value
    })
    const req = mod.request(
      url,
      {
        method: init.method ?? 'GET',
        headers,
        signal: init.signal ?? undefined,
        lookup: (_hostname, opts, cb) => {
          if (typeof opts === 'object' && opts && 'all' in opts && opts.all) {
            ;(cb as unknown as (err: null, addrs: Array<{ address: string; family: 4 | 6 }>) => void)(null, [pinned])
          } else {
            ;(cb as unknown as (err: null, address: string, family: number) => void)(null, pinned.address, pinned.family)
          }
        }
      },
      res => {
        const resHeaders = new Headers()
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) {
            for (const item of v) resHeaders.append(k, item)
          } else if (v !== undefined) {
            resHeaders.set(k, v)
          }
        }
        const status = res.statusCode ?? 200
        const body = status === 204 || status === 304 || (status >= 300 && status < 400)
          ? null
          : (Readable.toWeb(res) as unknown as BodyInit)
        if (body === null) res.resume()
        resolve(new Response(body, { status, statusText: res.statusMessage ?? '', headers: resHeaders }))
      }
    )
    req.once('error', reject)
    req.end()
  })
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
  constructor(
    private readonly transport: WebFetchTransport = fetch,
    private readonly skipDnsCheck = false,
    private readonly lookupAll: DnsLookupAll = defaultDnsLookupAll
  ) {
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

    let resolvedTarget: { url: URL; pinnedAddress?: { address: string; family: 4 | 6 } }
    try {
      resolvedTarget = await resolveAndValidatePublicUrl(rawUrl, this.skipDnsCheck, this.lookupAll)
    } catch (err) {
      return { formattedContent: err instanceof Error ? err.message : String(err), error: true }
    }
    let currentUrl = resolvedTarget.url

    const timeoutController = new AbortController()
    const onAbort = (): void => timeoutController.abort()
    abortSignal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => timeoutController.abort(), FETCH_TIMEOUT_MS)

    let response: Response | undefined
    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const reqInit: RequestInit = {
          method: 'GET',
          redirect: 'manual',
          headers: {
            Accept: 'text/markdown, text/html, application/json, text/plain;q=0.9, */*;q=0.5',
            'User-Agent': 'ZipplyBot/1.0'
          },
          signal: timeoutController.signal
        }
        response = this.transport === fetch && resolvedTarget.pinnedAddress
          ? await pinnedHttpFetch(currentUrl, resolvedTarget.pinnedAddress, reqInit)
          : await this.transport(currentUrl.href, reqInit)
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location')
          if (!location) break
          resolvedTarget = await resolveAndValidatePublicUrl(new URL(location, currentUrl).href, this.skipDnsCheck, this.lookupAll)
          currentUrl = resolvedTarget.url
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
