import { createHash } from 'crypto'
import * as fs from 'fs/promises'
import * as path from 'path'
import type { AgentRunCheck, AgentVerificationIssue, AgentVerificationStatus, CheckSpec } from '../../../shared/agentEvents'
import { walkProject } from '../../services/pathUtils'
import { checkText, isVerificationCommand, parseCheckSpec } from './CheckSpec'
export { isVerificationCommand } from './CheckSpec'

export const MISSING_FILE_HASH = '__MISSING__'
export const UNAVAILABLE_WORKSPACE_SNAPSHOT = 'ws:unavailable'
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024
const MAX_SNAPSHOT_FILES = 5000

type SnapshotFailure = 'file_limit' | 'byte_limit' | 'cancelled' | 'read_error' | 'unknown_cwd'
const unavailable = (reason: SnapshotFailure): string => `${UNAVAILABLE_WORKSPACE_SNAPSHOT}:${reason}`
export const isUnavailableWorkspaceSnapshot = (hash: string): boolean => hash === UNAVAILABLE_WORKSPACE_SNAPSHOT || hash.startsWith(`${UNAVAILABLE_WORKSPACE_SNAPSHOT}:`)


export interface CriterionRecord {
  id: string
  text: string
  revision: number
  checkSpec?: CheckSpec
}

export interface CheckScope {
  root: string
  paths: string[]
  packageRoot?: string
  unknownCwd?: boolean
}

/** A package execution is not evidence for the entire project. Until all
 * dependencies can be resolved we take the conservative workspace snapshot
 * plus explicitly modified files, including ignored ones. */
export async function createCheckScope(root: string, cwd: string, paths: string[], command: string): Promise<CheckScope> {
  const scope: CheckScope = { root, paths }
  if (!isVerificationCommand(command)) return scope
  const relative = path.relative(root, cwd)
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
      !parseCheckSpec(checkText(command, relative || '.'), '', 1)) return { ...scope, unknownCwd: true }
  return relative ? { ...scope, packageRoot: cwd } : scope
}

export async function computeCheckSnapshotHash(scope: CheckScope, signal?: AbortSignal): Promise<string> {
  if (scope.unknownCwd) return unavailable('unknown_cwd')
  if (scope.packageRoot) {
    const real = await fs.realpath(scope.packageRoot).catch(() => undefined)
    if (!real || normalizePathKey(real) !== normalizePathKey(scope.packageRoot)) return unavailable('unknown_cwd')
  }
  return computeWorkspaceSnapshotHash(scope.root, scope.paths, signal)
}

export interface VerificationAttempt {
  criterionId?: string
  criterionRevision?: number
  sourceCallId: string
  toolName: string
  command?: string
  commandCwd?: string
  targetPath?: string
  requestedPath?: string
  fileAssertion?: { path: string; predicate: string; expected?: string }
  browserAssertion?: { url: string; text?: string; selector?: string }
  workspaceScope?: CheckScope
  checkSpec?: CheckSpec
  scopeHash: string
  passed: boolean
  stale: boolean
  staleReason?: string
  result: string
  createdAt: number
}

export function normalizePathKey(targetPath: string): string {
  const resolved = path.resolve(targetPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export async function computeFileSnapshotHash(absPath: string): Promise<string> {
  const real = await fs.realpath(absPath).catch(() => path.resolve(absPath))
  try {
    const bytes = await fs.readFile(real)
    return createHash('sha256').update(bytes).digest('hex')
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return MISSING_FILE_HASH
    }
    throw err
  }
}

export async function computeWorkspaceSnapshotHash(
  workspaceRoot: string,
  trackedPaths: readonly string[] = [],
  signal?: AbortSignal
): Promise<string> {
  try {
    if (signal?.aborted) return unavailable('cancelled')
    const files = new Map<string, string>()
    const walked = await walkProject(workspaceRoot, workspaceRoot, undefined, signal, async (absolute, relative) => {
      files.set(relative, absolute)
      return false
    })
    if (walked.cancelled || signal?.aborted) return unavailable('cancelled')
    if (walked.truncated) return unavailable('file_limit')
    for (const target of trackedPaths) {
      const absolute = path.resolve(workspaceRoot, target)
      files.set(path.relative(workspaceRoot, absolute).replace(/\\/g, '/'), absolute)
    }
    if (files.size > MAX_SNAPSHOT_FILES) return unavailable('file_limit')
    const targets = [...files].sort(([left], [right]) => left.localeCompare(right))
    // Check the entire budget before reading any file contents.
    let estimated = 0
    for (let index = 0; index < targets.length; index += 16) {
      if (signal?.aborted) return unavailable('cancelled')
      const sizes = await Promise.all(targets.slice(index, index + 16).map(([, absolute]) => fs.stat(absolute).then(stat => stat.size).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
        throw error
      })))
      estimated += sizes.reduce((total, size) => total + size, 0)
      if (estimated > MAX_SNAPSHOT_BYTES) return unavailable('byte_limit')
    }
    const hash = createHash('sha256')
    let actualBytes = 0
    for (let index = 0; index < targets.length; index += 16) {
      if (signal?.aborted) return unavailable('cancelled')
      const batch = targets.slice(index, index + 16)
      const contents = await Promise.all(batch.map(async ([, absolute]) => {
        try {
          const bytes = await fs.readFile(absolute, { signal })
          return { size: bytes.length, hash: createHash('sha256').update(bytes).digest('hex') }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { size: 0, hash: MISSING_FILE_HASH }
          throw error
        }
      }))
      actualBytes += contents.reduce((total, item) => total + item.size, 0)
      if (actualBytes > MAX_SNAPSHOT_BYTES) return unavailable('byte_limit')
      batch.forEach(([relative], offset) => hash.update(JSON.stringify([relative, contents[offset].hash])))
    }
    return `ws:${hash.digest('hex')}`
  } catch {
    return unavailable(signal?.aborted ? 'cancelled' : 'read_error')
  }
}

function unwrap(value: string): string {
  const trimmed = value.trim()
  return /^(`|").*\1$/s.test(trimmed) ? trimmed.slice(1, -1) : trimmed
}

export function fileAssertionCoversCriterion(assertion: NonNullable<VerificationAttempt['fileAssertion']>, criterion: CriterionRecord): boolean {
  const match = /^(`[^`]+`|"[^"]+"|\S+)\s+(exists|has|contains|equals|not_contains|does not contain)\b(?:\s+([\s\S]+))?$/i.exec(criterion.text)
  if (!match) return false
  const normalize = (value: string): string => normalizePathKey(unwrap(value).replace(/\\/g, '/'))
  const predicate = match[2].toLowerCase().replace('does not contain', 'not_contains').replace(/^has$/, 'contains')
  const matchingPredicate = predicate === assertion.predicate || (predicate === 'contains' && assertion.predicate === 'equals')
  if (normalize(match[1]) !== normalize(assertion.path) || !matchingPredicate) return false
  if (predicate === 'exists') return !match[3]
  return match[3] !== undefined && unwrap(match[3]).replace(/\r\n/g, '\n') === assertion.expected?.replace(/\r\n/g, '\n')
}

export function syncCriterionRecords(prev: readonly CriterionRecord[], nextTexts: readonly string[]): CriterionRecord[] {
  const cleaned = nextTexts
    .filter((text): text is string => typeof text === 'string' && text.trim().length > 0)
    .map((text) => text.trim())
  if (cleaned.length === 0) return []

  const exactByText = new Map<string, CriterionRecord[]>()
  for (const record of prev) {
    const bucket = exactByText.get(record.text) || []
    bucket.push(record)
    exactByText.set(record.text, bucket)
  }

  let maxNum = 0
  for (const record of prev) {
    const match = /^c_(\d+)$/.exec(record.id)
    if (match) maxNum = Math.max(maxNum, Number(match[1]))
  }

  const reusedIds = new Set<string>()
  const result: Array<CriterionRecord | null> = cleaned.map((text) => {
    const bucket = exactByText.get(text)
    if (bucket && bucket.length > 0) {
      const matched = bucket.shift()!
      reusedIds.add(matched.id)
      return { ...matched }
    }
    return null
  })

  for (let i = 0; i < cleaned.length; i++) {
    if (result[i]) continue
    const candidateAtSlot = prev[i]
    if (candidateAtSlot && !reusedIds.has(candidateAtSlot.id)) {
      reusedIds.add(candidateAtSlot.id)
      result[i] = {
        id: candidateAtSlot.id,
        text: cleaned[i],
        revision: candidateAtSlot.revision + 1
      }
      continue
    }
    maxNum += 1
    const newId = `c_${maxNum}`
    reusedIds.add(newId)
    result[i] = {
      id: newId,
      text: cleaned[i],
      revision: 1
    }
  }

  return (result as CriterionRecord[]).map(record => {
    const checkSpec = parseCheckSpec(record.text, record.id, record.revision)
    return checkSpec ? { ...record, checkSpec } : record
  })
}

function commandCoversCriterion(attempt: VerificationAttempt, criterion: CriterionRecord): boolean {
  const expected = criterion.checkSpec ?? parseCheckSpec(criterion.text, criterion.id, criterion.revision)
  return Boolean(expected && attempt.checkSpec && attempt.workspaceScope && attempt.commandCwd &&
    JSON.stringify(expected.argv) === JSON.stringify(attempt.checkSpec.argv) &&
    normalizePathKey(attempt.commandCwd) === normalizePathKey(path.resolve(attempt.workspaceScope.root, expected.cwd)))
}

function browserCoversCriterion(assertion: NonNullable<VerificationAttempt['browserAssertion']>, criterion: CriterionRecord): boolean {
  const text = /^([\s\S]+?)\s+(?:displays|shows|contains|отображает)\s+([\s\S]+)$/i.exec(criterion.text)
  const selector = /^([\s\S]+?)\s+has visible selector\s+([\s\S]+)$/i.exec(criterion.text)
  const match = text ?? selector
  if (!match || unwrap(match[2]) !== (text ? assertion.text : assertion.selector)) return false
  const url = match[1].match(/(?:https?|file):\/\/[^\s`"']+/i)?.[0]
  if (!url) return Boolean(text)
  try {
    return new URL(url).href === new URL(assertion.url).href
  } catch {
    return false
  }
}

export class VerificationTracker {
  private criteria: CriterionRecord[] = []
  private attempts: VerificationAttempt[] = []

  constructor(initialCriteria: readonly CriterionRecord[] = []) {
    this.criteria = initialCriteria.map((c) => ({ ...c }))
  }

  syncCriteria(records: readonly CriterionRecord[]): void {
    this.criteria = records.map((c) => ({ ...c }))
    const byId = new Map(this.criteria.map((c) => [c.id, c]))
    for (const attempt of this.attempts) {
      if (attempt.stale || !attempt.criterionId) continue
      const current = byId.get(attempt.criterionId)
      if (!current || current.revision !== attempt.criterionRevision) {
        attempt.stale = true
        attempt.staleReason = current ? 'criterion_updated' : 'criterion_removed'
      }
    }
  }

  getCriteria(): CriterionRecord[] {
    return this.criteria.map((c) => ({ ...c }))
  }

  getCriterion(id?: string): CriterionRecord | undefined {
    if (!id) return undefined
    return this.criteria.find((c) => c.id === id)
  }

  recordAttempt(input: Omit<VerificationAttempt, 'stale' | 'createdAt'>): void {
    const cwd = input.commandCwd && input.workspaceScope ? path.relative(input.workspaceScope.root, input.commandCwd) || '.' : undefined
    const parsed = input.command && cwd ? parseCheckSpec(checkText(input.command, cwd), input.sourceCallId, 1) : undefined
    const matched = this.getCriterion(input.criterionId) ?? (parsed && this.criteria.find(c =>
      commandCoversCriterion({ ...input, checkSpec: parsed, stale: false, createdAt: 0 }, c)))
    const checkSpec = parsed && matched ? { ...parsed, id: matched.id, revision: matched.revision } : parsed
    const unavailableSnapshot = isUnavailableWorkspaceSnapshot(input.scopeHash)
    const staleReason = unavailableSnapshot
      ? 'workspace_snapshot_' + (input.scopeHash.slice(UNAVAILABLE_WORKSPACE_SNAPSHOT.length + 1) || 'unavailable')
      : input.command && input.workspaceScope && !checkSpec ? 'unsupported_command' : undefined
    this.attempts.push({
      ...input,
      ...(checkSpec ? { checkSpec } : {}),
      ...(matched ? { criterionId: matched.id, criterionRevision: input.criterionRevision ?? matched.revision } : {}),
      stale: !!staleReason,
      ...(staleReason ? { staleReason } : {}),
      createdAt: Date.now()
    })
  }

  invalidatePaths(absPaths: readonly string[], reason = 'file_modified'): void {
    const keys = new Set(absPaths.map(normalizePathKey))
    for (const attempt of this.attempts) {
      if (attempt.stale) continue
      if (attempt.targetPath) {
        if (keys.has(normalizePathKey(attempt.targetPath))) {
          attempt.stale = true
          attempt.staleReason = reason
        }
      } else {
        // Workspace-wide shell checks become stale once any workspace file is modified.
        attempt.stale = true
        attempt.staleReason = reason
      }
    }
  }

  invalidateAll(reason = 'workspace_mutated'): void {
    for (const attempt of this.attempts) {
      if (attempt.stale) continue
      attempt.stale = true
      attempt.staleReason = reason
    }
  }

  async recheckLiveFiles(signal?: AbortSignal): Promise<void> {
    const checkedScopes = new Map<string, Promise<string>>()
    for (const attempt of this.attempts) {
      if (attempt.stale || (!attempt.targetPath && !attempt.workspaceScope)) continue
      try {
        let liveHash: string
        if (attempt.targetPath) {
          const requested = attempt.requestedPath ?? attempt.targetPath
          const actual = await fs.realpath(requested).catch(() => path.resolve(requested))
          if (normalizePathKey(actual) !== normalizePathKey(attempt.targetPath)) {
            attempt.stale = true
            attempt.staleReason = 'file_target_changed'
            continue
          }
          liveHash = await computeFileSnapshotHash(actual)
        } else {
          const scope = attempt.workspaceScope!
          const key = JSON.stringify(scope)
          let snapshot = checkedScopes.get(key)
          if (!snapshot) {
            snapshot = computeCheckSnapshotHash(scope, signal)
            checkedScopes.set(key, snapshot)
          }
          liveHash = await snapshot
        }
        if (liveHash !== attempt.scopeHash) {
          attempt.stale = true
          attempt.staleReason = isUnavailableWorkspaceSnapshot(liveHash)
            ? `workspace_snapshot_${liveHash.slice(UNAVAILABLE_WORKSPACE_SNAPSHOT.length + 1) || 'unavailable'}`
            : attempt.targetPath ? 'file_changed_after_verify' : 'workspace_changed_after_verify'
        }
      } catch {
        attempt.stale = true
        attempt.staleReason = 'file_unreadable'
      }
    }
  }

  private latestForCriterion(criterion: CriterionRecord): VerificationAttempt | undefined {
    for (let i = this.attempts.length - 1; i >= 0; i--) {
      const attempt = this.attempts[i]
      if (attempt.stale) continue
      if (attempt.criterionId && (attempt.criterionId !== criterion.id || attempt.criterionRevision !== criterion.revision)) continue
      if (attempt.fileAssertion && fileAssertionCoversCriterion(attempt.fileAssertion, criterion)) return attempt
      if (attempt.browserAssertion && attempt.criterionId === criterion.id && browserCoversCriterion(attempt.browserAssertion, criterion)) return attempt
      if (commandCoversCriterion(attempt, criterion)) {
        return attempt
      }
    }
    return undefined
  }

  unverifiedCriteria(): CriterionRecord[] {
    return this.criteria.filter((criterion) => {
      const latest = this.latestForCriterion(criterion)
      return !latest?.passed
    })
  }

  computeStatus(): AgentVerificationStatus {
    // Only a retry of the same command in the same directory can clear its failure.
    const seen = new Set<string>()
    for (let i = this.attempts.length - 1; i >= 0; i--) {
      const attempt = this.attempts[i]
      if ((attempt.stale && !attempt.staleReason?.startsWith('workspace_snapshot_')) || !attempt.command || !attempt.workspaceScope || !isVerificationCommand(attempt.command)) continue
      const cwd = normalizePathKey(attempt.commandCwd || attempt.workspaceScope.root)
      const key = cwd + '\0' + (attempt.checkSpec ? JSON.stringify(attempt.checkSpec.argv) : attempt.command.trim())
      if (seen.has(key)) continue
      if (!attempt.passed) return 'failed'
      seen.add(key)
    }
    if (this.criteria.length > 0) {
      const missing = this.unverifiedCriteria()
      if (missing.length === 0) return 'verified'
      if (this.criteria.some((c) => this.latestForCriterion(c)?.passed === false)) {
        return 'failed'
      }
      const latestActive = [...this.attempts].reverse().find((a) => !a.stale)
      if (latestActive && !latestActive.passed) {
        return 'failed'
      }
      return 'unverified'
    }

    const latestActive = [...this.attempts].reverse().find((a) => !a.stale && (
      !a.passed || a.fileAssertion || a.browserAssertion?.text || a.browserAssertion?.selector ||
      (a.workspaceScope && a.command && isVerificationCommand(a.command))
    ))
    if (!latestActive) return 'unverified'
    if (latestActive.passed && latestActive.checkSpec?.scope === 'package' &&
        !this.attempts.some(a => !a.stale && a.passed && a.checkSpec?.scope === 'workspace')) return 'unverified'
    return latestActive.passed ? 'verified' : 'failed'
  }

  issues(): AgentVerificationIssue[] {
    if (this.computeStatus() === 'verified') return []
    const issues: AgentVerificationIssue[] = this.unverifiedCriteria().map(c => ({
      code: 'criterion_unverified', criterionId: c.id, detail: c.text,
      ...(c.checkSpec && { cwd: c.checkSpec.cwd })
    }))
    const seen = new Set<string>()
    for (const a of [...this.attempts].reverse()) {
      const key = JSON.stringify([a.commandCwd, a.checkSpec?.argv ?? a.command ?? a.sourceCallId])
      if (seen.has(key)) continue
      seen.add(key)
      const code = a.staleReason ?? (!a.passed ? 'check_failed' : a.checkSpec?.scope === 'package' && !this.criteria.length ? 'package_only' : undefined)
      if (!code) continue
      const detail = code === 'package_only' ? 'Проверен только пакет. Укажите критерии для пакетов или запустите проверку проекта.'
        : code === 'check_failed' ? 'Проверка завершилась ошибкой.'
        : code === 'unsupported_command' ? 'Команда не подтверждает проверку. Укажите отдельный cwd и команду без запроса сведений.'
        : code.startsWith('workspace_snapshot_') ? 'Не удалось подтвердить версию входных файлов проверки.'
        : 'Результат устарел. Повторите проверку для текущей версии.'
      issues.push({ code, detail, ...(a.criterionId && { criterionId: a.criterionId }),
        ...(a.command && { command: a.command, cwd: a.checkSpec?.cwd, processPassed: a.passed }) })
    }
    return issues.length ? issues : [{ code: 'no_evidence', detail: 'Нет подтверждённых проверок.' }]
  }

  toRunChecks(): AgentRunCheck[] {
    return this.attempts.map((a) => ({
      toolName: a.toolName,
      ...(a.command ? { command: a.command } : {}),
      ...(a.checkSpec ? { checkSpec: a.checkSpec, commandCwd: a.checkSpec.cwd } : {}),
      passed: a.passed,
      result: a.result,
      ...(a.criterionId ? { criterionId: a.criterionId } : {}),
      ...(a.criterionRevision !== undefined ? { criterionRevision: a.criterionRevision } : {}),
      ...(a.scopeHash ? { scopeHash: a.scopeHash } : {}),
      ...(a.sourceCallId ? { sourceCallId: a.sourceCallId } : {}),
      ...(a.stale ? { stale: true, ...(a.staleReason ? { staleReason: a.staleReason } : {}) } : {})
    }))
  }
}
