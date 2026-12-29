import { withFileMutationLock } from '../core/fileMutationLock'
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
import { isBinaryFile, writeFileAtomic } from '../../services/pathUtils'
import { isPersonalPromptTarget } from '../core/agentWorkspacePath'
import { MAX_USER_PROMPT_BYTES } from '../../../shared/userPrompt'
import { buildFileDiff } from './fs/diffBuilder'
import { validateJsonEdit } from './fs/jsonEditValidation'
import {
  applyLineEndingAndBom,
  collectPostEditDiagnostics,
  detectLineEndingAndBom,
  ensureFreshForEdit,
  formatDiagnosticsNote,
  markFileRead,
  parseToolArgs,
  resolveAndInspectPath
} from './fs/fsShared'

/**
 * WriteFileTool (`write_file`) — creates a new file or atomically overwrites an existing one.
 */
export class WriteFileTool extends ToolBase {
  get name(): string {
    return 'write_file'
  }

  get description(): string {
    return 'Create or overwrite a whole file. Creates parent dirs.'
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      path: {
        type: 'string',
        minLength: 1,
        required: true
      },
      content: {
        type: 'string',
        required: true
      }
    }
  }

  getExecutionPolicy(): ToolExecutionPolicy {
    return {
      domain: 'edit',
      mutates: true,
      parallelSafe: false,
      cacheable: false,
      modifiesFiles: true
    }
  }

  getTargetPaths(args: Record<string, unknown>): ToolTargetRef[] {
    if (typeof args.path !== 'string' || !args.path.trim()) return []
    return [{ path: args.path.trim(), isFile: true, isMutation: true }]
  }

  getDisplayInfo(args: Record<string, unknown>): ToolDisplayInfo {
    const rawPath = typeof args.path === 'string' ? args.path.trim() : ''
    return {
      label: 'Записываю файл',
      ...(rawPath ? { targetName: rawPath } : {})
    }
  }

  validate(argumentsJson: string): string | null {
    const args = parseToolArgs(argumentsJson)
    if (!args) return 'Ошибка: аргументы write_file должны быть JSON-объектом.'
    if (typeof args.path !== 'string' || !args.path.trim()) {
      return 'Ошибка: поле path обязательно и не должно быть пустым.'
    }
    if (typeof args.content !== 'string') {
      const editHint = args.old_string !== undefined || args.new_string !== undefined
        ? ' Для точечной замены используйте edit_file.'
        : ''
      return `Ошибка: поле content должно быть строкой.${editHint}`
    }
    return null
  }

  async execute(argumentsJson: string, blackboard: Blackboard, abortSignal?: AbortSignal): Promise<ToolResult> {
    const args = parseToolArgs(argumentsJson)
    if (!args || this.validate(argumentsJson)) return this.executeLocked(argumentsJson, blackboard, abortSignal)
    const targets = [args.path].filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    return withFileMutationLock(blackboard, targets, () => this.executeLocked(argumentsJson, blackboard, abortSignal))
  }

  private async executeLocked(argumentsJson: string, blackboard: Blackboard, abortSignal?: AbortSignal): Promise<ToolResult> {
    abortSignal?.throwIfAborted()
    const valErr = this.validate(argumentsJson)
    const args = parseToolArgs(argumentsJson)
    if (!args || valErr) {
      return { formattedContent: valErr || 'Ошибка параметров write_file.', error: true }
    }

    const rawPath = (args.path as string).trim()
    const content = args.content as string
    const target = await resolveAndInspectPath(blackboard, rawPath)

    let existingStat: Awaited<ReturnType<typeof fs.stat>> | null = null
    try {
      existingStat = await fs.stat(target.actualPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        return { formattedContent: `Ошибка проверки '${target.displayPath}': ${err instanceof Error ? err.message : String(err)}`, error: true }
      }
    }

    if (existingStat?.isDirectory()) {
      return {
        formattedContent: `Ошибка: '${target.displayPath}' является директорией. Укажите путь к конкретному файлу (например, '${target.displayPath}/index.ts').`,
        error: true
      }
    }

    const isNewFile = !existingStat
    let beforeText = ''
    let preserveEol: '\r\n' | '\n' = content.includes('\r\n') ? '\r\n' : '\n'
    let preserveBom = false

    if (existingStat) {
      if (await isBinaryFile(target.actualPath)) {
        return { formattedContent: `Ошибка: файл '${target.displayPath}' бинарный и не может быть перезаписан как текст.`, error: true }
      }
      const freshErr = await ensureFreshForEdit(blackboard, target.actualPath, target.displayPath, existingStat.size > 0)
      if (freshErr) return { formattedContent: freshErr, error: true }
      const bytes = await fs.readFile(target.actualPath)
      try {
        const decoded = detectLineEndingAndBom(bytes)
        beforeText = decoded.text
        preserveEol = content.includes('\r\n') ? '\r\n' : decoded.eol
        preserveBom = decoded.bom
      } catch {
        beforeText = bytes.toString('utf8')
      }
    }

    // applyLineEndingAndBom will put the existing BOM back exactly once.
    const bodyText = preserveBom && content.startsWith('\uFEFF') ? content.slice(1) : content
    const afterLf = bodyText.replace(/\r\n/g, '\n')
    if (!isNewFile && beforeText === afterLf) {
      return {
        formattedContent: `Файл '${target.displayPath}' уже содержит этот текст — изменений нет.`,
        success: true,
        data: {
          toolIcon: 'edit',
          filePath: target.displayPath,
          isNewFile: false,
          changed: false,
          diff: { additions: 0, deletions: 0, hunks: [] }
        }
      }
    }

    const outBuffer = applyLineEndingAndBom(afterLf, preserveEol, preserveBom)
    const isPersonalPrompt = isPersonalPromptTarget(blackboard, target.actualPath)
    if (isPersonalPrompt && outBuffer.length > MAX_USER_PROMPT_BYTES) {
      return {
        formattedContent: `Ошибка: личный промпт не должен превышать ${MAX_USER_PROMPT_BYTES} байт (получилось ${outBuffer.length} байт). Сократите или объедините старые пункты и повторите запись.`,
        error: true
      }
    }
    const json = validateJsonEdit(target.relPath, beforeText, outBuffer)
    if (json?.error) return json.error
    abortSignal?.throwIfAborted()
    const newSha = await writeFileAtomic(target.actualPath, outBuffer)
    await markFileRead(blackboard, target.actualPath, newSha)

    const diff = buildFileDiff(target.displayPath, beforeText, afterLf)
    const diag = isPersonalPrompt ? null : json ? json.diagnostics
      : await collectPostEditDiagnostics(target.workspaceRoot, target.relPath, target.external, abortSignal)
    const diagNote = formatDiagnosticsNote(diag)
    const actionWord = isNewFile ? 'Создан файл' : 'Перезаписан файл'
    const lineCount = afterLf === '' ? 0 : afterLf.split('\n').length
    const body = !diff
      ? `${actionWord}: ${target.displayPath} (${lineCount} строк). Подробное сравнение недоступно.${diagNote}`
      : isNewFile || diff.unifiedDiff.length > 2500
      ? `${actionWord}: ${target.displayPath} (${lineCount} строк, +${diff.summary.additions}/-${diff.summary.deletions})${diagNote}`
      : `${actionWord}: ${target.displayPath} (+${diff.summary.additions}/-${diff.summary.deletions})\n\n${diff.unifiedDiff}${diagNote}`

    return {
      formattedContent: body,
      success: true,
      data: {
        toolIcon: 'edit',
        filePath: target.displayPath,
        isNewFile,
        changed: true,
        ...(diff ? { diff: diff.summary } : {}),
        diagnosticsCount: diag?.count ?? 0
      }
    }
  }
}
