export function syncHoverMarquee(
  containerEl: HTMLElement,
  labelEl: HTMLElement,
  textEl: HTMLElement,
  minOverflowPx = 2
): void {
  const overflow = Math.ceil(textEl.scrollWidth - labelEl.clientWidth)
  if (overflow > minOverflowPx) {
    containerEl.dataset.overflow = 'true'
    textEl.style.setProperty('--hover-marquee-shift', `-${overflow}px`)
    const durationSec = Math.max(3.2, Math.min(8.5, overflow / 20 + 2.0))
    textEl.style.setProperty('--hover-marquee-duration', `${durationSec.toFixed(2)}s`)
  } else {
    clearHoverMarquee(containerEl, textEl)
  }
}

export function clearHoverMarquee(containerEl: HTMLElement, textEl?: HTMLElement | null): void {
  delete containerEl.dataset.overflow
  if (!textEl) return
  textEl.style.removeProperty('--hover-marquee-shift')
  textEl.style.removeProperty('--hover-marquee-duration')
}
