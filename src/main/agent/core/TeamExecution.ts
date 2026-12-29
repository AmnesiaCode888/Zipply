import * as path from 'node:path'
import type { ChatConfig } from '../services/chat/types'
import type { Blackboard } from './Blackboard'
import type { JournalToolEntry, WorkerOwner } from './RunJournal'
import type { RunVerification } from './RunVerification'
import { canonicalPath } from '../../services/pathUtils'
import { computeFileSnapshotHash, normalizePathKey } from './VerificationEvidence'
import { invalidateToolCache, type CachedToolResult } from './ToolResultCache'
import { activeStep, recordEvidence, syncPlanChecks } from './PlanProgress'

interface WorkerChange {
  owner: WorkerOwner
  callId: string
  toolName: string
  file: string
  version: string
  restored?: boolean
}

interface Team {
  writers: Map<string, string[]>
  pending: WorkerChange[]
}

// Only the main process can grant a lease or enqueue evidence. Keep these
// capabilities out of JSON configs, prompts, MCP and message transcripts.
const teams = new WeakMap<ChatConfig, Team>()
const workers = new WeakMap<ChatConfig, string>()
function teamFor(config: ChatConfig): Team {
  let team = teams.get(config)
  if (!team) {
    team = { writers: new Map(), pending: [] }
    teams.set(config, team)
  }
  return team
}

function covers(scope: string, file: string): boolean {
  const rel = path.relative(scope, file)
  return !rel || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
}

export function reserveWorker(config: ChatConfig, id: string, paths?: string[]): void {
  const partitioned = config.harnessExperiments?.team === 'partitioned'
  if (partitioned && (!paths?.length || paths.length > 16 ||
      paths.some(p => typeof p !== 'string' || !p.trim() || path.isAbsolute(p) || p.includes('\0')))) {
    throw new Error('Для worker укажите write_paths — от 1 до 16 относительных путей проекта.')
  }
  const root = normalizePathKey(config.workspacePath || '.')
  const scopes = partitioned ? paths!.map(p => normalizePathKey(path.resolve(root, p.trim()))) : [root]
  if (scopes.some(scope => !covers(root, scope) || (partitioned && scope === root))) {
    throw new Error('Область записи должна находиться внутри проекта.')
  }
  const team = teamFor(config)
  for (const assigned of team.writers.values()) {
    if (assigned.some(a => scopes.some(b => covers(a, b) || covers(b, a)))) {
      throw new Error('Эта область записи уже закреплена за другим исполнителем. Дождитесь завершения или выберите отдельную область.')
    }
  }
  team.writers.set(id, scopes)
}

export function releaseWorker(config: ChatConfig, id: string): void {
  teams.get(config)?.writers.delete(id)
}

/** Unscoped commands cannot be restricted to a set of files. Run them in the
 * integrator after partitioned writers have finished. Resolve symlinks before
 * comparing real targets to the delegated workspace-relative roots. */
export async function writerConflict(config: ChatConfig | undefined, targets: string[]): Promise<string | undefined> {
  if (!config) return
  const team = teams.get(config)
  const worker = workers.get(config)
  if (!team || (!worker && !team.writers.size)) return
  const own = worker && team.writers.get(worker)
  if (worker && !own) return 'Права исполнителя на запись отозваны.'
  const root = normalizePathKey(config.workspacePath || '.')
  const realRoot = await canonicalPath(root)
  const paths = targets.length ? await Promise.all(targets.map(async target => {
    const real = await canonicalPath(target)
    if (!covers(realRoot, real)) return real
    return normalizePathKey(path.resolve(root, path.relative(realRoot, real)))
  })) : [root]
  if (own && paths.some(p => !own.some(scope => covers(scope, p)))) {
    return 'Действие выходит за пределы области записи исполнителя. Передайте его родителю.'
  }
  for (const [other, assigned] of team.writers) {
    if (other !== worker && assigned.some(a => paths.some(b => covers(a, b) || covers(b, a)))) {
      return 'Область записи занята исполнителем. Дождитесь завершения и перечитайте изменённые файлы.'
    }
  }
}

export function attachWorker(parent: ChatConfig, child: ChatConfig, owner: WorkerOwner): void {
  const team = teamFor(parent)
  teams.set(child, team)
  workers.set(child, owner.workerId)
  const starts = new Map<string, { toolName: string; file: string; before: string }>()
  child.onMutationStart = async call => {
    const result = await parent.onMutationStart?.({ ...call, worker: owner })
    if (result === undefined && call.targetPaths?.length === 1) {
      const file = call.targetPaths[0]
      const before = await computeFileSnapshotHash(file).catch(() => undefined)
      if (before) starts.set(call.callId, { file, before, toolName: call.toolName })
    }
    return result
  }
  child.onMutationResult = async result => {
    const start = starts.get(result.callId)
    starts.delete(result.callId)
    await parent.onMutationResult?.(result)
    if (!start || result.error || result.notStarted || result.interrupted ||
        !result.writtenVersion || result.writtenVersion === start.before) return
    team.pending.push({ owner, callId: result.callId, toolName: start.toolName,
      file: start.file, version: result.writtenVersion })
  }
}

export function restoreWorkerChanges(config: ChatConfig, entries: readonly JournalToolEntry[]): void {
  for (const tool of entries) {
    if (!tool.worker || tool.status !== 'completed') continue
    for (const file of tool.targetPaths ?? []) {
      if (!file.afterHash || file.beforeHash === file.afterHash || file.beforeHash === '__UNKNOWN__') continue
      teamFor(config).pending.push({ owner: tool.worker, callId: tool.callId, toolName: tool.toolName,
        file: file.path, version: file.afterHash, restored: true })
    }
  }
}

export async function collectWorkerChanges(input: {
  config: ChatConfig
  blackboard: Blackboard
  verification: RunVerification
  resultCache: Map<string, CachedToolResult>
  mutatedPaths: Set<string>
}): Promise<boolean> {
  const { config, blackboard, verification, resultCache, mutatedPaths } = input
  const team = teams.get(config)
  if (!team?.pending.length) return false
  const latest = new Map(team.pending.splice(0).map(e => [normalizePathKey(e.file), e]))
  const root = config.workspacePath || process.cwd()
  const realRoot = await canonicalPath(root)
  let changed = false
  const state = blackboard.getTaskState()
  for (const entry of latest.values()) {
    const { owner, file, version, callId, toolName } = entry
    const real = await canonicalPath(file).catch(() => undefined)
    if (!real || !covers(realRoot, real)) continue
    invalidateToolCache(resultCache, [file, real], false)
    if (!entry.restored) verification.invalidatePaths([real], 'file_modified')
    if (await computeFileSnapshotHash(real).catch(() => undefined) !== version) continue
    changed = true
    mutatedPaths.add(file)
    if (state && owner.stepId && activeStep(state)?.id === owner.stepId && owner.planRevision === state.planRevision) {
      const relative = path.relative(root, file).split(path.sep).join('/')
      recordEvidence(state, owner.stepId, owner.planRevision, {
        callId, tool: toolName, source: relative, kind: 'edit', outcome: 'ok'
      }, relative)
    }
  }
  if (state) {
    syncPlanChecks(state, verification.toRunChecks())
    blackboard.setTaskState(state, false)
  }
  return changed
}
