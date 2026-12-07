import * as fs from 'fs/promises'
import * as path from 'path'
import { Blackboard } from './Blackboard'
import type { ChatConfig } from '../services/ChatService'
import { inspectWorkspacePath } from '../../services/pathUtils'
import { MAX_ZIPPLY_PROJECT_PROMPT_BYTES, sliceUtf8ByBytes } from '../../../shared/userPrompt'

export const MAX_PROJECT_RULES_BYTES = 32 * 1024 // 32 KiB (OpenAI Codex standard)
export { MAX_ZIPPLY_PROJECT_PROMPT_BYTES }

const AGENTS_RULE_FILENAMES = ['AGENTS.override.md', 'AGENTS.md'] as const
const ZIPPLY_RULE_FILENAMES = ['zipply.md', 'ZIPPLY.md'] as const
const AGENTS_TRUNCATION_NOTICE = '\n[...усечено по лимиту 32 KiB; прочитайте файл полностью при необходимости...]'
const ZIPPLY_TRUNCATION_NOTICE = '\n[...усечено по лимиту 4 KiB; прочитайте файл полностью при необходимости...]'

export interface ProjectRulesSession {
  workspaceRoot: string
  workspaceCanonical: string
  loadedDirs: Set<string>
  loadedZipplyDirs: Set<string>
  usedBytes: number
  remainingBytes: number
  zipplyUsedBytes: number
  zipplyRemainingBytes: number
  initialPrompt: string
}

async function findGitRoot(startDir: string): Promise<string | null> {
  let current = path.resolve(startDir)
  while (true) {
    try {
      await fs.stat(path.join(current, '.git'))
      return current
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return null
      current = parent
    }
  }
}

function directoryChain(fromDir: string, toDir: string): string[] {
  const from = path.resolve(fromDir)
  const to = path.resolve(toDir)
  const rel = path.relative(from, to)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return [to]
  const dirs = [from]
  if (!rel || rel === '.') return dirs
  let current = from
  for (const part of rel.split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    dirs.push(current)
  }
  return dirs
}

async function readDirRuleFile(
  dir: string,
  workspaceRoot: string,
  blackboard: Blackboard,
  config: ChatConfig,
  isAncestorAboveWorkspace: boolean,
  filenames: readonly string[]
): Promise<{ fileName: string; displayPath: string; content: string } | null> {
  for (const fileName of filenames) {
    const candidate = path.join(dir, fileName)
    let inspected: { actualPath: string; external: boolean }
    try {
      inspected = await inspectWorkspacePath(blackboard, candidate)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') continue
      throw err
    }

    let stat
    try {
      stat = await fs.stat(inspected.actualPath)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') continue
      throw err
    }
    if (!stat.isFile()) continue

    if (inspected.external && config.accessMode !== 'unrestricted') {
      const confirm = config.confirmAction as ((action: {
        kind: 'file'
        command: string
        target: string
        cwd: string
        details: string
      }) => Promise<boolean>) | undefined
      const approved = confirm
        ? await confirm({
            kind: 'file',
            command: '',
            target: inspected.actualPath,
            cwd: workspaceRoot,
            details: `Чтение правил проекта ${fileName}`
          })
        : false
      if (!approved) {
        if (isAncestorAboveWorkspace) return null
        throw new Error(`Доступ к внешнему файлу ${fileName} отклонён.`)
      }
    }

    const content = await fs.readFile(inspected.actualPath, 'utf8')
    const rel = path.relative(workspaceRoot, candidate).replace(/\\/g, '/')
    const displayPath = rel && rel !== '' ? rel : fileName
    return { fileName, displayPath, content }
  }
  return null
}

function appendSectionWithinBudget(
  sections: string[],
  header: string,
  content: string,
  remainingBytes: number,
  truncationNotice: string
): { addedBytes: number; exhausted: boolean } {
  const trimmed = content.trim()
  if (!trimmed || remainingBytes <= 0) {
    return { addedBytes: 0, exhausted: remainingBytes <= 0 }
  }

  const fullSection = `${header}\n${trimmed}`
  const fullBytes = Buffer.byteLength(fullSection, 'utf8')
  if (fullBytes <= remainingBytes) {
    sections.push(fullSection)
    return { addedBytes: fullBytes, exhausted: false }
  }

  const overhead = Buffer.byteLength(`${header}\n${truncationNotice}`, 'utf8')
  if (remainingBytes <= overhead + 16) {
    return { addedBytes: 0, exhausted: true }
  }
  const clipped = sliceUtf8ByBytes(trimmed, remainingBytes - overhead).trimEnd()
  const truncatedSection = `${header}\n${clipped}${truncationNotice}`
  sections.push(truncatedSection)
  return { addedBytes: Buffer.byteLength(truncatedSection, 'utf8'), exhausted: true }
}

interface RuleFamilySpec {
  filenames: readonly string[]
  truncationNotice: string
  maxBytes: number
  loadedDirs: Set<string>
  getUsedBytes: () => number
  setUsedBytes: (bytes: number) => void
  getRemainingBytes: () => number
  setRemainingBytes: (bytes: number) => void
}

async function collectDirRulesForFamily(
  dir: string,
  canonicalDir: string,
  workspaceRoot: string,
  blackboard: Blackboard,
  config: ChatConfig,
  isAncestorAboveWorkspace: boolean,
  sections: string[],
  family: RuleFamilySpec,
  skipOnError: boolean
): Promise<void> {
  if (family.loadedDirs.has(canonicalDir)) return
  family.loadedDirs.add(canonicalDir)
  if (family.getRemainingBytes() <= 0) return

  const loaded = skipOnError
    ? await readDirRuleFile(dir, workspaceRoot, blackboard, config, isAncestorAboveWorkspace, family.filenames).catch(() => null)
    : await readDirRuleFile(dir, workspaceRoot, blackboard, config, isAncestorAboveWorkspace, family.filenames)
  if (!loaded) return

  const header = `### ${loaded.fileName} (${loaded.displayPath})`
  const { addedBytes } = appendSectionWithinBudget(
    sections,
    header,
    loaded.content,
    family.getRemainingBytes(),
    family.truncationNotice
  )
  const nextUsed = family.getUsedBytes() + addedBytes
  family.setUsedBytes(nextUsed)
  family.setRemainingBytes(Math.max(0, family.maxBytes - nextUsed))
}

function ensureWorkspaceBoard(
  blackboard: Blackboard,
  workspaceRoot: string,
  config: ChatConfig
): Blackboard {
  if ((blackboard.getArtifact('config') as ChatConfig | undefined)?.workspacePath) {
    return blackboard
  }
  const child = new Blackboard(blackboard)
  child.setArtifact('config', { ...config, workspacePath: workspaceRoot }, false)
  return child
}

export class ProjectRulesLoader {
  static hasRemainingBudget(session: ProjectRulesSession): boolean {
    return session.remainingBytes > 0 || session.zipplyRemainingBytes > 0
  }

  /**
   * Load hierarchical AGENTS.md / AGENTS.override.md (up to 32 KiB) and zipply.md (up to 4 KiB)
   * from git root (if any) down to workspacePath.
   */
  static async loadInitial(
    workspacePath: string | undefined,
    blackboard: Blackboard,
    config: ChatConfig = {}
  ): Promise<ProjectRulesSession> {
    const trimmedRoot = workspacePath?.trim()
    if (!trimmedRoot) {
      return {
        workspaceRoot: '',
        workspaceCanonical: '',
        loadedDirs: new Set(),
        loadedZipplyDirs: new Set(),
        usedBytes: 0,
        remainingBytes: MAX_PROJECT_RULES_BYTES,
        zipplyUsedBytes: 0,
        zipplyRemainingBytes: MAX_ZIPPLY_PROJECT_PROMPT_BYTES,
        initialPrompt: ''
      }
    }

    const resolvedRoot = path.resolve(trimmedRoot)
    const workspaceCanonical = await fs.realpath(resolvedRoot).catch(() => resolvedRoot)
    const inspectionBoard = ensureWorkspaceBoard(blackboard, resolvedRoot, config)
    const gitRoot = await findGitRoot(resolvedRoot)
    const chain = gitRoot ? directoryChain(gitRoot, resolvedRoot) : [resolvedRoot]

    const session: ProjectRulesSession = {
      workspaceRoot: resolvedRoot,
      workspaceCanonical,
      loadedDirs: new Set<string>(),
      loadedZipplyDirs: new Set<string>(),
      usedBytes: 0,
      remainingBytes: MAX_PROJECT_RULES_BYTES,
      zipplyUsedBytes: 0,
      zipplyRemainingBytes: MAX_ZIPPLY_PROJECT_PROMPT_BYTES,
      initialPrompt: ''
    }
    const sections: string[] = []
    const families = ProjectRulesLoader.createFamilies(session)

    for (const dir of chain) {
      const canonicalDir = await fs.realpath(dir).catch(() => path.resolve(dir))
      const relToWorkspace = path.relative(workspaceCanonical, canonicalDir)
      const isAncestorAboveWorkspace = relToWorkspace === '..' || relToWorkspace.startsWith(`..${path.sep}`)

      for (const family of families) {
        await collectDirRulesForFamily(
          dir,
          canonicalDir,
          resolvedRoot,
          inspectionBoard,
          config,
          isAncestorAboveWorkspace,
          sections,
          family,
          false
        )
      }
      if (!ProjectRulesLoader.hasRemainingBudget(session)) break
    }

    session.initialPrompt = sections.join('\n\n')
    return session
  }

  private static createFamilies(session: ProjectRulesSession): RuleFamilySpec[] {
    return [
      {
        filenames: AGENTS_RULE_FILENAMES,
        truncationNotice: AGENTS_TRUNCATION_NOTICE,
        maxBytes: MAX_PROJECT_RULES_BYTES,
        loadedDirs: session.loadedDirs,
        getUsedBytes: () => session.usedBytes,
        setUsedBytes: (bytes) => { session.usedBytes = bytes },
        getRemainingBytes: () => session.remainingBytes,
        setRemainingBytes: (bytes) => { session.remainingBytes = bytes }
      },
      {
        filenames: ZIPPLY_RULE_FILENAMES,
        truncationNotice: ZIPPLY_TRUNCATION_NOTICE,
        maxBytes: MAX_ZIPPLY_PROJECT_PROMPT_BYTES,
        loadedDirs: session.loadedZipplyDirs,
        getUsedBytes: () => session.zipplyUsedBytes,
        setUsedBytes: (bytes) => { session.zipplyUsedBytes = bytes },
        getRemainingBytes: () => session.zipplyRemainingBytes,
        setRemainingBytes: (bytes) => { session.zipplyRemainingBytes = bytes }
      }
    ]
  }

  /**
   * Lazily discover nested AGENTS.md / AGENTS.override.md and zipply.md along paths touched by
   * file tools inside workspaceRoot without mutating the system prompt prefix.
   */
  static async loadForPaths(
    session: ProjectRulesSession,
    blackboard: Blackboard,
    targetPaths: readonly (string | { path: string; isFile?: boolean })[],
    config: ChatConfig = {}
  ): Promise<string> {
    if (!session.workspaceRoot || !ProjectRulesLoader.hasRemainingBudget(session) || targetPaths.length === 0) {
      return ''
    }

    const sections: string[] = []
    const families = ProjectRulesLoader.createFamilies(session)
    const inspectionBoard = ensureWorkspaceBoard(blackboard, session.workspaceRoot, config)

    for (const entry of targetPaths) {
      const rawTarget = typeof entry === 'string' ? entry : entry?.path
      const knownFile = typeof entry === 'object' && entry !== null ? entry.isFile === true : false
      if (!rawTarget || typeof rawTarget !== 'string' || !ProjectRulesLoader.hasRemainingBudget(session)) continue
      let inspected: { actualPath: string; external: boolean }
      try {
        inspected = await inspectWorkspacePath(inspectionBoard, rawTarget)
      } catch {
        continue
      }
      if (inspected.external) continue

      let targetDir = inspected.actualPath
      const stat = await fs.stat(inspected.actualPath).catch(() => null)
      if (stat ? !stat.isDirectory() : (knownFile || path.extname(inspected.actualPath) !== '')) {
        targetDir = path.dirname(inspected.actualPath)
      }

      const dirs = directoryChain(session.workspaceCanonical, targetDir)
      for (const dir of dirs) {
        const canonicalDir = await fs.realpath(dir).catch(() => path.resolve(dir))
        for (const family of families) {
          await collectDirRulesForFamily(
            dir,
            canonicalDir,
            session.workspaceRoot,
            inspectionBoard,
            config,
            false,
            sections,
            family,
            true
          )
        }
        if (!ProjectRulesLoader.hasRemainingBudget(session)) break
      }
    }

    return sections.join('\n\n')
  }
}
