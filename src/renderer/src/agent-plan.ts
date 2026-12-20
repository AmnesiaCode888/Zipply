import { isAgentPlan, planProgress, type PlanStep } from '../../shared/agentPlan'

const labels = {
  pending: 'Предстоит', in_progress: 'В работе', completed: 'Готово', blocked: 'Заблокировано'
}
const snapshots = new WeakMap<HTMLElement, PlanStep[]>()

export function readPlanSnapshot(stage: HTMLElement): PlanStep[] | undefined {
  return snapshots.get(stage)
}

/** The first plan owns the turn's checklist. Updating its list preserves focus and disclosure state. */
export function showPlanSnapshot(stage: HTMLElement, steps: unknown): boolean {
  if (!isAgentPlan(steps)) return false
  const turn = stage.closest('.chat-turn')
  let details = turn?.querySelector<HTMLDetailsElement>('.agent-plan')
  if (!details) {
    const card = stage.querySelector('.activity-card')
    if (!card) return false
    details = document.createElement('details')
    details.open = true
    details.className = 'agent-plan'
    const summary = document.createElement('summary')
    summary.textContent = 'План работы'
    const count = document.createElement('span')
    count.setAttribute('aria-live', 'polite')
    summary.append(count)
    details.append(summary, document.createElement('ol'))
    card.prepend(details)
  }
  snapshots.set(details.closest<HTMLElement>('.activity-stage') ?? stage, steps)
  details.querySelector('summary span')!.textContent = planProgress(steps)
  const list = document.createDocumentFragment()
  for (const step of steps) {
    const item = document.createElement('li')
    item.dataset.state = step.status
    const status = document.createElement('span')
    status.className = 'agent-step-mark'
    status.title = labels[step.status]
    status.setAttribute('role', 'img')
    status.setAttribute('aria-label', status.title)
    const text = document.createElement('span')
    text.textContent = step.text
    item.append(status, text)
    list.append(item)
  }
  details.querySelector('ol')!.replaceChildren(list)
  return true
}
