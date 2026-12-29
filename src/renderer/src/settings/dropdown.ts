let nextId = 0

const options = (menu: HTMLElement): HTMLButtonElement[] =>
  [...menu.querySelectorAll<HTMLButtonElement>('[role="option"]:not([aria-disabled="true"]):enabled')]

function reveal(item: HTMLButtonElement | undefined): void {
  if (!item) return
  item.focus({ preventScroll: true })
  item.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}

/** Only the list enters the top layer. The anchor stays a child of its form
 * and continues to own the value, selection and validation. */
export function bindSettingList(
  root: HTMLElement, trigger: HTMLElement, menu: HTMLElement, close: () => void, origin: HTMLElement = trigger
) {
  let lifetime: AbortController | undefined
  let typed = ''
  let lastKey = 0
  if (!menu.id) menu.id = 'setting-list-' + ++nextId
  trigger.setAttribute('aria-controls', menu.id)
  menu.addEventListener('keydown', event => {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
    const list = options(menu)
    const current = list.indexOf(document.activeElement as HTMLButtonElement)
    let target: HTMLButtonElement | undefined
    switch (event.key) {
      case 'Tab':
      case 'Escape':
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation() }
        close()
        origin.focus({ preventScroll: true })
        return
      case 'ArrowUp': target = list[current > 0 ? current - 1 : list.length - 1]; break
      case 'ArrowDown': target = list[(current + 1) % list.length]; break
      case 'Home': target = list[0]; break
      case 'End': target = list.at(-1); break
      default: {
        if (event.key.length !== 1 || event.key === ' ') return
        const now = performance.now()
        const char = event.key.toLocaleLowerCase()
        typed = now - lastKey < 600 && typed !== char ? typed + char : char
        lastKey = now
        const start = typed.length > 1 ? current : current + 1
        target = [...list.slice(start), ...list.slice(0, start)].find(item =>
          item.textContent?.trim().toLocaleLowerCase().startsWith(typed))
      }
    }
    event.preventDefault()
    reveal(target)
  })

  function position(): void {
    if (!menu.isConnected || !trigger.getClientRects().length) { close(); return }
    const rect = trigger.getBoundingClientRect()
    const margin = 8
    const viewport = trigger.closest('.settings-content, .auth-gate')?.getBoundingClientRect()
    if (viewport && (rect.top >= viewport.bottom || rect.bottom <= viewport.top)) { close(); return }
    const roomAbove = Math.max(0, rect.top - margin - 5)
    const roomBelow = Math.max(0, innerHeight - rect.bottom - margin - 5)
    const width = Math.min(innerWidth - margin * 2, Math.max(rect.width, 226))
    const left = Math.max(margin, Math.min(rect.right - width, innerWidth - width - margin))
    menu.style.width = width + 'px'
    const height = Math.min(menu.scrollHeight, 284, Math.max(roomAbove, roomBelow))
    menu.style.maxHeight = height + 'px'
    const top = roomBelow >= height ? rect.bottom + 5 : rect.top - height - 5
    menu.style.top = Math.max(margin, top) + 'px'
    menu.style.left = left + 'px'
  }

  return {
    show(start: 'first' | 'last' | 'selected' = 'selected'): void {
      typed = ''
      if (menu.showPopover) {
        menu.popover = 'manual'
        menu.showPopover()
        position()
        if (menu.hidden) return
        lifetime?.abort()
        lifetime = new AbortController()
        const { signal } = lifetime
        const outside = (e: Event): void => { if (!root.contains(e.target as Node)) close() }
        document.addEventListener('pointerdown', outside, { signal, capture: true })
        document.addEventListener('focusin', outside, { signal, capture: true })
        window.addEventListener('resize', position, { signal })
        const area = root.closest('.settings-content, .auth-gate')
        area?.addEventListener('scroll', position, { signal, passive: true })
        const observer = new ResizeObserver(position)
        observer.observe(trigger)
        const observerOptions = { childList: true }
        const items = new MutationObserver(() => {
          position()
          if (!menu.hidden && document.activeElement === document.body) reveal(options(menu)[0])
        })
        items.observe(menu, observerOptions)
        signal.addEventListener('abort', () => { observer.disconnect(); items.disconnect() }, { once: true })
      }
      const list = options(menu)
      const selected = start === 'selected' && list.find(item => item.ariaSelected === 'true')
      reveal(selected || (start === 'last' ? list.at(-1) : list[0]))
    },
    hide(): void {
      lifetime?.abort()
      lifetime = undefined
      if (menu.hidePopover && menu.matches(':popover-open')) menu.hidePopover()
    }
  }
}
