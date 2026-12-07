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
import { assertFileNotStale } from '../core/agentWorkspacePath'
import { formatMissingPathError, parseToolArgs, resolveAndInspectPath } from './fs/fsShared'

/**
 * MoveFileTool (`move_file`) — moves or renames a file/directory safely across workspace boundaries.
 */
export class MoveFileTool extends ToolBase {
  get name(): string {
    return 'move_file'
  }

  get description(): string {
    return 'Move/rename file/dir (overwrite=true for existing file). Update broken imports after.'
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      source: {
        type: 'string',
        description: 'Source path.',
        minLength: 1,
        required: true
      },
      destination: {
        type: 'string',
        description: 'Destination path.',
        minLength: 1,
        required: true
      },
      overwrite: {
        type: 'boolean',
        description: 'Overwrite existing destination file.',
        default: false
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
    const targets: ToolTargetRef[] = []
    if (typeof args.source === 'string' && args.source.trim()) {
      targets.push({ path: args.source.trim(), isFile: true, isMutation: true })
    }
    if (typeof args.destination === 'string' && args.destination.trim()) {
      targets.push({ path: args.destination.trim(), isFile: true, isMutation: true })
    }
    return targets
  }

  getDisplayInfo(args: Record<string, unknown>): ToolDisplayInfo {
    const src = typeof args.source === 'string' ? args.source.trim() : ''
    const dst = typeof args.destination === 'string' ? args.destination.trim() : ''
    const targetName = src && dst ? `${src} → ${dst}` : src || dst
    return {
      label: 'Переношу',
      ...(targetName ? { targetName } : {})
    }
  }

  validate(argumentsJson: string): string | null {
    const args = parseToolArgs(argumentsJson)
    if (!args) return 'Ошибка: аргументы move_file должны быть JSON-объектом.'
    if (typeof args.source !== 'string' || !args.source.trim()) {
      return 'Ошибка: поле source обязательно и не должно быть пустым.'
    }
    if (typeof args.destination !== 'string' || !args.destination.trim()) {
      return 'Ошибка: поле destination обязательно и не должно быть пустым.'
    }
    return null
  }

  async execute(argumentsJson: string, blackboard: Blackboard): Promise<ToolResult> {
    const valErr = this.validate(argumentsJson)
    const args = parseToolArgs(argumentsJson)
    if (!args || valErr) {
      return { formattedContent: valErr || 'Ошибка параметров move_file.', error: true }
    }

    const rawSource = (args.source as string).trim()
    const rawDest = (args.destination as string).trim()
    const overwrite = args.overwrite === true

    const src = await resolveAndInspectPath(blackboard, rawSource)
    const dst = await resolveAndInspectPath(blackboard, rawDest)

    if (src.actualPath === dst.actualPath) {
      return {
        formattedContent: `Пути source и destination совпадают ('${src.displayPath}') — перенос не требуется.`,
        success: true,
        data: { toolIcon: 'folder', sourcePath: src.displayPath, filePath: dst.displayPath, changed: false }
      }
    }

    let srcStat
    try {
      srcStat = await fs.lstat(src.actualPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return {
          formattedContent: await formatMissingPathError('исходный путь', src, rawSource, { kind: 'any' }),
          error: true
        }
      }
      return { formattedContent: `Ошибка доступа к '${src.displayPath}': ${err instanceof Error ? err.message : String(err)}`, error: true }
    }

    if (srcStat.isDirectory()) {
      const rel = path.relative(src.actualPath, dst.actualPath)
      if (rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))) {
        return {
          formattedContent: `Ошибка: нельзя перенести директорию '${src.displayPath}' внутрь самой себя ('${dst.displayPath}').`,
          error: true
        }
      }
    }

    if (srcStat.isFile()) {
      const staleErr = await assertFileNotStale(blackboard, src.actualPath, src.displayPath)
      if (staleErr) return { formattedContent: staleErr, error: true }
    }

    let dstStat: Awaited<ReturnType<typeof fs.lstat>> | null = null
    try {
      dstStat = await fs.lstat(dst.actualPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        return { formattedContent: `Ошибка проверки '${dst.displayPath}': ${err instanceof Error ? err.message : String(err)}`, error: true }
      }
    }

    if (dstStat) {
      if (!overwrite) {
        return {
          formattedContent: `Ошибка: путь назначения '${dst.displayPath}' уже существует. Передайте overwrite: true для перезаписи.`,
          error: true
        }
      }
      if (dstStat.isDirectory()) {
        return {
          formattedContent: `Ошибка: нельзя перезаписать существующую директорию '${dst.displayPath}'.`,
          error: true
        }
      }
      if (srcStat.isDirectory()) {
        return {
          formattedContent: `Ошибка: нельзя перенести директорию поверх существующего файла '${dst.displayPath}'.`,
          error: true
        }
      }
    }

    try {
      await fs.mkdir(path.dirname(dst.actualPath), { recursive: true })
    } catch (err) {
      return {
        formattedContent: `Ошибка подготовки папки назначения для '${dst.displayPath}': ${err instanceof Error ? err.message : String(err)}`,
        error: true
      }
    }

    try {
      await fs.rename(src.actualPath, dst.actualPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EXDEV' && srcStat.isFile()) {
        await fs.copyFile(src.actualPath, dst.actualPath)
        await fs.unlink(src.actualPath)
      } else {
        return {
          formattedContent: `Ошибка переноса '${src.displayPath}' → '${dst.displayPath}': ${err instanceof Error ? err.message : String(err)}`,
          error: true
        }
      }
    }

    const readHashes = blackboard.getArtifact('readFileHashes') as Map<string, string> | undefined
    if (readHashes) {
      const key = (p: string): string => {
        const r = path.resolve(p)
        return process.platform === 'win32' ? r.toLowerCase() : r
      }
      const prevHash = readHashes.get(key(src.actualPath))
      if (prevHash) {
        readHashes.delete(key(src.actualPath))
        readHashes.set(key(dst.actualPath), prevHash)
      }
    }

    return {
      formattedContent: `Перенесено: ${src.displayPath} → ${dst.displayPath}`,
      success: true,
      data: {
        toolIcon: 'folder',
        sourcePath: src.displayPath,
        filePath: dst.displayPath,
        changed: true
      }
    }
  }
}
