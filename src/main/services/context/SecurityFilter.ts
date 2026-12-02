import * as fs from 'fs/promises'
import * as path from 'path'
import ignore, { Ignore } from 'ignore'
import { isBinaryFile, walkProject } from '../pathUtils'

export const MAX_INDEXABLE_FILE_BYTES = 512 * 1024

const DENIED_DIR_NAMES = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  '.turbo',
  '.cache'
])

const DENIED_FILE_PATTERNS: RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.jks$/i,
  /credentials/i,
  /\.secret$/i,
  /^id_rsa(?:\..*)?$/i,
  /^id_ed25519(?:\..*)?$/i,
  /\.sqlite3?$/i,
  /\.db$/i,
  /\.min\.(?:js|css)$/i,
  /\.map$/i,
  /^(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock)$/i
]

const BINARY_OR_MEDIA_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff', '.svg',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.wav', '.ogg', '.flac', '.mp4', '.webm', '.mov', '.avi',
  '.zip', '.tar', '.gz', '.7z', '.rar', '.bz2', '.xz',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm', '.onnx', '.node'
])

export interface IndexableFileEntry {
  absPath: string
  relPath: string
  mtimeMs: number
  sizeBytes: number
}

/**
 * Checks whether a workspace-relative path is blocked by security/noise rules.
 */
export function isDeniedRelativePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\/+/, '')
  if (!normalized || normalized.startsWith('..')) return true

  const parts = normalized.split('/')
  for (let i = 0; i < parts.length - 1; i++) {
    if (DENIED_DIR_NAMES.has(parts[i])) return true
  }

  const baseName = parts[parts.length - 1]
  if (!baseName) return true
  if (DENIED_FILE_PATTERNS.some(pattern => pattern.test(baseName))) return true

  const ext = path.extname(baseName).toLowerCase()
  if (BINARY_OR_MEDIA_EXTENSIONS.has(ext)) return true

  return false
}

async function isIgnoredByGitignore(workspaceRoot: string, absPath: string, isDir: boolean): Promise<boolean> {
  let actualWorkspace: string
  let actualTarget: string
  try {
    actualWorkspace = await fs.realpath(workspaceRoot)
    actualTarget = await fs.realpath(absPath)
  } catch {
    return true
  }

  const rel = path.relative(actualWorkspace, actualTarget)
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return true

  const parts = rel ? rel.split(path.sep) : []
  let current = actualWorkspace
  const rules: Array<{ base: string; matcher: Ignore }> = []
  for (let i = 0; i < parts.length; i++) {
    try {
      const content = await fs.readFile(path.join(current, '.gitignore'), 'utf8')
      rules.push({ base: current, matcher: ignore().add(content) })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return true
    }
    current = path.join(current, parts[i])
  }

  let ignored = false
  for (const { base, matcher } of rules) {
    const sub = path.relative(base, actualTarget).replace(/\\/g, '/')
    if (!sub || sub.startsWith('..')) continue
    const res = matcher.test(isDir ? `${sub}/` : sub)
    if (res.ignored) ignored = true
    else if (res.unignored) ignored = false
  }
  return ignored
}

/**
 * Validates a single workspace-relative path for indexing (security, size, binary, .gitignore).
 */
export async function isPathIndexable(
  workspaceRoot: string,
  relPath: string
): Promise<IndexableFileEntry | null> {
  const normalizedRel = relPath.replace(/\\/g, '/').replace(/^\.\/+/, '')
  if (isDeniedRelativePath(normalizedRel)) return null

  const absPath = path.resolve(workspaceRoot, normalizedRel)
  try {
    const stat = await fs.lstat(absPath)
    if (!stat.isFile() || stat.isSymbolicLink()) return null
    if (stat.size === 0 || stat.size > MAX_INDEXABLE_FILE_BYTES) return null
    if (await isIgnoredByGitignore(workspaceRoot, absPath, false)) return null
    if (await isBinaryFile(absPath)) return null
    return {
      absPath,
      relPath: normalizedRel,
      mtimeMs: stat.mtimeMs,
      sizeBytes: stat.size
    }
  } catch {
    return null
  }
}

/**
 * Collects all indexable source files in a workspace while enforcing security and .gitignore rules.
 */
export async function collectIndexableFiles(
  workspaceRoot: string,
  signal?: AbortSignal
): Promise<IndexableFileEntry[]> {
  const entries: IndexableFileEntry[] = []

  await walkProject(workspaceRoot, workspaceRoot, undefined, signal, async (absPath, relPath) => {
    const normalizedRel = relPath.replace(/\\/g, '/')
    if (isDeniedRelativePath(normalizedRel)) return false
    try {
      const stat = await fs.stat(absPath)
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_INDEXABLE_FILE_BYTES) return false
      if (await isBinaryFile(absPath)) return false
      entries.push({
        absPath,
        relPath: normalizedRel,
        mtimeMs: stat.mtimeMs,
        sizeBytes: stat.size
      })
    } catch {
      // Skip unreadable files
    }
    return false
  })

  return entries
}
