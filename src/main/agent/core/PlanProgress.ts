import { randomUUID, createHash } from 'node:crypto'
import { nextPlanStep, type PlanStep, type StepEvidence } from '../../../shared/agentPlan'
import type { AgentTaskState } from './Blackboard'
import { redactTerminalSecrets } from '../services/TerminalOutputNormalizer'
import type { OpenAiMessage } from './ContextCompactor'

export const cleanProgress = (text: string): string => redactTerminalSecrets(text)
  .replace(/((?:password|token|api[_-]?key|secret)["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, '$1[скрыто]')
  .replace(/-----BEGIN [^-]+PRIVATE KEY-----[\s\S]*?(?:-----END [^-]+PRIVATE KEY-----|$)/g, '[скрыто]')

const brief = (text: string) => cleanProgress(text).replace(/\s+/g, ' ').trim().slice(0, 320)
export const fingerprint = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 24)

function kindFor(step: PlanStep): NonNullable<PlanStep['kind']> {
  if (step.kind) return step.kind
  if (/^(провер|запуст.*тест|протест|test|verify|run tests|check)/i.test(step.text)) return 'check'
  if (/^(измен|исправ|добав|реализ|удал|edit|fix|add|implement|write)/i.test(step.text)) return 'edit'
  return 'research'
}

export function canComplete(step: PlanStep): boolean {
  const relevant = step.evidence?.filter(e => e.kind === kindFor(step)) ?? []
  if (!step.result || !relevant.length || relevant.some(e => e.outcome === 'running')) return false
  return relevant.at(-1)?.outcome === 'ok' && step.evidence?.at(-1)?.outcome === 'ok'
}

// Only summary-sized, human-readable fields go to the model. Call ids, hashes
// and file versions are journal data, not prompt content.
export function planForModel(plan: PlanStep[]): PlanStep[] {
  return plan.map(({ evidence, ...step }) => {
    const last = evidence?.at(-1)
    if (!last) return step
    const { tool, outcome, source } = last
    return { ...step, lastObservation: { tool, outcome, source: source?.split(' @')[0] } }
  })
}

function clearWork(step: PlanStep): void {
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
  const previous = state.plan ?? []
  const reserved = new Set(requested.map(s => s.id).filter(Boolean))
  const steps = requested.map((input): PlanStep => {
    const text = brief(input.text).slice(0, 160)
    if (proposed) return { text, status: 'pending', ...(input.id && { id: input.id }),
      ...(input.dependsOn && { dependsOn: input.dependsOn }), ...(input.kind && { kind: input.kind }) }
    const matches = previous.filter(s => input.id ? s.id === input.id : s.text === text && !reserved.has(s.id))
    const old = matches.length === 1 && (input.id || requested.filter(s => s.text.trim() === text).length === 1)
      ? matches[0] : undefined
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
    if (old && (!sameGoal || old.status === 'completed' && step.status !== 'completed')) {
      clearWork(step)
    }
    if (step.status === 'completed' && !canComplete(step)) {
      step.status = 'pending'
      delete step.result
    }
    return step
  })
  enforceDependencies(steps)
  return steps
}

export function setNext(state: AgentTaskState): void {
  if (!state.plan) return
  const next = nextPlanStep(state.plan)
  state.nextStep = next?.nextAction || next?.text || ''
}

export function activeStep(state?: AgentTaskState): PlanStep | undefined {
  return state?.plan?.find(step => step.status === 'in_progress')
}

export function recordEvidence(state: AgentTaskState, stepId: string, revision: number, entry: StepEvidence, file?: string | string[]): boolean {
  const step = state.plan?.find(s => s.id === stepId)
  if (!step || state.planRevision !== revision || step.evidence?.some(e => e.callId === entry.callId)) return false
  if (entry.source) entry.source = brief(entry.source)
  // Keep the latest matching outcome (including failures) across long runs of
  // unrelated observations. Preserve chronological order and the journal bound.
  const history = [...(step.evidence ?? []), entry]
  const kind = kindFor(step)
  const relevant = history.findLast(e => e.kind === kind)
  step.evidence = history.slice(-8)
  if (relevant && !step.evidence.includes(relevant)) step.evidence[0] = relevant
  const files = Array.isArray(file) ? file : file ? [file] : []
  if (files.length) step.files = [...new Set([...(step.files ?? []), ...files.map(brief)])].slice(-12)
  if (entry.outcome === 'failed') {
    step.attempts = [...new Set([...(step.attempts ?? []), entry.source || entry.tool])].slice(-4)
    delete step.result
  }
  return true
}

// Model-only guidance. Keep the actual evidence and the authoritative task state separate.
export function progressHint(state: AgentTaskState, round: number, restored: boolean): string | undefined {
  if (state.planMode) return
  const step = activeStep(state)
  const phase = 'Start each phase with stage_message(action="start", short action + target). Give previous_result on transition.'
  const advance = 'Before doing the next step, call update_plan with the current result and activate the next step. Only the active step gets evidence. Keep ids and text unchanged.'
  if (!state.plan?.length) {
    if (state.goal.length < 120) return
    if (restored) return `Resume from the summary. Plan only remaining work via update_plan. Do not restart discovery. ${phase} ${advance}`
    if (round === 1) return `For multi-step work call update_plan FIRST before any reads, then stage_message(start), then tools. Use short ids. Group edits made together (including tests/docs) in one edit step. Separate research and check steps. ${phase} ${advance}`
    if (round === 2) return `If multiple steps remain, call update_plan now for remaining work. Activate the step BEFORE its tools. Do not repeat earlier work.`
    return
  }
  if (!step || !step.id) return
  const last = step.evidence?.at(-1)
  if (restored || round === 1) {
    return `Resume from the latest task state and user corrections. Active id: ${step.id}. If done, update_plan NOW. Follow Next Move. Skip directory scans and re-reading the project. Read only a specific missing range needed for the next action. ${advance} ${phase}`
  }
  if (last?.outcome === 'ok' && last.kind === step.kind) {
    return `Evidence recorded for ${step.id} only. If done, update_plan NOW with result before other work. Keep step text exact. Open the next phase with stage_message(start).`
  }
}

export function syncPlanChecks(state: AgentTaskState, checks: Array<{ sourceCallId?: string; passed: boolean; stale?: boolean }>, restoring = false): boolean {
  let changed = false
  for (const step of state.plan ?? []) {
    for (const e of step.evidence ?? []) {
      if (e.kind !== 'check') continue
      const check = checks.findLast(c => c.sourceCallId === e.callId)
      const outcome = restoring || check?.stale ? 'stale' : check ? (check.passed ? 'ok' : 'failed') : e.outcome
      if (outcome !== e.outcome) {
        changed = true
        e.outcome = outcome
      }
    }
    if (step.status === 'completed' && step.kind === 'check' && !canComplete(step)) {
      step.status = 'pending'
      delete step.result
      changed = true
    }
  }
  if (changed && state.plan) {
    enforceDependencies(state.plan)
    const next = !state.planMode && nextPlanStep(state.plan)
    if (next) next.status = 'in_progress'
    state.planRevision = (state.planRevision ?? 0) + 1
    setNext(state)
  }
  return changed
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
  const results = new Map<string, OpenAiMessage['content']>()
  for (const m of input) {
    if (m.role === 'tool' && m.tool_call_id) results.set(m.tool_call_id, results.has(m.tool_call_id) ? null : m.content)
  }
  const omitted = new Set<string>()
  const planResults = new Set(state?.plan?.map(step => step.result).filter(Boolean))
  let lastNote = ''
  for (const m of input) {
    if (m.role === 'assistant' && m.tool_calls?.length) {
      const notes: string[] = []
      const calls = m.tool_calls.filter(call => {
        const reply = results.get(call.id)
        if (typeof reply !== 'string' || Array.isArray(m.content)) return true
        if (call.function.name === 'stage_message' && /^ok\b/.test(reply)) {
          let args
          try { args = JSON.parse(call.function.arguments) } catch { return true }
          if (!args || args.attachments?.length) return true
          if (!['start', 'finish', 'message'].includes(args.action)) return true
          const addNote = (label: string, value: unknown): void => {
            if (typeof value !== 'string' || !value.trim()) return
            const text = cleanProgress(value.trim())
            if (label === 'Reported outcome' && planResults.has(text)) return
            const note = `${label}: ${text}`
            if (note !== lastNote) notes.push(note)
            lastNote = note
          }
          if (args.action !== 'finish') addNote('Reported outcome', args.previous_result)
          addNote(args.action === 'start' ? 'Intent' : args.action === 'finish' ? 'Reported outcome' : 'Message', args.message)
        } else if (!(state?.plan?.length && call.function.name === 'update_plan' && reply.startsWith('План обновлён'))) return true
        omitted.add(call.id)
        return false
      })
      if (typeof m.content === 'string' && m.content.trim()) notes.unshift(cleanProgress(m.content))
      const content = Array.isArray(m.content) ? m.content : [...new Set(notes)].join('\n')
      if (content || calls.length) output.push({ ...m, content, tool_calls: calls.length ? calls : undefined })
      continue
    }
    if (m.role === 'tool' && m.tool_call_id && omitted.has(m.tool_call_id)) continue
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
    content: JSON.stringify({ goal: state.goal, corrections: state.userCorrections, plan: planForModel(state.plan), nextStep: state.nextStep }) })
  return output
}
