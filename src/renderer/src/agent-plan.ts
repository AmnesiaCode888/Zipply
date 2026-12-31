import { isAgentPlan, isPlanTotals, planProgress, type PlanStep, type PlanTotals } from '../../shared/agentPlan'
import { bindPlanDisclosure, updatePlanRows } from './agent-plan-motion'
import { rollText } from './text-reel'

const labels = {
  pending: 'Предстоит', in_progress: 'В работе', completed: 'Готово', blocked: 'Заблокировано'
}
const paths = {
  chevron: 'M7.5 5l5 5-5 5',
  completed: 'M5 10l3.35 3.4L15 6.6',
  blocked: 'M7.5 6.5v7M12.5 6.5v7',
  in_progress: '',
  pending: ''
}

function planIcon(name: keyof typeof paths): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 20 20')
  svg.setAttribute('aria-hidden', 'true')
  if (name === 'in_progress') {
    for (const x of [5, 10, 15]) {
      const dot = document.createElementNS(ns, 'circle')
      dot.setAttribute('cx', String(x))
      dot.setAttribute('cy', '10')
      dot.setAttribute('r', '1.4')
      svg.append(dot)
    }
  }
  if (paths[name]) {
    const path = document.createElementNS(ns, 'path')
    path.setAttribute('d', paths[name])
    if (name === 'completed') path.setAttribute('pathLength', '1')
    svg.append(path)
  }
  return svg
}

function syncStep(item: HTMLLIElement, step: PlanStep): void {
  if (!item.childElementCount) {
    const status = document.createElement('span')
    status.className = 'agent-step-mark'
    status.setAttribute('role', 'img')
    const copy = document.createElement('span')
    const title = document.createElement('span')
    title.className = 'agent-step-title'
    copy.append(title)
    item.append(status, copy)
  }
  if (item.dataset.state !== step.status) {
    item.dataset.state = step.status
    const status = item.firstElementChild as HTMLElement
    status.title = labels[step.status]
    status.setAttribute('aria-label', status.title)
    status.replaceChildren(planIcon(step.status))
  }
  const copy = item.lastElementChild!
  const title = copy.firstElementChild as HTMLElement
  if (title.textContent !== step.text) title.textContent = step.text
  let ink = copy.querySelector<HTMLElement>('.agent-step-ink')
  if (step.status === 'completed') {
    if (!ink) {
      ink = document.createElement('span')
      ink.className = 'agent-step-ink'
      ink.setAttribute('aria-hidden', 'true')
      title.after(ink)
    }
    // Let the browser wrap the decoration at the exact same word boundaries.
    ink.dataset.text = step.text
  } else ink?.remove()
  const note = step.status === 'blocked' ? step.blocker
    : step.status === 'completed' ? step.result
    : step.status === 'in_progress' ? step.nextAction : undefined
  const detail = copy.querySelector('.agent-step-detail')
  if (!note || note === step.text) {
    detail?.remove()
  } else if (detail?.textContent !== note) {
    const next = document.createElement('span')
    next.className = 'agent-step-detail'
    next.textContent = note
    if (detail) detail.replaceWith(next)
    else copy.append(next)
  }
}

type PlanSnapshot = { plan: PlanStep[]; planTotals?: PlanTotals }
const snapshots = new WeakMap<HTMLElement, PlanSnapshot>()

export function readPlanSnapshot(stage: HTMLElement): PlanSnapshot | undefined {
  return snapshots.get(stage)
}

/** The first plan owns the turn's checklist. Updating its list preserves focus and disclosure state. */
export function showPlanSnapshot(stage: HTMLElement, steps: unknown, totals?: unknown): boolean {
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
    const count = document.createElement('span')
    count.className = 'text-reel'
    count.setAttribute('aria-live', 'polite')
    count.setAttribute('aria-atomic', 'true')
    summary.append('План работы', count, planIcon('chevron'))
    const list = document.createElement('ol')
    const panel = document.createElement('div')
    panel.className = 'agent-plan-panel'
    panel.append(list)
    details.append(summary, panel)
    bindPlanDisclosure(details, summary, panel)
    card.prepend(details)
  }
  // Persist only visible data in the transcript. Tool evidence belongs to the run journal.
  const display = steps.map(({ text, status, result, blocker, nextAction, id }) => ({
    text, status, ...(id && { id }), ...(result && { result }), ...(blocker && { blocker }), ...(nextAction && { nextAction })
  }))
  const owner = details.closest<HTMLElement>('.activity-stage') ?? stage
  const previous = snapshots.get(owner)
  const snapshot: PlanSnapshot = { plan: display }
  if (isPlanTotals(totals, steps)) snapshot.planTotals = { completed: totals.completed, total: totals.total }
  snapshots.set(owner, snapshot)
  const count = details.querySelector<HTMLElement>('summary > span')!
  rollText(count, planProgress(steps, snapshot.planTotals),
    previous && details.isConnected && !document.hidden ? planProgress(previous.plan, previous.planTotals) : '')
  if (JSON.stringify(previous?.plan) === JSON.stringify(display)) return true
  const list = details.querySelector('ol')!
  updatePlanRows(details, list, () => {
    const rows = new Map(previous?.plan.map((step, index) => [step.id ?? index, list.children[index] as HTMLLIElement]))
    for (const [index, step] of steps.entries()) {
      const item = rows.get(step.id ?? index) ?? document.createElement('li')
      syncStep(item, step)
      if (list.children[index] !== item) list.insertBefore(item, list.children[index] ?? null)
    }
    while (list.childElementCount > steps.length) list.lastElementChild!.remove()
  })
  return true
}
