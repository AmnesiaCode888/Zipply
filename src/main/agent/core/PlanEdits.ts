import { isAgentPlan, MAX_PLAN_STEPS, nextPlanStep, type PlanStep } from '../../../shared/agentPlan'
import type { AgentTaskState } from './Blackboard'
import { parseCheckSpec, planChecks } from './CheckSpec'
import { normalizeReadback, requestsChangedFiles } from './ChangedFileReadback'
import { isPlanScopeTarget } from './PlanScope'
import { activeStep, allPlanSteps, cleanProgress, incompleteReadback, kindFor, mergePlan, stepLabel } from './PlanProgress'

export const PLAN_OPERATIONS = ['add', 'activate', 'complete', 'block', 'mergeInto', 'supersede'] as const
type Edit = Partial<PlanStep> & { op: typeof PLAN_OPERATIONS[number]; id: string; reason?: string; into?: string }
export interface PlanRequest {
  steps?: PlanStep[]
  operations?: Edit[]
  expectedRevision?: number
  checks?: unknown
  checkSpecs?: unknown
}

export interface PlanAction { op: string; id: string }
export interface PlanIssue { code: string; reason: string }
export type RejectedAction = PlanAction & PlanIssue
const issue = (code: string, reason: string): PlanIssue => ({ code, reason })
const mixedReadback = () => issue('mixed_readback',
  'Раздели перечитывание файлов и запуск команды на два шага либо укажи kind=check и обе цели в targets, включая точную команду и cwd.')

// Also used for malformed requests. Never echo arbitrary input or command text
// in an operation identifier (e.g. a mistakenly supplied API key).
export function planActions(request: PlanRequest | null, merged?: PlanStep[]): PlanAction[] {
  const actions: PlanAction[] = []
  const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,48}$/.test(id)
  if (Array.isArray(request?.operations)) {
    for (const [i, edit] of request.operations.slice(0, 32).entries()) {
      actions.push({ op: PLAN_OPERATIONS.includes(edit?.op) ? edit.op : 'operation',
        id: validId(edit?.id) ? edit.id : 'operations[' + i + ']' })
    }
  }
  if (Array.isArray(request?.steps)) {
    for (const [i, step] of request.steps.slice(0, 12).entries()) {
      actions.push({ op: 'steps', id: merged?.[i]?.id ?? (validId(step?.id) ? step.id : 'steps[' + i + ']') })
    }
  }
  for (const op of ['checks', 'checkSpecs'] as const) {
    const values = request?.[op]
    const count = Array.isArray(values) ? Math.min(values.length, 8) : Number(values !== undefined)
    for (let i = 0; i < count; i++) actions.push({ op, id: op + '[' + i + ']' })
  }
  return actions.length ? actions : [{ op: 'request', id: 'update_plan' }]
}

export function validatePlanChecks(request: PlanRequest): string | null {
  const { checks, checkSpecs } = request
  if (checks !== undefined && !Array.isArray(checks)) return 'checks должен быть массивом команд, например ["npm test"].'
  if (checkSpecs !== undefined && !Array.isArray(checkSpecs)) return 'checkSpecs должен быть массивом объектов, например [{"command":"npm test","cwd":"web"}].'
  if ((checks?.length ?? 0) + (checkSpecs?.length ?? 0) > 8) return 'Укажите не более 8 команд суммарно в checks и checkSpecs.'
  // Empty optional arrays add no checks. Never drop a malformed non-empty item.
  for (const [i, item] of (checks ?? []).entries()) {
    if (!planChecks([item], undefined)) return 'checks[' + i + '] должен быть командой, например "npm test" или "in web: npm test".'
  }
  for (const [i, item] of (checkSpecs ?? []).entries()) {
    if (!planChecks(undefined, [item])) return 'checkSpecs[' + i + '] требует команду проверки и относительный cwd, например {"command":"npm test","cwd":"web"}. Для замены нужны точный replaces и reason.'
  }
  return null
}

function acyclic(steps: PlanStep[]): boolean {
  const ready = new Set<string>()
  for (let i = 0; i < steps.length; i++) {
    for (const step of steps) if (step.id && step.dependsOn?.every(id => ready.has(id)) !== false) ready.add(step.id)
  }
  return steps.every(step => !step.id || ready.has(step.id))
}

// An unknown key on an add could silently discard a dependency or turn a
// mandatory check into generic research. Existing step snapshots and journals
// keep their richer format. Older callers also sent a status or reason on add.
const addFields = new Set(['op', 'id', 'text', 'kind', 'targets', 'dependsOn', 'status', 'reason'])

export function validatePlanRequest(args: Record<string, unknown> | null): string | null {
  if (!args || (args.steps === undefined) === (args.operations === undefined)) return 'Передайте steps или operations.'
  if (args.operations !== undefined || args.expectedRevision !== undefined) {
    if (!Number.isSafeInteger(args.expectedRevision) || Number(args.expectedRevision) < 0) return 'Укажите текущую expectedRevision (0 для нового плана).'
  }
  if (args.steps !== undefined) {
    if (!isAgentPlan(args.steps)) return 'Нужны 1–12 шагов с text до 160 символов и status. Активным может быть один шаг.'
    return acyclic(args.steps) ? null : 'В плане есть циклическая зависимость.'
  }
  if (!Array.isArray(args.operations) || !args.operations.length || args.operations.length > 32) return 'Нужны 1–32 операции.'
  for (const [i, edit] of args.operations.entries()) {
    const field = 'operations[' + i + ']'
    if (!PLAN_OPERATIONS.includes(edit?.op) || typeof edit.id !== 'string' || !/^[a-zA-Z0-9_-]{1,48}$/.test(edit.id)) {
      return field + ' требует допустимые op и id шага.'
    }
    const reason = edit.op === 'complete' ? edit.result : edit.reason
    if (!['add', 'activate'].includes(edit.op) && (typeof reason !== 'string' || !reason.trim() || reason.length > 320)) {
      return field + ' (' + edit.id + ') требует ' + (edit.op === 'complete' ? 'result' : 'reason') + ' до 320 символов.'
    }
    if (edit.op === 'add') {
      if (Object.keys(edit).some(k => !addFields.has(k))) {
        return field + ' содержит неизвестное поле. Для add передай op, id, text, kind, targets и dependsOn. ' +
          'Неизвестные targets опусти. Команды checks или checkSpecs указывай на верхнем уровне.'
      }
      if (!isAgentPlan([{ ...edit, status: 'pending' }], 1, true)) {
        return field + ' (' + edit.id + ') требует text до 160 символов. Проверь kind, targets и dependsOn.'
      }
    }
    if (edit.op === 'mergeInto' && (typeof edit.into !== 'string' || !/^[a-zA-Z0-9_-]{1,48}$/.test(edit.into) || edit.id === edit.into)) {
      return field + ' требует другой целевой шаг в into.'
    }
  }
  return null
}

type Change = { plan: PlanStep[]; retired: NonNullable<AgentTaskState['retiredSteps']> }

// A glob on an edit step is a commitment to edit *every* member. Do not
// accept that commitment before a content-based filter has been applied.
const filtersEdits = /(?:подходящ\p{L}*\s+(?:\S+-)?файл|удовлетворяющ\p{L}*\s+услови|только\s+(?:для|в\s+тех|если)\s+|\b(?:eligible\s+files?|only\s+(?:if|where|for|in\s+files)|files?\s+(?:where|whose|with))\b)/iu

function ambiguousScope(step: PlanStep, old: PlanStep | undefined, state: AgentTaskState): boolean {
  if (!step.targets?.some(t => isPlanScopeTarget(t) && !old?.targets?.includes(t))) return false
  const kind = kindFor(step)
  if (kind === 'check') return requestsChangedFiles({ text: step.text, kind, status: 'pending' })
  return kind === 'edit' && [step.text, state.goal, state.userCorrections?.at(-1)].some(t => t && filtersEdits.test(t))
}

// Apply edits to a private copy. Validate the entire graph and the accepted
// evidence before the caller commits either the plan or verification criteria.
export function editPlan(state: AgentTaskState, request: PlanRequest, proposed: boolean): Change | PlanIssue {
  const revision = state.planRevision ?? 0
  if (request.expectedRevision !== undefined && request.expectedRevision !== revision) {
    return issue('stale_revision', 'Редакция устарела. Сверь изменения с планом и используй expectedRevision=' + revision + '.')
  }
  if (proposed && request.operations) return issue('plan_mode', 'В режиме планирования нужен список steps.')
  const before = structuredClone(allPlanSteps(state))
  const requested = structuredClone(request.steps ?? before)
  const additions = request.steps ?? request.operations?.filter(edit => edit.op === 'add') ?? []
  if (!proposed && additions.some(s => s.kind && s.kind !== 'check' && s.text && parseCheckSpec(s.text, '', 1))) {
    return issue('kind_mismatch', 'Для шага с командой проверки используй kind=check.')
  }
  if (!proposed) for (const input of additions) {
    if (!input.text) continue
    const text = stepLabel(input.text)
    const old = before.find(s => input.id ? s.id === input.id : s.text === text)
    if (incompleteReadback({ text, status: 'pending', kind: input.kind ?? old?.kind,
      targets: [...(old?.targets ?? []), ...(input.targets ?? [])] })) return mixedReadback()
  }
  const retired = [...(state.retiredSteps ?? [])]
  for (const edit of request.operations ?? []) {
    const { id, op, text, kind, dependsOn, targets, result, reason, into } = edit
    const step = requested.find(s => s.id === id)
    if (op === 'add') {
      if (step || retired.some(s => s.id === id)) return issue('duplicate_id', 'Шаг ' + id + ' уже существует или закрыт. Для новой цели нужен новый id.')
      requested.push({ id, text: text!, kind, dependsOn, targets, status: 'pending' })
      continue
    }
    if (!step) return issue('unknown_step', 'Не найден шаг ' + id + '. Используй существующий id.')
    if (op === 'activate') {
      for (const s of requested) if (s.status === 'in_progress') s.status = 'pending'
      step.status = 'in_progress'
    } else if (op === 'complete') {
      if (incompleteReadback(step)) return mixedReadback()
      step.status = 'completed'
      step.result = result
    } else if (op === 'block') {
      step.status = 'blocked'
      step.blocker = reason
    } else {
      // Older journals can contain a command only in a compound label.
      // Retiring that label would lose the command during transfer.
      if (incompleteReadback(step)) return mixedReadback()
      const transfer = op === 'mergeInto' ? requested.find(s => s.id === into) : undefined
      if (op === 'mergeInto' && !transfer) return issue('unknown_destination', 'Не найден целевой шаг ' + into + '.')
      if (transfer && kindFor(transfer) !== kindFor(step)) {
        return issue('kind_mismatch', 'Шаги ' + id + ' и ' + into + ' требуют разных подтверждений. Выполни их отдельно.')
      }
      // Discovered files remain readbacks. Promoting a filename such as
      // "pytest" to a declared target would introduce an unrelated command.
      const required = [...new Set([...(step.targets ?? []), ...(step.obligations ?? []).filter(o => o.proof !== 'readback').map(o => o.target),
        ...(kindFor(step) === 'check' && parseCheckSpec(step.text, '', 1) ? [step.text] : [])])]
      if (kindFor(step) === 'check') {
        // A model-authored reason cannot waive a verification obligation.
        // A merge must retain both checks, including old plans without targets.
        if (!transfer) return issue('check_required',
          'Проверку ' + id + ' нельзя отменить через supersede. Выполни её или укажи block с причиной.')
        if (!required.length || !transfer.targets?.length && !parseCheckSpec(transfer.text, '', 1)) {
          return issue('unscoped_check', 'Для переноса проверки нужны точные цели у обоих шагов. Выполни их отдельно.')
        }
      }
      if (transfer) {
        const original = before.find(s => s.id === transfer.id)
        const combined = [...new Set([...(transfer.targets ?? []), ...required])]
        if (combined.length) transfer.targets = combined
        // Only existing journal data can certify a transferred target. Preserve
        // the destination's own proof and carry over unresolved source failures.
        if (step.obligations?.length) {
          // A destination can itself be merged later in the same request.
          // Keep the working copy current, including newer failed proofs.
          const obligations = transfer.obligations ??= []
          for (const o of step.obligations) {
            const match = obligations.find(item => item.target === o.target && item.proof === o.proof)
            if (!match) obligations.push(o)
            else if (o.outcome !== 'ok' && o.revision >= match.revision) Object.assign(match, o)
          }
          if (original) original.obligations = structuredClone(obligations)
          // A receiver added in this batch has no journal row yet. Seed only
          // the transferred obligations, never model-supplied evidence.
          else before.push({ id: transfer.id, text: stepLabel(transfer.text), kind: kindFor(transfer), status: 'pending',
            dependsOn: transfer.dependsOn, obligations: structuredClone(obligations) })
        }
        transfer.dependsOn = [...new Set([...(transfer.dependsOn ?? []), ...(step.dependsOn ?? [])])]
        if (transfer.status === 'completed' && step.status !== 'completed') transfer.status = 'pending'
      }
      for (const item of requested) if (item.dependsOn?.includes(id)) {
        item.dependsOn = [...new Set(item.dependsOn.filter(dep => dep !== id))]
        if (transfer && item !== transfer) item.dependsOn.push(transfer.id!)
      }
      retired.push({ id, text: step.text, revision: revision + 1, reason: cleanProgress(reason!).trim(),
        ...(transfer && { into: transfer.id }), ...(required.length && { targets: required }) })
      requested.splice(requested.indexOf(step), 1)
      const index = before.findIndex(s => s.id === id)
      if (index >= 0) before.splice(index, 1)
    }
  }
  if (!proposed) {
    for (const input of requested) {
      if (input.id && retired.some(s => s.id === input.id)) return issue('retired_step', 'Шаг ' + input.id + ' закрыт. Используйте новый id.')
      const old = before.find(s => s.id && s.id === input.id)
      if (!old || old.kind === 'check') normalizeReadback(input, requested)
      if (ambiguousScope(input, old, state)) return issue('ambiguous_scope',
        'Маска в ' + input.id + ' требует обработать каждый файл. Оставь её у research. Для правки и перечитывания ' +
        'изменённых файлов опусти неизвестные targets или перечисли только отобранные пути. Не меняй неподходящие файлы.')
      if (!old) continue
      if (old.text !== stepLabel(input.text) || (input.kind && old.kind && old.kind !== input.kind)) {
        return issue('goal_changed', 'Сохрани исходные поля шага ' +
          JSON.stringify({ id: old.id, text: old.text, kind: old.kind }) + '. Уточнения пиши в result. Для другой цели используй новый id.')
      }
    }
  }
  const plan = mergePlan({ ...state, plan: before, queuedSteps: undefined }, requested, proposed)
  // Legacy snapshots can inherit an id by matching a unique label. Recheck
  // after resolution as well, so omitting the id cannot change a step's kind.
  if (!proposed && plan.some(step => {
    const old = before.find(s => s.id === step.id)
    return old && kindFor(old) !== kindFor(step)
  })) return issue('goal_changed', 'Сохрани исходный тип шага. Для другой цели используй новый id.')
  if (plan.length && (!isAgentPlan(plan, MAX_PLAN_STEPS) || !acyclic(plan))) {
    return issue('invalid_graph', 'Проверьте зависимости, идентификаторы и число шагов (до ' + MAX_PLAN_STEPS + ').')
  }
  if (!proposed) {
    // A denied completion or activation must not silently move ownership to
    // an unrelated earlier row. A successful completion advances in this edit.
    for (const [i, step] of plan.entries()) {
      if (step.status !== 'pending' || !['completed', 'in_progress'].includes(requested[i]?.status)) continue
      const old = before.find(s => s.id === step.id)
      if (old?.status === 'blocked') {
        step.status = 'blocked'
        step.blocker = old.blocker
      }
    }
    const owner = activeStep(state)
    const previous = owner && plan.find(step => step.id === owner.id)
    const next = nextPlanStep(previous?.status === 'pending' ? [previous, ...plan.filter(s => s !== previous)] : plan)
    if (next) next.status = 'in_progress'
  }
  return { plan, retired }
}
