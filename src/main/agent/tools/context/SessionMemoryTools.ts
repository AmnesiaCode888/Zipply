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

type ProjectMemoryAction = 'recall' | 'record_decision' | 'record_area'

function resolveMemoryAction(args: Record<string, unknown> | null): ProjectMemoryAction {
  if (args?.action === 'record_decision' || args?.action === 'record_area' || args?.action === 'recall') {
    return args.action
  }
  if (typeof args?.title === 'string' && typeof args?.summary === 'string') {
    return Array.isArray(args.paths) ? 'record_area' : 'record_decision'
  }
  return 'recall'
}

/**
 * ProjectMemoryTool (`project_memory`) — unified cross-session memory recall and persistence.
 */
export class ProjectMemoryTool extends ToolBase {
  constructor(
    private readonly codeContext: CodeContextService,
    private readonly workspacePath: string,
    private readonly sessionId: string = 'default'
  ) {
    super()
  }

  get name(): string {
    return 'project_memory'
  }

  get description(): string {
    return 'Cross-session architectural decisions, module maps, and timeline. Actions: recall (complex tasks/prior context), record_decision (title+summary), record_area (title+summary+paths; skip trivial edits).'
  }

  getReadOnlyDefinition() {
    const { query, limit } = this.parameters
    return { description: 'Recall decisions, code areas and prior sessions.', parameters: { action: { type: 'string', required: true, enum: ['recall'] }, query, limit } }
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      action: { type: 'string', enum: ['recall', 'record_decision', 'record_area'], required: true },
      query: { type: 'string', description: 'Topic filter (recall; omit for latest).', default: '' },
      limit: { type: 'integer', minimum: 1, maximum: 15, default: 6 },
      title: { type: 'string', description: 'Title/area name (record_*).', minLength: 1 },
      summary: { type: 'string', description: 'Rationale or area ownership (record_*).', minLength: 1 },
      paths: { type: 'array', description: 'Relative paths (record_area).', items: { type: 'string' }, maxItems: 20 },
      tags: { type: 'array', description: 'Tags (record_decision).', items: { type: 'string' }, maxItems: 10 }
    }
  }

  getExecutionPolicy(args: Record<string, unknown> = {}): ToolExecutionPolicy {
    const isRecall = resolveMemoryAction(args) === 'recall'
    return {
      domain: isRecall ? 'read' : 'meta',
      mutates: !isRecall,
      modifiesFiles: false,
      parallelSafe: isRecall,
      cacheable: false,
      skipApproval: true
    }
  }

  getDisplayInfo(args: Record<string, unknown>): ToolDisplayInfo {
    const action = resolveMemoryAction(args)
    if (action === 'record_area') {
      return { label: 'Записать область кода', targetName: typeof args.title === 'string' ? args.title.slice(0, 48) : undefined }
    }
    if (action === 'record_decision') {
      return { label: 'Записать решение', targetName: typeof args.title === 'string' ? args.title.slice(0, 48) : undefined }
    }
    return { label: 'Память проекта', targetName: typeof args.query === 'string' && args.query.trim() ? args.query.trim().slice(0, 40) : undefined }
  }

  validate(argumentsJson: string): string | null {
    const args = parseToolArgs(argumentsJson)
    if (!args) return 'Укажите JSON-объект аргументов.'
    const action = resolveMemoryAction(args)
    if (action === 'recall') return null
    if (typeof args.title !== 'string' || !args.title.trim() || typeof args.summary !== 'string' || !args.summary.trim()) {
      return 'Укажите непустые title и summary.'
    }
    if (action === 'record_area' && (!Array.isArray(args.paths) || args.paths.length === 0)) {
      return 'Для record_area укажите непустой массив paths.'
    }
    return null
  }

  async execute(argumentsJson: string, blackboard: Blackboard): Promise<ToolResult> {
    const args = parseToolArgs(argumentsJson) ?? {}
    const action = resolveMemoryAction(args)

    if (action === 'recall') {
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

    const cfg = blackboard.getArtifact<{ accessMode?: string; planMode?: boolean }>('config')
    if (cfg?.accessMode === 'read-only' || cfg?.planMode === true || blackboard.getArtifact<boolean>('planMode') === true) {
      return {
        formattedContent: 'Запись в память проекта заблокирована в режиме только для чтения/планирования.',
        error: true,
        success: false
      }
    }

    const title = String(args.title || '').trim()
    const summary = String(args.summary || '').trim()

    if (action === 'record_area') {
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
