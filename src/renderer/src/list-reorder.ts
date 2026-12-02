const reducedMotion = typeof window !== 'undefined'
  ? window.matchMedia('(prefers-reduced-motion: reduce)')
  : undefined

const REORDER_ANIMATION_ID = 'sidebar-reorder'

/**
 * Runs a FLIP (First-Last-Invert-Play) transition when existing list items change order.
 */
export function animateListReorder(
  container: Element,
  nextItems: readonly HTMLElement[],
  applyMutation: () => void
): void {
  if (reducedMotion?.matches || container.childElementCount === 0) {
    applyMutation()
    return
  }

  const beforeTop = new Map<HTMLElement, number>()
  for (const item of nextItems) {
    if (item.parentElement !== container) continue
    const rect = item.getBoundingClientRect()
    if (rect.height > 0) beforeTop.set(item, rect.top)
  }

  applyMutation()

  if (beforeTop.size === 0) return

  for (const [item, prevTop] of beforeTop) {
    if (!item.isConnected || item.parentElement !== container) continue
    const nextTop = item.getBoundingClientRect().top
    const deltaY = prevTop - nextTop
    if (Math.abs(deltaY) < 1) continue

    for (const anim of item.getAnimations()) {
      if (anim.id === REORDER_ANIMATION_ID) anim.cancel()
    }
    item.animate(
      [{ transform: `translateY(${deltaY}px)` }, { transform: 'translateY(0)' }],
      {
        id: REORDER_ANIMATION_ID,
        duration: 220,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)'
      }
    )
  }
}
