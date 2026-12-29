import * as fs from 'fs/promises'
import * as path from 'path'
import ignore, { Ignore } from 'ignore'
import picomatch from 'picomatch'
import { createHash } from 'node:crypto'
import { isBinaryFile, walkProject } from '../../../services/pathUtils'

export interface TreeEntry {
  relativePath: string
  name: string
  kind: 'directory' | 'file' | 'symlink'
  depth: number
  size?: number
}

export interface ListDirectoryResult {
  entries: TreeEntry[]
  truncated: boolean
  skippedHidden: number
  skippedIgnored: number
}

export interface FoundFileEntry {
  relativePath: string
  size: number
  mtimeMs: number
}

export interface FindFilesResult {
  visited: number
  nextCursor?: string
  incompleteWalk: boolean
  skippedMatches?: number
  files: FoundFileEntry[]
  totalMatched: number
  truncated: boolean
}

export interface GrepMatchItem {
  line: number
  text: string
  before: string[]
  after: string[]
}

export interface GrepFileMatches {
  relativePath: string
  matches: GrepMatchItem[]
  totalInFile: number
}

export interface GrepResult {
  visited?: number
  nextCursor?: string
  incompleteWalk?: boolean
  files: GrepFileMatches[]
  totalMatches: number
  scannedFiles: number
  candidateFiles: number
  truncated: boolean
  nextOffset?: number
}

const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'out', 'coverage'])
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024
const MAX_GREP_LINE_CHARS = 300

async function loadInheritedIgnores(
  targetDir: string,
  workspaceRoot: string
): Promise<Array<{ base: string; matcher: Ignore }>> {
  const actualTarget = await fs.realpath(targetDir)
  const actualWorkspace = await fs.realpath(workspaceRoot)
  const rel = path.relative(actualWorkspace, actualTarget)
  const inside = rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  const rules: Array<{ base: string; matcher: Ignore }> = []

  if (!inside) return rules
  let current = actualWorkspace
  const parts = rel ? rel.split(path.sep) : []
  for (const part of parts) {
    try {
      const content = await fs.readFile(path.join(current, '.gitignore'), 'utf8')
      rules.push({ base: current, matcher: ignore().add(content) })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    current = path.join(current, part)
  }
  return rules
}

function isIgnoredByRules(
  fullPath: string,
  isDirectory: boolean,
  rules: ReadonlyArray<{ base: string; matcher: Ignore }>
): boolean {
  let ignored = false
  for (const { base, matcher } of rules) {
    const sub = path.relative(base, fullPath).replace(/\\/g, '/')
    if (!sub || sub.startsWith('..')) continue
    const res = matcher.test(isDirectory ? `${sub}/` : sub)
    if (res.ignored) ignored = true
    else if (res.unignored) ignored = false
  }
  return ignored
}

export async function listDirectoryTree(
  targetDir: string,
  workspaceRoot: string,
  options: { depth?: number; includeHidden?: boolean; maxEntries?: number } = {},
  signal?: AbortSignal
): Promise<ListDirectoryResult> {
  const maxDepth = Math.min(4, Math.max(1, options.depth ?? 2))
  const includeHidden = options.includeHidden === true
  const maxEntries = Math.min(500, Math.max(10, options.maxEntries ?? 250))

  const actualTarget = await fs.realpath(targetDir)
  const actualWorkspace = await fs.realpath(workspaceRoot)
  const baseRules = await loadInheritedIgnores(actualTarget, actualWorkspace)
  const entries: TreeEntry[] = []
  let truncated = false
  let skippedHidden = 0
  let skippedIgnored = 0

  const walk = async (
    dir: string,
    depth: number,
    rules: Array<{ base: string; matcher: Ignore }>
  ): Promise<void> => {
    if (truncated || signal?.aborted) return

    let nextRules = rules
    try {
      const gi = await fs.readFile(path.join(dir, '.gitignore'), 'utf8')
      nextRules = [...rules, { base: dir, matcher: ignore().add(gi) }]
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }

    const dirEntries = await fs.readdir(dir, { withFileTypes: true })
    dirEntries.sort((a, b) => {
      const aDir = a.isDirectory() ? 0 : 1
      const bDir = b.isDirectory() ? 0 : 1
      if (aDir !== bDir) return aDir - bDir
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
    })

    for (const entry of dirEntries) {
      if (truncated || signal?.aborted) break
      if (!includeHidden && entry.name.startsWith('.')) {
        skippedHidden++
        continue
      }
      if (IGNORED_DIRS.has(entry.name)) {
        skippedIgnored++
        continue
      }

      const full = path.join(dir, entry.name)
      const isSymlink = entry.isSymbolicLink()
      const isDirectory = !isSymlink && entry.isDirectory()
      const isFile = !isSymlink && entry.isFile()
      if (!isSymlink && !isDirectory && !isFile) continue

      if (isIgnoredByRules(full, isDirectory, nextRules)) {
        skippedIgnored++
        continue
      }

      if (entries.length >= maxEntries) {
        truncated = true
        break
      }

      const relFromTarget = path.relative(actualTarget, full).replace(/\\/g, '/')
      let size: number | undefined
      if (isFile) {
        const stat = await fs.stat(full).catch(() => null)
        size = stat?.size
      }

      entries.push({
        relativePath: relFromTarget,
        name: entry.name,
        kind: isSymlink ? 'symlink' : isDirectory ? 'directory' : 'file',
        depth,
        ...(size !== undefined ? { size } : {})
      })

      if (isDirectory && depth < maxDepth) {
        await walk(full, depth + 1, nextRules)
      }
    }
  }

  await walk(actualTarget, 1, baseRules)
  return { entries, truncated, skippedHidden, skippedIgnored }
}

export async function findWorkspaceFiles(
  searchRoot: string,
  workspaceRoot: string,
  pattern: string,
  options: { sortBy?: 'mtime' | 'name'; limit?: number; cursor?: string } = {},
  signal?: AbortSignal
): Promise<FindFilesResult> {
  const limit = Math.min(500, Math.max(1, options.limit ?? 100))
  const sortBy = options.sortBy ?? 'mtime'
  const actualWorkspace = await fs.realpath(workspaceRoot)
  const actualSearchRoot = await fs.realpath(searchRoot)
  const insideWorkspace = (() => {
    const rel = path.relative(actualWorkspace, actualSearchRoot)
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  })()

  const collected: FoundFileEntry[] = []
  let skippedMatches = 0
  const [walkCursor, indexText, pageHash, ...extra] = (options.cursor ?? '').split(':')
  const offset = Number(indexText ?? 0)
  if (extra.length || !Number.isSafeInteger(offset) || offset < 0 || (indexText !== undefined && !pageHash)) {
    throw new Error('Некорректный курсор поиска.')
  }

  const walkResult = await walkProject(searchRoot, workspaceRoot, pattern, signal, async (absolute, relFromRoot) => {
    const stat = await fs.stat(absolute).catch(() => null)
    if (!stat || !stat.isFile()) {
      skippedMatches++
      return false
    }
    const relDisplay = insideWorkspace
      ? path.relative(actualWorkspace, absolute).replace(/\\/g, '/')
      : relFromRoot
    collected.push({
      relativePath: relDisplay,
      size: stat.size,
      mtimeMs: stat.mtimeMs
    })
    return false
  }, { query: sortBy, cursor: walkCursor })
  signal?.throwIfAborted()

  if (sortBy === 'mtime') {
    collected.sort((a, b) => b.mtimeMs - a.mtimeMs || a.relativePath.localeCompare(b.relativePath))
  } else {
    collected.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
  }

  const version = createHash('sha256').update(JSON.stringify([actualSearchRoot, pattern, sortBy,
    collected.map(file => file.relativePath)])).digest('hex').slice(0, 24)
  if ((pageHash && version !== pageHash) || offset > collected.length) throw new Error('Изменилась выдача поиска. Начните поиск заново.')
  const sliced: FoundFileEntry[] = []
  let length = 0
  for (const file of collected.slice(offset, offset + limit)) {
    if (sliced.length && length + file.relativePath.length > 24000) break
    sliced.push(file)
    length += file.relativePath.length + 1
  }
  const end = offset + sliced.length
  const nextCursor = end < collected.length ? [walkCursor, end, version].join(':') : walkResult.nextCursor
  return {
    files: sliced,
    totalMatched: collected.length,
    ...(skippedMatches && { skippedMatches }),
    visited: walkResult.visited, incompleteWalk: walkResult.truncated,
    truncated: !!nextCursor, nextCursor
  }
}

function clampGrepLine(line: string): string {
  const clean = line.replace(/\r$/, '')
  if (clean.length <= MAX_GREP_LINE_CHARS) return clean
  return `${clean.slice(0, MAX_GREP_LINE_CHARS - 1)}…`
}

export async function grepWorkspaceFiles(
  targetPath: string,
  workspaceRoot: string,
  pattern: string,
  options: {
    glob?: string
    caseSensitive?: boolean
    literal?: boolean
    contextLines?: number
    outputMode?: 'content' | 'files' | 'count'
    maxResults?: number
    offset?: number
    cursor?: string
  } = {},
  signal?: AbortSignal
): Promise<GrepResult> {
  const caseSensitive = options.caseSensitive === true
  const literal = options.literal === true
  const contextLines = Math.min(5, Math.max(0, options.contextLines ?? 0))
  const outputMode = options.outputMode ?? 'content'
  const maxResults = Math.min(200, Math.max(1, options.maxResults ?? 80))
  const offset = Math.max(0, Math.floor(options.offset ?? 0))

  const flags = caseSensitive ? '' : 'i'
  const regexSource = literal ? pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : pattern
  let matcher: RegExp
  try {
    matcher = new RegExp(regexSource, flags)
  } catch (err) {
    throw new Error(
      `Ошибка regex в pattern: ${err instanceof Error ? err.message : String(err)}. Если ищете буквальный текст со скобками или спецсимволами, передайте literal: true.`
    )
  }

  const actualWorkspace = await fs.realpath(workspaceRoot)
  const actualTarget = await fs.realpath(targetPath)
  const targetStat = await fs.stat(actualTarget)
  const insideWorkspace = (() => {
    const rel = path.relative(actualWorkspace, actualTarget)
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  })()

  const globMatcher = options.glob
    ? picomatch(options.glob, { dot: true, basename: !options.glob.includes('/') })
    : null

  const candidateFiles: Array<{ absPath: string; relPath: string }> = []
  let truncated = false
  let nextCursor: string | undefined
  let visited = 1

  if (targetStat.isFile()) {
    if (options.cursor) throw new Error('Для поиска в одном файле используйте offset без cursor.')
    const rel = insideWorkspace
      ? path.relative(actualWorkspace, actualTarget).replace(/\\/g, '/')
      : path.basename(actualTarget)
    candidateFiles.push({ absPath: actualTarget, relPath: rel })
  } else if (targetStat.isDirectory()) {
    const walkRes = await walkProject(actualTarget, workspaceRoot, undefined, signal, async (absolute, relFromRoot) => {
      if (globMatcher && !globMatcher(relFromRoot)) return false
      const relDisplay = insideWorkspace
        ? path.relative(actualWorkspace, absolute).replace(/\\/g, '/')
        : relFromRoot
      candidateFiles.push({ absPath: absolute, relPath: relDisplay })
      return false
    }, { query: JSON.stringify([pattern, options.glob, caseSensitive, literal, outputMode, contextLines]), cursor: options.cursor })
    nextCursor = walkRes.nextCursor
    visited = walkRes.visited
  } else {
    throw new Error('Указанный путь не является файлом или директорией.')
  }

  const files: GrepFileMatches[] = []
  let totalMatches = 0
  let returnedUnits = 0
  let seenUnits = 0
  let scannedFiles = 0

  for (const file of candidateFiles) {
    if (signal?.aborted) break
    const stat = await fs.stat(file.absPath).catch(() => null)
    if (!stat || !stat.isFile() || stat.size > MAX_GREP_FILE_BYTES) continue
    if (await isBinaryFile(file.absPath)) continue

    let text: string
    try {
      const bytes = await fs.readFile(file.absPath)
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      continue
    }

    scannedFiles++
    const lines = text.split('\n')
    const fileMatches: GrepMatchItem[] = []
    let totalInFile = 0

    for (let i = 0; i < lines.length; i++) {
      const cleanLine = lines[i].replace(/\r$/, '')
      matcher.lastIndex = 0
      if (!matcher.test(cleanLine)) continue

      totalInFile++
      totalMatches++
      if (outputMode === 'content') {
        seenUnits++
        if (seenUnits > offset && returnedUnits < maxResults) {
          const before: string[] = []
          for (let b = Math.max(0, i - contextLines); b < i; b++) {
            before.push(clampGrepLine(lines[b]))
          }
          const after: string[] = []
          for (let a = i + 1; a <= Math.min(lines.length - 1, i + contextLines); a++) {
            after.push(clampGrepLine(lines[a]))
          }
          fileMatches.push({
            line: i + 1,
            text: clampGrepLine(cleanLine),
            before,
            after
          })
          returnedUnits++
        }
      }
    }

    if (totalInFile > 0) {
      if (outputMode !== 'content') {
        seenUnits++
        if (seenUnits > offset && returnedUnits < maxResults) {
          files.push({
            relativePath: file.relPath,
            matches: fileMatches,
            totalInFile
          })
          returnedUnits++
        }
      } else if (fileMatches.length > 0) {
        files.push({
          relativePath: file.relPath,
          matches: fileMatches,
          totalInFile
        })
      }
      if (seenUnits > offset + returnedUnits) {
        truncated = true
        break
      }
    }
  }

  signal?.throwIfAborted()
  const nextOffset = truncated && returnedUnits ? offset + returnedUnits : undefined
  return { files, totalMatches, scannedFiles, candidateFiles: candidateFiles.length, visited,
    truncated: truncated || !!nextCursor, incompleteWalk: !!nextCursor,
    ...(nextOffset !== undefined ? { nextOffset } : { nextCursor }) }
}
