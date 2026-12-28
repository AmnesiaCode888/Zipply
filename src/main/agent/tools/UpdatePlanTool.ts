import { PLAN_KINDS, PLAN_STATUSES, isAgentPlan, nextPlanStep, planProgress, type PlanStep } from '../../../shared/agentPlan'
import { activeStep, cleanProgress, mergePlan, setNext } from '../core/PlanProgress'
import type { Blackboard } from '../core/Blackboard'
import { ToolBase, type ToolExecutionPolicy, type ToolParameterDef, type ToolResult } from '../core/ToolBase'
import { isVerificationCommand } from '../core/VerificationEvidence'
import { parseToolArgs } from './fs/fsShared'

export class UpdatePlanTool extends ToolBase {
  get name() { return 'update_plan' }
  get description() { return 'Full plan. result: finding/change/check with exact path or command (<=320). checks: verify commands.' }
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
    // A rewritten title can be a different task. Keep the original evidence intact
    // and ask for an explicit replacement instead of silently reusing or losing it.
    if (!config?.planMode) {
      const conflicts = steps.flatMap(input => {
        const old = input.id && state.plan?.find(s => s.id === input.id)
        if (!old || !old.evidence?.length || old.text === cleanProgress(input.text).replace(/\s+/g, ' ').trim()) return []
        return [{ id: old.id, text: old.text }]
      })
      if (conflicts.length) return {
        error: true,
        formattedContent: 'План сохранён без изменений. Повтори update_plan с исходным текстом шагов ' +
          JSON.stringify(conflicts) + '. Уточнения пиши в result. Для другой цели используй новый id. Выполненные действия не повторяй.'
      }
    }
    const owner = activeStep(state)
    const plan = mergePlan(state, steps, !!config?.planMode)
    if (!isAgentPlan(plan) || !this.acyclic(plan)) return { error: true, formattedContent: 'Проверьте зависимости и идентификаторы шагов.' }
    if (checks && !config?.planMode && config?.accessMode !== 'read-only') {
      state.acceptanceCriteria = [...new Set<string>([...state.acceptanceCriteria, ...checks.map((c: string) => c.trim())])]
      board.setArtifact('planUpdatedCriteriaInRun', true, false)
    }
    const adjusted = plan.filter((s, i) => s.status !== steps[i].status)
    const feedback = adjusted.length && !config?.planMode ? adjusted.map(s => {
      const last = s.evidence?.findLast(e => e.kind === s.kind)
      const unmet = s.dependsOn?.filter(id => !plan.some(p => p.id === id && p.status === 'completed'))
      if (unmet?.length) return `${s.id}: сначала заверши ${unmet.join(', ')}.`
      if (!last) return `${s.id}: нет действия типа ${s.kind} на этом шаге.`
      if (last.outcome !== 'ok') return `${s.id}: ${last.tool} — ${last.outcome}.`
      return `${s.id}: проверь последнее действие и передай result.`
    }).join(' ') : ''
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
        (feedback ? ' Статусы скорректированы. ' + feedback +
          (owner ? ` До обновления активен ${owner.id}.` : '') +
          ' Не повторяй правки. Если два шага выполнены вместе, укажи общий итог на шаге с подтверждениями и убери только дублирующий пункт.' : '') +
        (next?.status === 'in_progress' ? ` В работе: ${next.id} — ${next.text}. До следующего шага вызови update_plan с result.` : ''),
      data: { planUpdated: true, plan: board.getTaskState()?.plan, planRevision: state.planRevision, toolIcon: 'plan' }
    }
  }
}
