import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import * as path from 'node:path'
import { isWithinDirectory, sanitizeUntrustedText } from '../core/ToolClassification'
import {
  MAX_SKILL_BYTES,
  MAX_SUPPORT_FILE_BYTES,
  SKILL_FILENAME,
  parseSkillFrontmatter,
  parseSkillToolRefs,
  validateRelativeSkillPath
} from './skillValidation'

export type SkillScope = 'user' | 'project' | 'package'

export interface SkillRoot {
  path: string
  scope: SkillScope
  source: string
  /** Optional containment boundary for project-scoped roots. */
  boundaryPath?: string
}

export interface SkillDescriptor {
  id: string
  name: string
  description: string
  scope: SkillScope
  source: string
  bodyPath: string
  revision: string
  disableModelInvocation: boolean
  userInvocable: boolean
  metadata: Record<string, unknown>
  /** Zipply-specific optional links to tools that the skill teaches the model to use. */
  toolRefs: string[]
  triggers?: string[]
  globs?: string[]
  tags?: string[]
  alwaysApply?: boolean
}

function parseOptionalStringArray(value: unknown, maxItemLength = 160, maxItems = 20): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const clean = sanitizeUntrustedText(item, maxItemLength).trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    result.push(clean)
    if (result.length >= maxItems) break
  }
  return result.length > 0 ? result : undefined
}

function revisionOf(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function skillId(root: SkillRoot, bodyPath: string): string {
  return `skill:${createHash('sha256').update(JSON.stringify([root.scope, root.source, bodyPath])).digest('hex')}`
}

function repositoryError(code: 'INVALID_SKILL_PATH' | 'INVALID_SKILL_METADATA' | 'STALE_SKILL_REVISION', message: string) {
  return Object.assign(new Error(message), { code })
}

async function readSkillFile(rootPath: string, folder: string) {
  const directory = path.join(rootPath, folder)
  const file = path.join(directory, SKILL_FILENAME)
  const invalidPath = () => repositoryError('INVALID_SKILL_PATH', 'Skill path must resolve to a regular SKILL.md inside its root.')

  if (!(await lstat(directory)).isDirectory()) throw invalidPath()
  const before = await lstat(file)
  if (!before.isFile()) throw invalidPath()
  const bodyPath = await realpath(file)
  if (path.basename(bodyPath) !== SKILL_FILENAME || path.relative(file, bodyPath) !== '') throw invalidPath()

  const handle = await open(bodyPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.size > MAX_SKILL_BYTES || opened.dev !== before.dev || opened.ino !== before.ino ||
        await realpath(file) !== bodyPath) {
      throw invalidPath()
    }
    return { bodyPath, bytes: await handle.readFile() }
  } finally {
    await handle.close()
  }
}

async function readSupportFile(skillDirectory: string, relativePath: string): Promise<Buffer> {
  const segments = validateRelativeSkillPath(relativePath, { forbidRootSkillMd: true })
  const canonicalSkillDirectory = await realpath(skillDirectory)
  let parentPath = canonicalSkillDirectory
  for (const segment of segments.slice(0, -1)) {
    parentPath = path.join(parentPath, segment)
    const info = await lstat(parentPath)
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw repositoryError('INVALID_SKILL_PATH', 'Supporting file path must not pass through a link or non-directory.')
    }
    const canonicalParent = await realpath(parentPath)
    if (!isWithinDirectory(canonicalSkillDirectory, canonicalParent)) {
      throw repositoryError('INVALID_SKILL_PATH', 'Supporting file resolves outside the skill directory.')
    }
    parentPath = canonicalParent
  }

  const filePath = path.join(parentPath, segments[segments.length - 1])
  if (!isWithinDirectory(canonicalSkillDirectory, filePath)) {
    throw repositoryError('INVALID_SKILL_PATH', 'Supporting file resolves outside the skill directory.')
  }
  const before = await lstat(filePath)
  if (!before.isFile() || before.isSymbolicLink() || before.size > MAX_SUPPORT_FILE_BYTES) {
    throw repositoryError('INVALID_SKILL_PATH', 'Supporting file must be a regular file within the size limit.')
  }
  const canonicalFile = await realpath(filePath)
  if (!isWithinDirectory(canonicalSkillDirectory, canonicalFile)) {
    throw repositoryError('INVALID_SKILL_PATH', 'Supporting file resolves outside the skill directory.')
  }
  const handle = await open(canonicalFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.size > MAX_SUPPORT_FILE_BYTES || opened.dev !== before.dev || opened.ino !== before.ino ||
        await realpath(filePath) !== canonicalFile) {
      throw repositoryError('INVALID_SKILL_PATH', 'Supporting file changed while it was being opened.')
    }
    const chunks: Buffer[] = []
    let total = 0
    let position = 0
    const buffer = Buffer.allocUnsafe(64 * 1024)
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
      if (bytesRead === 0) break
      total += bytesRead
      if (total > MAX_SUPPORT_FILE_BYTES) {
        throw repositoryError('INVALID_SKILL_PATH', 'Supporting file exceeds the size limit.')
      }
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)))
      position += bytesRead
    }
    const after = await handle.stat()
    if (after.size !== total || after.mtimeMs !== opened.mtimeMs || await realpath(filePath) !== canonicalFile) {
      throw repositoryError('INVALID_SKILL_PATH', 'Supporting file changed while it was being read.')
    }
    return Buffer.concat(chunks, total)
  } finally {
    await handle.close()
  }
}

export class SkillRepository {
  private readonly roots: readonly SkillRoot[]

  constructor(roots: readonly SkillRoot[]) {
    this.roots = roots.map(root => ({ ...root, path: path.resolve(root.path), ...(root.boundaryPath ? { boundaryPath: path.resolve(root.boundaryPath) } : {}) }))
  }

  async discover(): Promise<SkillDescriptor[]> {
    const skills = new Map<string, SkillDescriptor>()
    for (const root of this.roots) {
      try {
        const rootPath = await realpath(root.path)
        if (root.boundaryPath) {
          const boundaryPath = await realpath(root.boundaryPath)
          if (!isWithinDirectory(boundaryPath, rootPath)) continue
        }
        const folders = await readdir(rootPath, { withFileTypes: true })
        for (const folder of folders.sort((a, b) => a.name.localeCompare(b.name))) {
          if (!folder.isDirectory()) continue
          try {
            const { bodyPath, bytes } = await readSkillFile(rootPath, folder.name)
            const { name, description, disableModelInvocation, userInvocable, metadata } = parseSkillFrontmatter(bytes)
            const id = skillId(root, bodyPath)
            const triggers = parseOptionalStringArray(metadata.triggers)
            const globs = parseOptionalStringArray(metadata.globs)
            const tags = parseOptionalStringArray(metadata.tags, 80)
            const rawAlwaysApply = metadata.alwaysApply ?? metadata['always-apply']
            const alwaysApply = typeof rawAlwaysApply === 'boolean' ? rawAlwaysApply : undefined
            skills.set(id, {
              id, name, description, disableModelInvocation, userInvocable, metadata, toolRefs: parseSkillToolRefs(metadata),
              ...(triggers ? { triggers } : {}),
              ...(globs ? { globs } : {}),
              ...(tags ? { tags } : {}),
              ...(alwaysApply !== undefined ? { alwaysApply } : {}),
              bodyPath,
              scope: root.scope, source: root.source, revision: revisionOf(bytes)
            })
          } catch {
            // A malformed or inaccessible skill does not block its siblings.
          }
        }
      } catch {
        // Optional skill roots may be missing or inaccessible.
      }
    }
    return [...skills.values()]
  }

  async loadBody(descriptor: SkillDescriptor, expectedRevision?: string): Promise<string> {
    for (const root of this.roots) {
      if (root.scope !== descriptor.scope || root.source !== descriptor.source) continue
      const rootPath = await realpath(root.path).catch(() => undefined)
      if (!rootPath || !path.isAbsolute(descriptor.bodyPath)) continue
      if (root.boundaryPath) {
        const boundaryPath = await realpath(root.boundaryPath).catch(() => undefined)
        if (!boundaryPath || !isWithinDirectory(boundaryPath, rootPath)) continue
      }

      const relative = path.relative(rootPath, descriptor.bodyPath)
      const [folder, filename, ...remaining] = relative.split(path.sep)
      if (!folder || folder === '..' || path.isAbsolute(relative) || remaining.length ||
          filename !== SKILL_FILENAME || path.join(rootPath, relative) !== descriptor.bodyPath ||
          skillId(root, descriptor.bodyPath) !== descriptor.id) continue

      const { bodyPath, bytes } = await readSkillFile(rootPath, folder)
      if (descriptor.bodyPath !== bodyPath) break
      if (expectedRevision !== undefined && revisionOf(bytes) !== expectedRevision) {
        throw repositoryError('STALE_SKILL_REVISION', 'The skill changed since its metadata was loaded.')
      }
      return parseSkillFrontmatter(bytes).body
    }
    throw repositoryError('INVALID_SKILL_PATH', 'Skill path is outside its configured root or does not match its identity.')
  }

  /** Lists relative paths of supporting files inside the skill directory (excluding SKILL.md and install metadata). */
  async listSupportFiles(descriptor: SkillDescriptor, maxFiles = 100): Promise<string[]> {
    const body = await this.loadBody(descriptor, descriptor.revision).then(() => true).catch(() => false)
    if (!body) return []
    const skillDir = await realpath(path.dirname(descriptor.bodyPath)).catch(() => undefined)
    if (!skillDir) return []

    const results: string[] = []
    const walk = async (currentDir: string, relPrefix: string): Promise<void> => {
      if (results.length >= maxFiles) return
      const entries = await readdir(currentDir, { withFileTypes: true }).catch(() => [])
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (results.length >= maxFiles) break
        if (entry.isSymbolicLink()) continue
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
        if (rel === SKILL_FILENAME || rel === '.zipply-install.json') continue
        const full = path.join(currentDir, entry.name)
        const canonical = await realpath(full).catch(() => undefined)
        if (!canonical || !isWithinDirectory(skillDir, canonical)) continue
        if (entry.isDirectory()) {
          await walk(canonical, rel)
        } else if (entry.isFile()) {
          results.push(rel)
        }
      }
    }
    await walk(skillDir, '')
    return results
  }

  /** Reads a package resource without following links or allowing paths to escape the skill directory. */
  async loadSupportFile(descriptor: SkillDescriptor, relativePath: string, expectedRevision = descriptor.revision): Promise<Buffer> {
    for (const root of this.roots) {
      if (root.scope !== descriptor.scope || root.source !== descriptor.source) continue
      const rootPath = await realpath(root.path).catch(() => undefined)
      if (!rootPath || !path.isAbsolute(descriptor.bodyPath)) continue
      if (root.boundaryPath) {
        const boundaryPath = await realpath(root.boundaryPath).catch(() => undefined)
        if (!boundaryPath || !isWithinDirectory(boundaryPath, rootPath)) continue
      }

      const relative = path.relative(rootPath, descriptor.bodyPath)
      const [folder, filename, ...remaining] = relative.split(path.sep)
      if (!folder || folder === '..' || path.isAbsolute(relative) || remaining.length ||
          filename !== SKILL_FILENAME || path.join(rootPath, relative) !== descriptor.bodyPath ||
          skillId(root, descriptor.bodyPath) !== descriptor.id) continue

      const { bodyPath, bytes } = await readSkillFile(rootPath, folder)
      if (descriptor.bodyPath !== bodyPath) break
      if (revisionOf(bytes) !== expectedRevision) {
        throw repositoryError('STALE_SKILL_REVISION', 'The skill changed since its metadata was loaded.')
      }
      return readSupportFile(path.dirname(bodyPath), relativePath)
    }
    throw repositoryError('INVALID_SKILL_PATH', 'Skill path is outside its configured root or does not match its identity.')
  }
}
