export type ContextMenuEntry =
  | {
      kind?: 'item'
      label: string
      icon?: string
      danger?: boolean
      action: () => void
    }
  | {
      kind: 'separator'
    }

let closeCurrentMenu: (() => void) | undefined

export function closeContextMenu(): void {
  closeCurrentMenu?.()
}

export function showContextMenu(
  event: MouseEvent | { x: number; y: number },
  entries: readonly ContextMenuEntry[]
): void {
  closeCurrentMenu?.()

  const menu = document.createElement('div')
  menu.className = 'zipply-context-menu'
  menu.role = 'menu'
  menu.tabIndex = -1

  const buttons: HTMLButtonElement[] = []

  const close = (): void => {
    if (closeCurrentMenu === close) closeCurrentMenu = undefined
    document.removeEventListener('pointerdown', onOutsidePointerDown, true)
    document.removeEventListener('keydown', onDocumentKeyDown, true)
    window.removeEventListener('resize', close)
    window.removeEventListener('blur', close)
    window.removeEventListener('scroll', close, true)
    menu.remove()
  }

  for (const entry of entries) {
    if (entry.kind === 'separator') {
      const sep = document.createElement('div')
      sep.className = 'zipply-menu-separator'
      sep.role = 'separator'
      menu.append(sep)
      continue
    }

    const item = document.createElement('button')
    item.type = 'button'
    item.className = 'zipply-menu-item'
    item.role = 'menuitem'
    if (entry.danger) item.dataset.danger = ''

    if (entry.icon) {
      const icon = document.createElement('span')
      icon.className = `ui-icon pack-icon ${entry.icon} zipply-menu-icon`
      icon.ariaHidden = 'true'
      item.append(icon)
    }

    const label = document.createElement('span')
    label.className = 'zipply-menu-label'
    label.textContent = entry.label
    item.append(label)

    item.addEventListener('click', () => {
      close()
      entry.action()
    })

    buttons.push(item)
    menu.append(item)
  }

  document.body.append(menu)

  const clientX = 'clientX' in event ? event.clientX : event.x
  const clientY = 'clientY' in event ? event.clientY : event.y
  const margin = 8
  menu.style.maxWidth = `${Math.max(120, window.innerWidth - margin * 2)}px`
  menu.style.maxHeight = `${Math.max(80, window.innerHeight - margin * 2)}px`
  menu.style.overflowY = 'auto'
  const rect = menu.getBoundingClientRect()
  const left = Math.max(margin, Math.min(clientX, window.innerWidth - rect.width - margin))
  const top = Math.max(margin, Math.min(clientY, window.innerHeight - rect.height - margin))
  menu.style.left = `${Math.round(left)}px`
  menu.style.top = `${Math.round(top)}px`

  if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    menu.animate(
      [
        { opacity: 0, transform: 'translateY(-6px)', clipPath: 'inset(6px 0 90% 0 round 16px)' },
        { opacity: 1, transform: 'translateY(0)', clipPath: 'inset(0 0 0 0 round 16px)' }
      ],
      { duration: 150, easing: 'cubic-bezier(0.36, 0.04, 0.25, 1)' }
    )
  }

  function onOutsidePointerDown(e: PointerEvent): void {
    if (e.target instanceof Node && menu.contains(e.target)) return
    close()
  }

  function onDocumentKeyDown(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
      e.preventDefault()
      close()
      return
    }
    if (!buttons.length) return
    const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement)
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      const next = buttons[(currentIndex + 1) % buttons.length]
      next.focus({ preventScroll: true })
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      const prev = buttons[(currentIndex - 1 + buttons.length) % buttons.length]
      prev.focus({ preventScroll: true })
    }
  }

  closeCurrentMenu = close
  document.addEventListener('pointerdown', onOutsidePointerDown, true)
  document.addEventListener('keydown', onDocumentKeyDown, true)
  window.addEventListener('resize', close)
  window.addEventListener('blur', close)
  window.addEventListener('scroll', close, true)
  menu.focus({ preventScroll: true })
}
