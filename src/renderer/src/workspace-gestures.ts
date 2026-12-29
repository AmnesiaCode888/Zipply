import type { WorkEdge } from './workspace-groups'
import { bindResizeDrag } from './panel-resize'

interface Drop {
  group: string
  reference?: string
  after?: boolean
  side?: WorkEdge
}

export function bindWorkspaceGestures(panel: HTMLElement, drop: (id: string, destination: Drop) => void): () => void {
  let drag: { id: string; tab: HTMLElement; x: number; y: number; pointer: number; copy?: HTMLElement } | undefined
  let marker: HTMLElement | null = null
  let suppressClick = false
  function clearMark(): void {
    if (marker) delete marker.dataset.workDrop
    marker = null
  }
  function cancel(): void {
    clearMark()
    const previous = drag
    drag = undefined
    if (!previous) return
    const { copy, tab, pointer } = previous
    copy?.remove()
    delete tab.dataset.dragSource
    if (tab.hasPointerCapture(pointer)) tab.releasePointerCapture(pointer)
  }
  function hit(event: PointerEvent): Drop | undefined {
    clearMark()
    const el = document.elementFromPoint(event.clientX, event.clientY)
    const group = el?.closest<HTMLElement>('.work-group')
    const id = group?.dataset.group
    if (!el || !group || !id || !panel.contains(group)) return
    const item = el.closest<HTMLElement>('.work-tab-item')
    if (item) {
      const bounds = item.getBoundingClientRect()
      const after = event.clientX > bounds.left + bounds.width / 2
      marker = item
      marker.dataset.workDrop = after ? 'after' : 'before'
      return { group: id, reference: item.dataset.tabId, after }
    }
    const bounds = group.getBoundingClientRect()
    const x = (event.clientX - bounds.left) / bounds.width
    const y = (event.clientY - bounds.top) / bounds.height
    const side = el.closest('.work-toolbar') ? undefined
      : y > .78 ? 'bottom' : y < .22 ? 'top' : x < .22 ? 'left' : x > .78 ? 'right' : undefined
    marker = group
    marker.dataset.workDrop = side ?? 'inside'
    return { group: id, side }
  }
  panel.addEventListener('pointerdown', event => {
    const tab = (event.target as Element).closest<HTMLElement>('.work-tab')
    if (!tab || event.button || !event.isPrimary || drag) return
    drag = { id: tab.dataset.tabId!, tab, x: event.clientX, y: event.clientY, pointer: event.pointerId }
  })
  window.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.pointer) return
    if (!drag.copy) {
      if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 5) return
      if (!drag.tab.isConnected || !(event.buttons & 1)) return cancel()
      drag.tab.setPointerCapture(event.pointerId)
      drag.tab.dataset.dragSource = ''
      const ghost = document.createElement('span')
      ghost.className = 'work-drag-preview'
      ghost.ariaHidden = 'true'
      ghost.textContent = drag.tab.textContent
      document.body.append(ghost)
      drag.copy = ghost
    }
    const x = Math.max(0, Math.min(innerWidth - drag.copy.offsetWidth, event.clientX - 18))
    const y = Math.max(0, Math.min(innerHeight - drag.copy.offsetHeight, event.clientY - 13))
    drag.copy.style.transform = `translate(${x}px, ${y}px)`
    hit(event)
  })
  window.addEventListener('pointerup', event => {
    if (!drag || event.pointerId !== drag.pointer) return
    const { id, copy } = drag
    const placement = copy && hit(event)
    suppressClick = Boolean(copy)
    cancel()
    if (placement) drop(id, placement)
  })
  panel.addEventListener('lostpointercapture', event => { if (drag?.pointer === event.pointerId) cancel() })
  window.addEventListener('pointercancel', event => { if (drag?.pointer === event.pointerId) cancel() })
  window.addEventListener('pointerdown', () => { suppressClick = false }, true)
  window.addEventListener('click', event => {
    if (!suppressClick || !event.detail) return
    suppressClick = false
    event.preventDefault()
    event.stopImmediatePropagation()
  }, true)
  window.addEventListener('keydown', event => {
    if (!drag || event.key !== 'Escape') return
    event.preventDefault()
    event.stopImmediatePropagation()
    suppressClick = true
    cancel()
  }, true)
  window.addEventListener('blur', cancel)
  window.addEventListener('resize', cancel)
  return cancel
}

export interface SizeLimits { value: number; min: number; max: number; initial: number }

export function bindWorkspaceDivider(
  handle: HTMLElement,
  axis: () => 'x' | 'y',
  direction: () => 1 | -1,
  bounds: () => SizeLimits,
  resize: (next: number, save: boolean) => void
) {
  handle.tabIndex = 0
  handle.role = 'separator'
  const sync = (): void => {
    const limits = bounds()
    handle.setAttribute('aria-orientation', axis() === 'x' ? 'vertical' : 'horizontal')
    handle.setAttribute('aria-valuemin', String(Math.round(limits.min)))
    handle.setAttribute('aria-valuemax', String(Math.round(limits.max)))
    handle.setAttribute('aria-valuenow', String(Math.round(limits.value)))
  }
  const apply = (value: number, save: boolean): void => {
    const limits = bounds()
    resize(Math.max(limits.min, Math.min(limits.max, Math.round(value))), save)
    sync()
  }
  const gesture = bindResizeDrag(handle, event => {
    const { value } = bounds()
    const offset = axis() === 'x' ? 'clientX' : 'clientY'
    const start = event[offset]
    handle.dataset.sizing = ''
    return {
      move: pointer => apply(value + (pointer[offset] - start) * direction(), false),
      finish: commit => {
        delete handle.dataset.sizing
        apply(commit ? bounds().value : value, commit)
      }
    }
  })
  handle.addEventListener('dblclick', () => apply(bounds().initial, true))
  handle.addEventListener('keydown', event => {
    const { min, max, value } = bounds()
    const step = (event.shiftKey ? 24 : 8) * direction()
    const x = axis() === 'x'
    const next = event.key === 'Home' ? min : event.key === 'End' ? max
      : event.key === (x ? 'ArrowLeft' : 'ArrowUp') ? value - step
        : event.key === (x ? 'ArrowRight' : 'ArrowDown') ? value + step : null
    if (next === null) return
    event.preventDefault()
    apply(next, true)
  })
  return { sync, cancel: gesture.cancel }
}
