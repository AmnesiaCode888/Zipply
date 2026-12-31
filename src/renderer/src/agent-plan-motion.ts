import { reducedMotion as reduced } from './motion-preference'
import { anchorChatFeedScroll } from './chat-scroll-anchor'

const easeOut = 'cubic-bezier(.18,.8,.24,1)'
const easeSize = 'cubic-bezier(.32,.04,.22,1)'

function canMove(details: HTMLDetailsElement): boolean {
  return !reduced.matches && !document.hidden && details.isConnected && details.getClientRects().length > 0
}

function resize(panel: Element, from: number, opening: boolean, duration: number, delay = 0): Animation {
  // The target stays intrinsic if another progress event arrives during expansion.
  for (const active of panel.getAnimations()) if (active.id === 'plan-size') active.cancel()
  return panel.animate([{ blockSize: from + 'px' }, { blockSize: opening ? 'auto' : '0px' }], {
    id: 'plan-size', duration, delay, easing: easeSize, fill: opening ? 'backwards' : 'both'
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
      // Complete one-shot reveals when folding. Cancelling the whole subtree
      // also stops the CSS activity dots and drops partially drawn checkmarks.
      if (!opening) for (const motion of panel.getAnimations({ subtree: true })) {
        if (motion.id.startsWith('plan-') && motion.id !== 'plan-size') motion.finish()
      }
      details.toggleAttribute('data-closing', !opening)
      details.dispatchEvent(new CustomEvent('zipply:stage-toggle', { bubbles: true }))
      if (!canMove(details)) {
        details.open = opening
        details.removeAttribute('data-closing')
        return undefined
      }
      details.open = true
      const motion = resize(panel, from, opening, opening ? 235 : 180)
      openingMotion = motion
      motion.onfinish = () => {
        if (openingMotion !== motion || motion.playState !== 'finished') return
        openingMotion = undefined
        details.open = opening
        details.removeAttribute('data-closing')
        motion.cancel()
      }
      return motion
    })
  })
}

function reveal(element: Element, id: string, delay: number): void {
  element.animate([
    { opacity: 0, transform: id === 'plan-heading' ? 'none' : 'translateY(3px)' },
    { opacity: 1, transform: 'none' }
  ], { id, delay, duration: 195, easing: easeOut, fill: 'backwards' })
}

// Reveal each wrapped line in reading order. An inset across the whole
// paragraph would draw several strokes simultaneously and extend past short lines.
function drawStroke(row: Element, delay: number): void {
  const ink = row.querySelector<HTMLElement>('.agent-step-ink')!
  const title = row.querySelector<HTMLElement>('.agent-step-title')!
  const range = document.createRange()
  range.selectNodeContents(title)
  const bounds = title.getBoundingClientRect()
  const lines: number[] = []
  let lastTop = -Infinity
  for (const rect of range.getClientRects()) {
    if (!rect.width) continue
    const right = rect.right - bounds.left + 5
    if (rect.top - lastTop > 2) {
      lines.push(right)
      lastTop = rect.top
    } else lines[lines.length - 1] = Math.max(lines[lines.length - 1], right)
  }
  if (!lines.length) return
  const frames: Keyframe[] = []
  const total = lines.reduce((sum, width) => sum + width, 0)
  let offset = 0
  for (const [i, width] of lines.entries()) {
    const top = 100 * i / lines.length
    const bottom = 100 * (i + 1) / lines.length
    const clip = (x: string) => `polygon(-5px 0, 105% 0, 105% ${top}%, ${x} ${top}%, ${x} ${bottom}%, -5px ${bottom}%)`
    frames.push({ clipPath: clip('-5px'), offset: offset / total, easing: 'cubic-bezier(.27,.06,.47,.97)' })
    offset += width
    frames.push({ clipPath: clip(width + 'px'), offset: offset / total })
  }
  ink.animate(frames, {
    id: 'plan-ink', duration: Math.min(780, 260 + total * .85), delay: delay + 70, fill: 'backwards'
  })
}

function animateMark(row: Element, delay: number): void {
  const icon = row.querySelector('svg')!
  const done = row.getAttribute('data-state') === 'completed'
  icon.animate([
    { transform: 'scale(.9)', opacity: .35 },
    { transform: 'none', opacity: 1 }
  ], { id: 'plan-mark', duration: 200, delay, easing: easeSize, fill: 'backwards' })
  if (done) {
    icon.querySelector('path')!.animate([
      { strokeDashoffset: 1 }, { strokeDashoffset: 0 }
    ], { id: 'plan-check', duration: 260, delay: delay + 65, easing: easeSize, fill: 'backwards' })
    drawStroke(row, delay)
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
    resize(panel, 0, true, 240 + Math.min(rows.length, 6) * 22)
  } else if (!sameOrder && bounds.height !== next.height && !panel.getAnimations().length) {
    resize(panel, bounds.height, true, 275)
  }

  rows.forEach(({ row, rect }, index) => {
    const old = previous.get(row)
    if (!old) {
      const delay = first ? 40 + index * Math.min(42, 195 / rows.length) : 0
      reveal(row.lastElementChild!, 'plan-step', delay)
      row.firstElementChild!.animate([
        { opacity: 0, transform: 'translateY(3px)' },
        { opacity: 1, transform: 'none' }
      ], { id: 'plan-line', duration: 195, delay, easing: easeOut, fill: 'backwards' })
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
