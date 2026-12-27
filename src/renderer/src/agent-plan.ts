import { isAgentPlan, planProgress, type PlanStep } from '../../shared/agentPlan'

const labels = {
  pending: 'Предстоит', in_progress: 'В работе', completed: 'Готово', blocked: 'Заблокировано'
}
const paths = {
  plan: 'M1.5 4l1.5 1.5L5.5 2.7M9 4.25h9M1.5 10l1.5 1.5 2.5-2.8M9 10.25h9M2.5 16h2M9 16h9',
  chevron: 'M7.5 5l5 5-5 5',
  completed: 'M6 10l2.7 2.7 5.5-5.6',
  blocked: 'M8 7.5v5M12 7.5v5',
  in_progress: 'M6 10a4 4 0 1 0 8 0 4 4 0 1 0-8 0',
  pending: ''
}

function planIcon(name: keyof typeof paths): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 20 20')
  svg.setAttribute('aria-hidden', 'true')
  if (name !== 'plan' && name !== 'chevron') {
    const circle = document.createElementNS(ns, 'circle')
    circle.setAttribute('cx', '10')
    circle.setAttribute('cy', '10')
    circle.setAttribute('r', '8')
    svg.append(circle)
  }
  if (paths[name]) {
    const path = document.createElementNS(ns, 'path')
    path.setAttribute('d', paths[name])
    svg.append(path)
  }
  return svg
}

function animateDisclosure(details: HTMLDetailsElement, summary: HTMLElement, list: HTMLElement): void {
  let motion: Animation | undefined
  let expanded = details.open
  summary.addEventListener('click', event => {
    event.preventDefault()
    const from = details.open ? list.getBoundingClientRect().height : 0
    motion?.cancel()
    expanded = !expanded
    details.toggleAttribute('data-closing', !expanded)
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
      details.open = expanded
      return
    }
    details.open = true
    const full = list.getBoundingClientRect().height
    const frame = (height: number) => ({
      height: height + 'px', opacity: height / Math.max(1, full),
      transform: 'translateY(' + (-6 * (1 - height / Math.max(1, full))) + 'px)'
    })
    motion = list.animate([frame(from), frame(expanded ? full : 0)], {
      duration: 260, easing: 'cubic-bezier(.36,.04,.25,1)'
    })
    motion.onfinish = () => {
      details.open = expanded
      motion = undefined
    }
  })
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
    const count = document.createElement('span')
    count.setAttribute('aria-live', 'polite')
    summary.append(planIcon('plan'), 'План работы', count, planIcon('chevron'))
    const list = document.createElement('ol')
    const panel = document.createElement('div')
    panel.className = 'agent-plan-panel'
    panel.append(list)
    details.append(summary, panel)
    animateDisclosure(details, summary, panel)
    card.prepend(details)
  }
  // Persist only visible data in the transcript. Tool evidence belongs to the run journal.
  const display = steps.map(({ text, status, result, blocker, nextAction, id }) => ({
    text, status, ...(id && { id }), ...(result && { result }), ...(blocker && { blocker }), ...(nextAction && { nextAction })
  }))
  const owner = details.closest<HTMLElement>('.activity-stage') ?? stage
  if (JSON.stringify(snapshots.get(owner)) === JSON.stringify(display)) return true
  snapshots.set(owner, display)
  details.querySelector('summary span')!.textContent = planProgress(steps)
  const list = details.querySelector('ol')!
  while (list.childElementCount > steps.length) list.lastElementChild!.remove()
  for (const [index, step] of steps.entries()) {
    const item = list.children[index] as HTMLLIElement || document.createElement('li')
    const changed = item.dataset.state !== step.status
    item.dataset.state = step.status
    const status = item.firstElementChild as HTMLElement || document.createElement('span')
    status.className = 'agent-step-mark'
    status.title = labels[step.status]
    status.setAttribute('role', 'img')
    status.setAttribute('aria-label', status.title)
    if (changed) status.replaceChildren(planIcon(step.status))
    const text = document.createElement('span')
    text.textContent = step.text
    const note = step.status === 'blocked' ? step.blocker
      : step.status === 'completed' ? step.result
      : step.status === 'in_progress' ? step.nextAction : undefined
    if (note && note !== step.text) {
      const detail = document.createElement('span')
      detail.className = 'agent-step-detail'
      detail.textContent = note
      text.append(detail)
    }
    if (!item.parentNode) {
      item.append(status, text)
      list.append(item)
    } else {
      item.lastElementChild!.replaceWith(text)
    }
  }
  return true
}
