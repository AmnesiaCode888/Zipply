import { reducedMotion } from './motion-preference'
export type ContextMenuEntry =
  | {
      kind?: 'item'
      label: string
      icon?: string
      detail?: string
      danger?: boolean
      disabled?: boolean
      checked?: boolean
      shortcut?: string
      action: () => void
    }
  | {
      kind: 'separator'
    }

let closeCurrentMenu: (() => void) | undefined

export function closeContextMenu(): void {
  closeCurrentMenu?.()
}

type MenuStart = 'first' | 'last' | undefined

export function showButtonMenu(trigger: HTMLElement, entries: readonly ContextMenuEntry[], start?: MenuStart): void {
  if (!trigger.isConnected) return
  const { left, bottom } = trigger.getBoundingClientRect()
  showContextMenu({ x: left, y: bottom + 4 }, entries, trigger, start)
}

export function showContextMenu(
  event: MouseEvent | { x: number; y: number },
  entries: readonly ContextMenuEntry[],
  trigger?: HTMLElement,
  start?: MenuStart
): void {
  closeCurrentMenu?.()
  // A tab can be adopted by a secondary document. DOM constructors, focus,
  // viewport coordinates and keyboard events belong to the receiving window.
  const target = 'target' in event ? event.target as Element | null : null
  const source = target?.closest?.<HTMLElement>('button, [tabindex], a[href]')
  const doc = trigger?.ownerDocument ?? target?.ownerDocument ?? document
  const view = doc.defaultView ?? window
  const active = doc.activeElement as HTMLElement | null
  const origin = trigger ?? source ?? (active?.nodeType === 1 ? active : null)
  const controlled = trigger?.getAttribute('aria-haspopup') === 'menu'
  if (controlled && trigger) trigger.ariaExpanded = 'true'
  let lookup = ''
  let lookupAt = 0
  const menu = doc.createElement('div')
  menu.className = 'zipply-context-menu'
  menu.role = 'menu'
  menu.tabIndex = -1

  const buttons: HTMLButtonElement[] = []

  const close = (): void => {
    if (closeCurrentMenu === close) closeCurrentMenu = undefined
    doc.removeEventListener('pointerdown', onOutsidePointerDown, true)
    doc.removeEventListener('keydown', onDocumentKeyDown, true)
    view.removeEventListener('resize', close)
    view.removeEventListener('blur', close)
    view.removeEventListener('pagehide', close)
    view.removeEventListener('scroll', onOutsideScroll, true)
    view.removeEventListener('wheel', onOutsideScroll, true)
    view.removeEventListener('touchmove', onOutsideScroll, true)
    const restore = menu.contains(doc.activeElement)
    menu.remove()
    if (controlled && trigger) trigger.ariaExpanded = 'false'
    if (restore) {
      const target = origin?.isConnected && !origin.closest('[hidden], [inert]') ? origin
        : doc.querySelector<HTMLElement>('.sidebar-chat-button[aria-current="true"], .composer-input')
      target?.focus({ preventScroll: true })
    }
  }

  for (const entry of entries) {
    if (entry.kind === 'separator') {
      const sep = doc.createElement('div')
      sep.className = 'zipply-menu-separator'
      sep.role = 'separator'
      menu.append(sep)
      continue
    }

    const item = doc.createElement('button')
    item.type = 'button'
    item.className = 'zipply-menu-item'
    item.role = entry.checked === undefined ? 'menuitem' : 'menuitemradio'
    item.disabled = !!entry.disabled
    if (entry.checked !== undefined) item.ariaChecked = String(entry.checked)
    if (entry.danger) item.dataset.danger = ''

    if (entry.icon) {
      const icon = doc.createElement('span')
      icon.className = `ui-icon pack-icon ${entry.icon} zipply-menu-icon`
      icon.ariaHidden = 'true'
      item.append(icon)
    }

    const label = doc.createElement('span')
    label.className = 'zipply-menu-label'
    label.textContent = entry.label
    if (entry.detail) {
      const detail = doc.createElement('small')
      detail.textContent = entry.detail
      detail.title = entry.detail
      label.append(detail)
    }
    item.append(label)
    if (entry.shortcut || entry.checked) {
      const trailing = doc.createElement('span')
      trailing.className = entry.checked ? 'ui-icon pack-icon icon-complete' : 'zipply-menu-shortcut'
      if (entry.checked) trailing.ariaHidden = 'true'
      else trailing.textContent = entry.shortcut ?? ''
      item.append(trailing)
    }

    item.addEventListener('click', () => {
      close()
      entry.action()
    })

    if (!item.disabled) buttons.push(item)
    menu.append(item)
  }

  const host = origin?.closest('dialog[open]') ?? doc.body
  host.append(menu)

  const clientX = 'clientX' in event ? event.clientX : event.x
  const clientY = 'clientY' in event ? event.clientY : event.y
  const margin = 8
  menu.style.maxWidth = `${Math.max(120, view.innerWidth - margin * 2)}px`
  menu.style.maxHeight = `${Math.max(80, view.innerHeight - margin * 2)}px`
  menu.style.overflowY = 'auto'
  const rect = menu.getBoundingClientRect()
  const left = Math.max(margin, Math.min(clientX, view.innerWidth - rect.width - margin))
  const bounds = trigger && !('clientX' in event) ? trigger.getBoundingClientRect() : undefined
  const above = bounds && clientY + rect.height + margin > view.innerHeight && bounds.top - 4 >= rect.height + margin
  const top = above ? bounds.top - rect.height - 4
    : Math.max(margin, Math.min(clientY, view.innerHeight - rect.height - margin))
  menu.style.left = `${Math.round(left)}px`
  menu.style.top = `${Math.round(top)}px`

  if (!reducedMotion.matches) {
    // At an edge the pointer may be anywhere inside the clamped menu.
    const x = Math.max(0, Math.min(1, (clientX - left) / rect.width))
    const y = Math.max(0, Math.min(1, (clientY - top) / rect.height))
    const start = [y * 80, (1 - x) * 55, (1 - y) * 80, x * 55].map(n => n + '%').join(' ')
    menu.animate(
      [
        { opacity: .35, transform: `translate(${(x - .5) * 8}px, ${(y - .5) * 8}px)`, clipPath: `inset(${start} round 16px)` },
        { opacity: 1, transform: 'none', clipPath: 'inset(0 round 16px)' }
      ],
      { id: 'context-menu-open', duration: 205, easing: 'cubic-bezier(.18,.8,.24,1)' }
    )
  }

  function onOutsidePointerDown(e: PointerEvent): void {
    if (e.composedPath().includes(menu)) return
    close()
  }

  function onOutsideScroll(event: Event): void {
    if (event.composedPath().includes(menu)) return
    // Revealing the source message may finish scrolling after a right click.
    // Dismiss on user input, not a pending scroll animation or incoming text.
    if (event.type === 'scroll' && origin?.closest('.chat-messages') && origin.isConnected) return
    close()
  }

  function onDocumentKeyDown(e: KeyboardEvent): void {
    if (e.isComposing || e.defaultPrevented) return
    if (e.key === 'Escape' || e.key === 'Tab') {
      if (e.key === 'Escape') e.preventDefault()
      e.stopPropagation()
      close()
      return
    }
    if (!buttons.length) return
    const index = buttons.indexOf(doc.activeElement as HTMLButtonElement)
    const last = buttons.length - 1
    let next: number
    switch (e.key) {
      case 'Home': next = 0; break
      case 'End': next = last; break
      case 'ArrowDown': next = index === last ? 0 : index + 1; break
      case 'ArrowUp': next = index <= 0 ? last : index - 1; break
      default: {
        if (e.key.length !== 1 || e.ctrlKey || e.altKey || e.metaKey || e.key === ' ') return
        const now = performance.now()
        const letter = e.key.toLocaleLowerCase()
        lookup = now - lookupAt < 650 && lookup !== letter ? lookup + letter : letter
        lookupAt = now
        const rotated = [...buttons.slice(index + 1), ...buttons.slice(0, index + 1)]
        const found = rotated.find(b => b.querySelector('.zipply-menu-label')?.textContent?.trim().toLocaleLowerCase().startsWith(lookup))
        if (!found) return
        next = buttons.indexOf(found)
      }
    }
    e.preventDefault()
    e.stopPropagation()
    buttons[next].focus({ preventScroll: true })
    buttons[next].scrollIntoView({ block: 'nearest' })
  }

  closeCurrentMenu = close
  doc.addEventListener('pointerdown', onOutsidePointerDown, true)
  doc.addEventListener('keydown', onDocumentKeyDown, true)
  view.addEventListener('resize', close)
  view.addEventListener('blur', close)
  view.addEventListener('pagehide', close)
  view.addEventListener('scroll', onOutsideScroll, true)
  view.addEventListener('wheel', onOutsideScroll, { capture: true, passive: true })
  view.addEventListener('touchmove', onOutsideScroll, { capture: true, passive: true })
  const first = start === 'first' ? buttons[0] : start === 'last' ? buttons.at(-1) : undefined
  ;(first ?? menu).focus({ preventScroll: true })
  first?.scrollIntoView({ block: 'nearest' })
}
