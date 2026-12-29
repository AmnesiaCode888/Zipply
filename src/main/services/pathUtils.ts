import * as path from 'path'
import * as fs from 'fs/promises'
import { createHash, randomUUID } from 'crypto'
import ignore, { Ignore } from 'ignore'
import picomatch from 'picomatch'

export async function canonicalPath(target: string): Promise<string> {
  let current = path.resolve(target)
  const suffix: string[] = []
  while (true) {
    try {
      return path.resolve(await fs.realpath(current), ...suffix.reverse())
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const parent = path.dirname(current)
      if (parent === current) throw error
      suffix.push(path.basename(current))
      current = parent
    }
  }
}

export function isSameNormalizedPath(a: string, b: string): boolean {
  return fileHashKey(a) === fileHashKey(b)
}

export async function isBinaryFile(filePath: string): Promise<boolean> {
  try {
    const handle = await fs.open(filePath, 'r')
    const buffer = Buffer.alloc(1024)
    const { bytesRead } = await handle.read(buffer, 0, 1024, 0)
    await handle.close()

    for (let i = 0; i < bytesRead; i++) {
      if (buffer[i] === 0) return true
    }
    return false
  } catch {
    return false
  }
}

function fileHashKey(absPath: string): string {
  const resolved = path.resolve(absPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function sha256Buffer(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

export async function writeFileAtomic(absPath: string, data: string | Buffer, mode?: number): Promise<string> {
  let targetPath = absPath
  let fileMode = mode
  try {
    targetPath = await fs.realpath(absPath)
    if (fileMode === undefined) fileMode = (await fs.stat(targetPath)).mode
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    await fs.mkdir(path.dirname(absPath), { recursive: true })
  }
  const temporaryPath = path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.${randomUUID()}.tmp`)
  try {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
    await fs.writeFile(temporaryPath, buf, { flag: 'wx', ...(fileMode !== undefined ? { mode: fileMode } : {}) })
    await fs.rename(temporaryPath, targetPath)
    return sha256Buffer(buf)
  } finally {
    await fs.rm(temporaryPath, { force: true }).catch(() => {})
  }
}

const ignoredDirNames = new Set(['.git', 'node_modules', 'dist', 'build', 'out', 'coverage'])
export const MAX_WALK_VISITED = 5000

// Each page is a deterministic window of the same filtered path list. A cursor
// is never used as a path. Revalidate the prefix before skipping any entries.
export interface WalkWindow {
  query: string
  cursor?: string
}

/** Walk without following symlinks; nested .gitignore rules are scoped to their directory. */
export async function walkProject(
  root: string,
  workspace: string,
  glob: string | undefined,
  signal: AbortSignal | undefined,
  visit: (absolute: string, relative: string) => Promise<boolean>,
  window?: WalkWindow
): Promise<{ truncated: boolean; cancelled: boolean; visited: number; nextCursor?: string }> {
  const parsed = window?.cursor?.match(/^([1-9]\d{0,9})\.([0-9a-f]{24})$/)
  const skip = parsed ? Number(parsed[1]) : 0
  const stale = () => new Error('Курсор поиска устарел или изменились параметры. Начните поиск заново.')
  if (window?.cursor && (!parsed || skip % MAX_WALK_VISITED)) throw stale()
  const prefix = window && createHash('sha256').update(JSON.stringify([root, workspace, glob, window.query]))
  const version = () => prefix?.copy().digest('hex').slice(0, 24)
  const match = glob ? picomatch(glob, { dot: true, basename: !glob.includes('/') }) : () => true
  let visited = 0
  let stopped = false

  const walk = async (dir: string, relative: string, rules: Array<{ base: string; matcher: Ignore }>): Promise<void> => {
    if (stopped || signal?.aborted) return
    try {
      const contents = await fs.readFile(path.join(dir, '.gitignore'), 'utf8')
      rules = [...rules, { base: dir, matcher: ignore().add(contents) }]
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const entries = await fs.readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (signal?.aborted || stopped) break
      if (ignoredDirNames.has(entry.name) || entry.isSymbolicLink()) continue
      const item = relative ? `${relative}/${entry.name}` : entry.name
      const isDirectory = entry.isDirectory()
      if (!isDirectory && !entry.isFile()) continue
      const full = path.join(dir, entry.name)
      let ignored = false
      for (const { base, matcher } of rules) {
        const sub = path.relative(base, full).replace(/\\/g, '/')
        const result = matcher.test(isDirectory ? `${sub}/` : sub)
        if (result.ignored) ignored = true
        else if (result.unignored) ignored = false
      }
      if (ignored) continue
      if (isDirectory) {
        await walk(full, item, rules)
        continue
      }
      if (visited >= skip + MAX_WALK_VISITED) {
        stopped = true
        break
      }
      visited++
      prefix?.update(item).update('\0')
      if (visited <= skip) {
        if (visited === skip && parsed?.[2] !== version()) throw stale()
        continue
      }
      if (match(item) && await visit(full, item)) stopped = true
    }
  }

  const actualRoot = await fs.realpath(root)
  const actualWorkspace = await fs.realpath(workspace)
  const relativeRoot = path.relative(actualWorkspace, actualRoot)
  const inside = relativeRoot !== '..' && !relativeRoot.startsWith(`..${path.sep}`) && !path.isAbsolute(relativeRoot)
  const inherited: Array<{ base: string; matcher: Ignore }> = []
  if (inside && relativeRoot) {
    let current = actualWorkspace
    for (const part of relativeRoot.split(path.sep)) {
      try {
        inherited.push({ base: current, matcher: ignore().add(await fs.readFile(path.join(current, '.gitignore'), 'utf8')) })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      current = path.join(current, part)
    }
  }

  await walk(actualRoot, '', inherited)
  if (visited < skip && !signal?.aborted) throw stale()
  return { truncated: stopped, cancelled: Boolean(signal?.aborted), visited: Math.max(0, visited - skip),
    ...(prefix && stopped && visited === skip + MAX_WALK_VISITED ? { nextCursor: visited + '.' + version() } : {}) }
}
