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

type ContextAction = 'search' | 'expand' | 'related'
type GraphDirection = 'both' | 'imports' | 'imported_by' | 'calls' | 'called_by'

function resolveAction(args: Record<string, unknown> | null): ContextAction {
  if (args?.action === 'expand' || args?.action === 'related' || args?.action === 'search') {
    return args.action
  }
  if (typeof args?.chunk_id === 'string' || Array.isArray(args?.chunk_ids)) return 'expand'
  if (typeof args?.target === 'string' && args.target.trim()) return 'related'
  return 'search'
}

function collectChunkIds(args: Record<string, unknown> | null): string[] {
  const ids: string[] = []
  if (typeof args?.chunk_id === 'string' && args.chunk_id.trim()) {
    ids.push(args.chunk_id.trim())
  }
  if (Array.isArray(args?.chunk_ids)) {
    for (const item of args.chunk_ids) {
      if (typeof item === 'string' && item.trim() && !ids.includes(item.trim())) {
        ids.push(item.trim())
      }
    }
  }
  return ids
}

/**
 * ContextSearchTool (`context_search`) — unified indexed search, chunk expansion,
 * and import/call graph traversal.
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
    return 'Indexed code search, chunk expansion, and dependency graph (does NOT replace read_file before edit_file). Actions: search (query), expand (chunk_id/chunk_ids), related (target).'
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      action: { type: 'string', enum: ['search', 'expand', 'related'] },
      query: { type: 'string', description: 'Query or symbol (search).', minLength: 1 },
      limit: { type: 'integer', minimum: 1, maximum: 20, default: 8 },
      path: { type: 'string', description: 'Relative path filter (search).' },
      language: { type: 'string', description: 'Language filter (search).' },
      compression: { type: 'string', enum: ['off', 'lite', 'standard', 'max'] },
      include_graph: { type: 'boolean', default: true },
      chunk_id: { type: 'string', description: 'Chunk ID (expand).' },
      chunk_ids: { type: 'array', description: 'Up to 6 chunk IDs (expand).', items: { type: 'string' }, maxItems: 6 },
      target: { type: 'string', description: 'Path, symbol, or chunk_id (related).' },
      depth: { type: 'integer', minimum: 1, maximum: 2, default: 1 },
      direction: { type: 'string', enum: ['both', 'imports', 'imported_by', 'calls', 'called_by'], default: 'both' }
    }
  }

  getExecutionPolicy(): ToolExecutionPolicy {
    return { domain: 'read', mutates: false, parallelSafe: true, cacheable: true }
  }

  getDisplayInfo(args: Record<string, unknown>): ToolDisplayInfo {
    const action = resolveAction(args)
    if (action === 'expand') {
      const id = typeof args.chunk_id === 'string' ? args.chunk_id : Array.isArray(args.chunk_ids) ? `${args.chunk_ids.length} шт.` : undefined
      return { label: 'Раскрываю фрагмент', targetName: id }
    }
    if (action === 'related') {
      const target = typeof args.target === 'string' ? args.target.trim().slice(0, 48) : undefined
      return { label: 'Смотрю связи', targetName: target }
    }
    const query = typeof args.query === 'string' ? args.query.trim().slice(0, 48) : ''
    return { label: 'Поиск по контексту', targetName: query || undefined }
  }

  validate(argumentsJson: string): string | null {
    const args = parseToolArgs(argumentsJson)
    if (!args) return 'Укажите JSON-объект аргументов.'
    const action = resolveAction(args)
    if (action === 'expand') {
      if (collectChunkIds(args).length === 0) return 'Укажите chunk_id или массив chunk_ids.'
      return null
    }
    if (action === 'related') {
      if (typeof args.target !== 'string' || !args.target.trim()) {
        return 'Укажите параметр target (путь к файлу, имя символа или chunk_id).'
      }
      return null
    }
    if (typeof args.query !== 'string' || !args.query.trim()) {
      return 'Укажите непустой параметр query.'
    }
    return null
  }

  async execute(argumentsJson: string, _blackboard: Blackboard): Promise<ToolResult> {
    const args = parseToolArgs(argumentsJson) ?? {}
    const action = resolveAction(args)

    if (action === 'expand') {
      const ids = collectChunkIds(args)
      if (ids.length === 0) {
        return { formattedContent: 'Укажите chunk_id или массив chunk_ids.', error: true, success: false }
      }
      const formatted = await this.codeContext.expandChunk(this.workspacePath, ids)
      return {
        formattedContent: formatted,
        displayContent: `Раскрыто фрагментов: ${Math.min(6, ids.length)}`,
        success: true
      }
    }

    if (action === 'related') {
      const target = String(args.target || '').trim()
      if (!target) {
        return { formattedContent: 'Укажите параметр target.', error: true, success: false }
      }
      const depth = args.depth === 2 ? 2 : 1
      const direction: GraphDirection =
        args.direction === 'imports' || args.direction === 'imported_by' || args.direction === 'calls' || args.direction === 'called_by'
          ? args.direction
          : 'both'
      const formatted = await this.codeContext.relatedContext(
        this.workspacePath,
        { target, depth, direction },
        this.sessionId
      )
      return { formattedContent: formatted, success: true }
    }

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
