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
import { formatMissingPathError, parseToolArgs, resolveAndInspectPath } from './fs/fsShared'
import { listDirectoryTree } from './fs/searchEngine'

/**
 * ListDirTool (`list_dir`) — renders a clean, gitignore-aware directory tree.
 */
export class ListDirTool extends ToolBase {
  get name(): string {
    return 'list_dir'
  }

  get description(): string {
    return 'List directory tree (.gitignore-aware). Use depth 1-2; use find_files for deep discovery.'
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      path: {
        type: 'string',
        description: 'Dir path.',
        default: '.'
      },
      depth: {
        type: 'number',
        description: 'Depth 1-4 (default 2; prefer 1-2).',
        minimum: 1,
        maximum: 4,
        default: 2
      },
      include_hidden: {
        type: 'boolean',
        description: 'Include dotfiles.',
        default: false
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
    const rawPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '.'
    return {
      label: 'Просматриваю папку',
      targetName: rawPath
    }
  }

  validate(argumentsJson: string): string | null {
    const args = parseToolArgs(argumentsJson)
    if (!args) return 'Ошибка: аргументы list_dir должны быть JSON-объектом.'
    if (args.path !== undefined && typeof args.path !== 'string') {
      return 'Ошибка: поле path должно быть строкой.'
    }
    if (args.depth !== undefined && (typeof args.depth !== 'number' || !Number.isInteger(args.depth) || args.depth < 1 || args.depth > 4)) {
      return 'Ошибка: depth должен быть целым числом от 1 до 4.'
    }
    return null
  }

  async execute(argumentsJson: string, blackboard: Blackboard, abortSignal?: AbortSignal): Promise<ToolResult> {
    const valErr = this.validate(argumentsJson)
    const args = parseToolArgs(argumentsJson)
    if (!args || valErr) {
      return { formattedContent: valErr || 'Ошибка параметров list_dir.', error: true }
    }

    const rawPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '.'
    const depth = (args.depth as number | undefined) ?? 2
    const includeHidden = args.include_hidden === true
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
        formattedContent: `Ошибка доступа к директории '${target.displayPath}': ${err instanceof Error ? err.message : String(err)}`,
        error: true
      }
    }

    if (!stat.isDirectory()) {
      return {
        formattedContent: `Ошибка: '${target.displayPath}' является файлом (${stat.size} байт). Используйте read_file.`,
        error: true
      }
    }

    const result = await listDirectoryTree(
      target.actualPath,
      target.workspaceRoot,
      { depth, includeHidden },
      abortSignal
    )

    if (result.entries.length === 0) {
      const hiddenNotes: string[] = []
      if (result.skippedHidden > 0) hiddenNotes.push(`скрытых: ${result.skippedHidden}`)
      if (result.skippedIgnored > 0) hiddenNotes.push(`в .gitignore/игноре: ${result.skippedIgnored}`)
      const detail = hiddenNotes.length > 0
        ? ` (${hiddenNotes.join(', ')}; передайте include_hidden: true)`
        : ''
      return {
        formattedContent: `Директория '${target.displayPath}' не содержит видимых элементов${detail}.`,
        success: true,
        data: { toolIcon: 'folder', path: target.displayPath, count: 0 }
      }
    }

    const lines = result.entries.map(entry => {
      const indent = '  '.repeat(entry.depth - 1)
      const suffix = entry.kind === 'directory' ? '/' : entry.kind === 'symlink' ? '@' : ''
      return `${indent}${entry.name}${suffix}`
    })

    const truncationNote = result.truncated ? '\n\n[Список усечён до 250 элементов; уточните path или уменьшите depth]' : ''
    return {
      formattedContent: `Содержимое '${target.displayPath}':\n${lines.join('\n')}${truncationNote}`,
      success: true,
      data: {
        toolIcon: 'folder',
        path: target.displayPath,
        count: result.entries.length,
        ...(result.truncated ? { truncated: true } : {})
      }
    }
  }
}
