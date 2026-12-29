/** Keep a native popover attached to its trigger, even during sidebar
 * resize. A frame listener runs only while the menu can be seen. */
export function anchorMenu(
  menu: HTMLElement,
  trigger: HTMLElement,
  options: { align?: 'start' | 'end'; above?: HTMLElement } = {}
): () => void {
  let frame = 0
  let signature = ''
  const open = (): boolean => menu.matches(':popover-open')
  const sync = (): void => {
    const box = trigger.getBoundingClientRect()
    const above = options.above?.getBoundingClientRect().top ?? box.top
    const width = menu.offsetWidth || parseFloat(getComputedStyle(menu).width) || 0
    const next = [box.left, box.right, box.top, above, innerWidth, innerHeight, width].join('/')
    if (signature === next) return
    signature = next
    const edge = options.align === 'start' ? box.left : box.right - width
    const top = above < Math.min(196, innerHeight * 0.6) ? box.top : above
    const bottom = Math.max(8, Math.min(innerHeight - top + 6, innerHeight - 132))
    menu.style.left = Math.max(8, Math.min(innerWidth - width - 8, Math.round(edge))) + 'px'
    menu.style.bottom = Math.round(bottom) + 'px'
    menu.style.setProperty('--menu-room', Math.max(96, innerHeight - bottom - 8) + 'px')
  }
  const track = (): void => {
    if (!open()) return
    sync()
    frame = requestAnimationFrame(track)
  }
  menu.addEventListener('beforetoggle', event => {
    cancelAnimationFrame(frame)
    signature = ''
    trigger.ariaExpanded = String(event.newState === 'open')
    if (event.newState === 'open') {
      sync()
      frame = requestAnimationFrame(track)
    }
  })
  return sync
}

export function menuKeys(
  menu: HTMLElement,
  trigger: HTMLElement,
  selector = 'button:not(:disabled)'
): void {
  let prefix = ''
  let last = 0
  menu.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.metaKey || event.ctrlKey) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      menu.hidePopover()
      trigger.focus({ preventScroll: true })
      return
    }
    const items = [...menu.querySelectorAll<HTMLButtonElement>(selector)].filter(item => item.offsetHeight > 0)
    if (!items.length) return
    const index = items.indexOf(document.activeElement as HTMLButtonElement)
    let target: HTMLButtonElement | undefined
    switch (event.key) {
      case 'Home': target = items[0]; break
      case 'End': target = items.at(-1); break
      case 'ArrowDown': target = items[(index + 1) % items.length]; break
      case 'ArrowUp': target = items[index <= 0 ? items.length - 1 : index - 1]; break
      default: {
        if (event.key.length !== 1 || event.key === ' ' || event.target instanceof HTMLInputElement) return
        const now = performance.now()
        const letter = event.key.toLocaleLowerCase()
        prefix = now - last < 650 && prefix !== letter ? prefix + letter : letter
        last = now
        const ordered = items.slice(index + 1).concat(items.slice(0, index + 1))
        target = ordered.find(item => (item.ariaLabel ?? item.textContent)?.trim().toLocaleLowerCase().startsWith(prefix))
      }
    }
    if (!target) return
    event.preventDefault()
    target.focus({ preventScroll: true })
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  })
}
