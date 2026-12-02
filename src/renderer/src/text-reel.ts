const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')

function reelValue(text: string): HTMLSpanElement {
  const value = document.createElement('span')
  value.className = 'text-reel-value'
  value.textContent = text
  return value
}

export function rollText(
  reel: HTMLElement,
  next: string,
  previous = reel.dataset.reelValue ?? reel.textContent?.trim() ?? ''
): void {
  if (reel.dataset.reelValue === next) return
  reel.dataset.reelValue = next

  const current = reelValue(next)
  if (previous === '' || previous === next || reducedMotion.matches) {
    reel.replaceChildren(current)
    return
  }

  const track = document.createElement('span')
  track.className = 'text-reel-track'
  if (reel.hasAttribute('data-reel-resize')) {
    const startWidth = reel.getBoundingClientRect().width
    reel.replaceChildren(current)
    const endWidth = reel.getBoundingClientRect().width
    if (startWidth > 0 && endWidth > 0) {
      track.style.setProperty('--text-reel-start-width', `${startWidth}px`)
      track.style.setProperty('--text-reel-end-width', `${endWidth}px`)
    }
  }

  const outgoing = reelValue(previous)
  outgoing.ariaHidden = 'true'
  track.append(outgoing, current)
  reel.replaceChildren(track)

  let settled = false
  const settle = (): void => {
    if (settled) return
    settled = true
    if (track.parentElement === reel) reel.replaceChildren(current)
  }
  track.addEventListener('animationend', settle, { once: true })
  track.addEventListener('animationcancel', settle, { once: true })
  window.setTimeout(settle, 420)
}
