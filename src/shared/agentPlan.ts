export const PLAN_STATUSES = ['pending', 'in_progress', 'completed', 'blocked'] as const
export const PLAN_KINDS = ['research', 'edit', 'check', 'other'] as const
export interface StepEvidence {
  callId: string
  tool: string
  kind: typeof PLAN_KINDS[number]
  outcome: 'ok' | 'failed' | 'running' | 'stale' | 'partial'
  source?: string
  read?: { path: string; version: string; digest: string }
}
// Runtime-owned. The bounded observation list can be evicted without dropping
// an unresolved requirement or the most recent proof for another target.
export interface StepObligation {
  target: string
  source: 'declared' | 'task' | 'action'
  kind: StepEvidence['kind']
  // A file readback proves only that the current text was seen. A scope
  // proves enumeration only. Neither can stand in for a command result.
  proof?: 'readback' | 'scope'
  revision: number
  outcome: 'pending' | StepEvidence['outcome']
  callId?: string
  version?: string
}
export interface PlanStep {
  text: string
  status: typeof PLAN_STATUSES[number]
  id?: string
  kind?: typeof PLAN_KINDS[number]
  dependsOn?: string[]
  result?: string
  blocker?: string
  nextAction?: string
  evidence?: StepEvidence[]
  attempts?: string[]
  files?: string[]
  targets?: string[]
  obligations?: StepObligation[]
}

export const MAX_PLAN_STEPS = 128

export function isAgentPlan(value: unknown, limit = 12, externalDependencies = false): value is PlanStep[] {
  return Array.isArray(value) && value.length > 0 && value.length <= limit &&
    value.every(step => step && typeof step.text === 'string' && step.text.trim() &&
      step.text.length <= 160 && PLAN_STATUSES.includes(step.status) &&
      (step.id === undefined || (typeof step.id === 'string' && /^[a-zA-Z0-9_-]{1,48}$/.test(step.id))) &&
      (step.kind === undefined || PLAN_KINDS.includes(step.kind)) &&
      (step.targets === undefined || (Array.isArray(step.targets) && step.targets.length <= 64 &&
        step.targets.every((t: unknown) => typeof t === 'string' && t.trim() && t.length <= 500))) &&
      (step.dependsOn === undefined || (Array.isArray(step.dependsOn) && step.dependsOn.length <= 11 &&
        step.dependsOn.every((id: unknown) => typeof id === 'string' && id !== step.id && (externalDependencies || value.some(s => s?.id === id))))) &&
      [step.result, step.blocker, step.nextAction].every(t => t === undefined || (typeof t === 'string' && t.length <= 320))) &&
    new Set(value.filter(s => s.id).map(s => s.id)).size === value.filter(s => s.id).length &&
    value.filter(step => step.status === 'in_progress').length <= 1
}

export function nextPlanStep(steps: PlanStep[]): PlanStep | undefined {
  const ready = (s: PlanStep) => !s.dependsOn?.some(id => !steps.some(p => p.id === id && p.status === 'completed'))
  return steps.find(s => s.status === 'in_progress' && ready(s)) ?? steps.find(s => s.status === 'pending' && ready(s))
}

export interface PlanTotals { completed: number; total: number }

export function planTotals(steps: PlanStep[]): PlanTotals {
  return { completed: steps.filter(s => s.status === 'completed').length, total: steps.length }
}

export function isPlanTotals(value: unknown, visible: PlanStep[]): value is PlanTotals {
  if (!value || typeof value !== 'object') return false
  const { completed, total } = value as PlanTotals
  const shown = planTotals(visible)
  return Number.isInteger(total) && total >= shown.total && total <= MAX_PLAN_STEPS &&
    Number.isInteger(completed) && completed >= shown.completed && completed - shown.completed <= total - shown.total
}

export function planProgress(steps: PlanStep[], totals = planTotals(steps)): string {
  return `${totals.completed} из ${totals.total}`
}
