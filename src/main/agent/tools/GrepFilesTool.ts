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
    return 'Search file contents by regex/literal (skips binaries/.gitignore). Use output_mode="files" first on large codebases.'
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      pattern: {
        type: 'string',
        description: 'Regex or literal.',
        minLength: 1,
        required: true
      },
      path: {
        type: 'string',
        description: 'Dir or file.',
        default: '.'
      },
      glob: {
        type: 'string',
        description: 'Filter (e.g. "*.ts").'
      },
      case_sensitive: {
        type: 'boolean',
        description: 'Case-sensitive.',
        default: false
      },
      literal: {
        type: 'boolean',
        description: 'Literal match.',
        default: false
      },
      context_lines: {
        type: 'number',
        description: 'Context lines (0-5).',
        minimum: 0,
        maximum: 5,
        default: 0
      },
      output_mode: {
        type: 'string',
        description: 'Result format.',
        enum: ['content', 'files', 'count'],
        default: 'content'
      },
      max_results: {
        type: 'number',
        description: 'Max matches (1-200).',
        minimum: 1,
        maximum: 200,
        default: 80
      },
      offset: {
        type: 'number',
        description: 'Match offset.',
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
      cacheable: true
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
    if (args.context_lines !== undefined && (typeof args.context_lines !== 'number' || !Number.isInteger(args.context_lines) || args.context_lines < 0 || args.context_lines > 5)) {
      return 'Ошибка: context_lines должен быть целым числом от 0 до 5.'
    }
    if (args.output_mode !== undefined && (typeof args.output_mode !== 'string' || !OUTPUT_MODES.has(args.output_mode))) {
      return 'Ошибка: output_mode должен быть "content", "files" или "count".'
    }
    if (args.max_results !== undefined && (typeof args.max_results !== 'number' || !Number.isInteger(args.max_results) || args.max_results < 1 || args.max_results > 200)) {
      return 'Ошибка: max_results должен быть целым числом от 1 до 200.'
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
    const contextLines = (args.context_lines as number | undefined) ?? 0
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

    if (result.totalMatches === 0) {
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

    const blocks: string[] = []
    let charsUsed = 0
    let budgetTruncated = false

    const appendBlock = (block: string): boolean => {
      const nextCost = charsUsed + (blocks.length > 0 ? 2 : 0) + block.length
      if (blocks.length > 0 && nextCost > MAX_GREP_OUTPUT_CHARS) {
        budgetTruncated = true
        return false
      }
      blocks.push(block)
      charsUsed = nextCost
      return true
    }

    if (outputMode === 'files') {
      for (const file of result.files) {
        if (!appendBlock(file.relativePath)) break
      }
    } else if (outputMode === 'count') {
      for (const file of result.files) {
        if (!appendBlock(`${file.relativePath}: ${file.totalInFile}`)) break
      }
    } else {
      for (const file of result.files) {
        const fileLines: string[] = [`${file.relativePath} (${file.totalInFile}):`]
        for (const match of file.matches) {
          const beforeStart = match.line - match.before.length
          match.before.forEach((bText, idx) => {
            fileLines.push(`  ${beforeStart + idx}- ${bText}`)
          })
          fileLines.push(`  ${match.line}: ${match.text}`)
          match.after.forEach((aText, idx) => {
            fileLines.push(`  ${match.line + 1 + idx}- ${aText}`)
          })
        }
        if (!appendBlock(fileLines.join('\n'))) break
      }
    }

    const isTruncated = result.truncated || budgetTruncated
    const separator = outputMode === 'content' ? '\n\n' : '\n'
    const offsetHint = result.nextOffset !== undefined ? `; продолжение: offset=${result.nextOffset}` : ''
    const truncationNote = isTruncated
      ? `\n\n[Вывод усечён (${blocks.length}/${result.files.length} файл(ов)${offsetHint}); уточните pattern, path, glob или используйте output_mode: "files"]`
      : ''
    return {
      formattedContent: `Найдено совпадений: ${result.totalMatches} в ${result.files.length} файл(ах):\n\n${blocks.join(separator)}${truncationNote}`,
      success: true,
      data: {
        toolIcon: 'search',
        pattern,
        totalMatches: result.totalMatches,
        fileCount: result.files.length,
        ...(result.nextOffset !== undefined ? { nextOffset: result.nextOffset } : {}),
        ...(isTruncated ? { truncated: true } : {})
      }
    }
  }
}
