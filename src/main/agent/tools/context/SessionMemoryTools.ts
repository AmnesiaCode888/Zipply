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
 * RecordMemoryTool (`record_memory`) — persists architectural decisions or code area maps.
 */
export class RecordMemoryTool extends ToolBase {
  constructor(
    private readonly codeContext: CodeContextService,
    private readonly workspacePath: string,
    private readonly sessionId: string = 'default'
  ) {
    super()
  }

  get name(): string {
    return 'record_memory'
  }

  get description(): string {
    return 'Persist a significant architectural decision (kind="decision") or module map (kind="code_area") across sessions. Skip for trivial edits.'
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      kind: { type: 'string', enum: ['decision', 'code_area'], description: 'Entry type.', required: true },
      title: { type: 'string', description: 'Decision title or area name.', minLength: 1, required: true },
      summary: { type: 'string', description: 'Decision rationale or what the code area owns.', minLength: 1, required: true },
      paths: { type: 'array', description: 'Workspace-relative paths (for code_area).', items: { type: 'string' }, maxItems: 20 },
      tags: { type: 'array', description: 'Optional tags (for decision).', items: { type: 'string' }, maxItems: 10 }
    }
  }

  getExecutionPolicy(): ToolExecutionPolicy {
    return { domain: 'meta', mutates: false, modifiesFiles: false, parallelSafe: true, cacheable: false, skipApproval: true }
  }

  getDisplayInfo(args: Record<string, unknown>): ToolDisplayInfo {
    const label = args.kind === 'code_area' ? 'Записать область кода' : 'Записать решение'
    return { label, targetName: typeof args.title === 'string' ? args.title.slice(0, 48) : undefined }
  }

  validate(argumentsJson: string): string | null {
    const args = parseToolArgs(argumentsJson)
    if (!args || (args.kind !== 'decision' && args.kind !== 'code_area')) {
      return 'Укажите kind: decision или code_area.'
    }
    if (typeof args.title !== 'string' || !args.title.trim() || typeof args.summary !== 'string' || !args.summary.trim()) {
      return 'Укажите непустые title и summary.'
    }
    if (args.kind === 'code_area' && (!Array.isArray(args.paths) || args.paths.length === 0)) {
      return 'Для code_area укажите непустой массив paths.'
    }
    return null
  }

  async execute(argumentsJson: string, _blackboard: Blackboard): Promise<ToolResult> {
    const args = parseToolArgs(argumentsJson) ?? {}
    const kind = args.kind === 'code_area' ? 'code_area' : 'decision'
    const title = String(args.title || '').trim()
    const summary = String(args.summary || '').trim()

    if (kind === 'code_area') {
      const paths = Array.isArray(args.paths) ? args.paths.filter((x): x is string => typeof x === 'string') : []
      const row = await this.codeContext.recordCodeArea(this.workspacePath, this.sessionId, title, paths, summary)
      return {
        formattedContent: `Область кода сохранена (${row.areaName}): ${row.paths.join(', ')}`,
        data: row,
        success: true
      }
    }

    const tags = Array.isArray(args.tags) ? args.tags.filter((x): x is string => typeof x === 'string') : []
    const row = await this.codeContext.recordDecision(this.workspacePath, this.sessionId, title, summary, tags)
    return {
      formattedContent: `Решение сохранено (${row.id}): ${row.title}`,
      data: row,
      success: true
    }
  }
}

/**
 * SessionRecallTool (`session_recall`) — searches cross-session decisions, code areas, and recent session timeline.
 */
export class SessionRecallTool extends ToolBase {
  constructor(
    private readonly codeContext: CodeContextService,
    private readonly workspacePath: string
  ) {
    super()
  }

  get name(): string {
    return 'session_recall'
  }

  get description(): string {
    return 'Recall past architectural decisions, code areas, and session timeline (omit query for latest). Use only for complex tasks or prior-context questions.'
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      query: { type: 'string', description: 'Optional topic/keyword filter (empty for recent timeline & decisions).', default: '' },
      limit: { type: 'integer', description: 'Max items per section (1-15).', minimum: 1, maximum: 15, default: 6 }
    }
  }

  getExecutionPolicy(): ToolExecutionPolicy {
    return { domain: 'read', mutates: false, parallelSafe: true, cacheable: false }
  }

  getDisplayInfo(args: Record<string, unknown>): ToolDisplayInfo {
    return { label: 'Память проекта', targetName: typeof args.query === 'string' && args.query.trim() ? args.query.trim().slice(0, 40) : undefined }
  }

  async execute(argumentsJson: string, _blackboard: Blackboard): Promise<ToolResult> {
    const args = parseToolArgs(argumentsJson) ?? {}
    const query = typeof args.query === 'string' ? args.query.trim() : ''
    const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(15, Math.floor(args.limit))) : 6
    const res = await this.codeContext.recallMemory(this.workspacePath, query, limit)

    const sections: string[] = []
    if (res.decisions.length) {
      sections.push('Решения:\n' + res.decisions.map(d => `- [${d.id}] ${d.title}: ${d.rationale}${d.tags.length ? ` (${d.tags.join(', ')})` : ''}`).join('\n'))
    }
    if (res.codeAreas.length) {
      sections.push('Области кода:\n' + res.codeAreas.map(a => `- ${a.areaName} [${a.paths.join(', ')}]: ${a.summary}`).join('\n'))
    }
    if (res.events.length) {
      sections.push('Прошлые сессии:\n' + res.events.map(e => {
        const files = e.filesTouched.length ? ` | файлы: ${e.filesTouched.join(', ')}` : ''
        return `- (${e.sessionId}#${e.turnIndex}) ${e.summary}${files}`
      }).join('\n'))
    }

    return {
      formattedContent: sections.length ? sections.join('\n\n') : 'В памяти проекта пока нет записей по этому запросу.',
      data: res,
      success: true
    }
  }
}
