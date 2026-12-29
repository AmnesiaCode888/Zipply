import { reducedMotion } from './motion-preference'
export interface LightboxItem {
  id?: string
  name: string
  src: string
  kind?: 'image' | 'video'
  metaText?: string
  originEl?: HTMLElement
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

const activeClose = new WeakMap<Document, () => void>()

export function openMediaLightbox(
  items: readonly LightboxItem[],
  initialIndex = 0,
  originEl?: HTMLElement
): { close: () => void } {
  if (!items.length) return { close: () => {} }

  const initialOrigin = items[Math.max(0, Math.min(items.length - 1, initialIndex))]?.originEl ?? originEl
  const document = initialOrigin?.ownerDocument ?? window.document
  activeClose.get(document)?.()
  const originRect = initialOrigin?.getBoundingClientRect()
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

  const zoomGroup = document.createElement('div')
  zoomGroup.className = 'media-lightbox-zoom-group'
  const zoomOutBtn = createBtn('Уменьшить', 'zoom-out', 'icon-minus', true)
  const zoomReadoutBtn = createBtn('Сбросить масштаб', 'zoom-reset', 'Вписать')
  zoomReadoutBtn.classList.add('media-lightbox-zoom')
  const zoomInBtn = createBtn('Увеличить', 'zoom-in', 'icon-add', true)
  zoomGroup.append(zoomOutBtn, zoomReadoutBtn, zoomInBtn)
  const revealBtn = createBtn('Показать в папке', 'reveal', 'icon-folder', true)
  const closeBtn = createBtn('Закрыть просмотр', 'close', 'icon-close', true)
  controls.append(zoomGroup, revealBtn, closeBtn)
  topBar.append(info, controls)

  const stage = document.createElement('div')
  stage.className = 'media-lightbox-stage'

  const img = document.createElement('img')
  img.className = 'media-lightbox-image'
  img.draggable = false

  const videoWrap = document.createElement('div')
  videoWrap.className = 'media-lightbox-video-wrap'
  videoWrap.hidden = true

  const video = document.createElement('video')
  video.className = 'media-lightbox-video'
  video.playsInline = true
  video.preload = 'metadata'

  const playerBar = document.createElement('div')
  playerBar.className = 'media-lightbox-player-bar'

  const createPlayerSvg = (kind: 'play' | 'pause' | 'volume' | 'mute' | 'fullscreen'): SVGSVGElement => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('viewBox', '0 0 16 16')
    svg.setAttribute('width', '15')
    svg.setAttribute('height', '15')
    svg.setAttribute('fill', 'none')
    svg.setAttribute('aria-hidden', 'true')
    if (kind === 'play') {
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      p.setAttribute('d', 'M5 3.5v9l7.5-4.5L5 3.5z')
      p.setAttribute('fill', 'currentColor')
      svg.append(p)
    } else if (kind === 'pause') {
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      p.setAttribute('d', 'M4.5 3.5h2.2v9H4.5v-9zm4.8 0h2.2v9H9.3v-9z')
      p.setAttribute('fill', 'currentColor')
      svg.append(p)
    } else if (kind === 'volume') {
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      p.setAttribute('d', 'M3 6.2h2.4L8.8 3.5v9L5.4 9.8H3V6.2zm8.2-.4a3.5 3.5 0 0 1 0 4.4m1.9-6.2a6 6 0 0 1 0 8')
      p.setAttribute('stroke', 'currentColor')
      p.setAttribute('stroke-width', '1.4')
      p.setAttribute('stroke-linecap', 'round')
      p.setAttribute('stroke-linejoin', 'round')
      svg.append(p)
    } else if (kind === 'mute') {
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      p.setAttribute('d', 'M3 6.2h2.4L8.8 3.5v9L5.4 9.8H3V6.2zm8.5.3 3 3m0-3-3 3')
      p.setAttribute('stroke', 'currentColor')
      p.setAttribute('stroke-width', '1.4')
      p.setAttribute('stroke-linecap', 'round')
      p.setAttribute('stroke-linejoin', 'round')
      svg.append(p)
    } else {
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      p.setAttribute('d', 'M3 6V3.5h2.5M10.5 3.5H13V6M13 10v2.5h-2.5M5.5 12.5H3V10')
      p.setAttribute('stroke', 'currentColor')
      p.setAttribute('stroke-width', '1.4')
      p.setAttribute('stroke-linecap', 'round')
      p.setAttribute('stroke-linejoin', 'round')
      svg.append(p)
    }
    return svg
  }

  const playBtn = createBtn('Воспроизвести', 'video-play', '')
  playBtn.classList.add('media-lightbox-play-btn')
  playBtn.append(createPlayerSvg('play'))

  const timeEl = document.createElement('span')
  timeEl.className = 'media-lightbox-time'
  timeEl.textContent = '0:00 / 0:00'

  const seekInput = document.createElement('input')
  seekInput.type = 'range'
  seekInput.className = 'media-lightbox-seek'
  seekInput.min = '0'
  seekInput.max = '1000'
  seekInput.value = '0'
  seekInput.ariaLabel = 'Позиция воспроизведения'

  const muteBtn = createBtn('Выключить звук', 'video-mute', '')
  muteBtn.classList.add('media-lightbox-mute-btn')
  muteBtn.append(createPlayerSvg('volume'))

  const volumeInput = document.createElement('input')
  volumeInput.type = 'range'
  volumeInput.className = 'media-lightbox-volume'
  volumeInput.min = '0'
  volumeInput.max = '1'
  volumeInput.step = '0.05'
  volumeInput.value = '1'
  volumeInput.ariaLabel = 'Громкость'

  const SPEEDS = [1, 1.25, 1.5, 2]
  let speedIndex = 0
  const speedBtn = createBtn('Скорость воспроизведения', 'video-speed', '1×')
  speedBtn.classList.add('media-lightbox-speed-btn')

  const fullscreenBtn = createBtn('На весь экран', 'video-fullscreen', '')
  fullscreenBtn.classList.add('media-lightbox-fullscreen-btn')
  fullscreenBtn.append(createPlayerSvg('fullscreen'))

  playerBar.append(playBtn, timeEl, seekInput, muteBtn, volumeInput, speedBtn, fullscreenBtn)
  videoWrap.append(video, playerBar)
  stage.append(img, videoWrap)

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

  const formatTime = (sec: number): string => {
    if (!Number.isFinite(sec) || sec < 0) return '0:00'
    const total = Math.floor(sec)
    const h = Math.floor(total / 3600)
    const m = Math.floor((total % 3600) / 60)
    const s = total % 60
    return h > 0
      ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
      : `${m}:${String(s).padStart(2, '0')}`
  }

  let seeking = false
  let lastPlayState: boolean | null = null
  let lastMutedState: boolean | null = null
  const syncVideoControls = (): void => {
    const playing = !video.paused && !video.ended
    if (lastPlayState !== playing) {
      lastPlayState = playing
      playBtn.replaceChildren(createPlayerSvg(playing ? 'pause' : 'play'))
    }
    playBtn.ariaLabel = playing ? 'Пауза' : 'Воспроизвести'
    playBtn.title = playBtn.ariaLabel

    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0
    const current = Number.isFinite(video.currentTime) ? video.currentTime : 0
    timeEl.textContent = `${formatTime(current)} / ${formatTime(duration)}`
    if (!seeking) {
      const ratio = duration > 0 ? Math.round((current / duration) * 1000) : 0
      seekInput.value = String(ratio)
      seekInput.style.setProperty('--seek-progress', `${ratio / 10}%`)
    }
    const muted = video.muted || video.volume === 0
    if (lastMutedState !== muted) {
      lastMutedState = muted
      muteBtn.replaceChildren(createPlayerSvg(muted ? 'mute' : 'volume'))
    }
    muteBtn.ariaLabel = muted ? 'Включить звук' : 'Выключить звук'
    muteBtn.title = muteBtn.ariaLabel
    const effectiveVolume = video.muted ? 0 : video.volume
    volumeInput.value = String(effectiveVolume)
    volumeInput.style.setProperty('--vol-progress', `${Math.round(effectiveVolume * 100)}%`)
  }

  const togglePlay = (): void => {
    if (video.paused || video.ended) {
      void video.play().catch(() => {})
    } else {
      video.pause()
    }
  }

  let naturalLabel = ''
  const syncView = (): void => {
    const st = controller.getState()
    const item = items[st.index]
    const isVideo = item.kind === 'video'
    titleEl.textContent = item.name
    titleEl.title = item.name
    const metaParts: string[] = []
    if (items.length > 1) metaParts.push(`${st.index + 1} / ${items.length}`)
    if (naturalLabel) metaParts.push(naturalLabel)
    if (item.metaText) metaParts.push(item.metaText)
    metaEl.textContent = metaParts.join(' · ')
    metaEl.hidden = metaParts.length === 0

    revealBtn.hidden = !item.onReveal
    zoomGroup.hidden = isVideo
    img.hidden = isVideo
    videoWrap.hidden = !isVideo
    dialog.setAttribute('aria-label', isVideo ? 'Просмотр видео' : 'Просмотр изображения')
    if (isVideo) {
      stage.dataset.zoomed = 'false'
      img.style.transform = ''
      syncVideoControls()
      return
    }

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
    img.style.opacity = ''
    video.style.opacity = ''
    playerBar.style.opacity = ''
    video.pause()
    if (item.kind === 'video') {
      img.removeAttribute('src')
      video.src = item.src
      video.playbackRate = SPEEDS[speedIndex]
      video.load()
    } else {
      video.removeAttribute('src')
      video.load()
      img.alt = item.name
      img.src = item.src
    }
    syncView()
  }

  img.addEventListener('load', () => {
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      naturalLabel = `${img.naturalWidth} × ${img.naturalHeight}`
      syncView()
    }
  })

  video.addEventListener('loadedmetadata', () => {
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      naturalLabel = `${video.videoWidth} × ${video.videoHeight}`
      syncView()
    } else {
      syncVideoControls()
    }
  })
  video.addEventListener('timeupdate', syncVideoControls)
  video.addEventListener('play', syncVideoControls)
  video.addEventListener('pause', syncVideoControls)
  video.addEventListener('ended', syncVideoControls)
  video.addEventListener('volumechange', syncVideoControls)
  video.addEventListener('click', togglePlay)

  playBtn.addEventListener('click', togglePlay)
  seekInput.addEventListener('input', () => {
    seeking = true
    const ratio = Number(seekInput.value) / 1000
    seekInput.style.setProperty('--seek-progress', `${ratio * 100}%`)
    if (Number.isFinite(video.duration) && video.duration > 0) {
      video.currentTime = ratio * video.duration
    }
    syncVideoControls()
  })
  seekInput.addEventListener('change', () => { seeking = false })
  muteBtn.addEventListener('click', () => {
    video.muted = !video.muted
    if (!video.muted && video.volume === 0) video.volume = 0.7
    syncVideoControls()
  })
  volumeInput.addEventListener('input', () => {
    const v = Number(volumeInput.value)
    video.volume = v
    video.muted = v === 0
    syncVideoControls()
  })
  speedBtn.addEventListener('click', () => {
    speedIndex = (speedIndex + 1) % SPEEDS.length
    const rate = SPEEDS[speedIndex]
    video.playbackRate = rate
    speedBtn.textContent = `${rate}×`
  })
  fullscreenBtn.addEventListener('click', () => {
    if (document.fullscreenElement) {
      void document.exitFullscreen?.()
    } else {
      void videoWrap.requestFullscreen?.()
    }
  })

  let expandFallbackTimer: ReturnType<typeof setTimeout> | null = null
  let closed = false
  const close = (): void => {
    if (closed) return
    closed = true
    if (expandFallbackTimer !== null) {
      clearTimeout(expandFallbackTimer)
      expandFallbackTimer = null
    }
    video.pause()
    video.removeAttribute('src')
    video.load()
    if (activeClose.get(document) === close) activeClose.delete(document)
    document.defaultView?.removeEventListener('pagehide', close)
    document.removeEventListener('keydown', onKeyDown, true)
    if (typeof dialog.close === 'function' && dialog.open) dialog.close()
    dialog.remove()
  }
  activeClose.set(document, close)
  document.defaultView?.addEventListener('pagehide', close, { once: true })

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return
    if ((event.target as Element | null)?.closest?.('input, textarea, select, [contenteditable]') && event.key !== 'Escape') return
    const isVideo = items[controller.getState().index]?.kind === 'video'
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
    } else if (isVideo && (event.key === ' ' || event.key === 'k' || event.key === 'K')) {
      event.preventDefault()
      togglePlay()
    } else if (event.key === 'ArrowRight' && items.length > 1) {
      event.preventDefault()
      controller.next()
      loadCurrentItem()
    } else if (event.key === 'ArrowLeft' && items.length > 1) {
      event.preventDefault()
      controller.prev()
      loadCurrentItem()
    } else if (!isVideo && (event.key === '+' || event.key === '=')) {
      event.preventDefault()
      controller.zoomBy(1.25)
      syncView()
    } else if (!isVideo && event.key === '-') {
      event.preventDefault()
      controller.zoomBy(0.8)
      syncView()
    } else if (!isVideo && event.key === '0') {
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
    if (items[controller.getState().index]?.kind === 'video') return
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

  const prefersReducedMotion = reducedMotion.matches
  const activeItem = items[controller.getState().index]
  const isInitialVideo = activeItem?.kind === 'video'
  const canExpandFromOrigin = Boolean(originRect && originRect.width > 0 && originRect.height > 0 && !prefersReducedMotion)
  const targetEl: HTMLElement = isInitialVideo ? video : img

  if (canExpandFromOrigin) {
    targetEl.style.opacity = '0'
    if (isInitialVideo) playerBar.style.opacity = '0'
  }

  if (typeof dialog.showModal === 'function') dialog.showModal()
  else dialog.setAttribute('open', '')

  if (!prefersReducedMotion && typeof dialog.animate === 'function') {
    dialog.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: 200,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)'
    })
  }

  if (canExpandFromOrigin && originRect) {
    let animated = false
    const revealWithoutExpand = (): void => {
      if (animated || closed) return
      animated = true
      if (expandFallbackTimer !== null) {
        clearTimeout(expandFallbackTimer)
        expandFallbackTimer = null
      }
      targetEl.style.opacity = ''
      if (isInitialVideo) playerBar.style.opacity = ''
    }
    const runExpand = (): void => {
      if (animated || closed) return
      const rect = targetEl.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0 || typeof targetEl.animate !== 'function') {
        revealWithoutExpand()
        return
      }
      animated = true
      if (expandFallbackTimer !== null) {
        clearTimeout(expandFallbackTimer)
        expandFallbackTimer = null
      }
      targetEl.style.opacity = ''
      const dx = originRect.left + originRect.width / 2 - (rect.left + rect.width / 2)
      const dy = originRect.top + originRect.height / 2 - (rect.top + rect.height / 2)
      const scale = Math.max(0.12, Math.min(originRect.width / rect.width, originRect.height / rect.height))
      targetEl.animate(
        [
          { transform: `translate3d(${dx}px, ${dy}px, 0) scale(${scale})`, opacity: 0.65 },
          { transform: 'translate3d(0, 0, 0) scale(1)', opacity: 1 }
        ],
        { duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
      )
      if (isInitialVideo) {
        playerBar.style.opacity = ''
        if (typeof playerBar.animate === 'function') {
          playerBar.animate(
            [
              { opacity: 0, transform: 'translate3d(0, 6px, 0)' },
              { opacity: 1, transform: 'translate3d(0, 0, 0)' }
            ],
            { duration: 200, delay: 40, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'backwards' }
          )
        }
      }
    }

    if (isInitialVideo) {
      if (video.readyState >= 1 && video.videoWidth > 0) {
        runExpand()
      } else {
        video.addEventListener('loadedmetadata', runExpand, { once: true })
        video.addEventListener('error', revealWithoutExpand, { once: true })
        expandFallbackTimer = setTimeout(revealWithoutExpand, 280)
      }
    } else if (img.complete && img.naturalWidth > 0) {
      runExpand()
    } else {
      img.addEventListener('load', runExpand, { once: true })
      img.addEventListener('error', revealWithoutExpand, { once: true })
      expandFallbackTimer = setTimeout(revealWithoutExpand, 280)
    }
  }

  return { close }
}
