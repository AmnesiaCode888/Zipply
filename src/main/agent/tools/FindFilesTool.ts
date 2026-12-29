import * as fs from 'fs/promises'
import * as path from 'path'
import type { Blackboard } from '../core/Blackboard'
import {
  ToolBase,
  type ToolDisplayInfo,
  type ToolExecutionPolicy,
  type ToolParameterDef,
  type ToolResult,
  type ToolTargetRef
} from '../core/ToolBase'
import {
  findSimilarPaths,
  formatMissingPathError,
  parseToolArgs,
  peekDirectoryCompact,
  resolveAndInspectPath
} from './fs/fsShared'
import { findWorkspaceFiles } from './fs/searchEngine'

/**
 * FindFilesTool (`find_files`) — glob-based file discovery respecting .gitignore.
 */
export class FindFilesTool extends ToolBase {
  get name(): string {
    return 'find_files'
  }

  get description(): string {
    return 'Glob scans ≤5000 paths, limit≤500 files.'
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      pattern: {
        type: 'string',
        minLength: 1,
        required: true
      },
      path: {
        type: 'string',
        default: '.'
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 500,
        default: 100
      },
      cursor: { type: 'string' },
      sort_by: {
        type: 'string',
        enum: ['mtime', 'name'],
        default: 'mtime'
      }
    }
  }

  getExecutionPolicy(): ToolExecutionPolicy {
    return {
      domain: 'read',
      mutates: false,
      parallelSafe: true,
      cacheable: false
    }
  }

  getTargetPaths(args: Record<string, unknown>): ToolTargetRef[] {
    const rawPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '.'
    return [{ path: rawPath, isFile: false, isMutation: false }]
  }

  getDisplayInfo(args: Record<string, unknown>): ToolDisplayInfo {
    const pattern = typeof args.pattern === 'string' ? args.pattern.trim() : ''
    return {
      label: 'Ищу файлы',
      ...(pattern ? { targetName: pattern } : {})
    }
  }

  validate(argumentsJson: string): string | null {
    const args = parseToolArgs(argumentsJson)
    if (!args) return 'Ошибка: аргументы find_files должны быть JSON-объектом.'
    if (typeof args.pattern !== 'string' || !args.pattern.trim()) {
      return 'Ошибка: поле pattern обязательно и не должно быть пустым.'
    }
    if (args.path !== undefined && typeof args.path !== 'string') {
      return 'Ошибка: поле path должно быть строкой.'
    }
    if (args.limit !== undefined && (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 500)) {
      return 'Ошибка: limit должен быть целым числом от 1 до 500.'
    }
    if (args.cursor !== undefined && (typeof args.cursor !== 'string' || !args.cursor || args.cursor.length > 100)) {
      return 'Ошибка: неверный cursor.'
    }
    if (args.sort_by !== undefined && args.sort_by !== 'mtime' && args.sort_by !== 'name') {
      return 'Ошибка: sort_by должен быть "mtime" или "name".'
    }
    return null
  }

  async execute(argumentsJson: string, blackboard: Blackboard, abortSignal?: AbortSignal): Promise<ToolResult> {
    const valErr = this.validate(argumentsJson)
    const args = parseToolArgs(argumentsJson)
    if (!args || valErr) {
      return { formattedContent: valErr || 'Ошибка параметров find_files.', error: true }
    }

    const pattern = (args.pattern as string).trim()
    const cleanPattern = pattern.replace(/\\/g, '/').replace(/^\.\//, '')
    const rawPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '.'
    const limit = (args.limit as number | undefined) ?? 100
    const sortBy = (args.sort_by as 'mtime' | 'name' | undefined) ?? 'mtime'

    const target = await resolveAndInspectPath(blackboard, rawPath)
    let stat
    try {
      stat = await fs.stat(target.actualPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return {
          formattedContent: await formatMissingPathError('директория', target, rawPath, { kind: 'directory' }),
          error: true
        }
      }
      return {
        formattedContent: `Ошибка доступа к '${target.displayPath}': ${err instanceof Error ? err.message : String(err)}`,
        error: true
      }
    }
    if (!stat.isDirectory()) {
      const parentRel = path.posix.dirname(target.displayPath.replace(/\\/g, '/'))
      return {
        formattedContent: `Ошибка: '${target.displayPath}' является файлом (${stat.size} байт). Используйте read_file или укажите директорию${parentRel && parentRel !== '.' ? ` '${parentRel}'` : ''}.`,
        error: true
      }
    }

    let usedPattern = cleanPattern
    const search = (glob: string) => findWorkspaceFiles(target.actualPath, target.workspaceRoot,
      glob, { sortBy, limit, cursor: args.cursor as string | undefined }, abortSignal)
    let result
    try {
      result = await search(cleanPattern)
    } catch (error) {
      return { error: true, formattedContent: error instanceof Error ? error.message : String(error) }
    }

    if (!args.cursor && !result.truncated && !result.skippedMatches && result.files.length === 0 && cleanPattern.includes('/') && !cleanPattern.startsWith('**/')) {
      const nestedPattern = `**/${cleanPattern.replace(/^\/+/, '')}`
      const fallback = await search(nestedPattern)
      if (fallback.files.length > 0) {
        result = fallback
        usedPattern = nestedPattern
      }
    }

    if (result.files.length === 0 && !result.truncated && !result.skippedMatches && !args.cursor) {
      const probe = cleanPattern.replace(/[*?{}[\]]/g, '').trim()
      const suggestions = probe && !target.external
        ? await findSimilarPaths(target.workspaceRoot, target.actualPath, probe, 4, { kind: 'file' })
        : []
      const hints: string[] = []
      if (suggestions.length > 0) {
        hints.push(`Похожие: ${suggestions.join(', ')}.`)
      } else {
        const peek = await peekDirectoryCompact(target.actualPath, 8)
        if (peek && peek.total > 0) {
          hints.push(`В '${target.displayPath}': ${peek.summary}.`)
        }
      }
      if (!cleanPattern.includes('*') && !cleanPattern.includes('?')) {
        hints.push(`Шаблон без '*' ищет точное имя — попробуйте '*${path.posix.basename(cleanPattern)}*' или '**/*.ext'.`)
      }
      const hintLine = hints.length > 0 ? ` ${hints.join(' ')}` : ''
      return {
        formattedContent: `Файлы по шаблону '${pattern}' в '${target.displayPath}' не найдены.${hintLine}`,
        success: true,
        data: { toolIcon: 'search', pattern, count: 0 }
      }
    }

    const lines = result.files.map(file => file.relativePath)
    // A final cursor page can look complete even though it omits earlier files.
    // External results use paths relative to their own root, not the workspace.
    const complete = !args.cursor && !result.truncated && !result.incompleteWalk && !result.skippedMatches &&
      !target.external && usedPattern === cleanPattern && lines.length > 0 && result.totalMatched === lines.length
    const fallbackNote = usedPattern !== cleanPattern
      ? ` (авторасширение '${cleanPattern}' → '${usedPattern}')`
      : ''
    const countLabel = result.truncated && result.totalMatched > result.files.length
      ? `${result.files.length} из ${result.totalMatched}`
      : `${result.files.length}`
    const truncationNote = result.truncated
      ? `\n\n[Результат неполный. Просмотрено путей в окне: ${result.visited}. Продолжите с pattern='${usedPattern}', cursor=${result.nextCursor}]`
      : result.skippedMatches ? `\n\n[Результат неполный. Пропущено недоступных файлов: ${result.skippedMatches}. Повторите поиск.]` : ''
    return {
      formattedContent: `Найдено файлов${args.cursor || result.incompleteWalk ? ' в этой части' : ''} (${countLabel}) по шаблону '${usedPattern}'${fallbackNote}:\n${lines.join('\n')}${truncationNote}`,
      noTruncate: true,
      success: true,
      data: {
        toolIcon: 'search',
        pattern: usedPattern,
        count: result.files.length,
        totalMatched: result.totalMatched,
        visited: result.visited,
        ...(complete && { planScope: { root: target.displayPath, files: lines } }),
        ...(result.skippedMatches && { partial: true, skippedMatches: result.skippedMatches }),
        ...(result.truncated ? { truncated: true, partial: true, nextCursor: result.nextCursor,
          reason: result.incompleteWalk ? 'walk_limit' : 'output_limit' } : {})
      }
    }
  }
}
