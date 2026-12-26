export const PLAN_STATUSES = ['pending', 'in_progress', 'completed', 'blocked'] as const
export const PLAN_KINDS = ['research', 'edit', 'check', 'other'] as const
export interface StepEvidence {
  callId: string
  tool: string
  kind: typeof PLAN_KINDS[number]
  outcome: 'ok' | 'failed' | 'running' | 'stale'
  source?: string
  read?: { path: string; version: string; digest: string }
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
}

export function isAgentPlan(value: unknown): value is PlanStep[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 12 &&
    value.every(step => step && typeof step.text === 'string' && step.text.trim() &&
      step.text.length <= 160 && PLAN_STATUSES.includes(step.status) &&
      (step.id === undefined || (typeof step.id === 'string' && /^[a-zA-Z0-9_-]{1,48}$/.test(step.id))) &&
      (step.kind === undefined || PLAN_KINDS.includes(step.kind)) &&
      (step.dependsOn === undefined || (Array.isArray(step.dependsOn) && step.dependsOn.length <= 11 &&
        step.dependsOn.every((id: unknown) => typeof id === 'string' && id !== step.id && value.some(s => s?.id === id)))) &&
      [step.result, step.blocker, step.nextAction].every(t => t === undefined || (typeof t === 'string' && t.length <= 320))) &&
    new Set(value.filter(s => s.id).map(s => s.id)).size === value.filter(s => s.id).length &&
    value.filter(step => step.status === 'in_progress').length <= 1
}

export function nextPlanStep(steps: PlanStep[]): PlanStep | undefined {
  const ready = (s: PlanStep) => !s.dependsOn?.some(id => !steps.some(p => p.id === id && p.status === 'completed'))
  return steps.find(s => s.status === 'in_progress' && ready(s)) ?? steps.find(s => s.status === 'pending' && ready(s))
}

export function planProgress(steps: PlanStep[]): string {
  return `${steps.filter(s => s.status === 'completed').length} из ${steps.length}`
}
