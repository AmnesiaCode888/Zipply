import { randomUUID, createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { posix } from 'node:path'
import { nextPlanStep, type PlanStep, type StepEvidence, type StepObligation } from '../../../shared/agentPlan'
import type { AgentTaskState, Blackboard } from './Blackboard'
import { redactTerminalSecrets } from '../services/TerminalOutputNormalizer'
import type { OpenAiMessage } from './ContextCompactor'
import type { ReadRange } from './ExplorationProgress'
import { parseCheckSpec } from './CheckSpec'
import { inspectWorkspacePath, isPersonalPromptTarget } from './agentWorkspacePath'
import { computeFileSnapshotHash } from './VerificationEvidence'
import { isPlanScopeMember, isPlanScopeTarget } from './PlanScope'

export const cleanProgress = (text: string): string => redactTerminalSecrets(text)
  .replace(/((?:password|token|api[_-]?key|secret)["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, '$1[скрыто]')
  .replace(/-----BEGIN [^-]+PRIVATE KEY-----[\s\S]*?(?:-----END [^-]+PRIVATE KEY-----|$)/g, '[скрыто]')

const brief = (text: string) => cleanProgress(text).replace(/\s+/g, ' ').trim().slice(0, 320)
export const readbackVerb = /^(?:(?:перечит|повторно\s+прочит|снова\s+прочит)\p{L}*|re-?read|read\s+back)\s+/iu

// Look for a literal command suffix, keeping its arguments and directory.
// In particular, "eslint ." and "in web: npm test" are not bare runners.
export function readbackCommand(text: string): string | undefined {
  if (!readbackVerb.test(text)) return
  for (const boundary of text.matchAll(/[\s,:;&|](?=\S)/gu)) {
    const tail = text.slice(boundary.index + 1).trimEnd()
    for (const candidate of [tail, tail.replace(/[.!?]$/u, '')]) {
      const command = candidate.replace(/^(['"\x60])(.+)\1$/u, '$2')
      if (parseCheckSpec(command, '', 1)) return command
    }
  }
}

export function stepLabel(text: string): string {
  const clean = cleanProgress(text).trim()
  // Whitespace inside quoted arguments and directory names is significant.
  return (parseCheckSpec(clean, '', 1) || readbackCommand(clean) ? clean : clean.replace(/\s+/g, ' ')).slice(0, 160)
}
export const fingerprint = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 24)

export function kindFor(step: PlanStep): NonNullable<PlanStep['kind']> {
  if (step.kind) return step.kind
  if (parseCheckSpec(step.text, '', 1)) return 'check'
  if (/^(провер|запуст.*тест|протест|test|verify|run tests|check)/i.test(step.text)) return 'check'
  if (/^(измен|исправ|добав|реализ|удал|edit|fix|add|implement|write)/i.test(step.text)) return 'edit'
  return 'research'
}

const fileKey = (target: string) => posix.normalize(target.replace(/\\/g, '/'))
const validVersion = (value?: string) => !!value && /^[a-f0-9]{64}$/.test(value)

// Only unambiguous workspace file targets can opt a check into readback.
// Bare commands, executable scripts and command arguments stay command checks.
export function isReadbackTarget(target: string): boolean {
  const file = fileKey(target)
  if (parseCheckSpec(target, '', 1) || posix.isAbsolute(file) || file === '..' || file.startsWith('../') ||
      /^-|\s|[:|;&<>"'$%\x60\0]/.test(target)) return false
  if (/\.(?:exe|com|bat|cmd|ps1|[ckz]?sh|bash|fish|run)$/i.test(file)) return false
  // A file such as tests/expected.json is data even if it lives next to the runner.
  if (/\.(?:[cm]?[jt]sx?|py|rb|pl|php|lua|vbs|jar)$/i.test(file) &&
      (/^(?:\.\/)|(?:^|\/)(?:scripts?|bin|tests?|__tests__)\//i.test(target.replace(/\\/g, '/')) ||
       /(?:^|[./_-])(?:tests?|spec)(?:[._-]|$)/i.test(file))) return false
  return isPlanScopeTarget(target) || /\.[\p{L}\p{N}_-]+$/u.test(file)
}

export function isReadbackStep(step: PlanStep): boolean {
  return step.kind === 'check' && !!step.obligations?.some(o => o.proof === 'readback')
}

// Do not let a file-only target list silently drop the other half of a
// compound step. Apply this guard to restored plans as well as new ones.
export function incompleteReadback(step: PlanStep, command = readbackCommand(step.text)): boolean {
  return !!command && (kindFor(step) !== 'check' || !step.targets?.some(isReadbackTarget) ||
    !step.targets.some(target => matches(step, target, command)))
}

export function canComplete(step: PlanStep): boolean {
  return !!step.result && hasCompletionEvidence(step)
}

export function hasCompletionEvidence(step: PlanStep): boolean {
  const kind = kindFor(step)
  if (incompleteReadback(step)) return false
  if (kind === 'check' && parseCheckSpec(step.text, '', 1) && !hasTarget(step, step.text)) return false
  if (step.obligations?.length || step.targets?.length) {
    return !!step.obligations?.length && step.obligations.every(o => o.outcome === 'ok' && o.kind === kind &&
      (o.proof !== 'readback' || !!o.callId && validVersion(o.version))) &&
      (step.targets ?? []).every(target => hasTarget(step, target))
  }
  const relevant = step.evidence?.filter(e => e.kind === kind) ?? []
  return relevant.at(-1)?.outcome === 'ok' && !relevant.some(e => e.outcome === 'running')
}

// A scope can contain a file named after a command. An explicit command
// and the discovered file require separate evidence, even for identical text.
function hasTarget(step: PlanStep, target: string): boolean {
  const check = kindFor(step) === 'check'
  const readback = check && isReadbackTarget(target)
  return !!step.obligations?.some(o => (!check || !!o.proof === readback) && matches(step, o.target, target))
}

function matches(step: PlanStep, a: string, b: string): boolean {
  if (a === b) return true
  if (kindFor(step) === 'check') {
    const left = parseCheckSpec(a, '', 1), right = parseCheckSpec(b, '', 1)
    if (left || right) return !!left && !!right && left.cwd === right.cwd && JSON.stringify(left.argv) === JSON.stringify(right.argv)
  }
  return fileKey(a) === fileKey(b)
}

export function allPlanSteps(state: AgentTaskState): PlanStep[] {
  return [...(state.plan ?? []), ...(state.queuedSteps ?? [])]
}

export function planQueue(state: AgentTaskState) {
  const open = state.queuedSteps?.filter(s => s.status !== 'completed') ?? []
  return open.length ? { count: open.length, next: open.slice(0, 3).map(({ id, text }) => ({ id, text })) } : undefined
}

// Only summary-sized, human-readable fields go to the model. Call ids, hashes
// and file versions are journal data, not prompt content.
export function planForModel(plan: PlanStep[]): PlanStep[] {
  return plan.map(({ evidence, obligations, ...step }) => {
    const last = evidence?.at(-1)
    const pending = obligations?.filter(o => o.outcome !== 'ok')
    const readbacks = obligations?.filter(o => o.proof === 'readback')
    return { ...step,
      ...(readbacks?.length && { readbackTargets: readbacks.slice(0, 8).map(o => o.target) }),
      ...(pending?.length && { unresolved: pending.slice(0, 8).map(({ target, outcome }) => ({ target, outcome })) }),
      ...(last && { lastObservation: { tool: last.tool, outcome: last.outcome, source: last.source?.split(' @')[0] } }) }
  })
}

function clearWork(step: PlanStep): void {
  if (step.obligations) step.obligations = step.obligations.map(({ kind, source, target, revision, proof }) =>
    ({ kind, source, target, revision, ...(proof && { proof }), outcome: 'pending' }))
  delete step.evidence
  delete step.result
  delete step.files
  delete step.attempts
}

export function enforceDependencies(steps: PlanStep[]): void {
  for (let i = 0; i < steps.length; i++) {
    let changed = false
    for (const step of steps) {
      if (step.dependsOn?.some(id => !steps.some(s => s.id === id && s.status === 'completed'))) {
        clearWork(step)
        if (step.status === 'completed' || step.status === 'in_progress') {
          step.status = 'pending'
          changed = true
        }
      }
    }
    if (!changed) break
  }
}

export function mergePlan(state: AgentTaskState, requested: PlanStep[], proposed: boolean): PlanStep[] {
  const previous = allPlanSteps(state)
  const reserved = new Set(requested.map(s => s.id).filter(Boolean))
  const steps = requested.map((input): PlanStep => {
    const text = stepLabel(input.text)
    if (proposed) return { text, status: 'pending', ...(input.id && { id: input.id }), ...(input.targets && { targets: input.targets.map(brief) }),
      ...(input.dependsOn && { dependsOn: input.dependsOn }), ...(input.kind && { kind: input.kind }) }
    const candidates = previous.filter(s => input.id ? s.id === input.id : s.text === text && !reserved.has(s.id))
    const old = candidates.length === 1 && (input.id || requested.filter(s => stepLabel(s.text) === text).length === 1)
      ? candidates[0] : undefined
    const kind = input.kind ?? (old?.text === text ? old.kind : undefined) ?? kindFor(input)
    const dependencies = [...new Set(input.dependsOn ?? old?.dependsOn)].sort()
    const sameGoal = old && old.text === text && old.kind === kind &&
      [...new Set(old.dependsOn)].sort().join(',') === dependencies.join(',') ? old : undefined
    const step: PlanStep = {
      ...sameGoal, id: input.id ?? old?.id ?? randomUUID(), text, status: input.status,
      kind, dependsOn: dependencies.length ? dependencies : undefined,
      blocker: input.status === 'blocked' ? brief(input.blocker || sameGoal?.blocker || 'Нужны дополнительные данные') : undefined,
      nextAction: input.nextAction ? brief(input.nextAction) : sameGoal?.nextAction,
      result: input.result ? brief(input.result) : sameGoal?.result
    }
    // A changed dependency invalidates observations, not the set of work
    // discovered at runtime (which can exceed the 64 declared targets).
    if (old?.obligations && !sameGoal && kindFor(old) === kind && old.text === text) {
      step.obligations = structuredClone(old.obligations)
    }
    // A literal command used as the label is itself a requirement. Without
    // a target it could be dropped on merge or satisfied by an unrelated test.
    const command = kind === 'check' && parseCheckSpec(text, '', 1) ? text : undefined
    const targets = [...new Set([...(old?.targets ?? []), ...(input.targets ?? []).map(t => cleanProgress(t).trim()),
      ...(command ? [command] : [])])]
    if (targets.length) {
      step.targets = targets
      step.obligations = [...(step.obligations ?? [])]
      for (const target of targets) if (!hasTarget(step, target)) {
        const readback = kind === 'check' && isReadbackTarget(target)
        step.obligations.push({ target, kind, revision: (state.planRevision ?? 0) + 1, source: 'declared', outcome: 'pending',
          ...(readback && { proof: 'readback' }) })
      }
    }
    if (old && (!sameGoal || old.status === 'completed' && step.status !== 'completed')) {
      clearWork(step)
    }
    if (step.status === 'completed' && !canComplete(step)) {
      step.status = 'pending'
      delete step.result
    }
    return step
  })
  if (!proposed) {
    const included = new Set(steps.map(s => s.id))
    for (const old of previous) {
      if (included.has(old.id)) continue
      const step = structuredClone(old)
      if (step.status === 'in_progress' && steps.some(s => s.status === 'in_progress')) step.status = 'pending'
      steps.push(step)
    }
  }
  enforceDependencies(steps)
  return steps
}

export function setNext(state: AgentTaskState): void {
  if (!state.plan) return
  const all = allPlanSteps(state)
  const next = nextPlanStep(all)
  // Keep the active step on the twelve-row card. Retain every dependency,
  // including proofs from completed steps no longer visible on that card.
  if (all.length > 12) {
    const ordered = [...all.filter(s => s.status !== 'completed'), ...all.filter(s => s.status === 'completed')]
    if (next && ordered.indexOf(next) >= 12) ordered.unshift(...ordered.splice(ordered.indexOf(next), 1))
    state.plan = ordered.slice(0, 12)
    state.queuedSteps = ordered.slice(12)
  } else {
    state.plan = all
    delete state.queuedSteps
  }
  state.nextStep = next?.nextAction || next?.text || ''
}

export function activeStep(state?: AgentTaskState): PlanStep | undefined {
  return state?.plan?.find(step => step.status === 'in_progress')
}

// A published phase transition already contains the agent's result. Reuse it
// only for fully covered, explicitly scoped work. Verification still needs
// its own transition after rechecking the live workspace.
export function advanceReportedStep(state: AgentTaskState): boolean {
  const step = activeStep(state)
  if (state.planMode || !step?.targets?.length || !step.result?.trim() ||
      (step.kind !== 'research' && step.kind !== 'edit') || !canComplete(step)) return false
  if (step.kind === 'research' && step.obligations?.some(o => o.proof !== 'scope' && !validVersion(o.version))) return false
  const steps = allPlanSteps(state)
  if (step.dependsOn?.some(id => !steps.some(s => s.id === id && s.status === 'completed'))) return false
  step.status = 'completed'
  const next = nextPlanStep(steps)
  if (next) next.status = 'in_progress'
  state.planRevision = (state.planRevision ?? 0) + 1
  setNext(state)
  return true
}

export function recordEvidence(
  state: AgentTaskState, stepId: string, revision: number, entry: StepEvidence, file?: string | string[], ranges?: ReadRange[]
): boolean {
  const step = state.plan?.find(s => s.id === stepId)
  if (!step || state.planRevision !== revision || entry.tool === 'read_file' && entry.kind !== 'research' ||
      step.evidence?.some(e => e.callId === entry.callId) ||
      step.obligations?.some(o => o.callId === entry.callId)) return false
  if (entry.source) entry.source = brief(entry.source)
  // Keep the latest matching outcome (including failures) across long runs of
  // unrelated observations. Preserve chronological order and the journal bound.
  const history = [...(step.evidence ?? []), entry]
  const kind = kindFor(step)
  const relevant = history.findLast(e => e.kind === kind)
  step.evidence = history.slice(-8)
  if (relevant && !step.evidence.includes(relevant)) step.evidence[0] = relevant
  const targets = (Array.isArray(file) ? file : file ? [file] : []).map(t => cleanProgress(t).trim()).filter(Boolean)
  if (targets.length && entry.kind !== 'check') step.files = [...new Set([...(step.files ?? []), ...targets.map(brief)])].slice(-12)
  const reading = entry.tool === 'read_file' && entry.kind === 'research'
  const readback = reading && isReadbackStep(step)
  if (readback || entry.kind === kind && (reading || kind === 'edit' || kind === 'check')) {
    for (const target of targets) {
      const requested = [state.goal, step.text, ...(state.userCorrections ?? [])].some(text => text?.includes(target))
      const alternative = entry.kind === 'check' && entry.outcome === 'ok' ?
        state.checkReplacements?.findLast(c => matches(step, c.next, target)) : undefined
      const inScope = (reading || kind === 'edit') && step.targets?.some(scope =>
        (!readback || step.obligations?.some(o => o.target === scope && (o.proof === 'scope' || o.proof === 'readback'))) &&
        isPlanScopeMember(scope, target))
      const existing = step.obligations?.filter(o => readback
        ? o.proof === 'readback' && fileKey(o.target) === fileKey(target)
        : !o.proof && (matches(step, o.target, target) || (alternative && matches(step, o.target, alternative.previous)))) ?? []
      if (!existing.length) {
        const appliedEdit = kind === 'edit' && entry.outcome === 'ok'
        if (!inScope && (readback || step.targets?.length && !requested && !appliedEdit)) continue
        const obligation: StepObligation = { target, revision, kind, source: requested ? 'task' : 'action',
          outcome: entry.outcome, ...(readback && { proof: 'readback' }) }
        ;(step.obligations ??= []).push(obligation)
        existing.push(obligation)
      }
      // The argument list alone does not establish which files in a batch
      // reached the model, nor whether a long line or page was cut short.
      const range = reading && ranges?.find(r => fileKey(r.path) === fileKey(target))
      const complete = range && range.complete === true && validVersion(range.version)
      for (const o of existing) {
        o.outcome = reading && entry.outcome === 'ok' && (readback || inScope) && !complete ? 'partial' : entry.outcome
        o.revision = revision
        o.callId = entry.callId
        o.version = complete ? range.version : undefined
      }
    }
  }
  if (entry.outcome === 'failed') {
    step.attempts = [...new Set([...(step.attempts ?? []), entry.source || entry.tool])].slice(-4)
    delete step.result
  }
  return true
}

// Model-only guidance. Keep the actual evidence and the authoritative task state separate.
export function progressHint(state: AgentTaskState, round: number, restored: boolean, autoStages = false): string | undefined {
  if (state.planMode) return
  const step = activeStep(state)
  const phase = autoStages ? '' : ' Batch stage_message(start) with the next phase’s tools.'
  if (!step || !step.id) return
  const ready = hasCompletionEvidence(step)
  const transition = `If done, update_plan (expectedRevision=${state.planRevision ?? 0}) with complete and result. The next ready step activates automatically.${phase}`
  if (restored || round === 1) {
    return `Resume from the latest task state and user corrections. Active id: ${step.id}. Follow Next Move, skipping completed actions. ${transition}`
  }
  if (ready) return `Evidence recorded for ${step.id} only. ${transition}`
}

export function syncPlanChecks(state: AgentTaskState, checks: Array<{ sourceCallId?: string; passed: boolean; stale?: boolean }>, restoring = false): boolean {
  let changed = false
  const plan = allPlanSteps(state)
  for (const step of plan) {
    // Older journals sometimes classified literal commands as research.
    // A prior read or an unrelated passing command cannot certify the label.
    const command = restoring && !state.planMode && (parseCheckSpec(step.text, '', 1) ? step.text :
      step.kind !== 'check' && readbackCommand(step.text))
    if (command && (step.kind !== 'check' || !step.obligations?.some(o => o.kind === 'check' && !o.proof && o.target === command))) {
      step.kind = 'check'
      const required = new Set([command, ...(step.targets ?? []), ...(step.obligations ?? []).map(o => o.target)])
      step.obligations = [...required].map(target => ({ target, kind: 'check', source: 'declared',
        revision: (state.planRevision ?? 0) + 1, outcome: 'pending', ...(isReadbackTarget(target) && { proof: 'readback' as const }) }))
      delete step.evidence
      delete step.result
      changed = true
    }
    for (const e of [...(step.evidence ?? []), ...(step.obligations ?? [])]) {
      if (e.kind !== 'check' || !e.callId || ('proof' in e && e.proof)) continue
      const check = checks.findLast(c => c.sourceCallId === e.callId)
      const outcome = restoring || check?.stale ? 'stale' : check ? (check.passed ? 'ok' : 'failed') : e.outcome
      if (outcome !== e.outcome) {
        changed = true
        e.outcome = outcome
      }
    }
  }
  return refreshPlanChecks(state, plan, changed)
}

function refreshPlanChecks(state: AgentTaskState, plan: PlanStep[], changed: boolean): boolean {
  for (const step of plan) {
    if (step.status === 'completed' && step.kind === 'check' && !canComplete(step)) {
      step.status = 'pending'
      delete step.result
      changed = true
    }
  }
  if (changed && state.plan) {
    enforceDependencies(plan)
    const next = !state.planMode && nextPlanStep(plan)
    if (next) next.status = 'in_progress'
    state.planRevision = (state.planRevision ?? 0) + 1
    setNext(state)
  }
  return changed
}

function expireReadbacks(state: AgentTaskState, stale: (proof: StepObligation) => boolean): boolean {
  const plan = allPlanSteps(state)
  let changed = false
  for (const step of plan) {
    for (const proof of step.obligations ?? []) {
      if (proof.proof !== 'readback' || proof.outcome !== 'ok' || !stale(proof)) continue
      proof.outcome = 'stale'
      const observation = step.evidence?.find(e => e.callId === proof.callId)
      if (observation) observation.outcome = 'stale'
      delete step.result
      changed = true
    }
  }
  return changed && refreshPlanChecks(state, plan, changed)
}

/** Any successful write requires another read, even if it restored identical bytes. */
export function invalidatePlanReadbacks(state: AgentTaskState, paths: string[]): boolean {
  const changed = paths.map(fileKey)
  return expireReadbacks(state, o => !changed.length || changed.some(file =>
    file === '.' || fileKey(o.target) === file || fileKey(o.target).startsWith(file + '/')))
}

/** Revalidate at completion, finalization and restore. Writes made outside the
 * agent may not have generated an invalidation event. Never follow an external
 * target or hash an unbounded replacement file to validate a readback. */
export async function recheckPlanReadbacks(state: AgentTaskState, board: Blackboard): Promise<boolean> {
  const versions = new Map<string, string | undefined>()
  for (const step of allPlanSteps(state)) {
    for (const o of step.obligations ?? []) {
      if (o.proof !== 'readback' || o.outcome !== 'ok' || versions.has(o.target)) continue
      versions.set(o.target, undefined)
      try {
        const file = await inspectWorkspacePath(board, o.target)
        if (file.external || isPersonalPromptTarget(board, file.actualPath)) continue
        const info = await stat(file.actualPath)
        if (info.isFile() && info.size <= 10 * 1024 * 1024) {
          versions.set(o.target, await computeFileSnapshotHash(file.actualPath))
        }
      } catch { /* Missing and unreadable targets invalidate their proofs. */ }
    }
  }
  return versions.size > 0 && expireReadbacks(state, o => !validVersion(o.version) || versions.get(o.target) !== o.version)
}

/** Project only the transcript sent to the summarizer. Keep the provider history untouched. */
export async function summaryTranscript(
  input: OpenAiMessage[], state?: AgentTaskState, current?: (path: string, version: string) => Promise<boolean>
): Promise<OpenAiMessage[]> {
  const reads = new Map<string, { source?: string; result: string; path: string; version: string }>()
  for (const step of state?.plan ?? []) {
    if (step.status !== 'completed' || !step.result || !canComplete(step) || step.blocker ||
        step.evidence?.some(e => e.outcome !== 'ok')) continue
    for (const e of step.evidence ?? []) {
      if (e.read && e.tool === 'read_file' && step.result.includes(e.read.path)) {
        reads.set(e.read.digest, { ...e.read, source: e.source, result: step.result })
      }
    }
  }
  const output: OpenAiMessage[] = []
  const omitted = new Set<number>()
  const publications = new Set<string>()
  const planResults = new Set(state?.plan?.map(step => step.result).filter(Boolean))
  let lastNote = ''
  for (const [index, m] of input.entries()) {
    if (omitted.has(index)) continue
    if (m.role === 'assistant' && m.tool_calls?.length) {
      // Providers may reuse call IDs in later rounds. Only the contiguous
      // replies to this assistant batch can authorize a publication.
      const replies = new Map<string, number[]>()
      for (let i = index + 1; input[i]?.role === 'tool'; i++) {
        const id = input[i].tool_call_id
        if (!id) continue
        const group = replies.get(id)
        if (group) group.push(i)
        else replies.set(id, [i])
      }
      const callIds = new Set<string>()
      const ambiguous = new Set<string>()
      for (const call of m.tool_calls) {
        if (callIds.has(call.id)) ambiguous.add(call.id)
        callIds.add(call.id)
      }
      const notes: string[] = []
      let assistantText = typeof m.content === 'string' ? cleanProgress(m.content.trim()) : ''
      const calls = m.tool_calls.filter(call => {
        const indexes = replies.get(call.id) ?? []
        const reply = indexes.length === 1 && !ambiguous.has(call.id) ? input[indexes[0]] : undefined
        const paired = reply && (!reply.name || reply.name === call.function.name) &&
          (!m.roundId || !reply.roundId || m.roundId === reply.roundId)
        if (call.function.name === 'stage_message') {
          for (const i of indexes) {
            if (input[i].name === 'stage_message' || (!input[i].name && !ambiguous.has(call.id))) omitted.add(i)
          }
          let args
          try { args = JSON.parse(call.function.arguments) } catch { return false }
          if (!['start', 'finish', 'message', 'attach'].includes(args?.action)) return false
          if (typeof args.message === 'string' && cleanProgress(args.message.trim()) === assistantText) assistantText = ''
          if (!paired) return false
          const published = reply.publication
          if (published) {
            if (published.delivery !== 'published' || publications.has(published.itemId) ||
                (reply.itemId && reply.itemId !== published.itemId) ||
                (reply.roundId && reply.roundId !== published.roundId) ||
                (m.roundId && m.roundId !== published.roundId)) return false
            publications.add(published.itemId)
          } else if (typeof reply.content !== 'string' || !/^ok\b/.test(reply.content)) return false
          if (published) {
            const ids = published.attachmentRefs ?? []
            const paths = Array.isArray(args.attachments) && args.attachments.length === ids.length ? args.attachments : []
            const refs = ids.length ? ' attachments=' + JSON.stringify(ids.map((id, i) => ({ id, path: paths[i] }))) : ''
            notes.push('Stage ' + published.itemId + ' ' + published.outcome + refs)
          } else if (Array.isArray(args.attachments) && args.attachments.length) {
            // Legacy calls lack verified attachment references. Do not copy raw external paths.
            notes.push('Stage attachments: ' + args.attachments.length)
          }
          const addNote = (label: string, value: unknown): void => {
            if (typeof value !== 'string' || !value.trim()) return
            const text = cleanProgress(value.trim())
            if (label === 'Reported outcome' && planResults.has(text)) return
            const previous = output.at(-1)
            if (label === 'Message' && published && previous?.roundId === published.roundId &&
                previous.role === 'assistant' && previous.isProgressUpdate && !previous.tool_calls?.length &&
                previous.content === text) output.pop()
            const note = `${label}: ${text}`
            if (note !== lastNote) notes.push(note)
            lastNote = note
          }
          const label = published?.outcome === 'failed' ? 'Failed' : published?.outcome === 'pending' ? 'Pending' : 'Reported outcome'
          const chat = args.action === 'message' || (args.action === 'attach' && args.target === 'new_message')
          if (args.action === 'start' || (chat && args.previous_result !== args.message)) addNote(label, args.previous_result)
          if (chat) addNote('Message', args.message)
          else if (args.action === 'finish') addNote(label, args.message)
          else if (args.action === 'start' || (args.target === 'stage' && published)) addNote('Intent', args.message)
        } else if (paired && state?.plan?.length && call.function.name === 'update_plan' &&
                   typeof reply.content === 'string' && reply.content.startsWith('План обновлён')) {
          omitted.add(indexes[0])
        } else return true
        return false
      })
      if (assistantText) notes.unshift(assistantText)
      const text = [...new Set(notes)].join('\n')
      const content = Array.isArray(m.content) ? [...m.content, ...(text ? [{ type: 'text', text }] : [])] : text
      // Native blocks may carry a second, pre-validation copy of the arguments.
      const { responsesOutput: _responses, anthropicBlocks: _blocks, reasoning_content: _reasoning, ...wire } = m
      if (content || calls.length) output.push({ ...wire, content, tool_calls: calls.length ? calls : undefined })
      continue
    }
    if (m.role === 'tool' && m.name === 'stage_message') continue
    if (m.name === 'zipply_system_reminder' && typeof m.content === 'string' && state?.plan?.length &&
        m.content.startsWith('<state_delta>')) {
      try {
        const delta = JSON.parse(m.content.slice(13, m.content.indexOf('</state_delta>')))
        delete delta.plan
        delete delta.nextStep
        if (Object.keys(delta).length) output.push({ ...m, content: JSON.stringify(delta) })
        continue
      } catch { /* Preserve unknown historical formats. */ }
    }
    if (current && reads.size && m.role === 'tool' && m.name === 'read_file' && typeof m.content === 'string' && m.content.length > 2000) {
      const read = reads.get(fingerprint(m.tool_call_id + ':' + m.content))
      if (read && await current(read.path, read.version).catch(() => false)) {
        output.push({ ...m, content: JSON.stringify({ read: read.source, agentFinding: read.result }) })
        continue
      }
    }
    lastNote = ''
    output.push(m)
  }
  if (state?.plan?.length) output.push({ role: 'user', name: 'zipply_task_state_v1',
    content: JSON.stringify({ goal: state.goal, corrections: state.userCorrections, plan: planForModel(state.plan),
      planRevision: state.planRevision, queue: planQueue(state), nextStep: state.nextStep }) })
  return output
}
