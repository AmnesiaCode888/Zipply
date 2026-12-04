export interface LightboxItem {
  id?: string
  name: string
  src: string
  metaText?: string
  onReveal?: () => void
}

export interface LightboxViewportState {
  index: number
  count: number
  zoom: number
  panX: number
  panY: number
  fitMode: boolean
}

const MIN_ZOOM = 0.25
const MAX_ZOOM = 6

function clampZoom(value: number): number {
  if (!Number.isFinite(value)) return 1
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(value * 100) / 100))
}

export function createLightboxViewportController(count: number, initialIndex = 0) {
  const safeCount = Math.max(1, Math.floor(count))
  const state: LightboxViewportState = {
    index: ((Math.floor(initialIndex) % safeCount) + safeCount) % safeCount,
    count: safeCount,
    zoom: 1,
    panX: 0,
    panY: 0,
    fitMode: true
  }

  const reset = (): void => {
    state.zoom = 1
    state.panX = 0
    state.panY = 0
    state.fitMode = true
  }

  const setZoom = (nextZoom: number, focalOffsetX = 0, focalOffsetY = 0): void => {
    const prevZoom = state.zoom
    const clamped = clampZoom(nextZoom)
    state.fitMode = false
    if (clamped <= 1) {
      state.panX = 0
      state.panY = 0
    } else if (prevZoom > 0 && (focalOffsetX !== 0 || focalOffsetY !== 0)) {
      const ratio = clamped / prevZoom
      state.panX = focalOffsetX - (focalOffsetX - state.panX) * ratio
      state.panY = focalOffsetY - (focalOffsetY - state.panY) * ratio
    }
    state.zoom = clamped
  }

  const zoomBy = (factor: number, focalOffsetX = 0, focalOffsetY = 0): void => {
    setZoom(state.zoom * factor, focalOffsetX, focalOffsetY)
  }

  const toggleFitOrActual = (actualZoom = 2): void => {
    if (state.fitMode) {
      state.fitMode = false
      state.zoom = clampZoom(actualZoom)
      state.panX = 0
      state.panY = 0
    } else {
      reset()
    }
  }

  const panBy = (dx: number, dy: number): void => {
    if (state.fitMode || state.zoom <= 1) return
    state.panX += dx
    state.panY += dy
  }

  const setIndex = (nextIndex: number): void => {
    state.index = ((Math.floor(nextIndex) % safeCount) + safeCount) % safeCount
    reset()
  }

  return {
    getState: (): LightboxViewportState => ({ ...state }),
    setZoom,
    zoomBy,
    toggleFitOrActual,
    panBy,
    reset,
    setIndex,
    next: (): void => setIndex(state.index + 1),
    prev: (): void => setIndex(state.index - 1)
  }
}

let activeClose: (() => void) | null = null

export function openMediaLightbox(
  items: readonly LightboxItem[],
  initialIndex = 0
): { close: () => void } {
  if (!items.length) return { close: () => {} }
  activeClose?.()

  const controller = createLightboxViewportController(items.length, initialIndex)
  const dialog = document.createElement('dialog')
  dialog.className = 'media-lightbox'
  dialog.setAttribute('aria-label', 'Просмотр изображения')

  const topBar = document.createElement('header')
  topBar.className = 'media-lightbox-bar'

  const info = document.createElement('div')
  info.className = 'media-lightbox-info'

  const titleEl = document.createElement('span')
  titleEl.className = 'media-lightbox-title'

  const metaEl = document.createElement('span')
  metaEl.className = 'media-lightbox-meta'
  info.append(titleEl, metaEl)

  const controls = document.createElement('div')
  controls.className = 'media-lightbox-controls'

  const createBtn = (label: string, action: string, textOrIcon: string, isIcon = false): HTMLButtonElement => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'media-lightbox-btn'
    btn.dataset.lightboxAction = action
    btn.ariaLabel = label
    btn.title = label
    if (isIcon) {
      const icon = document.createElement('span')
      icon.className = `ui-icon pack-icon ${textOrIcon}`
      icon.ariaHidden = 'true'
      btn.append(icon)
    } else {
      btn.textContent = textOrIcon
    }
    return btn
  }

  const zoomOutBtn = createBtn('Уменьшить', 'zoom-out', '−')
  const zoomReadoutBtn = createBtn('Сбросить масштаб', 'zoom-reset', 'Вписать')
  zoomReadoutBtn.classList.add('media-lightbox-zoom')
  const zoomInBtn = createBtn('Увеличить', 'zoom-in', '+')
  const revealBtn = createBtn('Показать в папке', 'reveal', 'icon-folder', true)
  const closeBtn = createBtn('Закрыть просмотр', 'close', 'icon-close', true)
  controls.append(zoomOutBtn, zoomReadoutBtn, zoomInBtn, revealBtn, closeBtn)
  topBar.append(info, controls)

  const stage = document.createElement('div')
  stage.className = 'media-lightbox-stage'

  const img = document.createElement('img')
  img.className = 'media-lightbox-image'
  img.draggable = false
  stage.append(img)

  let prevBtn: HTMLButtonElement | undefined
  let nextBtn: HTMLButtonElement | undefined
  if (items.length > 1) {
    prevBtn = createBtn('Предыдущее изображение', 'prev', 'icon-chevron', true)
    prevBtn.classList.add('media-lightbox-nav', 'media-lightbox-nav-prev')
    nextBtn = createBtn('Следующее изображение', 'next', 'icon-chevron', true)
    nextBtn.classList.add('media-lightbox-nav', 'media-lightbox-nav-next')
    stage.append(prevBtn, nextBtn)
  }

  dialog.append(topBar, stage)
  document.body.append(dialog)

  let naturalLabel = ''
  const syncView = (): void => {
    const st = controller.getState()
    const item = items[st.index]
    titleEl.textContent = item.name
    titleEl.title = item.name
    const metaParts: string[] = []
    if (items.length > 1) metaParts.push(`${st.index + 1} / ${items.length}`)
    if (naturalLabel) metaParts.push(naturalLabel)
    if (item.metaText) metaParts.push(item.metaText)
    metaEl.textContent = metaParts.join(' · ')
    metaEl.hidden = metaParts.length === 0

    revealBtn.hidden = !item.onReveal
    zoomReadoutBtn.textContent = st.fitMode ? 'Вписать' : `${Math.round(st.zoom * 100)}%`
    zoomOutBtn.disabled = st.zoom <= MIN_ZOOM
    zoomInBtn.disabled = st.zoom >= MAX_ZOOM

    stage.dataset.zoomed = !st.fitMode && st.zoom > 1 ? 'true' : 'false'
    if (st.fitMode && st.zoom === 1 && st.panX === 0 && st.panY === 0) {
      img.style.transform = ''
    } else {
      img.style.transform = `translate3d(${st.panX}px, ${st.panY}px, 0) scale(${st.zoom})`
    }
  }

  const loadCurrentItem = (): void => {
    const st = controller.getState()
    const item = items[st.index]
    naturalLabel = ''
    img.alt = item.name
    img.src = item.src
    syncView()
  }

  img.addEventListener('load', () => {
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      naturalLabel = `${img.naturalWidth} × ${img.naturalHeight}`
      syncView()
    }
  })

  let closed = false
  const close = (): void => {
    if (closed) return
    closed = true
    if (activeClose === close) activeClose = null
    document.removeEventListener('keydown', onKeyDown, true)
    if (typeof dialog.close === 'function' && dialog.open) dialog.close()
    dialog.remove()
  }
  activeClose = close

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
    } else if (event.key === 'ArrowRight' && items.length > 1) {
      event.preventDefault()
      controller.next()
      loadCurrentItem()
    } else if (event.key === 'ArrowLeft' && items.length > 1) {
      event.preventDefault()
      controller.prev()
      loadCurrentItem()
    } else if (event.key === '+' || event.key === '=') {
      event.preventDefault()
      controller.zoomBy(1.25)
      syncView()
    } else if (event.key === '-') {
      event.preventDefault()
      controller.zoomBy(0.8)
      syncView()
    } else if (event.key === '0') {
      event.preventDefault()
      controller.reset()
      syncView()
    }
  }
  document.addEventListener('keydown', onKeyDown, true)

  zoomInBtn.addEventListener('click', () => { controller.zoomBy(1.25); syncView() })
  zoomOutBtn.addEventListener('click', () => { controller.zoomBy(0.8); syncView() })
  zoomReadoutBtn.addEventListener('click', () => {
    if (controller.getState().fitMode) controller.setZoom(1)
    else controller.reset()
    syncView()
  })
  revealBtn.addEventListener('click', () => {
    const item = items[controller.getState().index]
    item.onReveal?.()
  })
  closeBtn.addEventListener('click', close)
  prevBtn?.addEventListener('click', () => { controller.prev(); loadCurrentItem() })
  nextBtn?.addEventListener('click', () => { controller.next(); loadCurrentItem() })

  stage.addEventListener('wheel', event => {
    event.preventDefault()
    const rect = stage.getBoundingClientRect()
    const focalX = event.clientX - (rect.left + rect.width / 2)
    const focalY = event.clientY - (rect.top + rect.height / 2)
    const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15
    controller.zoomBy(factor, focalX, focalY)
    syncView()
  }, { passive: false })

  let dragging = false
  let moved = false
  let lastX = 0
  let lastY = 0
  img.addEventListener('pointerdown', event => {
    if (event.button !== 0) return
    const st = controller.getState()
    if (st.fitMode || st.zoom <= 1) return
    dragging = true
    moved = false
    lastX = event.clientX
    lastY = event.clientY
    img.setPointerCapture?.(event.pointerId)
    stage.dataset.dragging = 'true'
  })
  img.addEventListener('pointermove', event => {
    if (!dragging) return
    const dx = event.clientX - lastX
    const dy = event.clientY - lastY
    if (Math.abs(dx) > 2 || Math.abs(dy) > 2) moved = true
    lastX = event.clientX
    lastY = event.clientY
    controller.panBy(dx, dy)
    syncView()
  })
  const stopDrag = (event: PointerEvent): void => {
    if (!dragging) return
    dragging = false
    delete stage.dataset.dragging
    if (img.hasPointerCapture?.(event.pointerId)) img.releasePointerCapture(event.pointerId)
  }
  img.addEventListener('pointerup', stopDrag)
  img.addEventListener('pointercancel', stopDrag)
  img.addEventListener('dblclick', event => {
    event.stopPropagation()
    controller.toggleFitOrActual(2)
    syncView()
  })

  stage.addEventListener('click', event => {
    if (moved) { moved = false; return }
    if (event.target === stage) close()
  })
  dialog.addEventListener('cancel', event => {
    event.preventDefault()
    close()
  })

  loadCurrentItem()
  if (typeof dialog.showModal === 'function') dialog.showModal()
  else dialog.setAttribute('open', '')

  return { close }
}
