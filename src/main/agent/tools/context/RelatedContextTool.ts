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

type GraphDirection = 'both' | 'imports' | 'imported_by' | 'calls' | 'called_by'

/**
 * RelatedContextTool (`related_context`) — traverses import/call dependency edges.
 */
export class RelatedContextTool extends ToolBase {
  constructor(
    private readonly codeContext: CodeContextService,
    private readonly workspacePath: string,
    private readonly sessionId: string = 'default'
  ) {
    super()
  }

  get name(): string {
    return 'related_context'
  }

  get description(): string {
    return 'Traverse 1-2 hop import/call dependencies for a file path, symbol, or chunk_id.'
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      target: { type: 'string', description: 'Workspace-relative file path, symbol name, or chunk_id.', minLength: 1, required: true },
      depth: { type: 'integer', description: 'Graph traversal depth (1 or 2).', minimum: 1, maximum: 2, default: 1 },
      direction: {
        type: 'string',
        enum: ['both', 'imports', 'imported_by', 'calls', 'called_by'],
        description: 'Dependency direction to follow.',
        default: 'both'
      }
    }
  }

  getExecutionPolicy(): ToolExecutionPolicy {
    return { domain: 'read', mutates: false, parallelSafe: true, cacheable: true }
  }

  getDisplayInfo(args: Record<string, unknown>): ToolDisplayInfo {
    const target = typeof args.target === 'string' ? args.target.trim().slice(0, 48) : undefined
    return { label: 'Связанный контекст', targetName: target }
  }

  validate(argumentsJson: string): string | null {
    const args = parseToolArgs(argumentsJson)
    if (!args || typeof args.target !== 'string' || !args.target.trim()) {
      return 'Укажите параметр target (путь к файлу, имя символа или chunk_id).'
    }
    return null
  }

  async execute(argumentsJson: string, _blackboard: Blackboard): Promise<ToolResult> {
    const args = parseToolArgs(argumentsJson) ?? {}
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
    return {
      formattedContent: formatted,
      success: true
    }
  }
}
