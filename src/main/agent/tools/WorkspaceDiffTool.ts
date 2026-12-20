import type { WorkspaceChangesService } from '../../services/changes/WorkspaceChangesService'
import type { Blackboard } from '../core/Blackboard'
import { resolveWorkspacePath } from '../core/agentWorkspacePath'
import { ToolBase, type ToolExecutionPolicy, type ToolParameterDef, type ToolResult } from '../core/ToolBase'
import { parseToolArgs } from './fs/fsShared'

export class WorkspaceDiffTool extends ToolBase {
  constructor(private readonly changes: Pick<WorkspaceChangesService, 'getSummary' | 'getFileDiff'>,
    private readonly sessionId: string, private readonly root: string) { super() }
  get name() { return 'workspace_diff' }
  get description() { return 'List changes against Git or chat baseline. Pass path and scope from the list for a patch. A touched file may include pre-existing edits. Offset counts output lines from 0.' }
  get parameters(): Record<string, ToolParameterDef> {
    return { path: { type: 'string' }, scope: { type: 'string', enum: ['staged', 'unstaged', 'session'] },
      offset: { type: 'integer', minimum: 0 }, include_noise: { type: 'boolean' } }
  }
  getExecutionPolicy(): ToolExecutionPolicy {
    return { domain: 'read', mutates: false, parallelSafe: true, cacheable: false }
  }
  getDisplayInfo(args: Record<string, unknown>) {
    return { label: 'Смотрю изменения', targetName: typeof args.path === 'string' ? args.path : undefined }
  }
  validate(raw: string): string | null {
    const a = parseToolArgs(raw)
    if (!a || (a.path !== undefined && (typeof a.path !== 'string' || !a.path.trim())) ||
      (a.offset !== undefined && (!Number.isInteger(a.offset) || Number(a.offset) < 0)) ||
      (a.scope !== undefined && !['staged', 'unstaged', 'session'].includes(String(a.scope)))) return 'Проверьте path, scope и offset.'
    return null
  }
  async execute(raw: string, board: Blackboard): Promise<ToolResult> {
    const error = this.validate(raw)
    if (error) return { error: true, formattedContent: error }
    const { path, scope, offset = 0, include_noise } = JSON.parse(raw)
    const summary = await this.changes.getSummary(this.sessionId, this.root, include_noise === true)
    const entries = summary.entries.filter(e => !scope || e.scope === scope)
    const touched = board.getArtifact<Set<string>>('mutatedPaths')
    const lines: string[] = []
    let partial = !!summary.truncated
    if (!path) {
      for (const e of entries) {
        const run = touched?.has(resolveWorkspacePath(board, e.path).absPath)
        lines.push([e.scope, e.status, e.path, e.isBinary ? 'binary' : `+${e.added ?? '?'}/-${e.removed ?? '?'}`,
          run ? '[edited this run]' : e.touchedByChat ? '[touched by chat]' : ''].join(' ').trim())
      }
    } else {
      const found = entries.filter(e => e.path === resolveWorkspacePath(board, path).relPath)
      if (found.length !== 1) return { error: true, formattedContent: found.length ? 'Уточните scope для этого файла.' : 'Файл не найден среди изменений. Запросите сводку без path.' }
      const e = found[0]
      const diff = await this.changes.getFileDiff(this.sessionId, this.root, e.path, e.scope, e.status)
      lines.push(e.scope + ' ' + e.path + ' [' + diff.kind + ']')
      if (diff.warning) lines.push(diff.warning)
      partial = !!diff.truncated
      for (const hunk of diff.hunks) {
        lines.push(hunk.header)
        for (const line of hunk.lines) lines.push(({ add: '+', del: '-', context: ' ' })[line.type] + line.text)
      }
    }
    let body = ''
    let cursor = offset
    while (cursor < lines.length && cursor < offset + 160) {
      const line = lines[cursor]
      if (body && body.length + line.length > 22000) break
      if (line.length > 22000) partial = true
      body += line.slice(0, 22000) + '\n'
      cursor++
    }
    const more = cursor < lines.length
    const basis = summary.mode === 'git' ? 'Git (staged vs HEAD, unstaged vs index)' : 'База чата'
    return {
      success: true, noTruncate: true,
      formattedContent: [basis, body || 'Изменений на этой странице нет.', more ? 'offset=' + cursor : '',
        partial ? 'Источник сокращён.' : '', summary.hiddenNoiseCount ? 'Скрыто файлов: ' + summary.hiddenNoiseCount + ' (include_noise=true)' : ''].filter(Boolean).join('\n'),
      data: { toolIcon: 'branch', count: entries.length, truncated: more || partial, ...(more ? { nextOffset: cursor } : {}) }
    }
  }
}
