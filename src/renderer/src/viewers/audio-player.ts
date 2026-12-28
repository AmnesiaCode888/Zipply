import { formatByteSize } from '../services/workspaceContext'
import { renderPathBadgeIcon } from './code-preview-helpers'

const WAVEFORM_MAX_BYTES = 15 * 1024 * 1024
const SPEEDS = [1, 1.25, 1.5, 2]

function createPlayerSvg(kind: 'play' | 'pause' | 'volume' | 'mute'): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('width', '15')
  svg.setAttribute('height', '15')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  if (kind === 'play') {
    path.setAttribute('d', 'M5 3.5v9l7.5-4.5L5 3.5z')
    path.setAttribute('fill', 'currentColor')
  } else if (kind === 'pause') {
    path.setAttribute('d', 'M4.5 3.5h2.2v9H4.5v-9zm4.8 0h2.2v9H9.3v-9z')
    path.setAttribute('fill', 'currentColor')
  } else if (kind === 'volume') {
    path.setAttribute('d', 'M3 6.2h2.4L8.8 3.5v9L5.4 9.8H3V6.2zm8.2-.4a3.5 3.5 0 0 1 0 4.4m1.9-6.2a6 6 0 0 1 0 8')
    path.setAttribute('stroke', 'currentColor')
    path.setAttribute('stroke-width', '1.4')
    path.setAttribute('stroke-linecap', 'round')
    path.setAttribute('stroke-linejoin', 'round')
  } else {
    path.setAttribute('d', 'M3 6.2h2.4L8.8 3.5v9L5.4 9.8H3V6.2zm8.5.3 3 3m0-3-3 3')
    path.setAttribute('stroke', 'currentColor')
    path.setAttribute('stroke-width', '1.4')
    path.setAttribute('stroke-linecap', 'round')
    path.setAttribute('stroke-linejoin', 'round')
  }
  svg.append(path)
  return svg
}

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00'
  const total = Math.floor(sec)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`
}

function resolveFormatLabel(name: string, mime: string): string {
  const ext = name.split('.').pop()?.trim().toUpperCase()
  if (ext && ext.length <= 6 && ext !== name.toUpperCase()) return ext
  const sub = mime.split('/')[1]?.split(';')[0]?.toUpperCase()
  return sub || 'AUDIO'
}

/**
 * Renders a sleek Zipply audio player card with blob URL playback, seek/volume/speed controls, and optional waveform.
 */
export function renderWorkspaceAudioPlayer(
  body: HTMLElement,
  opts: {
    mime: string
    bytes: Uint8Array
    size: number
    name: string
    objectUrls: string[]
  }
): { destroy: () => void } {
  const { mime, bytes, size, name, objectUrls } = opts
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const url = URL.createObjectURL(new Blob([copy.buffer], { type: mime || 'audio/mpeg' }))
  objectUrls.push(url)

  let destroyed = false
  let audioCtx: AudioContext | null = null
  let peaks: number[] | null = null
  let seeking = false
  let lastPlayState: boolean | null = null
  let lastMutedState: boolean | null = null
  let speedIndex = 0

  const root = document.createElement('div')
  root.className = 'ws-audio-player'

  const card = document.createElement('div')
  card.className = 'ws-audio-card'

  const header = document.createElement('div')
  header.className = 'ws-audio-header'

  const icon = renderPathBadgeIcon(name, 'icon-document')
  const titleWrap = document.createElement('div')
  titleWrap.className = 'ws-audio-title-wrap'

  const titleEl = document.createElement('div')
  titleEl.className = 'ws-audio-title'
  titleEl.textContent = name
  titleEl.title = name

  const metaEl = document.createElement('div')
  metaEl.className = 'ws-audio-meta'
  metaEl.textContent = `${resolveFormatLabel(name, mime)} · ${formatByteSize(size)}`

  titleWrap.append(titleEl, metaEl)
  header.append(icon, titleWrap)

  const waveCanvas = document.createElement('canvas')
  waveCanvas.className = 'ws-audio-wave'
  waveCanvas.hidden = true

  const controls = document.createElement('div')
  controls.className = 'ws-audio-controls'

  const playBtn = document.createElement('button')
  playBtn.type = 'button'
  playBtn.className = 'ws-icon-btn ws-audio-play-btn'
  playBtn.title = 'Воспроизвести'
  playBtn.ariaLabel = 'Воспроизвести'
  playBtn.append(createPlayerSvg('play'))

  const timeEl = document.createElement('span')
  timeEl.className = 'ws-audio-time'
  timeEl.textContent = '0:00 / 0:00'

  const seekInput = document.createElement('input')
  seekInput.type = 'range'
  seekInput.className = 'ws-audio-seek'
  seekInput.min = '0'
  seekInput.max = '1000'
  seekInput.value = '0'
  seekInput.ariaLabel = 'Позиция воспроизведения'

  const muteBtn = document.createElement('button')
  muteBtn.type = 'button'
  muteBtn.className = 'ws-icon-btn ws-audio-mute-btn'
  muteBtn.title = 'Выключить звук'
  muteBtn.ariaLabel = 'Выключить звук'
  muteBtn.append(createPlayerSvg('volume'))

  const volumeInput = document.createElement('input')
  volumeInput.type = 'range'
  volumeInput.className = 'ws-audio-volume'
  volumeInput.min = '0'
  volumeInput.max = '1'
  volumeInput.step = '0.05'
  volumeInput.value = '1'
  volumeInput.ariaLabel = 'Громкость'

  const speedBtn = document.createElement('button')
  speedBtn.type = 'button'
  speedBtn.className = 'ws-btn ws-btn-ghost ws-audio-speed-btn'
  speedBtn.textContent = '1×'
  speedBtn.title = 'Скорость воспроизведения'
  speedBtn.ariaLabel = 'Скорость воспроизведения'

  controls.append(playBtn, timeEl, seekInput, muteBtn, volumeInput, speedBtn)

  const audio = document.createElement('audio')
  audio.preload = 'metadata'
  audio.src = url

  card.append(header, waveCanvas, controls, audio)
  root.append(card)
  body.replaceChildren(root)

  const drawWaveform = (progressRatio: number): void => {
    if (!peaks || waveCanvas.hidden) return
    const dpr = window.devicePixelRatio || 1
    const cssWidth = waveCanvas.clientWidth || 420
    const cssHeight = waveCanvas.clientHeight || 48
    if (waveCanvas.width !== Math.round(cssWidth * dpr) || waveCanvas.height !== Math.round(cssHeight * dpr)) {
      waveCanvas.width = Math.round(cssWidth * dpr)
      waveCanvas.height = Math.round(cssHeight * dpr)
    }
    const ctx = waveCanvas.getContext('2d')
    if (!ctx) return

    ctx.save()
    ctx.scale(dpr, dpr)
    ctx.clearRect(0, 0, cssWidth, cssHeight)

    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent-ink').trim() || '#2998ff'
    const count = peaks.length
    const gap = 2
    const barW = Math.max(2, (cssWidth - gap * (count - 1)) / count)
    const midY = cssHeight / 2

    for (let i = 0; i < count; i++) {
      const barH = Math.max(4, peaks[i] * (cssHeight - 6))
      const x = i * (barW + gap)
      const y = midY - barH / 2
      const played = i / count <= progressRatio
      ctx.fillStyle = played ? accent : 'rgba(255, 255, 255, 0.2)'
      ctx.beginPath()
      ctx.roundRect(x, y, barW, barH, 1.5)
      ctx.fill()
    }
    ctx.restore()
  }

  const syncControls = (): void => {
    const playing = !audio.paused && !audio.ended
    if (lastPlayState !== playing) {
      lastPlayState = playing
      playBtn.replaceChildren(createPlayerSvg(playing ? 'pause' : 'play'))
    }
    playBtn.ariaLabel = playing ? 'Пауза' : 'Воспроизвести'
    playBtn.title = playBtn.ariaLabel

    const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0
    const current = Number.isFinite(audio.currentTime) ? audio.currentTime : 0
    timeEl.textContent = `${formatTime(current)} / ${formatTime(duration)}`

    const ratio = duration > 0 ? Math.max(0, Math.min(1, current / duration)) : 0
    if (!seeking) {
      const sliderVal = Math.round(ratio * 1000)
      seekInput.value = String(sliderVal)
      seekInput.style.setProperty('--seek-progress', `${sliderVal / 10}%`)
    }
    drawWaveform(ratio)

    const muted = audio.muted || audio.volume === 0
    if (lastMutedState !== muted) {
      lastMutedState = muted
      muteBtn.replaceChildren(createPlayerSvg(muted ? 'mute' : 'volume'))
    }
    muteBtn.ariaLabel = muted ? 'Включить звук' : 'Выключить звук'
    muteBtn.title = muteBtn.ariaLabel
    const effectiveVolume = audio.muted ? 0 : audio.volume
    volumeInput.value = String(effectiveVolume)
    volumeInput.style.setProperty('--vol-progress', `${Math.round(effectiveVolume * 100)}%`)
  }

  playBtn.addEventListener('click', () => {
    if (audio.paused || audio.ended) {
      void audio.play().catch(() => {})
    } else {
      audio.pause()
    }
  })

  seekInput.addEventListener('input', () => {
    seeking = true
    const pct = Number(seekInput.value) / 10
    seekInput.style.setProperty('--seek-progress', `${pct}%`)
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      audio.currentTime = (Number(seekInput.value) / 1000) * audio.duration
    }
  })
  seekInput.addEventListener('change', () => {
    seeking = false
    syncControls()
  })

  muteBtn.addEventListener('click', () => {
    audio.muted = !audio.muted
    if (!audio.muted && audio.volume === 0) audio.volume = 0.8
    syncControls()
  })

  volumeInput.addEventListener('input', () => {
    const val = Number(volumeInput.value)
    audio.volume = val
    audio.muted = val === 0
    syncControls()
  })

  speedBtn.addEventListener('click', () => {
    speedIndex = (speedIndex + 1) % SPEEDS.length
    const rate = SPEEDS[speedIndex]
    audio.playbackRate = rate
    speedBtn.textContent = `${rate}×`
  })

  waveCanvas.addEventListener('click', event => {
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) return
    const rect = waveCanvas.getBoundingClientRect()
    if (rect.width <= 0) return
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width))
    audio.currentTime = ratio * audio.duration
    syncControls()
  })

  audio.addEventListener('loadedmetadata', syncControls)
  audio.addEventListener('timeupdate', syncControls)
  audio.addEventListener('play', syncControls)
  audio.addEventListener('pause', syncControls)
  audio.addEventListener('ended', syncControls)
  audio.addEventListener('volumechange', syncControls)

  if (size <= WAVEFORM_MAX_BYTES && typeof AudioContext !== 'undefined') {
    try {
      audioCtx = new AudioContext()
      void audioCtx
        .decodeAudioData(copy.buffer.slice(0))
        .then(decoded => {
          if (destroyed) return
          const channel = decoded.getChannelData(0)
          const bars = 88
          const step = Math.max(1, Math.floor(channel.length / bars))
          const sampled: number[] = []
          let maxPeak = 0.01
          for (let i = 0; i < bars; i++) {
            const start = i * step
            const end = Math.min(channel.length, start + step)
            let peak = 0
            for (let j = start; j < end; j++) {
              const abs = Math.abs(channel[j])
              if (abs > peak) peak = abs
            }
            if (peak > maxPeak) maxPeak = peak
            sampled.push(peak)
          }
          peaks = sampled.map(v => v / maxPeak)
          waveCanvas.hidden = false
          const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0
          drawWaveform(duration > 0 ? audio.currentTime / duration : 0)
        })
        .catch(() => {
          waveCanvas.hidden = true
        })
    } catch {
      waveCanvas.hidden = true
    }
  }

  syncControls()

  return {
    destroy: () => {
      destroyed = true
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
      if (audioCtx) {
        void audioCtx.close().catch(() => {})
        audioCtx = null
      }
    }
  }
}
