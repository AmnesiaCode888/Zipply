interface TabDrag {
  handle: HTMLElement
  id: string
  pointerId: number
  startX: number
  startY: number
  placementOffsetX: number
  placementOffsetY: number
  title: () => string
  preview?: HTMLElement
  previewWidth?: number
  previewHeight?: number
  sources?: HTMLElement[]
}

export function bindWorkspaceTabOrder(
  strip: HTMLElement,
  stack: HTMLElement,
  move: (id: string, targetId: string, after: boolean) => void
) {
  let dragging: TabDrag | undefined
  let marked: HTMLElement | undefined
  let suppressClick = false
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')

  const clearMark = (): void => {
    if (marked) delete marked.dataset.dropSide
    marked = undefined
  }

  const clear = (fade = false): void => {
    clearMark()
    const drag = dragging
    dragging = undefined
    const preview = drag?.preview
    if (preview && fade && !reducedMotion.matches) {
      const style = getComputedStyle(preview)
      const start = { opacity: style.opacity, scale: style.scale }
      preview.dataset.releasing = ''
      preview.getAnimations().forEach(animation => animation.cancel())
      const animation = preview.animate([start, { opacity: 0, scale: '0.96' }], { duration: 140, easing: 'ease-out' })
      void animation.finished.then(() => preview.remove(), () => preview.remove())
    } else {
      preview?.remove()
    }
    drag?.sources?.forEach(source => delete source.dataset.dragSource)
    if (drag?.handle.hasPointerCapture(drag.pointerId)) drag.handle.releasePointerCapture(drag.pointerId)
    delete strip.dataset.reordering
    delete stack.dataset.reordering
  }

  const bindSource = (handle: HTMLElement, id: string, title: () => string): void => {
    handle.addEventListener('pointerdown', event => {
      if (!event.isPrimary || event.button !== 0 || dragging) return
      const button = (event.target as Element).closest('button')
      if (button && button !== handle) return
      const bounds = handle.getBoundingClientRect()
      dragging = {
        handle, id, pointerId: event.pointerId, title,
        startX: event.clientX,
        startY: event.clientY,
        placementOffsetX: Math.min(event.clientX - bounds.x, 24),
        placementOffsetY: Math.min(event.clientY - bounds.y, 14)
      }
    })
    handle.addEventListener('lostpointercapture', event => {
      if (event.target === handle && event.pointerId === dragging?.pointerId) clear()
    })
  }

  const destination = (event: PointerEvent) => {
    const hit = document.elementFromPoint(event.clientX, event.clientY)
    const vertical = stack.contains(hit)
    if (!vertical && !strip.contains(hit)) return
    const container = vertical ? stack : strip
    const rest = [...container.querySelectorAll<HTMLElement>(':scope > [data-workspace-order-id]:not([data-closing])')]
      .filter(element => element.dataset.workspaceOrderId !== dragging?.id)
    const coordinate = vertical ? event.clientY : event.clientX
    const next = rest.find(element => {
      const box = element.getBoundingClientRect()
      return coordinate < (vertical ? box.top + box.height / 2 : box.left + box.width / 2)
    })
    return { target: next ?? rest.at(-1), after: !next }
  }

  window.addEventListener('pointermove', event => {
    const drag = dragging
    if (!drag || event.pointerId !== drag.pointerId) return
    if (!drag.preview) {
      const distance = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY)
      if (distance < 5 || !drag.handle.isConnected) return
      const preview = document.createElement('div')
      preview.className = 'workspace-drag-preview'
      preview.ariaHidden = 'true'
      preview.textContent = drag.title()
      document.body.append(preview)
      drag.preview = preview
      drag.previewWidth = preview.offsetWidth
      drag.previewHeight = preview.offsetHeight
      drag.sources = [...strip.children, ...stack.children].filter((node): node is HTMLElement =>
        node instanceof HTMLElement && node.dataset.workspaceOrderId === drag.id
      )
      drag.sources.forEach(source => { source.dataset.dragSource = '' })
      strip.dataset.reordering = ''
      stack.dataset.reordering = ''
      drag.handle.setPointerCapture(event.pointerId)
    }
    event.preventDefault()
    const x = Math.max(0, Math.min(window.innerWidth - (drag.previewWidth ?? 0), event.clientX - drag.placementOffsetX))
    const y = Math.max(0, Math.min(window.innerHeight - (drag.previewHeight ?? 0), event.clientY - drag.placementOffsetY))
    drag.preview.style.transform = `translate3d(${x}px, ${y}px, 0)`
    const placement = destination(event)
    if (placement?.target !== marked) clearMark()
    if (placement?.target) {
      placement.target.dataset.dropSide = placement.after ? 'after' : 'before'
      marked = placement.target
    }
  }, { passive: false })

  window.addEventListener('pointerup', event => {
    const drag = dragging
    if (!drag || event.pointerId !== drag.pointerId) return
    if (!drag.preview) {
      clear()
      return
    }
    const placement = destination(event)
    const targetId = placement?.target?.dataset.workspaceOrderId
    suppressClick = true
    clear(true)
    if (targetId && placement) move(drag.id, targetId, placement.after)
  })

  window.addEventListener('pointercancel', event => {
    if (event.pointerId === dragging?.pointerId) clear()
  })
  window.addEventListener('blur', () => clear())
  window.addEventListener('pointerdown', () => { suppressClick = false }, true)
  window.addEventListener('click', event => {
    if (!suppressClick || event.detail === 0) return
    suppressClick = false
    event.preventDefault()
    event.stopImmediatePropagation()
  }, true)
  window.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !dragging?.preview) return
    event.preventDefault()
    suppressClick = true
    clear()
  }, true)

  return { bindSource, reset: clear }
}

