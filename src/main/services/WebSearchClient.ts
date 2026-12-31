import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { ZIPPLY_CODE_API_BASE_URL, type AuthMode } from '../../shared/auth'
import { withAbort } from './withAbort'

const TAVILY_SEARCH_URL = 'https://api.tavily.com/search'
const ZIPPLY_SEARCH_URL = `${ZIPPLY_CODE_API_BASE_URL}/tools/search`

function resolveZipplySearchUrl(): string {
  const raw = process.env.ZIPPLY_API_ORIGIN?.trim().replace(/\/+$/, '')
  if (!raw) return ZIPPLY_SEARCH_URL
  if (/^https:\/\//i.test(raw) || /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(raw)) {
    return `${raw}/api/code/tools/search`
  }
  return ZIPPLY_SEARCH_URL
}
const SEARCH_TIMEOUT_MS = 20_000
const MAX_SNIPPET_CHARS = 400
const MAX_ANSWER_CHARS = 800

export interface WebSearchParams {
  query: string
  searchDepth?: 'basic' | 'advanced'
  topic?: 'general' | 'news' | 'finance'
  maxResults?: number
  timeRange?: string
  includeDomains?: string[]
  excludeDomains?: string[]
  includeAnswer?: boolean
}

export interface WebSearchConfigContext {
  native?: unknown
  authMode?: AuthMode
  tavilyKey?: string
  workspacePath?: string
  requestTransport?: typeof fetch
}

export interface WebSearchOutput {
  formattedText: string
  resultCount: number
}

function trimSnippet(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return ''
  const clean = value.replace(/\s+/gu, ' ').trim()
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`
}

function parseDotTavilyContent(raw: string): string {
  for (const rawLine of raw.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eqIndex = line.indexOf('=')
    if (eqIndex > 0) {
      const keyName = line.slice(0, eqIndex).trim().toUpperCase()
      if (keyName === 'TAVILY_API_KEY' || keyName === 'API_KEY' || keyName === 'KEY') {
        return line.slice(eqIndex + 1).trim().replace(/^["']|["']$/gu, '')
      }
      continue
    }
    return line.replace(/^["']|["']$/gu, '')
  }
  return ''
}

export async function resolveGuestTavilyKey(config?: WebSearchConfigContext): Promise<string> {
  if (typeof config?.tavilyKey === 'string' && config.tavilyKey.trim()) {
    return config.tavilyKey.trim()
  }
  const candidates = [
    config?.workspacePath?.trim() ? path.join(config.workspacePath.trim(), '.tavily') : '',
    path.join(process.cwd(), '.tavily'),
    path.join(os.homedir(), '.tavily')
  ].filter(Boolean)
  const seen = new Set<string>()
  for (const filePath of candidates) {
    const resolved = path.resolve(filePath)
    if (seen.has(resolved)) continue
    seen.add(resolved)
    try {
      const key = parseDotTavilyContent(await fs.readFile(resolved, 'utf8'))
      if (key) return key
    } catch { /* ignore */ }
  }
  return typeof process.env.TAVILY_API_KEY === 'string' ? process.env.TAVILY_API_KEY.trim() : ''
}

async function postSearch(transport: typeof fetch, url: string, payload: Record<string, unknown>, signal: AbortSignal) {
  signal.throwIfAborted()
  const response = await withAbort(transport(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal
  }), signal)
  // Headers alone don't complete the search. Bound success and error bodies alike.
  const data = await withAbort(response.json(), signal).catch(error => {
    if (response.ok || signal.aborted) throw error
    return null
  })
  if (!response.ok) {
    const body = data as { detail?: { error?: string }; error?: string | { message?: string }; message?: string } | null
    const reason = typeof body?.error === 'string' ? body.error : body?.error?.message
    const message = url === TAVILY_SEARCH_URL
      ? body?.detail?.error || reason || body?.message
      : body?.message || reason
    throw new Error(`${url === TAVILY_SEARCH_URL ? 'Ошибка Tavily Search' : 'Ошибка поиска Zipply'}: ${message || 'HTTP ' + response.status}`)
  }
  return data
}

/**
 * Executes web search via Zipply Code API (`/api/code/tools/search`) when signed in,
 * or via Tavily Search API in Guest mode.
 */
export async function executeWebSearch(
  params: WebSearchParams,
  config: WebSearchConfigContext | undefined,
  abortSignal?: AbortSignal,
  fallbackTransport: typeof fetch = fetch
): Promise<WebSearchOutput> {
  if (config?.native) throw new Error('Внешний платный поиск отключён для Native.')
  const transport = config?.requestTransport ?? fallbackTransport
  const query = params.query.trim()
  const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS)
  const signal = abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout
  signal.throwIfAborted()

  if (config?.authMode === 'zipply') {
    const data = await postSearch(transport, resolveZipplySearchUrl(), { query }, signal) as {
      snippets?: string
      sources?: Array<{ title?: string; url?: string; domain?: string }>
      answer?: string
      results?: Array<{ title?: string; url?: string; content?: string }>
    }
    const lines: string[] = []
    const snippets = typeof data.snippets === 'string' ? data.snippets.trim() : ''
    const answer = trimSnippet(data.answer, MAX_ANSWER_CHARS)
    if (answer) lines.push(`Краткий ответ: ${answer}`)
    if (snippets) lines.push(snippets.slice(0, 2400))

    const sources = Array.isArray(data.sources) ? data.sources : []
    const tavilyFallback = Array.isArray(data.results) ? data.results : []
    if (sources.length > 0) {
      sources.forEach((src, index) => {
        const title = trimSnippet(src.title, 160) || src.domain || 'Источник'
        const url = typeof src.url === 'string' ? src.url.trim() : ''
        lines.push(`${index + 1}. ${title}${url ? `\n   ${url}` : ''}`)
      })
    } else if (tavilyFallback.length > 0) {
      tavilyFallback.forEach((item, index) => {
        const title = trimSnippet(item.title, 160) || 'Без названия'
        const url = typeof item.url === 'string' ? item.url.trim() : ''
        const snippet = trimSnippet(item.content, MAX_SNIPPET_CHARS)
        lines.push(`${index + 1}. ${title}${url ? `\n   ${url}` : ''}${snippet ? `\n   ${snippet}` : ''}`)
      })
    } else if (lines.length === 0) {
      lines.push('Результаты не найдены.')
    }
    return {
      formattedText: lines.join('\n\n'),
      resultCount: sources.length || tavilyFallback.length
    }
  }

  const apiKey = await withAbort(resolveGuestTavilyKey(config), signal)
  if (!apiKey) {
    throw new Error('Не задан API-ключ Tavily. Укажите его в настройках («Провайдер и модели» → Tavily API-ключ) или в файле `.tavily`.')
  }

  const payload: Record<string, unknown> = {
    api_key: apiKey,
    query,
    search_depth: params.searchDepth || 'basic',
    topic: params.topic || 'general',
    max_results: params.maxResults ?? 5,
    include_answer: params.includeAnswer !== false
  }
  if (params.timeRange) payload.time_range = params.timeRange
  if (params.includeDomains?.length) payload.include_domains = params.includeDomains.map(d => d.trim())
  if (params.excludeDomains?.length) payload.exclude_domains = params.excludeDomains.map(d => d.trim())

  const data = await postSearch(transport, TAVILY_SEARCH_URL, payload, signal) as {
    answer?: string
    results?: Array<{ title?: string; url?: string; content?: string }>
  }
  const results = Array.isArray(data.results) ? data.results : []
  const lines: string[] = []
  const answer = trimSnippet(data.answer, MAX_ANSWER_CHARS)
  if (answer) lines.push(`Краткий ответ: ${answer}`)
  if (results.length === 0) {
    lines.push('Результаты не найдены.')
  } else {
    results.forEach((item, index) => {
      const title = trimSnippet(item.title, 160) || 'Без названия'
      const url = typeof item.url === 'string' ? item.url.trim() : ''
      const snippet = trimSnippet(item.content, MAX_SNIPPET_CHARS)
      lines.push(`${index + 1}. ${title}${url ? `\n   ${url}` : ''}${snippet ? `\n   ${snippet}` : ''}`)
    })
  }
  return { formattedText: lines.join('\n\n'), resultCount: results.length }
}
