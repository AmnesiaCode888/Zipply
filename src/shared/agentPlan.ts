export const PLAN_STATUSES = ['pending', 'in_progress', 'completed', 'blocked'] as const
export interface PlanStep {
  text: string
  status: typeof PLAN_STATUSES[number]
}

export function isAgentPlan(value: unknown): value is PlanStep[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 12 &&
    value.every(step => step && typeof step.text === 'string' && step.text.trim() &&
      step.text.length <= 160 && PLAN_STATUSES.includes(step.status)) &&
    value.filter(step => step.status === 'in_progress').length <= 1
}

export function planProgress(steps: PlanStep[]): string {
  return `${steps.filter(s => s.status === 'completed').length} из ${steps.length}`
}
