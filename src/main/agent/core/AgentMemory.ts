import * as fs from 'fs/promises'
import * as path from 'path'
import type { Blackboard } from './Blackboard'
import { isWithinDirectory } from './ToolClassification'
import { writeFileAtomic } from '../tools/pathUtils'

export const PROJECT_MEMORY_FILENAME = 'ZIPPLY.md'
export const GLOBAL_MEMORY_FILENAME = 'ZIPPLY.md'
export const MAX_GLOBAL_MEMORY_BYTES = 12 * 1024
export const MAX_PROJECT_MEMORY_BYTES = 16 * 1024

export interface MemoryFilesArtifact {
  global?: string
  project?: string
}

export interface LoadedMemoryContext {
  globalPrompt: string
  globalMemoryFile?: string
  projectMemory: string
  projectMemoryFile?: string
}

const globalWriteQueues = new Map<string, Promise<unknown>>()

export function normalizeMemoryPathKey(targetPath: string): string {
  const resolved = path.resolve(targetPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function sliceUtf8ByBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  let end = maxBytes
  // Avoid cutting in the middle of a multi-byte UTF-8 character.
  while (end > 0 && (buf[end] & 0b1100_0000) === 0b1000_0000) {
    end--
  }
  return buf.subarray(0, end).toString('utf8')
}

function clipMemoryContent(content: string, maxBytes: number): string {
  const trimmed = content.trim()
  if (!trimmed) return ''
  if (Buffer.byteLength(trimmed, 'utf8') <= maxBytes) return trimmed
  const limitKb = Math.round(maxBytes / 1024)
  const notice = `\n[...усечено по лимиту ${limitKb} KiB; прочитай файл через read_file при необходимости...]`
  const noticeBytes = Buffer.byteLength(notice, 'utf8')
  if (maxBytes <= noticeBytes + 16) return sliceUtf8ByBytes(trimmed, maxBytes)
  const clipped = sliceUtf8ByBytes(trimmed, maxBytes - noticeBytes).trimEnd()
  return `${clipped}${notice}`
}

function enqueueFileTask<T>(filePath: string, task: () => Promise<T>): Promise<T> {
  const key = normalizeMemoryPathKey(filePath)
  const prev = globalWriteQueues.get(key) ?? Promise.resolve()
  const next = prev.then(task, task)
  globalWriteQueues.set(key, next.then(() => undefined, () => undefined))
  return next
}

async function resolveCanonical(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath)
  return fs.realpath(resolved).catch(() => resolved)
}

/**
 * Reads the global ZIPPLY.md prompt file or initializes it once from `fallbackText` if missing.
 */
export async function ensureGlobalMemoryFile(filePath: string, fallbackText: string): Promise<string> {
  const resolved = path.resolve(filePath)
  return enqueueFileTask(resolved, async () => {
    try {
      return await fs.readFile(resolved, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const initial = typeof fallbackText === 'string' ? fallbackText : ''
      await writeFileAtomic(resolved, initial, 0o600)
      return initial
    }
  })
}

/**
 * Atomically persists the global ZIPPLY.md prompt file.
 */
export async function writeGlobalMemoryFile(filePath: string, content: string): Promise<void> {
  const resolved = path.resolve(filePath)
  await enqueueFileTask(resolved, async () => {
    await writeFileAtomic(resolved, content, 0o600)
  })
}

/**
 * Loads optional global (`userData/ZIPPLY.md`) and project (`<workspace>/ZIPPLY.md`) memory files
 * within lightweight byte budgets for `SystemPromptPipeline` (`session_static`).
 */
export async function loadMemoryContext(options: {
  workspacePath?: string
  globalMemoryPath?: string
  fallbackGlobalPrompt?: string
}): Promise<LoadedMemoryContext> {
  const rawGlobalPath = typeof options.globalMemoryPath === 'string' ? options.globalMemoryPath.trim() : ''
  let globalPrompt = typeof options.fallbackGlobalPrompt === 'string' ? options.fallbackGlobalPrompt : ''
  let globalMemoryFile: string | undefined

  if (rawGlobalPath) {
    try {
      const rawGlobal = await ensureGlobalMemoryFile(rawGlobalPath, globalPrompt)
      globalPrompt = clipMemoryContent(rawGlobal, MAX_GLOBAL_MEMORY_BYTES)
      globalMemoryFile = await resolveCanonical(rawGlobalPath)
    } catch {
      globalPrompt = clipMemoryContent(globalPrompt, MAX_GLOBAL_MEMORY_BYTES)
      globalMemoryFile = undefined
    }
  } else {
    globalPrompt = clipMemoryContent(globalPrompt, MAX_GLOBAL_MEMORY_BYTES)
  }

  const rawWorkspace = typeof options.workspacePath === 'string' ? options.workspacePath.trim() : ''
  let projectMemory = ''
  let projectMemoryFile: string | undefined

  if (rawWorkspace) {
    const canonicalWorkspace = await resolveCanonical(rawWorkspace)
    const candidate = path.join(canonicalWorkspace, PROJECT_MEMORY_FILENAME)
    try {
      const lstat = await fs.lstat(candidate)
      const actual = await fs.realpath(candidate)
      if (!lstat.isDirectory() && isWithinDirectory(canonicalWorkspace, actual)) {
        const stat = await fs.stat(actual)
        if (stat.isFile()) {
          const rawProject = await fs.readFile(actual, 'utf8')
          projectMemory = clipMemoryContent(rawProject, MAX_PROJECT_MEMORY_BYTES)
          projectMemoryFile = actual
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        projectMemoryFile = candidate
      }
    }
  }

  return {
    globalPrompt,
    ...(globalMemoryFile ? { globalMemoryFile } : {}),
    projectMemory,
    ...(projectMemoryFile ? { projectMemoryFile } : {})
  }
}

export function resolveMemoryFileRole(blackboard: Blackboard | undefined, targetPath: string): 'global' | 'project' | null {
  if (!blackboard || typeof blackboard.getArtifact !== 'function' || !targetPath) return null
  const memoryFiles = blackboard.getArtifact<MemoryFilesArtifact>('memoryFiles')
  if (!memoryFiles) return null
  const key = normalizeMemoryPathKey(targetPath)
  if (memoryFiles.global && normalizeMemoryPathKey(memoryFiles.global) === key) return 'global'
  if (memoryFiles.project && normalizeMemoryPathKey(memoryFiles.project) === key) return 'project'
  return null
}

export function isMemoryOnlyTargets(blackboard: Blackboard | undefined, targetPaths: readonly string[]): boolean {
  if (!blackboard || targetPaths.length === 0) return false
  return targetPaths.every((target) => resolveMemoryFileRole(blackboard, target) !== null)
}
