import { lstat } from 'node:fs/promises'
import { PLAN_KINDS, planProgress, planTotals, type PlanStep } from '../../../shared/agentPlan'
import { activeStep, allPlanSteps, isReadbackStep, planForModel, planQueue, recheckPlanReadbacks, setNext } from '../core/PlanProgress'
import { editPlan, PLAN_OPERATIONS, planActions, validatePlanChecks, validatePlanRequest,
  type PlanAction, type PlanIssue, type PlanRequest, type RejectedAction } from '../core/PlanEdits'
import { isPlanScopeTarget } from '../core/PlanScope'
import { bindChangedFileReadback, requestsChangedFiles } from '../core/ChangedFileReadback'
import { resolveWorkspacePath } from '../core/agentWorkspacePath'
import type { AgentTaskState, Blackboard } from '../core/Blackboard'
import { ToolBase, type ToolExecutionPolicy, type ToolParameterDef, type ToolResult } from '../core/ToolBase'
import { planChecks } from '../core/CheckSpec'
import { parseToolArgs } from './fs/fsShared'

function capabilities(board: Blackboard) {
  const config = board.getArtifact<{ planMode?: boolean; accessMode?: string; sandbox?: { profile?: string } }>('config')
  const proposed = !!config?.planMode
  const readOnly = proposed || config?.accessMode === 'read-only' || config?.sandbox?.profile === 'read-only' || !!board.getArtifact('readOnlyMode')
  const tools = board.getArtifact<ReadonlySet<string>>('availableTools')
  const has = (tool: string) => !!tools?.has(tool)
  return { proposed, readOnly, has,
    runner: !readOnly && ['verify', 'terminal'].find(has),
    editor: !readOnly && ['edit_file', 'apply_patch', 'write_file'].find(has) }
}

function missingProof(step: PlanStep, plan: PlanStep[], tools: ReturnType<typeof capabilities>): PlanIssue {
  const unmet = step.dependsOn?.filter(id => !plan.some(s => s.id === id && s.status === 'completed'))
  if (unmet?.length) return { code: 'dependency_pending', reason: 'сначала заверши ' + unmet.join(', ') + '.' }
  const missing = step.obligations?.filter(o => o.outcome !== 'ok') ?? []
  const last = step.evidence?.findLast(e => e.kind === step.kind)
  const target = missing[0]
  const outcome = target?.outcome ?? last?.outcome
  const detail = target ? 'нет подтверждения для ' + missing.slice(0, 5).map(o => o.target + ' (' + o.outcome + ')').join(', ') + '.'
    : !last ? 'нет действия типа ' + step.kind + ' на этом шаге.' : last.tool + ' — ' + last.outcome + '.'
  let action: string | undefined
  if (step.kind === 'edit' && step.targets?.some(isPlanScopeTarget)) {
    action = (tools.has('find_files') && target && isPlanScopeTarget(target.target) ? 'Получи полный список через find_files. ' : '') +
      'Сверь границы задачи. Не меняй файл ради плана. Если маска шире разрешённых правок, укажи block с причиной.'
  } else if (target && (target.proof === 'scope' ||
      (target.kind !== 'check' || target.proof === 'readback') && isPlanScopeTarget(target.target))) {
    if (tools.has('find_files') && tools.has('read_file')) {
      action = 'Получи полный список через find_files по указанной маске или каталогу (pattern="**/*", limit=500).'
    }
  } else if (target?.proof === 'readback' || step.kind === 'research' || requestsChangedFiles(step)) {
    if (tools.has('read_file')) action = 'Прочитай текущую версию нужных файлов через read_file.'
    else if (!target && tools.has('grep_files')) action = 'Проведи поиск через grep_files.'
  } else if (step.kind === 'check') {
    if (outcome === 'running') {
      if (tools.has('terminal')) action = 'Дождись результата через terminal(action="read").'
      else if (tools.has('verify')) action = 'Сверь результат через verify(action="status").'
    } else if (tools.runner) action = 'Запусти требуемую команду через ' + tools.runner + ' в нужной папке.'
    else if (!tools.readOnly && tools.has('discover_tools')) action = 'Найди инструмент запуска проверок через discover_tools.'
  } else if (step.kind === 'edit' && tools.editor) {
    action = 'Сверь текущее содержимое и внеси через ' + tools.editor + ' только недостающие правки.'
  }
  if (!action) action = 'Если выполнить шаг невозможно, укажи block с конкретным reason.'
  return { code: 'evidence_' + (outcome ?? 'missing'), reason: detail + ' ' + action }
}

function report(state: AgentTaskState | undefined, planUpdated: boolean, applied: PlanAction[], rejected: RejectedAction[],
  previousOwner?: string): ToolResult {
  const currentRevision = state?.planRevision ?? 0
  const plan = state ? allPlanSteps(state) : []
  const visible = planForModel(state?.plan ?? []).map(step => step.dependsOn ? { ...step,
    dependsOn: step.dependsOn.filter(id => state?.plan?.some(s => s.id === id)) } : step)
  const next = activeStep(state)
  const queue = state && planQueue(state)
  const success = planUpdated && !rejected.length
  const heading = success ? 'План обновлён.' : applied.length ? 'Принята часть изменений.' : 'Запрошенные изменения не применены.'
  const describe = ({ op, id }: PlanAction) => op + ' ' + id
  // Invalid requests can reject a whole batch for the same reason. Explain
  // it once to the model while keeping per-operation diagnostics in data.
  const reasons = new Map<string, string[]>()
  for (const item of rejected) {
    const names = reasons.get(item.reason) ?? []
    names.push(describe(item))
    reasons.set(item.reason, names)
  }
  const refusal = [...reasons].map(([reason, names]) => names.join(', ') + ': ' + reason)
  return {
    success, error: !success,
    formattedContent: heading + ' currentRevision=' + currentRevision + '. Выполнено ' + planProgress(plan) + '.' +
      ' applied=[' + applied.map(describe).join(', ') + '] rejected=[' + refusal.join(' | ') + ']' +
      (queue ? ' В очереди ' + queue.count + '.' : '') +
      (rejected.length && previousOwner ? ' До обновления активен ' + previousOwner + '.' : '') +
      (next ? ' В работе: ' + next.id + ' — ' + next.text + '.' : ''),
    data: { planUpdated, currentRevision, applied, rejected, activeStep: next?.id, plan: visible, planTotals: planTotals(plan),
      planRevision: currentRevision, toolIcon: 'plan' }
  }
}

function refuse(state: AgentTaskState | undefined, request: PlanRequest | null, issue: PlanIssue, invalidated = false): ToolResult {
  return report(state, invalidated, [], planActions(request).map(action => ({ ...action, ...issue })))
}

// A label for the whole workspace can otherwise become a literal file
// obligation that no actual read will satisfy. Never rewrite a path or
// reinterpret an existing obligation after its file has disappeared.
async function ambiguousRoot(board: Blackboard, state: AgentTaskState, before: PlanStep[],
  plan: PlanStep[], tools: ReturnType<typeof capabilities>): Promise<PlanIssue | undefined> {
  if (tools.proposed || !(tools.has('find_files') || tools.has('read_file')) ||
      !board.getArtifact<{ workspacePath?: string }>('config')?.workspacePath?.trim()) return
  for (const step of plan) {
    if (step.kind !== 'research' || step.targets?.length !== 1) continue
    const name = step.targets[0]
    if (!/^(workspace|project)$/i.test(name) || before.some(old => old.targets?.includes(name)) ||
        [state.goal, ...(state.userCorrections ?? [])].some(text => text.toLowerCase().includes(name.toLowerCase()))) continue
    try {
      await lstat(resolveWorkspacePath(board, name).absPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue
      return { code: 'ambiguous_root', reason: name + ' — буквальный путь, такого объекта нет. ' +
        (tools.has('find_files') && tools.has('read_file')
          ? 'Для всего корня укажи targets=["."] и получи полный список через find_files. ' : '') +
        'Для выборочного исследования опусти пока неизвестные targets. Для буквального имени укажи "./' + name + '".' }
    }
  }
}

export class UpdatePlanTool extends ToolBase {
  get name() { return 'update_plan' }
  get description() { return '0 then currentRevision. Each entry needs op,id. add(text,kind,targets), complete(result ≤320), block(reason), mergeInto(into,reason), supersede(reason, no checks).' }
  getPlanningDefinition() {
    return { description: 'Replace the proposed checklist for this task.', parameters: {
      steps: { type: 'array', required: true, minItems: 1, maxItems: 12, items: {
        type: 'object', required: ['text', 'status'], properties: {
          text: { type: 'string', maxLength: 160 },
          id: { type: 'string', maxLength: 48 },
          kind: { type: 'string', enum: PLAN_KINDS },
          targets: { type: 'array', items: { type: 'string' } },
          dependsOn: { type: 'array', items: { type: 'string' } },
          status: { type: 'string', enum: ['pending'] }
        }
      } }
    } }
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      expectedRevision: { type: 'integer', required: true },
      operations: { type: 'array', required: true, minItems: 1, maxItems: 32, items: {
        type: 'object', required: ['op', 'id'], properties: {
          op: { type: 'string', enum: PLAN_OPERATIONS }, id: { type: 'string' },
          text: { type: 'string', maxLength: 160 }, kind: { type: 'string', enum: PLAN_KINDS },
          targets: { type: 'array', items: { type: 'string' } },
          dependsOn: { type: 'array', items: { type: 'string' } },
          result: { type: 'string', maxLength: 320 }, into: { type: 'string' }, reason: { type: 'string' }
        }
      } },
      checkSpecs: { type: 'array', maxItems: 8, description: 'Test commands only. Relative cwd.',
        items: { type: 'object', required: ['command'], properties: {
          command: { type: 'string' }, cwd: { type: 'string' }, replaces: { type: 'string' }, reason: { type: 'string' }
        } } }
    }
  }

  getDisplayInfo() { return { label: 'Обновляю план' } }
  getExecutionPolicy(): ToolExecutionPolicy {
    return { domain: 'meta', mutates: false, parallelSafe: false, cacheable: false }
  }

  validate(raw: string): string | null {
    const args = parseToolArgs(raw)
    return validatePlanRequest(args) ?? validatePlanChecks(args!)
  }

  validationFailure(raw: string, board: Blackboard, reason: string): ToolResult {
    const request = parseToolArgs(raw)
    const state = board.getTaskState()
    const currentRevision = state?.planRevision ?? 0
    const invalidChecks = request && !validatePlanRequest(request)
    const stale = Number.isSafeInteger(request?.expectedRevision) && request?.expectedRevision !== currentRevision
    if (stale) reason = 'Редакция устарела. Используй expectedRevision=' + currentRevision + '. ' + reason
    if (invalidChecks) {
      reason += capabilities(board).runner ? ' Если команды не нужны, опусти checks и checkSpecs.'
        : ' Если нужны только файлы, опусти checks и checkSpecs и укажи пути в targets.'
    }
    return refuse(state, request, { code: stale ? 'stale_revision' : invalidChecks ? 'invalid_checks' : 'invalid_request', reason })
  }

  async execute(raw: string, board: Blackboard): Promise<ToolResult> {
    const error = this.validate(raw)
    if (error) return this.validationFailure(raw, board, error)
    const request = JSON.parse(raw) as PlanRequest
    const state = board.getTaskState()
    if (!state) return refuse(state, request, { code: 'missing_state', reason: 'Состояние задачи недоступно.' })
    const tools = capabilities(board)
    const before = allPlanSteps(state)
    const owner = activeStep(state)?.id
    const completing = request.operations?.some(edit => edit.op === 'complete') || request.steps?.some(step => step.status === 'completed')
    if (!tools.proposed && completing) {
      const mutations = board.getArtifact<Set<string>>('mutatedPaths')
      if (mutations?.size) bindChangedFileReadback(state, resolveWorkspacePath(board, '.').absPath, mutations)
    }
    if (!tools.proposed && completing && before.some(isReadbackStep) && await recheckPlanReadbacks(state, board)) {
      board.setTaskState(state, false)
      return refuse(state, request, { code: 'stale_readback', reason: 'Изменилась версия файла. ' +
        (tools.has('read_file') ? 'Перечитай изменённый файл через read_file.' : 'Требуется новое подтверждение чтения.') }, true)
    }
    const change = editPlan(state, request, tools.proposed)
    if ('code' in change) return refuse(state, request, change)
    const { plan, retired } = change
    const rootIssue = await ambiguousRoot(board, state, before, plan, tools)
    if (rootIssue) return refuse(state, request, rootIssue)
    const actions = planActions(request, plan)
    const count = request.operations?.length ?? request.steps!.length
    const checks = planChecks(request.checks, request.checkSpecs) ?? []
    const changedChecks: PlanAction[] = []
    if (checks.length) {
      if (tools.readOnly) return refuse(state, request, { code: 'checks_unavailable',
        reason: 'В этом режиме нельзя добавлять команды. Опусти checks и checkSpecs.' })
      const owned = new Set(state.plannedChecks)
      for (const [i, { command, replaces, reason }] of checks.entries()) {
        if (replaces && reason) {
          const index = state.acceptanceCriteria.indexOf(replaces)
          if (index < 0 || !owned.has(replaces) || state.acceptanceCriteria.includes(command)) {
            return refuse(board.getTaskState(), request, { code: 'invalid_replacement',
              reason: actions[count + i].id + ': в replaces нужна точная команда из плана, включая cwd. Новая команда должна отличаться.' })
          }
          state.acceptanceCriteria[index] = command
          owned.delete(replaces)
          ;(state.checkReplacements ??= []).push({ previous: replaces, next: command, reason })
        } else if (state.acceptanceCriteria.includes(command)) continue
        else state.acceptanceCriteria.push(command)
        owned.add(command)
        changedChecks.push(actions[count + i])
      }
      state.plannedChecks = [...owned]
    }

    const applied: PlanAction[] = []
    const rejected: RejectedAction[] = []
    for (const [i, action] of actions.slice(0, count).entries()) {
      const edit = request.operations?.[i]
      const snapshot = request.steps?.[i]
      if (edit && (edit.op === 'add' || edit.op === 'mergeInto' || edit.op === 'supersede')) {
        applied.push(action)
        continue
      }
      const step = edit ? plan.find(s => s.id === edit.id) : plan[i]
      const previous = step?.id ? before.find(s => s.id === action.id) : before[i]
      const requested = snapshot?.status ?? (edit?.op === 'activate' ? 'in_progress' : edit?.op === 'complete' ? 'completed' : 'blocked')
      const replaced = edit && request.operations?.slice(i + 1).some(later =>
        later.id === edit.id || edit.op === 'activate' && later.op === 'activate')
      if (!step || replaced) {
        rejected.push({ ...action, code: 'overridden', reason: 'статус заменён другой операцией в том же запросе.' })
      } else if (requested !== step.status && !(requested === 'pending' && step.status === 'in_progress')) {
        if (!edit && !previous) applied.push({ op: 'add', id: action.id })
        const issue = tools.proposed ? { code: 'plan_mode', reason: 'в режиме планирования допустим только pending.' }
          : requested === 'completed' && snapshot && !snapshot.result?.trim() && !previous?.result
            ? { code: 'missing_result', reason: 'для завершения нужен result.' }
            : missingProof(step, plan, tools)
        rejected.push({ ...action, ...issue })
      } else if (JSON.stringify(previous) !== JSON.stringify(step) || snapshot && before[i]?.id !== step.id) {
        applied.push(action)
      } else if (edit) {
        rejected.push({ ...action, code: 'unchanged', reason: 'шаг уже имеет этот статус и результат.' })
      }
    }
    applied.push(...changedChecks)
    const changed = changedChecks.length > 0 || retired.length !== (state.retiredSteps?.length ?? 0) ||
      JSON.stringify(plan) !== JSON.stringify(before)
    if (!changed) {
      const unreported = actions.filter(action => !rejected.some(r => r.op === action.op && r.id === action.id))
      if (!rejected.length || request.operations) for (const action of unreported) {
        rejected.push({ ...action, code: 'unchanged', reason: 'изменений нет. Продолжи работу или сообщи результат.' })
      }
      return report(state, false, [], rejected, owner)
    }
    state.planRevision = (state.planRevision ?? 0) + 1
    if (retired.length) state.retiredSteps = retired
    state.plan = plan
    delete state.queuedSteps
    setNext(state)
    if (!plan.length) delete state.plan
    board.setTaskState(state, false)
    if (changedChecks.length) board.setArtifact('planUpdatedCriteriaInRun', true, false)
    return report(state, true, applied, rejected, owner)
  }
}
