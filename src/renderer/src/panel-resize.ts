import { appStorage } from './services/appStorage'

interface PanelResizeOptions {
  host: HTMLElement
  panel: HTMLElement
  handle: HTMLElement
  side: 'left' | 'right'
  storageKey: string
}

interface ResizablePanelOptions extends PanelResizeOptions {
  toggle: HTMLButtonElement
  content: HTMLElement[]
  onOpenChange?: (open: boolean) => void
  canToggle?: () => boolean
}

interface ResizeDrag {
  move: (event: PointerEvent) => void
  finish: (commit: boolean) => void
}

export function bindResizeDrag(handle: HTMLElement, begin: (event: PointerEvent) => ResizeDrag | undefined) {
  let active: { pointerId: number; drag: ResizeDrag } | undefined

  const finish = (commit: boolean): boolean => {
    if (!active) return false
    const { pointerId, drag } = active
    active = undefined
    drag.finish(commit)
    if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId)
    return true
  }

  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary || active) return
    const drag = begin(event)
    if (!drag) return
    event.preventDefault()
    active = { pointerId: event.pointerId, drag }
    handle.setPointerCapture(event.pointerId)
  })
  handle.addEventListener('pointermove', event => {
    if (active?.pointerId === event.pointerId) active.drag.move(event)
  })
  handle.addEventListener('pointerup', event => {
    if (active?.pointerId !== event.pointerId) return
    active.drag.move(event)
    finish(true)
  })
  handle.addEventListener('lostpointercapture', event => {
    if (active?.pointerId === event.pointerId) finish(false)
  })

  return {
    cancel: () => finish(false),
    get active() { return active !== undefined }
  }
}

export function bindResizablePanel({ toggle, content, onOpenChange, canToggle, ...options }: ResizablePanelOptions) {
  const isOpen = () => toggle.ariaExpanded === 'true'
  const { host, panel } = options
  const resize = bindPanelResize(options, isOpen)

  const setOpen = (open: boolean): void => {
    if (isOpen() === open) return
    if (!open) resize.cancel()
    toggle.ariaExpanded = String(open)
    for (const element of content) {
      if (!open) {
        element.querySelectorAll<HTMLElement>(':popover-open').forEach(popover => popover.hidePopover())
      }
      element.hidden = !open
      element.inert = !open
    }
    if (open) resize.sync()
    onOpenChange?.(open)
  }

  toggle.addEventListener('click', () => {
    if (canToggle && !canToggle()) return
    setOpen(!isOpen())
  })
  host.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !isOpen() || event.defaultPrevented || event.isComposing ||
      document.querySelector(':popover-open') || (event.target instanceof Element && event.target.closest('dialog[open]'))) return
    if (event.target !== toggle && !panel.contains(event.target as Node)) return
    if (resize.cancel()) {
      event.preventDefault()
      return
    }
    if (document.body.dataset.section === 'settings') return
    event.preventDefault()
    setOpen(false)
    toggle.focus({ preventScroll: true })
  })

  new ResizeObserver(() => {
    if (isOpen()) resize.sync()
  }).observe(host)

  return { setOpen, isOpen }
}

function bindPanelResize({ host, panel, handle, side, storageKey }: PanelResizeOptions, isOpen: () => boolean) {
  const property = '--panel-preferred-width'
  const direction = (): number => side === 'left' || host.classList.contains('chat-workspace') &&
    document.body.dataset.workDock === 'left' ? 1 : -1
  const style = getComputedStyle(host)
  const minStoredWidth = parseFloat(style.getPropertyValue('--panel-stored-min-width'))
  let minWidth = minStoredWidth
  let maxWidth = minStoredWidth
  let defaultWidth = minWidth
  let preferredWidth: number | undefined

  const clampWidth = (width: number): number => Math.max(minWidth, Math.min(maxWidth, Math.round(width)))
  const currentWidth = (): number => clampWidth(preferredWidth ?? defaultWidth)

  const renderWidth = (width: number | undefined): void => {
    preferredWidth = width
    if (width === undefined) host.style.removeProperty(property)
    else host.style.setProperty(property, `${width}px`)
    handle.setAttribute('aria-valuenow', String(currentWidth()))
  }

  const sync = (): void => {
    const preference = parseFloat(host.style.getPropertyValue(property))
    preferredWidth = Number.isFinite(preference) ? preference : undefined
    const parsedMin = parseFloat(style.getPropertyValue('--panel-min-width'))
    const parsedDefault = parseFloat(style.getPropertyValue('--panel-default-width'))
    const parsedMax = parseFloat(getComputedStyle(panel).maxInlineSize)
    minWidth = Number.isFinite(parsedMin) ? parsedMin : minStoredWidth
    defaultWidth = Number.isFinite(parsedDefault) ? parsedDefault : minWidth
    maxWidth = Number.isFinite(parsedMax) ? Math.floor(parsedMax) : Math.max(minWidth, Math.floor(window.innerWidth))
    if (maxWidth < minWidth) minWidth = maxWidth
    handle.setAttribute('aria-valuemin', String(Math.round(minWidth)))
    handle.setAttribute('aria-valuemax', String(Math.round(maxWidth)))
    handle.setAttribute('aria-valuenow', String(currentWidth()))
  }

  const save = (): void => {
    if (preferredWidth === undefined) return
    host.dispatchEvent(new Event('zipply:panel-size'))
    try {
      appStorage.setItem(storageKey, String(preferredWidth))
    } catch (error) {
      console.warn('Не удалось сохранить ширину панели.', error)
    }
  }

  try {
    const saved = Number(appStorage.getItem(storageKey))
    if (Number.isSafeInteger(saved) && saved >= minStoredWidth) renderWidth(saved)
  } catch (error) {
    console.warn('Не удалось прочитать ширину панели.', error)
  }
  sync()

  const gesture = bindResizeDrag(handle, event => {
    if (!isOpen() || getComputedStyle(handle).display === 'none') return
    sync()
    const startX = event.clientX
    const startWidth = clampWidth(panel.getBoundingClientRect().width)
    const previousWidth = preferredWidth
    host.dataset.resizing = ''
    host.ownerDocument.body.toggleAttribute('data-sizing-panel', true)
    return {
      move(event) {
        const width = clampWidth(startWidth + direction() * (event.clientX - startX))
        // Keep the saved preference if the handle ends where it started in a narrow window.
        const nextWidth = width === startWidth ? previousWidth : width
        if (nextWidth !== preferredWidth) renderWidth(nextWidth)
      },
      finish(commit) {
        if (!commit) renderWidth(previousWidth)
        else if (preferredWidth !== previousWidth) save()
        delete host.dataset.resizing
        host.ownerDocument.body.removeAttribute('data-sizing-panel')
      }
    }
  })
  handle.addEventListener('dblclick', () => {
    if (!isOpen() || gesture.active) return
    renderWidth(undefined)
    try { appStorage.removeItem(storageKey) } catch { /* Continue with the default width. */ }
    host.dispatchEvent(new Event('zipply:panel-size'))
    sync()
  })
  handle.addEventListener('keydown', event => {
    if (!isOpen() || gesture.active || getComputedStyle(handle).display === 'none') return
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    sync()
    const width = currentWidth()
    const step = event.shiftKey ? 24 : 12
    let next = width
    switch (event.key) {
      case 'ArrowLeft': next -= direction() * step; break
      case 'ArrowRight': next += direction() * step; break
      case 'Home': next = minWidth; break
      case 'End': next = maxWidth; break
    }
    const clamped = clampWidth(next)
    if (clamped === width) return
    renderWidth(clamped)
    save()
  })
  window.addEventListener('resize', () => {
    gesture.cancel()
    sync()
  })

  return { cancel: gesture.cancel, sync }
}
