import * as path from 'path'
import * as fs from 'fs/promises'
import type { Blackboard } from './Blackboard'
import type { ChatConfig } from '../services/ChatService'
import { canonicalPath, isSameNormalizedPath, sha256Buffer } from '../../services/pathUtils'

export interface ResolvedWorkspacePath {
  absPath: string
  relPath: string
  workspaceRoot: string
}

function fileHashKey(absPath: string): string {
  const resolved = path.resolve(absPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * Resolves a given path relative to the active chat's workspacePath in Blackboard.
 */
export function resolveWorkspacePath(blackboard: Blackboard, targetPath: string): ResolvedWorkspacePath {
  const config = blackboard.getArtifact('config') as ChatConfig | undefined
  const workspaceRoot = config?.workspacePath?.trim() || process.cwd()

  const cleanTarget = (targetPath || '').trim()
  if (!cleanTarget) {
    return {
      absPath: workspaceRoot,
      relPath: '.',
      workspaceRoot
    }
  }

  const absPath = path.isAbsolute(cleanTarget)
    ? path.normalize(cleanTarget)
    : path.normalize(path.join(workspaceRoot, cleanTarget))

  let relPath = path.relative(workspaceRoot, absPath).replace(/\\/g, '/')
  if (!relPath || relPath === '') relPath = '.'

  return { absPath, relPath, workspaceRoot }
}

export function isPersonalPromptTarget(blackboard: Blackboard | undefined, actualPath: string): boolean {
  if (!blackboard || typeof blackboard.getArtifact !== 'function' || !actualPath) return false
  const allowed = blackboard.getArtifact('userPromptCanonicalPath')
  return typeof allowed === 'string' && allowed.trim().length > 0 && isSameNormalizedPath(actualPath, allowed)
}

export async function inspectWorkspacePath(
  blackboard: Blackboard,
  target: string
): Promise<{ actualPath: string; external: boolean }> {
  const resolved = resolveWorkspacePath(blackboard, target)
  const [root, actualPath] = await Promise.all([
    canonicalPath(resolved.workspaceRoot),
    canonicalPath(resolved.absPath)
  ])
  const relative = path.relative(root, actualPath)
  return {
    actualPath,
    external: relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
  }
}

export async function recordReadFileState(
  blackboard: Blackboard | undefined,
  absPath: string,
  sha256: string
): Promise<void> {
  if (!blackboard || typeof blackboard.getArtifact !== 'function' || typeof blackboard.setArtifact !== 'function') return
  const real = await fs.realpath(absPath).catch(() => path.resolve(absPath))
  const map = (blackboard.getArtifact('readFileHashes') as Map<string, string> | undefined) || new Map<string, string>()
  map.set(fileHashKey(real), sha256)
  blackboard.setArtifact('readFileHashes', map)
}

export async function assertFileNotStale(
  blackboard: Blackboard | undefined,
  absPath: string,
  displayPath: string
): Promise<string | null> {
  if (!blackboard || typeof blackboard.getArtifact !== 'function') return null
  const map = blackboard.getArtifact('readFileHashes') as Map<string, string> | undefined
  if (!map || map.size === 0) return null
  const real = await fs.realpath(absPath).catch(() => path.resolve(absPath))
  const expected = map.get(fileHashKey(real))
  if (!expected) return null
  try {
    const bytes = await fs.readFile(real)
    if (sha256Buffer(bytes) !== expected) {
      return `Ошибка: файл '${displayPath}' изменился с момента последнего чтения. Прочитай его заново перед редактированием.`
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return `Ошибка: файл '${displayPath}' был удалён с момента последнего чтения.`
    }
    return `Ошибка: не удалось проверить версию файла '${displayPath}': ${err instanceof Error ? err.message : String(err)}`
  }
  return null
}
