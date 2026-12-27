import { PLAN_KINDS, PLAN_STATUSES, isAgentPlan, nextPlanStep, planProgress, type PlanStep } from '../../../shared/agentPlan'
import { mergePlan, setNext } from '../core/PlanProgress'
import type { Blackboard } from '../core/Blackboard'
import { ToolBase, type ToolExecutionPolicy, type ToolParameterDef, type ToolResult } from '../core/ToolBase'
import { isVerificationCommand } from '../core/VerificationEvidence'
import { parseToolArgs } from './fs/fsShared'

export class UpdatePlanTool extends ToolBase {
  get name() { return 'update_plan' }
  get description() { return 'Full plan before work and after each step. Keep ids. Evidence tracks active step only. checks: exact verify commands.' }
  getReadOnlyDefinition() {
    const { steps } = this.parameters
    return { description: 'Replace the proposed checklist for this task.', parameters: { steps } }
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      steps: { type: 'array', required: true, minItems: 1, maxItems: 12, items: {
        type: 'object', required: ['text', 'status'], properties: {
          text: { type: 'string', maxLength: 160 },
          id: { type: 'string', maxLength: 48 },
          kind: { type: 'string', enum: PLAN_KINDS },
          dependsOn: { type: 'array', items: { type: 'string' } },
          result: { type: 'string' },
          blocker: { type: 'string' },
          nextAction: { type: 'string' },
          status: { type: 'string', enum: PLAN_STATUSES }
        }
      } },
      checks: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 8 }
    }
  }

  getDisplayInfo() { return { label: 'Обновляю план' } }
  getExecutionPolicy(): ToolExecutionPolicy {
    return { domain: 'meta', mutates: false, parallelSafe: false, cacheable: false }
  }

  validate(raw: string): string | null {
    const args = parseToolArgs(raw)
    if (!isAgentPlan(args?.steps)) return 'Нужны 1–12 шагов с text до 160 символов и status. Активным может быть один шаг.'
    if (!this.acyclic(args.steps)) return 'В плане есть циклическая зависимость.'
    if (args.checks !== undefined && (!Array.isArray(args.checks) || !args.checks.length || args.checks.length > 8 ||
      !args.checks.every(c => typeof c === 'string' && c.length <= 500 && isVerificationCommand(c)))) {
      return 'Укажите до 8 проверяемых команд, например npm test, либо опустите checks.'
    }
    return null
  }

  private acyclic(steps: PlanStep[]): boolean {
    const ready = new Set<string>()
    for (let i = 0; i < steps.length; i++) {
      for (const step of steps) if (step.id && step.dependsOn?.every(id => ready.has(id)) !== false) ready.add(step.id)
    }
    return steps.every(step => !step.id || ready.has(step.id))
  }

  async execute(raw: string, board: Blackboard): Promise<ToolResult> {
    const error = this.validate(raw)
    if (error) return { error: true, formattedContent: error }
    const { steps, checks } = JSON.parse(raw) as { steps: PlanStep[]; checks?: string[] }
    const state = board.getTaskState()
    if (!state) return { error: true, formattedContent: 'Состояние задачи недоступно.' }
    const config = board.getArtifact<{ planMode?: boolean; accessMode?: string }>('config')
    const plan = mergePlan(state, steps, !!config?.planMode)
    if (!isAgentPlan(plan) || !this.acyclic(plan)) return { error: true, formattedContent: 'Проверьте зависимости и идентификаторы шагов.' }
    if (checks && !config?.planMode && config?.accessMode !== 'read-only') {
      state.acceptanceCriteria = [...new Set<string>([...state.acceptanceCriteria, ...checks.map((c: string) => c.trim())])]
      board.setArtifact('planUpdatedCriteriaInRun', true, false)
    }
    const adjusted = plan.some((s, i) => s.status !== steps[i].status)
    const next = config?.planMode ? undefined : nextPlanStep(plan)
    if (next) next.status = 'in_progress'
    if (JSON.stringify(plan) !== JSON.stringify(state.plan)) {
      state.planRevision = (state.planRevision ?? 0) + 1
    }
    state.plan = plan
    setNext(state)
    board.setTaskState(state, false)
    return {
      success: true, formattedContent: `План обновлён. Выполнено ${planProgress(plan)}.` +
        (adjusted ? ' Статусы скорректированы. Для завершения нужны итог и подтверждение, для начала должны быть выполнены зависимости.' : '') +
        (next?.status === 'in_progress' ? ` В работе: ${next.text}. После выполнения вызови update_plan с result.` : ''),
      data: { planUpdated: true, plan: board.getTaskState()?.plan, planRevision: state.planRevision, toolIcon: 'plan' }
    }
  }
}
