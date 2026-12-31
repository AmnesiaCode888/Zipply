import { reducedMotion as reduced } from './motion-preference'
import { anchorChatFeedScroll } from './chat-scroll-anchor'

const easeOut = 'cubic-bezier(.18,.8,.24,1)'
const easeSize = 'cubic-bezier(.32,.04,.22,1)'

function canMove(details: HTMLDetailsElement): boolean {
  return !reduced.matches && !document.hidden && details.isConnected && details.getClientRects().length > 0
}

function resize(panel: Element, from: number, opening: boolean, duration: number, delay = 0): Animation {
  // The target stays intrinsic if another progress event arrives during expansion.
  return panel.animate([{ blockSize: from + 'px' }, { blockSize: opening ? 'auto' : '0px' }], {
    id: 'plan-size', duration, delay, easing: easeSize, fill: 'backwards'
  })
}

export function bindPlanDisclosure(details: HTMLDetailsElement, summary: HTMLElement, panel: HTMLElement): void {
  let openingMotion: Animation | undefined
  summary.addEventListener('click', event => {
    event.preventDefault()
    anchorChatFeedScroll(summary, () => {
      const opening = !details.open || details.hasAttribute('data-closing')
      const from = details.open ? panel.getBoundingClientRect().height : 0
      openingMotion?.cancel()
      openingMotion = undefined
      for (const motion of panel.getAnimations({ subtree: !opening })) {
        if (!opening || motion.id === 'plan-size') motion.cancel()
      }
      details.toggleAttribute('data-closing', !opening)
      details.dispatchEvent(new CustomEvent('zipply:stage-toggle', { bubbles: true }))
      if (!canMove(details)) {
        details.open = opening
        details.removeAttribute('data-closing')
        return undefined
      }
      details.open = true
      const motion = resize(panel, from, opening, opening ? 275 : 205)
      openingMotion = motion
      motion.onfinish = () => {
        if (openingMotion !== motion || motion.playState !== 'finished') return
        openingMotion = undefined
        details.open = opening
        details.removeAttribute('data-closing')
      }
      return motion
    })
  })
}

function reveal(element: Element, id: string, delay: number): void {
  element.animate([
    { opacity: 0, transform: 'translateY(6px)', clipPath: 'inset(0 0 45% 0)' },
    { opacity: 1, transform: 'none', clipPath: 'inset(0)' }
  ], { id, delay, duration: 280, easing: easeOut, fill: 'backwards' })
}

function animateMark(row: Element, delay: number): void {
  const icon = row.querySelector('svg')!
  const done = row.getAttribute('data-state') === 'completed'
  icon.animate([
    { transform: done ? 'scale(.82)' : 'scale(.66)', opacity: .35 },
    { transform: 'scale(1.08)', opacity: 1, offset: .62 },
    { transform: 'none', opacity: 1 }
  ], { id: 'plan-mark', duration: 300, delay, easing: easeSize, fill: 'backwards' })
  if (done) {
    icon.querySelector('path')!.animate([
      { strokeDashoffset: 1 }, { strokeDashoffset: 0 }
    ], { id: 'plan-check', duration: 260, delay: delay + 65, easing: easeSize, fill: 'backwards' })
    row.querySelector('.agent-step-ink')!.animate([
      { clipPath: 'inset(0 100% 0 -5px)' },
      { clipPath: 'inset(0 -5px 0 -5px)' }
    ], {
      id: 'plan-ink', duration: 460, delay: delay + 70,
      easing: 'cubic-bezier(.36,.06,.65,.95)', fill: 'backwards'
    })
  }
}

/** Snapshot layout once per revision. Restored transcripts and closed lists stay still. */
export function updatePlanRows(details: HTMLDetailsElement, list: HTMLOListElement, update: () => void): void {
  if (!details.open || details.hasAttribute('data-closing') || !canMove(details)) {
    update()
    return
  }
  const panel = list.parentElement!
  const previous = new Map(Array.from(list.children, row => [row, {
    bounds: row.getBoundingClientRect(),
    state: row.getAttribute('data-state'),
    note: row.querySelector('.agent-step-detail')?.textContent
  }]))
  const bounds = list.getBoundingClientRect()
  update()
  const next = list.getBoundingClientRect()
  const rows = Array.from(list.children, row => ({ row, rect: row.getBoundingClientRect() }))
  const order = [...previous.keys()]
  const sameOrder = order.length === rows.length && rows.every(({ row }, i) => row === order[i])
  const first = !previous.size
  if (first) {
    reveal(details.querySelector('summary')!, 'plan-heading', 0)
    resize(panel, 0, true, 330 + Math.min(rows.length, 6) * 24, 55)
  } else if (!sameOrder && bounds.height !== next.height && !panel.getAnimations().length) {
    resize(panel, bounds.height, true, 275)
  }

  rows.forEach(({ row, rect }, index) => {
    const old = previous.get(row)
    if (!old) {
      const delay = first ? 115 + index * Math.min(64, 340 / rows.length) : 0
      reveal(row.lastElementChild!, 'plan-step', delay + 30)
      row.firstElementChild!.animate([
        { opacity: 0, clipPath: 'inset(0 0 calc(100% - 20px) 0)' },
        { opacity: 1, clipPath: 'inset(0)' }
      ], { id: 'plan-line', duration: 230, delay, easing: easeOut, fill: 'backwards' })
      animateMark(row, delay)
      return
    }
    // Only use FLIP if the list itself changed.
    const delta = old.bounds.top - bounds.top - (rect.top - next.top)
    if (sameOrder && Math.abs(old.bounds.height - rect.height) > .5) {
      resize(row, old.bounds.height, true, 275)
    } else if (!sameOrder && Math.abs(delta) > .5) {
      row.animate([{ transform: 'translateY(' + delta + 'px)' }, { transform: 'none' }],
        { id: 'plan-move', duration: 275, easing: easeSize })
    }
    const state = row.getAttribute('data-state')
    if (state !== old.state) animateMark(row, state === 'in_progress' ? 120 : 0)
    const note = row.querySelector('.agent-step-detail')
    if (note && (note.textContent !== old.note || state !== old.state)) {
      reveal(note, 'plan-result', state === 'completed' ? 105 : 60)
    }
  })
}
