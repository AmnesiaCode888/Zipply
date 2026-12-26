import { withFileMutationLock } from '../core/fileMutationLock'
import * as fs from 'fs/promises'
import * as path from 'path'
import type { Blackboard } from '../core/Blackboard'
import {
  ToolBase,
  type ToolApprovalRequest,
  type ToolDisplayInfo,
  type ToolExecutionPolicy,
  type ToolParameterDef,
  type ToolResult,
  type ToolTargetRef
} from '../core/ToolBase'
import { isBinaryFile } from '../../services/pathUtils'
import { assertFileNotStale } from '../core/agentWorkspacePath'
import { buildFileDiff } from './fs/diffBuilder'
import {
  detectLineEndingAndBom,
  formatMissingPathError,
  parseToolArgs,
  peekDirectoryCompact,
  resolveAndInspectPath
} from './fs/fsShared'

const MAX_DELETE_DIFF_BYTES = 1_000_000

/**
 * DeleteFileTool (`delete_file`) — safely deletes a single file (never directories)
 * with stale-read protection and access-mode-aware confirmation.
 */
export class DeleteFileTool extends ToolBase {
  get name(): string {
    return 'delete_file'
  }

  get description(): string {
    return 'Delete single file (no dirs). Only if asked or cleaning obsolete files you created.'
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      path: {
        type: 'string',
        minLength: 1,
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

  getApprovalRequest(args: Record<string, unknown>): ToolApprovalRequest | undefined {
    const rawPath = typeof args.path === 'string' ? args.path.trim() : ''
    if (!rawPath) return undefined
    return {
      kind: 'file',
      approvalPolicy: 'respect_access_mode',
      command: `Удалить файл: ${rawPath}`,
      target: rawPath,
      details: 'Необратимое удаление файла с диска.'
    }
  }

  getDisplayInfo(args: Record<string, unknown>): ToolDisplayInfo {
    const rawPath = typeof args.path === 'string' ? args.path.trim() : ''
    return {
      label: 'Удаляю файл',
      ...(rawPath ? { targetName: rawPath } : {})
    }
  }

  validate(argumentsJson: string): string | null {
    const args = parseToolArgs(argumentsJson)
    if (!args) return 'Ошибка: аргументы delete_file должны быть JSON-объектом.'
    if (typeof args.path !== 'string' || !args.path.trim()) {
      return 'Ошибка: поле path обязательно и не должно быть пустым.'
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
      return { formattedContent: valErr || 'Ошибка параметров delete_file.', error: true }
    }

    const rawPath = (args.path as string).trim()
    const target = await resolveAndInspectPath(blackboard, rawPath)

    let stat
    try {
      stat = await fs.lstat(target.actualPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return {
          formattedContent: await formatMissingPathError('файл', target, rawPath, { kind: 'file' }),
          error: true
        }
      }
      return { formattedContent: `Ошибка проверки '${target.displayPath}': ${err instanceof Error ? err.message : String(err)}`, error: true }
    }

    if (stat.isDirectory()) {
      const peek = await peekDirectoryCompact(target.actualPath, 6)
      const inside = peek && peek.total > 0 ? ` Внутри (${peek.total}): ${peek.summary}.` : ''
      return {
        formattedContent: `Ошибка: '${target.displayPath}' является директорией.${inside} Инструмент delete_file удаляет только одиночные файлы.`,
        error: true
      }
    }

    const staleErr = await assertFileNotStale(blackboard, target.actualPath, target.displayPath)
    if (staleErr) {
      return { formattedContent: staleErr, error: true }
    }

    let diffSummary
    if (stat.isFile() && stat.size <= MAX_DELETE_DIFF_BYTES && !(await isBinaryFile(target.actualPath))) {
      try {
        const bytes = await fs.readFile(target.actualPath)
        const decoded = detectLineEndingAndBom(bytes)
        diffSummary = buildFileDiff(target.displayPath, decoded.text, '')?.summary
      } catch {
        // Ignore diff preview failures on non-UTF8 text
      }
    }

    abortSignal?.throwIfAborted()
    await fs.unlink(target.actualPath)

    const readHashes = blackboard.getArtifact('readFileHashes') as Map<string, string> | undefined
    if (readHashes) {
      const resolved = path.resolve(target.actualPath)
      readHashes.delete(process.platform === 'win32' ? resolved.toLowerCase() : resolved)
    }

    return {
      formattedContent: `Файл удалён: ${target.displayPath}`,
      success: true,
      data: {
        toolIcon: 'close',
        filePath: target.displayPath,
        isDeleted: true,
        changed: true,
        ...(diffSummary ? { diff: diffSummary } : {})
      }
    }
  }
}
