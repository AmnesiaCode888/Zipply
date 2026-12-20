import * as fs from 'fs/promises'
import * as path from 'path'
import type { Blackboard } from '../core/Blackboard'
import { resolveWorkspacePath } from '../core/agentWorkspacePath'
import { ToolBase, type ToolExecutionPolicy, type ToolParameterDef, type ToolResult } from '../core/ToolBase'
import { analyze, type AnalysisResult } from '../services/TypeScriptAnalysis'
import { analyzePython } from '../services/PythonAnalysis'
import { analyzeGeneric, detectLanguageServer } from '../services/GenericLanguageAnalysis'
import { parseToolArgs } from './fs/fsShared'

const labels = {
  definition: 'Ищу определение', references: 'Ищу ссылки', diagnostics: 'Проверяю файл',
  symbols: 'Смотрю символы', rename_preview: 'Проверяю переименование'
}
type Action = keyof typeof labels
const failure = (formattedContent: string): ToolResult => ({ error: true, formattedContent })

/** Bound preview reads independently of the language server's location limit. */
async function formatLocations(items: NonNullable<AnalysisResult['items']>, root: string, signal?: AbortSignal): Promise<string[]> {
  const sources = new Map<string, string[]>()
  const lines: string[] = []
  for (const item of items) {
    signal?.throwIfAborted()
    const file = String(item.path)
    if (!sources.has(file) && sources.size < 10) {
      const absolute = path.resolve(root, file)
      const stat = await fs.stat(absolute).catch(() => undefined)
      const content = stat?.isFile() && stat.size <= 512 * 1024
        ? await fs.readFile(absolute, { encoding: 'utf8', signal }).catch(() => '') : ''
      sources.set(file, content.split(/\r?\n/))
    }
    const source = sources.get(file)?.[Number(item.line) - 1]
    const start = Math.max(0, Number(item.column) - 48)
    const preview = source?.slice(start, start + 120).trim()
    lines.push([`${file}:${item.line}:${item.column}`, item.kind, item.name, item.category, item.code,
      item.message, item.length ? 'length=' + item.length : undefined, preview ? '| ' + preview : undefined].filter(Boolean).join(' '))
  }
  return lines
}

export class CodeIntelTool extends ToolBase {
  get name() { return 'code_intel' }
  get description() { return 'Symbol locations use 1-based line and column. symbols and rename_preview require JS/TS.' }
  get parameters(): Record<string, ToolParameterDef> {
    return {
      action: { type: 'string', required: true, enum: Object.keys(labels) },
      path: { type: 'string', required: true },
      line: { type: 'integer', minimum: 1 }, column: { type: 'integer', minimum: 1 }
    }
  }
  getDisplayInfo(args: Record<string, unknown>) {
    return { label: labels[args.action as Action] ?? 'Изучаю код', targetName: String(args.path ?? '') }
  }
  getTargetPaths(args: Record<string, unknown>) { return [{ path: String(args.path ?? ''), isFile: true }] }
  getExecutionPolicy(): ToolExecutionPolicy {
    return { domain: 'read', mutates: false, parallelSafe: true, cacheable: false }
  }
  validate(raw: string): string | null {
    const a = parseToolArgs(raw)
    if (!a || typeof a.path !== 'string' || !a.path.trim() || typeof a.action !== 'string' ||
      !Object.hasOwn(labels, a.action)) return 'Укажите path и допустимое действие code_intel.'
    if (!['diagnostics', 'symbols'].includes(a.action) && ![a.line, a.column].every(n => Number.isInteger(n) && Number(n) > 0)) {
      return 'Укажите line и column символа, начиная с 1.'
    }
    return null
  }
  async execute(raw: string, board: Blackboard, signal?: AbortSignal): Promise<ToolResult> {
    const error = this.validate(raw)
    if (error) return failure(error)
    const a = JSON.parse(raw) as { action: Action; path: string; line?: number; column?: number }
    const { workspaceRoot, absPath } = resolveWorkspacePath(board, a.path)
    const location = { path: absPath, line: a.line, column: a.column }
    const operation = a.action === 'rename_preview' ? 'rename' : a.action
    let result: AnalysisResult
    if (/\.[cm]?[jt]sx?$/i.test(absPath)) {
      result = await analyze({ operation, ...location }, workspaceRoot, signal)
    } else if (operation === 'rename' || operation === 'symbols') {
      return failure('Для этого языка используйте references, definition или grep_files.')
    } else if (/\.pyi?$/i.test(absPath)) {
      result = await analyzePython({ operation, ...location }, workspaceRoot, signal)
    } else {
      const server = await detectLanguageServer(absPath)
      if (!server) return failure('Языковой сервер недоступен. Используйте grep_files или read_file.')
      result = await analyzeGeneric({ operation, ...location }, workspaceRoot, server, signal)
    }
    if (result.error) return failure(result.error)
    const items = result.items ?? []
    const lines = await formatLocations(items, workspaceRoot, signal)
    const note = result.truncated ? '\n[Результаты сокращены языковым сервером.]' : ''
    return {
      success: true, formattedContent: (lines.join('\n') || 'Ничего не найдено.') + note,
      data: { toolIcon: 'code', count: items.length, truncated: result.truncated === true,
        ...(a.action === 'diagnostics' ? { diagnosticsCount: items.length } : {}) }
    }
  }
}
