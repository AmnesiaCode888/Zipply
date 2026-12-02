import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import type { Blackboard } from '../core/Blackboard'
import {
  ToolBase,
  type ToolDisplayInfo,
  type ToolExecutionPolicy,
  type ToolParameterDef,
  type ToolResult
} from '../core/ToolBase'

export type TavilyTransport = typeof fetch

const TAVILY_SEARCH_URL = 'https://api.tavily.com/search'
const SEARCH_TIMEOUT_MS = 20_000
const MAX_SNIPPET_CHARS = 400
const MAX_ANSWER_CHARS = 800

const SEARCH_DEPTHS = new Set(['basic', 'advanced'])
const TOPICS = new Set(['general', 'news', 'finance'])
const TIME_RANGES = new Set(['day', 'week', 'month', 'year'])

function parseArgs(argumentsJson: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(argumentsJson)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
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

async function resolveTavilyKey(board: Blackboard): Promise<string> {
  const config = board.getArtifact<{ tavilyKey?: string; workspacePath?: string }>('config')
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
      const raw = await fs.readFile(resolved, 'utf8')
      const key = parseDotTavilyContent(raw)
      if (key) return key
    } catch {
      // Ignore missing or unreadable .tavily candidates
    }
  }

  return typeof process.env.TAVILY_API_KEY === 'string' ? process.env.TAVILY_API_KEY.trim() : ''
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string' && item.trim().length > 0)
}

/**
 * TavilySearchTool (`web_search`) — V2 web search tool backed by Tavily Search API.
 */
export class TavilySearchTool extends ToolBase {
  constructor(private readonly transport: TavilyTransport = fetch) {
    super()
  }

  get name(): string {
    return 'web_search'
  }

  get description(): string {
    return 'Web search via Tavily (concise query; search_depth="advanced" for deep research, time_range/topic="news" for recent). Read URLs with web_fetch.'
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      query: {
        type: 'string',
        description: 'Search query.',
        minLength: 1,
        required: true
      },
      search_depth: {
        type: 'string',
        description: 'basic or advanced.',
        enum: ['basic', 'advanced'],
        default: 'basic'
      },
      topic: {
        type: 'string',
        description: 'Category.',
        enum: ['general', 'news', 'finance'],
        default: 'general'
      },
      max_results: {
        type: 'number',
        description: 'Max (1-10).',
        minimum: 1,
        maximum: 10,
        default: 5
      },
      time_range: {
        type: 'string',
        description: 'Freshness.',
        enum: ['day', 'week', 'month', 'year']
      },
      include_domains: {
        type: 'array',
        description: 'Include domains.',
        items: { type: 'string' }
      },
      exclude_domains: {
        type: 'array',
        description: 'Exclude domains.',
        items: { type: 'string' }
      },
      include_answer: {
        type: 'boolean',
        description: 'Include answer.',
        default: true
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
    const query = typeof args.query === 'string' ? args.query.trim() : ''
    return {
      label: 'Ищу в интернете',
      ...(query ? { targetName: query } : {})
    }
  }

  validate(argumentsJson: string): string | null {
    const args = parseArgs(argumentsJson)
    if (!args) return 'Ошибка: аргументы web_search должны быть JSON-объектом.'
    if (typeof args.query !== 'string' || !args.query.trim()) {
      return 'Ошибка: поле query обязательно и не должно быть пустым.'
    }
    if (args.search_depth !== undefined && (typeof args.search_depth !== 'string' || !SEARCH_DEPTHS.has(args.search_depth))) {
      return 'Ошибка: search_depth должен быть "basic" или "advanced".'
    }
    if (args.topic !== undefined && (typeof args.topic !== 'string' || !TOPICS.has(args.topic))) {
      return 'Ошибка: topic должен быть "general", "news" или "finance".'
    }
    if (args.time_range !== undefined && (typeof args.time_range !== 'string' || !TIME_RANGES.has(args.time_range))) {
      return 'Ошибка: time_range должен быть "day", "week", "month" или "year".'
    }
    if (args.max_results !== undefined) {
      if (typeof args.max_results !== 'number' || !Number.isInteger(args.max_results) || args.max_results < 1 || args.max_results > 10) {
        return 'Ошибка: max_results должен быть целым числом от 1 до 10.'
      }
    }
    if (args.include_domains !== undefined && !isStringArray(args.include_domains)) {
      return 'Ошибка: include_domains должен быть массивом непустых строк.'
    }
    if (args.exclude_domains !== undefined && !isStringArray(args.exclude_domains)) {
      return 'Ошибка: exclude_domains должен быть массивом непустых строк.'
    }
    return null
  }

  async execute(argumentsJson: string, blackboard: Blackboard, abortSignal?: AbortSignal): Promise<ToolResult> {
    const validationError = this.validate(argumentsJson)
    const args = parseArgs(argumentsJson)
    if (!args || validationError) {
      return { formattedContent: validationError || 'Ошибка параметров web_search.', error: true }
    }

    const apiKey = await resolveTavilyKey(blackboard)
    if (!apiKey) {
      return {
        formattedContent: 'Не задан API-ключ Tavily. Укажите его в настройках («Роутер и модели» → Tavily API-ключ) или в файле `.tavily`.',
        error: true
      }
    }

    const query = (args.query as string).trim()
    const payload: Record<string, unknown> = {
      api_key: apiKey,
      query,
      search_depth: (args.search_depth as string | undefined) || 'basic',
      topic: (args.topic as string | undefined) || 'general',
      max_results: (args.max_results as number | undefined) ?? 5,
      include_answer: args.include_answer !== false
    }
    if (args.time_range) payload.time_range = args.time_range
    if (Array.isArray(args.include_domains) && args.include_domains.length > 0) {
      payload.include_domains = args.include_domains.map(d => String(d).trim())
    }
    if (Array.isArray(args.exclude_domains) && args.exclude_domains.length > 0) {
      payload.exclude_domains = args.exclude_domains.map(d => String(d).trim())
    }

    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS)
    const onParentAbort = (): void => controller.abort()
    abortSignal?.addEventListener('abort', onParentAbort, { once: true })

    try {
      const response = await this.transport(TAVILY_SEARCH_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal
      })

      if (!response.ok) {
        let errText = `HTTP ${response.status}`
        try {
          const body = (await response.json()) as { detail?: { error?: string }; error?: string; message?: string }
          errText = body?.detail?.error || body?.error || body?.message || errText
        } catch { /* ignore */ }
        return { formattedContent: `Ошибка Tavily Search: ${errText}`, error: true }
      }

      const data = (await response.json()) as {
        answer?: string
        results?: Array<{ title?: string; url?: string; content?: string; score?: number }>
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

      return {
        formattedContent: lines.join('\n\n'),
        success: true,
        data: {
          toolIcon: 'search',
          query,
          resultCount: results.length
        }
      }
    } catch (error) {
      if (abortSignal?.aborted) {
        return { formattedContent: 'Поиск отменён.', error: true }
      }
      const msg = error instanceof Error && error.name === 'AbortError'
        ? 'Таймаут запроса к Tavily Search.'
        : error instanceof Error ? error.message : String(error)
      return { formattedContent: `Ошибка сети при поиске Tavily: ${msg}`, error: true }
    } finally {
      clearTimeout(timeoutId)
      abortSignal?.removeEventListener('abort', onParentAbort)
    }
  }
}
