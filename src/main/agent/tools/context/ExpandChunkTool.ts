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
 * ExpandChunkTool (`expand_chunk`) — retrieves full source code for compressed chunk IDs.
 */
export class ExpandChunkTool extends ToolBase {
  constructor(
    private readonly codeContext: CodeContextService,
    private readonly workspacePath: string
  ) {
    super()
  }

  get name(): string {
    return 'expand_chunk'
  }

  get description(): string {
    return 'Read full source of compressed chunk_id(s) for inspection. Does NOT replace read_file before edit_file.'
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      chunk_id: { type: 'string', description: 'Single chunk_id to expand.' },
      chunk_ids: {
        type: 'array',
        description: 'Up to 6 chunk_ids to expand in one call.',
        items: { type: 'string' },
        maxItems: 6
      }
    }
  }

  getExecutionPolicy(): ToolExecutionPolicy {
    return { domain: 'read', mutates: false, parallelSafe: true, cacheable: true }
  }

  getDisplayInfo(args: Record<string, unknown>): ToolDisplayInfo {
    const id = typeof args.chunk_id === 'string' ? args.chunk_id : Array.isArray(args.chunk_ids) ? `${args.chunk_ids.length} шт.` : undefined
    return { label: 'Раскрыть фрагмент', targetName: id }
  }

  validate(argumentsJson: string): string | null {
    const args = parseToolArgs(argumentsJson)
    const hasSingle = typeof args?.chunk_id === 'string' && args.chunk_id.trim().length > 0
    const hasList = Array.isArray(args?.chunk_ids) && args.chunk_ids.some(x => typeof x === 'string' && x.trim().length > 0)
    if (!hasSingle && !hasList) {
      return 'Укажите chunk_id или массив chunk_ids.'
    }
    return null
  }

  async execute(argumentsJson: string, _blackboard: Blackboard): Promise<ToolResult> {
    const args = parseToolArgs(argumentsJson) ?? {}
    const ids: string[] = []
    if (typeof args.chunk_id === 'string' && args.chunk_id.trim()) {
      ids.push(args.chunk_id.trim())
    }
    if (Array.isArray(args.chunk_ids)) {
      for (const item of args.chunk_ids) {
        if (typeof item === 'string' && item.trim() && !ids.includes(item.trim())) {
          ids.push(item.trim())
        }
      }
    }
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
}
