import { normalizeCompressionLevel } from '../../../../shared/codeContext'
import type { CodeContextService } from '../../../services/context/CodeContextService'
import type { Blackboard } from '../../core/Blackboard'
import {
  ToolBase,
  type ToolDisplayInfo,
  type ToolExecutionPolicy,
  type ToolParameterDef,
  type ToolResult
} from '../../core/ToolBase'
import { parseToolArgs } from '../fs/fsShared'

/**
 * ContextSearchTool (`context_search`) — hybrid BM25 + Vector + Graph code search.
 */
export class ContextSearchTool extends ToolBase {
  constructor(
    private readonly codeContext: CodeContextService,
    private readonly workspacePath: string,
    private readonly sessionId: string = 'default'
  ) {
    super()
  }

  get name(): string {
    return 'context_search'
  }

  get description(): string {
    return 'Semantic + BM25 + graph search across indexed code. Use for architecture/symbol discovery (use grep_files for exact strings/regex). Does NOT replace read_file before edit_file: pass found startLine-endLine to read_file(offset, limit).'
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      query: { type: 'string', description: 'Natural language query, symbol name, or concept to search for.', minLength: 1, required: true },
      limit: { type: 'integer', description: 'Maximum primary chunks to return (1-20).', minimum: 1, maximum: 20, default: 8 },
      path: { type: 'string', description: 'Optional relative directory or file path filter.' },
      language: { type: 'string', description: 'Optional language filter (e.g. typescript, python).' },
      compression: { type: 'string', enum: ['off', 'lite', 'standard', 'max'], description: 'Optional output compression level override.' },
      include_graph: { type: 'boolean', description: 'Include 1-hop import/call graph neighbors.', default: true }
    }
  }

  getExecutionPolicy(): ToolExecutionPolicy {
    return { domain: 'read', mutates: false, parallelSafe: true, cacheable: true }
  }

  getDisplayInfo(args: Record<string, unknown>): ToolDisplayInfo {
    const query = typeof args.query === 'string' ? args.query.trim().slice(0, 48) : ''
    return { label: 'Поиск по контексту', targetName: query || undefined }
  }

  validate(argumentsJson: string): string | null {
    const args = parseToolArgs(argumentsJson)
    if (!args || typeof args.query !== 'string' || !args.query.trim()) {
      return 'Укажите непустой параметр query.'
    }
    return null
  }

  async execute(argumentsJson: string, _blackboard: Blackboard): Promise<ToolResult> {
    const args = parseToolArgs(argumentsJson) ?? {}
    const query = String(args.query || '').trim()
    if (!query) {
      return { formattedContent: 'Укажите непустой параметр query.', error: true, success: false }
    }

    const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(20, Math.floor(args.limit))) : 8
    const pathPrefix = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : undefined
    const language = typeof args.language === 'string' && args.language.trim() ? args.language.trim() : undefined
    const compression = args.compression !== undefined ? normalizeCompressionLevel(args.compression) : undefined
    const includeGraph = args.include_graph !== false

    const res = await this.codeContext.search(
      this.workspacePath,
      { query, limit, pathPrefix, language, compression, includeGraph },
      this.sessionId
    )
    return {
      formattedContent: res.formatted,
      displayContent: `Найдено фрагментов: ${res.hits.length}${res.savedTokens > 0 ? ` (экономия ~${res.savedTokens} tok)` : ''}`,
      data: {
        hitCount: res.hits.length,
        usedVectors: res.usedVectors,
        savedTokens: res.savedTokens
      },
      success: true
    }
  }
}
