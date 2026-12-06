import { executeWebSearch, type WebSearchConfigContext } from '../../services/WebSearchClient'
import type { Blackboard } from '../core/Blackboard'
import {
  ToolBase,
  type ToolDisplayInfo,
  type ToolExecutionPolicy,
  type ToolParameterDef,
  type ToolResult
} from '../core/ToolBase'

export type TavilyTransport = typeof fetch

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

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string' && item.trim().length > 0)
}

/**
 * TavilySearchTool (`web_search`) — dual-mode web search tool backed by Zipply Code API or Tavily.
 */
export class TavilySearchTool extends ToolBase {
  constructor(private readonly transport: TavilyTransport = fetch) {
    super()
  }

  get name(): string {
    return 'web_search'
  }

  get description(): string {
    return 'Web search (concise query; search_depth="advanced" for deep research, time_range/topic="news" for recent). Read URLs with web_fetch.'
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      query: { type: 'string', description: 'Search query.', minLength: 1, required: true },
      search_depth: { type: 'string', description: 'basic or advanced.', enum: ['basic', 'advanced'], default: 'basic' },
      topic: { type: 'string', description: 'Category.', enum: ['general', 'news', 'finance'], default: 'general' },
      max_results: { type: 'number', description: 'Max (1-10).', minimum: 1, maximum: 10, default: 5 },
      time_range: { type: 'string', description: 'Freshness.', enum: ['day', 'week', 'month', 'year'] },
      include_domains: { type: 'array', description: 'Include domains.', items: { type: 'string' } },
      exclude_domains: { type: 'array', description: 'Exclude domains.', items: { type: 'string' } },
      include_answer: { type: 'boolean', description: 'Include answer.', default: true }
    }
  }

  getExecutionPolicy(): ToolExecutionPolicy {
    return { domain: 'web', mutates: false, parallelSafe: true, cacheable: true, skipApproval: true }
  }

  getDisplayInfo(args: Record<string, unknown>): ToolDisplayInfo {
    const query = typeof args.query === 'string' ? args.query.trim() : ''
    return { label: 'Ищу в интернете', ...(query ? { targetName: query } : {}) }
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

    const query = (args.query as string).trim()
    const config = blackboard.getArtifact<WebSearchConfigContext>('config')

    try {
      const result = await executeWebSearch(
        {
          query,
          searchDepth: args.search_depth as 'basic' | 'advanced' | undefined,
          topic: args.topic as 'general' | 'news' | 'finance' | undefined,
          maxResults: args.max_results as number | undefined,
          timeRange: args.time_range as string | undefined,
          includeDomains: Array.isArray(args.include_domains) ? args.include_domains.map(String) : undefined,
          excludeDomains: Array.isArray(args.exclude_domains) ? args.exclude_domains.map(String) : undefined,
          includeAnswer: args.include_answer !== false
        },
        config,
        abortSignal,
        this.transport
      )
      return {
        formattedContent: result.formattedText,
        success: true,
        data: {
          toolIcon: 'search',
          query,
          resultCount: result.resultCount
        }
      }
    } catch (error) {
      if (abortSignal?.aborted) {
        return { formattedContent: 'Поиск отменён.', error: true }
      }
      const msg = error instanceof Error && error.name === 'AbortError'
        ? 'Таймаут запроса веб-поиска.'
        : error instanceof Error ? error.message : String(error)
      return { formattedContent: msg, error: true }
    }
  }
}
