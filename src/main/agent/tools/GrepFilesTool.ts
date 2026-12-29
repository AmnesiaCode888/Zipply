import * as fs from 'fs/promises'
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
  formatMissingPathError,
  parseToolArgs,
  peekDirectoryCompact,
  resolveAndInspectPath
} from './fs/fsShared'
import { grepWorkspaceFiles } from './fs/searchEngine'

const OUTPUT_MODES = new Set(['content', 'files', 'count'])
const MAX_GREP_OUTPUT_CHARS = 24_000

/**
 * GrepFilesTool (`grep_files`) — fast content search across workspace files or a single file.
 */
export class GrepFilesTool extends ToolBase {
  get name(): string {
    return 'grep_files'
  }

  get description(): string {
    return 'Regex/literal, max_results≤200. New cursor, offset=0.'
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
      glob: { type: 'string' },
      case_sensitive: {
        type: 'boolean',
        default: false
      },
      literal: {
        type: 'boolean',
        default: false
      },
      context_lines: {
        type: 'integer',
        minimum: 0,
        maximum: 5,
        default: 0
      },
      output_mode: {
        type: 'string',
        enum: ['content', 'files', 'count'],
        default: 'content'
      },
      max_results: {
        type: 'integer',
        minimum: 1,
        maximum: 200,
        default: 80
      },
      cursor: { type: 'string' },
      offset: {
        type: 'integer',
        minimum: 0,
        default: 0
      }
    }
  }

  getExecutionPolicy(): ToolExecutionPolicy {
    return {
      domain: 'read',
      mutates: false,
      parallelSafe: true,
      // Directory mtimes don't reflect edits inside existing files.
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
      label: 'Ищу по коду',
      ...(pattern ? { targetName: pattern } : {})
    }
  }

  validate(argumentsJson: string): string | null {
    const args = parseToolArgs(argumentsJson)
    if (!args) return 'Ошибка: аргументы grep_files должны быть JSON-объектом.'
    if (typeof args.pattern !== 'string' || !args.pattern) {
      return 'Ошибка: поле pattern обязательно и не должно быть пустым.'
    }
    if (args.path !== undefined && typeof args.path !== 'string') {
      return 'Ошибка: поле path должно быть строкой.'
    }
    if (args.glob !== undefined && typeof args.glob !== 'string') {
      return 'Ошибка: поле glob должно быть строкой.'
    }
    if (args.context_lines !== undefined && (typeof args.context_lines !== 'number' || !Number.isInteger(args.context_lines) || args.context_lines < 0)) {
      return 'Ошибка: context_lines должен быть целым числом >= 0.'
    }
    if (args.output_mode !== undefined && (typeof args.output_mode !== 'string' || !OUTPUT_MODES.has(args.output_mode))) {
      return 'Ошибка: output_mode должен быть "content", "files" или "count".'
    }
    if (args.max_results !== undefined && (typeof args.max_results !== 'number' || !Number.isInteger(args.max_results) || args.max_results < 1 || args.max_results > 200)) {
      return 'Ошибка: max_results должен быть целым числом от 1 до 200.'
    }
    if (args.cursor !== undefined && (typeof args.cursor !== 'string' || !args.cursor || args.cursor.length > 100)) {
      return 'Ошибка: неверный cursor.'
    }
    if (args.offset !== undefined && (typeof args.offset !== 'number' || !Number.isInteger(args.offset) || args.offset < 0)) {
      return 'Ошибка: offset должен быть целым числом >= 0.'
    }
    return null
  }

  async execute(argumentsJson: string, blackboard: Blackboard, abortSignal?: AbortSignal): Promise<ToolResult> {
    const valErr = this.validate(argumentsJson)
    const args = parseToolArgs(argumentsJson)
    if (!args || valErr) {
      return { formattedContent: valErr || 'Ошибка параметров grep_files.', error: true }
    }

    const pattern = args.pattern as string
    const rawPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '.'
    const outputMode = (args.output_mode as 'content' | 'files' | 'count' | undefined) ?? 'content'
    const contextLines = Math.min(5, Math.max(0, (args.context_lines as number | undefined) ?? 0))
    const maxResults = (args.max_results as number | undefined) ?? 80
    const offset = (args.offset as number | undefined) ?? 0

    const target = await resolveAndInspectPath(blackboard, rawPath)
    let stat
    try {
      stat = await fs.stat(target.actualPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return {
          formattedContent: await formatMissingPathError('путь', target, rawPath, { kind: 'any' }),
          error: true
        }
      }
      return {
        formattedContent: `Ошибка доступа к '${target.displayPath}': ${err instanceof Error ? err.message : String(err)}`,
        error: true
      }
    }

    const globArg = typeof args.glob === 'string' && args.glob.trim() ? args.glob.trim() : undefined

    let result
    try {
      result = await grepWorkspaceFiles(
        target.actualPath,
        target.workspaceRoot,
        pattern,
        {
          glob: globArg,
          caseSensitive: args.case_sensitive === true,
          literal: args.literal === true,
          contextLines,
          outputMode,
          maxResults,
          cursor: args.cursor as string | undefined,
          offset
        },
        abortSignal
      )
    } catch (err) {
      return {
        formattedContent: err instanceof Error ? err.message : String(err),
        error: true
      }
    }

    if (result.totalMatches === 0 && !result.truncated && !args.cursor) {
      const hints: string[] = []
      if (globArg && !globArg.includes('*') && !globArg.includes('?')) {
        const ext = globArg.startsWith('.') ? `*${globArg}` : `*.${globArg}`
        hints.push(`glob '${globArg}' ищет точное имя файла — для расширения укажите '${ext}'.`)
      } else if (globArg && globArg.includes('/') && !globArg.startsWith('**/')) {
        hints.push(`для подпапок в glob используйте '**/${globArg}'.`)
      }
      if (result.scannedFiles === 0 && stat.isDirectory()) {
        const peek = await peekDirectoryCompact(target.actualPath, 6)
        if (peek && peek.total > 0) hints.push(`в папке: ${peek.summary}`)
      }
      if (args.case_sensitive === true) hints.push('попробуйте case_sensitive: false')
      if (args.literal !== true && /[()[\]{}+?^$|\\]/.test(pattern)) {
        hints.push('если спецсимволы должны искаться буквально, передайте literal: true')
      }
      const hintNote = hints.length > 0 ? ` Подсказка: ${hints.join('; ')}.` : ''
      return {
        formattedContent: `Совпадения для '${pattern}' в '${target.displayPath}' не найдены (проверено файлов: ${result.scannedFiles}).${hintNote}`,
        success: true,
        data: { toolIcon: 'search', pattern, totalMatches: 0, fileCount: 0 }
      }
    }

    // Count only complete units actually returned. Context lines belong to their match.
    const blocks: string[] = []
    let chars = 0
    let emitted = 0
    let fileCount = 0
    let clipped = false
    files: for (const file of result.files) {
      if (outputMode !== 'content') {
        const line = outputMode === 'files' ? file.relativePath : `${file.relativePath}: ${file.totalInFile}`
        if (emitted && chars + line.length + 1 > MAX_GREP_OUTPUT_CHARS) { clipped = true; break }
        blocks.push(line)
        chars += line.length + 1
        emitted++
        fileCount++
        continue
      }
      let first = true
      for (const match of file.matches) {
        const lines = first ? [`${file.relativePath} (${file.totalInFile}):`] : []
        match.before.forEach((value, i) => lines.push(`  ${match.line - match.before.length + i}- ${value}`))
        lines.push(`  ${match.line}: ${match.text}`)
        match.after.forEach((value, i) => lines.push(`  ${match.line + 1 + i}- ${value}`))
        const unit = lines.join('\n')
        if (emitted && chars + unit.length + 1 > MAX_GREP_OUTPUT_CHARS) { clipped = true; break files }
        blocks.push(unit)
        chars += unit.length + 1
        emitted++
        if (first) fileCount++
        first = false
      }
    }
    const truncated = result.truncated || clipped
    const nextOffset = clipped ? offset + emitted : result.nextOffset
    const nextCursor = nextOffset === undefined ? result.nextCursor : undefined
    const note = nextOffset !== undefined
      ? `\n\n[Вывод усечён. Продолжение с теми же параметрами: offset=${nextOffset}]`
      : nextCursor ? `\n[Обход неполный. Просмотрено путей в окне: ${result.visited}. Продолжите с cursor=${nextCursor}, offset=0]` : ''
    return {
      formattedContent: `Показано: ${emitted} (${fileCount} файл(ов))\n\n${blocks.join('\n')}${note}`,
      success: true,
      noTruncate: true,
      data: { toolIcon: 'search', pattern, totalMatches: result.totalMatches, fileCount, emitted,
        visited: result.visited, ...(nextCursor ? { nextCursor, reason: 'walk_limit' } : {}),
        ...(nextOffset !== undefined ? { nextOffset, reason: 'output_limit' } : {}),
        ...(truncated ? { truncated, partial: true } : {}) }
    }
  }
}
