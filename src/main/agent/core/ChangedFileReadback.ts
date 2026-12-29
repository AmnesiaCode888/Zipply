import * as path from 'node:path'
import type { PlanStep } from '../../../shared/agentPlan'
import type { AgentTaskState } from './Blackboard'
import { activeStep, allPlanSteps, incompleteReadback, isReadbackTarget, readbackCommand, readbackVerb } from './PlanProgress'
import { isPlanScopeTarget } from './PlanScope'
import { parseCheckSpec } from './CheckSpec'

const changedFiles = /(?:измен[её]н|исправлен|обновл[её]н|отредактирован)\p{L}*\s+файл|\b(?:changed|edited|updated|modified|written)\s+files?\b/iu

// Accept only a literal readback instruction. Generic verification and
// compound checks stay strict, even when the file targets were omitted.
function pureReadback(step: PlanStep): boolean {
  const label = step.text
  if (!readbackVerb.test(label)) return false
  if (/(?:\b(?:test\w*|lint\w*|build|run|execute|typecheck|npm|pnpm|yarn|pytest|npx|tsc|cargo|jest|vitest)\b|тест|сборк|команд|запуст|запуск|собра[тн]|линт|прогон|[;&|])/iu.test(label)) return false
  if (readbackCommand(label)) return false
  return !step.targets?.some(t => !isReadbackTarget(t) || isPlanScopeTarget(t))
}

// A dependent post-edit readback can be mislabeled as research/other.
// Recognize a literal list only when the entire object of the verb consists
// of unambiguous relative files. Never drop an unknown or executable member.
export function normalizeReadback(step: PlanStep, plan: PlanStep[]): void {
  if (step.kind === 'edit' || !step.dependsOn?.some(id => plan.some(s => s.id === id && s.kind === 'edit')) ||
      !pureReadback(step)) return
  if (!changedFiles.test(step.text)) {
    const list = step.text.replace(readbackVerb, '').replace(/^(?:файлы?|files?)\s+/iu, '')
      .split(/\s+(?:и\s+(?:провер|свер|подтверд)|and\s+(?:check|confirm|compare|verify)\b)/iu, 1)[0]
      .replace(/[.!?]$/u, '').replace(/["'«»\x60]/gu, '')
    const paths = list.split(/\s*(?:,|\s+(?:и|and)\s+)\s*/iu)
    if (!paths.every(t => /^[\p{L}\p{N}_.@/-]+$/u.test(t) && isReadbackTarget(t) && !isPlanScopeTarget(t))) return
    step.targets = [...new Set([...(step.targets ?? []), ...paths])]
  }
  step.kind = 'check'
}

export function requestsChangedFiles(step: PlanStep): boolean {
  if (step.kind !== 'check' || !changedFiles.test(step.text) || step.obligations?.some(o => o.proof === 'scope')) return false
  // A command observed or merged into the step adds a requirement. It
  // must not freeze the set of files while more edits are still possible.
  const targets = step.targets?.filter(t => !parseCheckSpec(t, '', 1))
  if (targets?.length && !/(?:все\S*\s|all\b)/iu.test(step.text)) return false
  const command = readbackCommand(step.text)
  if (command) return !incompleteReadback(step, command) && !targets?.some(isPlanScopeTarget)
  return pureReadback({ ...step, targets })
}

/** Called when a step becomes active and before its first read. Keep these
 * obligations on the journal, including any from a resumed editing step. */
export function bindChangedFileReadback(state: AgentTaskState, workspace: string, mutations: ReadonlySet<string>): boolean {
  const step = activeStep(state)
  if (state.planMode || !step || !requestsChangedFiles(step)) return false
  const files = new Set<string>()
  for (const edit of allPlanSteps(state)) {
    if (edit.kind !== 'edit' || edit.status !== 'completed') continue
    for (const proof of edit.obligations ?? []) {
      if (proof.kind === 'edit' && proof.callId && proof.outcome === 'ok' && !proof.proof) {
        files.add(path.resolve(workspace, proof.target))
      }
    }
  }
  if (!files.size) return false
  for (const file of mutations) files.add(file)
  const targets = [...files].map(file => path.relative(workspace, file).replace(/\\/g, '/'))
  // A path observed on a real write is already disambiguated, including
  // extensionless files and scripts. It cannot certify a command by name.
  const known = new Set(step.obligations?.filter(o => o.proof === 'readback').map(o => path.resolve(workspace, o.target)))
  const fresh = targets.filter(t => !known.has(path.resolve(workspace, t)))
  if (fresh.some(t => !t || t === '..' || t.startsWith('../') || path.isAbsolute(t))) {
    // An unsupported new member cannot leave old partial proof sufficient.
    for (const o of step.obligations ?? []) if (o.proof === 'readback') o.outcome = 'stale'
    return false
  }
  if (!fresh.length) return false
  for (const target of fresh) {
    ;(step.obligations ??= []).push({ kind: 'check', source: 'action', proof: 'readback', target,
      revision: state.planRevision ?? 0, outcome: 'pending' })
  }
  return true
}
