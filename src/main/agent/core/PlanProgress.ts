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

export function recordEvidence(state: AgentTaskState, stepId: string, revision: number, entry: StepEvidence, file?: string): boolean {
  const step = state.plan?.find(s => s.id === stepId)
  if (!step || state.planRevision !== revision || step.evidence?.some(e => e.callId === entry.callId)) return false
  if (entry.source) entry.source = brief(entry.source)
  step.evidence = [...(step.evidence ?? []), entry].slice(-8)
  if (file) step.files = [...new Set([...(step.files ?? []), brief(file)])].slice(-8)
  if (entry.outcome === 'failed') {
    step.attempts = [...new Set([...(step.attempts ?? []), entry.source || entry.tool])].slice(-4)
    delete step.result
  }
  return true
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
          for (const text of [args.previous_result, args.message]) {
            if (typeof text !== 'string' || text.trim() === lastNote) continue
            lastNote = text.trim()
            notes.push(cleanProgress(lastNote))
          }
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
