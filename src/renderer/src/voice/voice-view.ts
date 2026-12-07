import type {
  VoiceHistoryTurn,
  VoiceOverlayPhase,
  VoiceOverlayStatePayload,
  VoiceToolkitKind,
  VoiceToolkitStatus,
  VoiceTurnEvent,
  VoiceTurnPhase
} from '../../../shared/voiceAssistant'

function createToolkitIconSvg(kind: VoiceToolkitKind, size = 14): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.5')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')

  if (kind === 'web_search') {
    const circle = document.createElementNS(ns, 'circle')
    circle.setAttribute('cx', '7')
    circle.setAttribute('cy', '7')
    circle.setAttribute('r', '4.3')
    const handle = document.createElementNS(ns, 'path')
    handle.setAttribute('d', 'M10.2 10.2L13.6 13.6')
    svg.append(circle, handle)
  } else if (kind === 'see_screen') {
    const eye = document.createElementNS(ns, 'path')
    eye.setAttribute('d', 'M1.8 8s2.4-4 6.2-4 6.2 4 6.2 4-2.4 4-6.2 4-6.2-4-6.2-4z')
    const pupil = document.createElementNS(ns, 'circle')
    pupil.setAttribute('cx', '8')
    pupil.setAttribute('cy', '8')
    pupil.setAttribute('r', '1.8')
    svg.append(eye, pupil)
  } else if (kind === 'terminal') {
    const prompt = document.createElementNS(ns, 'path')
    prompt.setAttribute('d', 'M3.5 4.5L7 8l-3.5 3.5M8.5 11.5h4')
    svg.append(prompt)
  } else if (kind === 'coding_agents') {
    const box = document.createElementNS(ns, 'rect')
    box.setAttribute('x', '2.5')
    box.setAttribute('y', '3')
    box.setAttribute('width', '11')
    box.setAttribute('height', '8.5')
    box.setAttribute('rx', '2')
    const base = document.createElementNS(ns, 'path')
    base.setAttribute('d', 'M6 14h4M5.8 7.2h.01M10.2 7.2h.01')
    svg.append(box, base)
  } else {
    const frame = document.createElementNS(ns, 'path')
    frame.setAttribute('d', 'M2.5 5.5V4a1.5 1.5 0 0 1 1.5-1.5h1.5m5 0H12A1.5 1.5 0 0 1 13.5 4v1.5m0 5V12a1.5 1.5 0 0 1-1.5 1.5h-1.5m-5 0H4A1.5 1.5 0 0 1 2.5 12v-1.5')
    const lens = document.createElementNS(ns, 'circle')
    lens.setAttribute('cx', '8')
    lens.setAttribute('cy', '8')
    lens.setAttribute('r', '2.1')
    svg.append(frame, lens)
  }
  return svg
}
import { lineWipe } from '../line-wipe'
import { rollText } from '../text-reel'
import { loadRouterStatus, loadSettings, saveVoiceModel } from '../services/settingsService'
import { getActiveWorkspaceContext } from '../services/workspaceContext'
import { registerTrayVoiceHandler, updateTrayVoiceSnapshot } from '../tray-bridge'
import type { TrayVoiceRuntimeStatus } from '../../../shared/tray'
import { getShortModelLabel } from './local-stt-picker'
import { createVoiceAudioWakeWord, unwrapIpcErrorMessage, type WakeWordAdapterStatus } from './voice-audio-wakeword'
import { createVoiceCalibrationModal } from './voice-calibration-modal'
import { createVoiceEarcons } from './voice-earcons'
import { createVoiceMiniSettings } from './voice-mini-settings'
import { needsVoiceCalibrationOnboarding } from './personal-wake-calibrator'
import { createVoiceStateStore } from './voice-state'
import { createVoiceTtsPlayer, type VoiceTtsPlayer } from './voice-tts-player'
import type { VoiceState } from './voice-types'
import {
  assistantReplyExpectsFollowUp,
  getWakeAgentDisplayPhrase,
  getWakeAgentGreeting,
  loadVoiceWakePreferences
} from './wakeword-preferences'

export interface VoiceWorkspaceHandle {
  activate(options?: { background?: boolean }): void
  deactivate(options?: { keepListening?: boolean }): void
  dispose(): void
}

const rewriteDuration = 360
const revealDelay = 130

function createZipplyEmblemSvg(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 402 258')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('class', 'voice-emblem-svg')

  const arch = document.createElementNS(ns, 'path')
  arch.setAttribute('d', 'M31 163C56 81 122 29 201 29S346 81 371 163')
  arch.setAttribute('fill', 'none')
  arch.setAttribute('stroke', '#f1f0e6')
  arch.setAttribute('stroke-linecap', 'round')
  arch.setAttribute('stroke-width', '58')
  arch.setAttribute('class', 'voice-emblem-arch')

  const leftEye = document.createElementNS(ns, 'ellipse')
  leftEye.setAttribute('cx', '137.5')
  leftEye.setAttribute('cy', '220')
  leftEye.setAttribute('rx', '43.5')
  leftEye.setAttribute('ry', '37')
  leftEye.setAttribute('fill', '#f1f0e6')
  leftEye.setAttribute('class', 'voice-emblem-eye is-left')

  const rightEye = document.createElementNS(ns, 'ellipse')
  rightEye.setAttribute('cx', '261.5')
  rightEye.setAttribute('cy', '220')
  rightEye.setAttribute('rx', '43.5')
  rightEye.setAttribute('ry', '37')
  rightEye.setAttribute('fill', '#f1f0e6')
  rightEye.setAttribute('class', 'voice-emblem-eye is-right')

  svg.append(arch, leftEye, rightEye)
  return svg
}

function createZipplyToolkitPropsSvg(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 402 258')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('class', 'voice-emblem-props')

  // Magnifying glass prop held near Zipply's lower-right when searching the web
  const loupe = document.createElementNS(ns, 'g')
  loupe.setAttribute('class', 'voice-emblem-prop-loupe')

  const lens = document.createElementNS(ns, 'circle')
  lens.setAttribute('cx', '286')
  lens.setAttribute('cy', '186')
  lens.setAttribute('r', '50')
  lens.setAttribute('fill', 'rgba(16, 16, 16, 0.55)')
  lens.setAttribute('stroke', '#f1f0e6')
  lens.setAttribute('stroke-width', '22')

  const glint = document.createElementNS(ns, 'path')
  glint.setAttribute('d', 'M260 166a32 32 0 0 1 26-14')
  glint.setAttribute('fill', 'none')
  glint.setAttribute('stroke', 'rgba(241, 240, 230, 0.5)')
  glint.setAttribute('stroke-width', '10')
  glint.setAttribute('stroke-linecap', 'round')

  const handle = document.createElementNS(ns, 'line')
  handle.setAttribute('x1', '322')
  handle.setAttribute('y1', '222')
  handle.setAttribute('x2', '374')
  handle.setAttribute('y2', '274')
  handle.setAttribute('stroke', '#f1f0e6')
  handle.setAttribute('stroke-width', '26')
  handle.setAttribute('stroke-linecap', 'round')

  loupe.append(lens, glint, handle)

  // Minimalist monochrome viewfinder corners for see_screen and screenshot
  const frame = document.createElementNS(ns, 'g')
  frame.setAttribute('class', 'voice-emblem-prop-frame')
  const corners = [
    'M-18 44V-12a18 18 0 0 1 18-18h56',
    'M346-30h56a18 18 0 0 1 18 18v56',
    'M420 214v56a18 18 0 0 1-18 18h-56',
    'M56 288H0a18 18 0 0 1-18-18v-56'
  ]
  for (const d of corners) {
    const corner = document.createElementNS(ns, 'path')
    corner.setAttribute('d', d)
    corner.setAttribute('fill', 'none')
    corner.setAttribute('stroke', '#f1f0e6')
    corner.setAttribute('stroke-width', '16')
    corner.setAttribute('stroke-linecap', 'round')
    corner.setAttribute('stroke-linejoin', 'round')
    frame.append(corner)
  }

  // Brief shutter flash for screenshot
  const flash = document.createElementNS(ns, 'rect')
  flash.setAttribute('class', 'voice-emblem-prop-flash')
  flash.setAttribute('x', '-24')
  flash.setAttribute('y', '-36')
  flash.setAttribute('width', '450')
  flash.setAttribute('height', '330')
  flash.setAttribute('rx', '42')
  flash.setAttribute('fill', '#f1f0e6')

  svg.append(loupe, frame, flash)
  return svg
}

function createSvgRoot(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('aria-hidden', 'true')
  return svg
}

function createMicSvg(muted: boolean): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = createSvgRoot()

  const capsule = document.createElementNS(ns, 'rect')
  capsule.setAttribute('x', '9')
  capsule.setAttribute('y', '3')
  capsule.setAttribute('width', '6')
  capsule.setAttribute('height', '11')
  capsule.setAttribute('rx', '3')
  capsule.setAttribute('stroke', 'currentColor')
  capsule.setAttribute('stroke-width', '1.8')

  const arc = document.createElementNS(ns, 'path')
  arc.setAttribute('d', 'M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3M9 21h6')
  arc.setAttribute('stroke', 'currentColor')
  arc.setAttribute('stroke-width', '1.8')
  arc.setAttribute('stroke-linecap', 'round')

  svg.append(capsule, arc)

  if (muted) {
    const slash = document.createElementNS(ns, 'path')
    slash.setAttribute('d', 'M4.5 4.5l15 15')
    slash.setAttribute('stroke', 'currentColor')
    slash.setAttribute('stroke-width', '1.8')
    slash.setAttribute('stroke-linecap', 'round')
    svg.append(slash)
  }

  return svg
}

function createSpeakerSvg(muted: boolean): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = createSvgRoot()

  const cone = document.createElementNS(ns, 'path')
  cone.setAttribute('d', 'M11 5.5L6.5 9H4a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1h2.5L11 18.5V5.5Z')
  cone.setAttribute('stroke', 'currentColor')
  cone.setAttribute('stroke-width', '1.8')
  cone.setAttribute('stroke-linejoin', 'round')
  svg.append(cone)

  if (muted) {
    const cross = document.createElementNS(ns, 'path')
    cross.setAttribute('d', 'M16 9.5l4.5 5M20.5 9.5L16 14.5')
    cross.setAttribute('stroke', 'currentColor')
    cross.setAttribute('stroke-width', '1.8')
    cross.setAttribute('stroke-linecap', 'round')
    svg.append(cross)
  } else {
    const wave1 = document.createElementNS(ns, 'path')
    wave1.setAttribute('d', 'M15.5 8.8a4.5 4.5 0 0 1 0 6.4M18.3 6.5a8 8 0 0 1 0 11')
    wave1.setAttribute('stroke', 'currentColor')
    wave1.setAttribute('stroke-width', '1.8')
    wave1.setAttribute('stroke-linecap', 'round')
    svg.append(wave1)
  }

  return svg
}

function createResetContextSvg(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = createSvgRoot()

  const arc = document.createElementNS(ns, 'path')
  arc.setAttribute('d', 'M4.5 12a7.5 7.5 0 1 0 2.1-5.2L4.5 8.9')
  arc.setAttribute('stroke', 'currentColor')
  arc.setAttribute('stroke-width', '1.8')
  arc.setAttribute('stroke-linecap', 'round')
  arc.setAttribute('stroke-linejoin', 'round')

  const head = document.createElementNS(ns, 'path')
  head.setAttribute('d', 'M4.5 4.8v4.1h4.1')
  head.setAttribute('stroke', 'currentColor')
  head.setAttribute('stroke-width', '1.8')
  head.setAttribute('stroke-linecap', 'round')
  head.setAttribute('stroke-linejoin', 'round')

  svg.append(arc, head)
  return svg
}

const TURN_PHASE_LABELS: Record<VoiceTurnPhase, string> = {
  classifying: 'Думаю…',
  acting: 'Выполняю…',
  searching: 'Ищу…',
  thinking: 'Думаю…',
  speaking: 'Отвечаю…',
  done: '',
  cancelled: '',
  error: ''
}

const MAX_VOICE_HISTORY_MESSAGES = 16
const MAX_CANCELLED_TURNS = 64

export function mountVoiceWorkspace(host: HTMLElement): VoiceWorkspaceHandle {
  let wakeActiveTimer: number | undefined
  let statusBannerTimer: number | undefined
  let actionCardTimer: number | undefined
  let audioAnimRafId: number | undefined
  let uiVisible = false
  let missingLocalModel = false
  let backgroundActivateSeq = 0
  let smoothedLevel = 0
  let smoothedBands = new Array<number>(9).fill(0)
  let latestAudioLevel = 0
  let latestAudioBands: number[] | undefined
  let latestSpeechActive = false
  let quietInput = false
  let lastRenderedSpeech = false
  let wakeHitText: string | null = null
  let statusBanner: { text: string; state: 'detected' | 'error' | 'idle' } | null = null
  let adapterStatus: WakeWordAdapterStatus = 'idle'
  let adapterErrorDetail = ''

  let activeTurnId: string | null = null
  let activeTurnPhase: VoiceTurnPhase | null = null
  let activeTurnPhaseLabel = ''
  let activeTurnAssistantBuffer = ''
  let lastFinalAssistantText = ''
  let overlayQueryText = ''
  let overlayAnswerText = ''
  let overlayErrorText = ''
  let overlayLingerTimer: number | undefined
  let lastOverlaySignature = ''
  let activeToolkit: VoiceToolkitStatus | null = null
  let toolkitHideTimer: number | undefined
  let syncToolkitUi: ((status: VoiceToolkitStatus | null) => void) | null = null

  function clearToolkitHideTimer(): void {
    if (toolkitHideTimer !== undefined) {
      window.clearTimeout(toolkitHideTimer)
      toolkitHideTimer = undefined
    }
  }

  function setToolkitStatus(next: VoiceToolkitStatus | null, autoHideMs?: number): void {
    clearToolkitHideTimer()
    activeToolkit = next
    syncToolkitUi?.(next)
    syncBackgroundOverlay()
    if (next && autoHideMs && autoHideMs > 0) {
      toolkitHideTimer = window.setTimeout(() => {
        toolkitHideTimer = undefined
        activeToolkit = null
        syncToolkitUi?.(null)
        syncBackgroundOverlay()
      }, autoHideMs)
    }
  }
  let ttsPlaying = false
  let ttsDucked = false
  let suppressFollowUpOnStop = false
  let thinkingCueTimer: number | undefined
  let followUpProgress = 1
  let ttsPlayer: VoiceTtsPlayer | null = null
  let coreFlipAnim: Animation | undefined
  let captionsFlipAnim: Animation | undefined
  let wakeStatusAnim: Animation | undefined
  let lastWakeStatusText = ''
  const earcons = createVoiceEarcons()
  let unsubTurnEvent: (() => void) | null = null
  let unsubTtsChunk: (() => void) | null = null
  const voiceHistory: VoiceHistoryTurn[] = []
  const cancelledTurnIds = new Set<string>()

  const rememberCancelledTurn = (turnId: string): void => {
    if (!turnId) return
    if (cancelledTurnIds.has(turnId)) cancelledTurnIds.delete(turnId)
    cancelledTurnIds.add(turnId)
    while (cancelledTurnIds.size > MAX_CANCELLED_TURNS) {
      const oldest = cancelledTurnIds.values().next().value
      if (oldest === undefined) break
      cancelledTurnIds.delete(oldest)
    }
  }

  const pushVoiceHistory = (role: 'user' | 'assistant', content: string): void => {
    const clean = content.trim()
    if (!clean) return
    voiceHistory.push({ role, content: clean })
    if (voiceHistory.length > MAX_VOICE_HISTORY_MESSAGES) {
      voiceHistory.splice(0, voiceHistory.length - MAX_VOICE_HISTORY_MESSAGES)
    }
  }

  const clearWakeTimer = (): void => {
    window.clearTimeout(wakeActiveTimer)
    wakeActiveTimer = undefined
  }

  const clearStatusBanner = (): void => {
    window.clearTimeout(statusBannerTimer)
    statusBannerTimer = undefined
    statusBanner = null
  }

  const hideActionCard = (): void => {
    window.clearTimeout(actionCardTimer)
    actionCardTimer = undefined
    if (actionCard.hidden) return
    withSmoothStageLayout(() => {
      actionCard.hidden = true
      delete actionCard.dataset.ok
      actionTitle.textContent = ''
      actionDetail.textContent = ''
      actionDetail.hidden = true
    })
  }

  const showActionCard = (title: string, detail: string | undefined, ok: boolean): void => {
    window.clearTimeout(actionCardTimer)
    actionCardTimer = undefined
    const cleanDetail = detail?.trim() || ''
    withSmoothStageLayout(() => {
      actionCard.hidden = false
      actionCard.dataset.ok = String(ok)
      actionTitle.textContent = title
      actionDetail.textContent = cleanDetail
      actionDetail.hidden = !cleanDetail
    })
  }

  const clearThinkingCueTimer = (): void => {
    window.clearTimeout(thinkingCueTimer)
    thinkingCueTimer = undefined
  }

  const armThinkingCueTimer = (): void => {
    clearThinkingCueTimer()
    thinkingCueTimer = window.setTimeout(() => {
      thinkingCueTimer = undefined
      if (activeTurnId && !ttsPlaying && store?.getState().active) {
        earcons.playThinking()
      }
    }, 650)
  }

  const syncEarconsEnabled = (): void => {
    const prefs = miniSettings?.getPreferences()
    const speakerMuted = store?.getState().speakerMuted ?? false
    earcons.setEnabled(Boolean(prefs?.soundCuesEnabled ?? true) && !speakerMuted)
  }

  const pushOverlayPayload = (payload: VoiceOverlayStatePayload): void => {
    const sig = JSON.stringify(payload)
    if (sig === lastOverlaySignature) return
    lastOverlaySignature = sig
    try {
      window.api?.voice?.sendOverlayState?.(payload)
    } catch {
      /* ignore */
    }
  }

  const clearOverlayLinger = (): void => {
    if (overlayLingerTimer !== undefined) {
      window.clearTimeout(overlayLingerTimer)
      overlayLingerTimer = undefined
    }
  }

  const syncBackgroundOverlay = (opts?: { lingerMs?: number }): void => {
    const active = store?.getState().active ?? false
    if (!active) {
      clearOverlayLinger()
      overlayQueryText = ''
      overlayAnswerText = ''
      overlayErrorText = ''
      pushOverlayPayload({ phase: 'hidden' })
      return
    }

    if (opts?.lingerMs && (overlayAnswerText || overlayErrorText)) {
      clearOverlayLinger()
      const phase: VoiceOverlayPhase = overlayErrorText ? 'error' : 'speaking'
      pushOverlayPayload({
        phase,
        queryText: overlayQueryText || undefined,
        answerText: overlayErrorText || overlayAnswerText || undefined
      })
      overlayLingerTimer = window.setTimeout(() => {
        overlayLingerTimer = undefined
        if (!activeTurnId && !ttsPlaying && adapterStatus !== 'capturing' && adapterStatus !== 'transcribing') {
          overlayQueryText = ''
          overlayAnswerText = ''
          overlayErrorText = ''
          pushOverlayPayload({ phase: 'hidden' })
        }
      }, opts.lingerMs)
      return
    }

    let phase: VoiceOverlayPhase = 'hidden'
    let statusText: string | undefined
    if (overlayErrorText) {
      phase = 'error'
      statusText = overlayErrorText
    } else if (activeTurnId || ttsPlaying) {
      phase = overlayAnswerText || ttsPlaying || activeTurnPhase === 'speaking' ? 'speaking' : 'thinking'
      statusText = activeTurnPhaseLabel || 'Думаю…'
    } else if (adapterStatus === 'capturing') {
      phase = 'capturing'
      statusText = 'Слушаю…'
    } else if (adapterStatus === 'transcribing') {
      phase = 'transcribing'
      statusText = 'Распознаю…'
    } else if (overlayLingerTimer !== undefined && (overlayAnswerText || overlayErrorText)) {
      return
    }

    if (phase === 'hidden') {
      clearOverlayLinger()
      pushOverlayPayload({ phase: 'hidden' })
      return
    }

    clearOverlayLinger()
    pushOverlayPayload({
      phase,
      queryText: overlayQueryText || undefined,
      answerText: overlayErrorText || overlayAnswerText || undefined,
      statusText,
      toolkit: activeToolkit ?? undefined
    })
  }

  const cancelActiveTurn = (fadeMs = 0): void => {
    clearThinkingCueTimer()
    const turnToCancel = activeTurnId
    activeTurnId = null
    activeTurnPhase = null
    activeTurnPhaseLabel = ''
    activeTurnAssistantBuffer = ''
    if (turnToCancel) {
      rememberCancelledTurn(turnToCancel)
      try {
        window.api?.voice?.cancelTurn?.(turnToCancel)
      } catch {
        /* ignore */
      }
    }
    suppressFollowUpOnStop = true
    try {
      ttsPlayer?.stop(undefined, fadeMs)
    } finally {
      suppressFollowUpOnStop = false
    }
    ttsPlaying = false
    ttsDucked = false
    overlayQueryText = ''
    overlayAnswerText = ''
    overlayErrorText = ''
    setToolkitStatus(null)
    syncBackgroundOverlay()
    adapter.setAssistantBusy?.(false)
  }

  const truncateLastAssistantHistoryOnBarge = (playedMs: number): void => {
    const streamed = activeTurnAssistantBuffer.trim()
    const formatTruncated = (text: string): string => {
      const approxTotalMs = Math.max(1200, text.length * 68)
      if (playedMs <= 0) {
        return '[Ответ прерван пользователем до начала озвучивания]'
      }
      if (playedMs >= approxTotalMs * 0.85) return text
      const ratio = Math.max(0.08, Math.min(0.9, playedMs / approxTotalMs))
      const cutAt = Math.max(12, Math.round(text.length * ratio))
      const spaceIdx = text.lastIndexOf(' ', cutAt + 12)
      const snippet = text.slice(0, spaceIdx > 8 ? spaceIdx : cutAt).trimEnd()
      return `${snippet}… [перебито пользователем]`
    }

    if (streamed) {
      pushVoiceHistory('assistant', formatTruncated(streamed))
      return
    }
    const last = voiceHistory[voiceHistory.length - 1]
    if (!last || last.role !== 'assistant') return
    last.content = formatTruncated(last.content)
  }

  const showTransientBanner = (
    text: string,
    state: 'detected' | 'error' | 'idle',
    durationMs: number
  ): void => {
    clearStatusBanner()
    statusBanner = { text, state }
    if (store) syncWakeStatus(store.getState())
    statusBannerTimer = window.setTimeout(() => {
      statusBannerTimer = undefined
      statusBanner = null
      if (store) syncWakeStatus(store.getState())
    }, durationMs)
  }

  const syncAssistantBusyState = (): void => {
    const busy = Boolean(activeTurnId || ttsPlaying)
    adapter.setAssistantBusy?.(busy)
    adapter.setAssistantSpeaking?.(
      ttsPlaying && !store?.getState().speakerMuted,
      ttsPlayer?.getEstimatedLatencyMs()
    )
    syncHeroVoiceState()
  }

  const restoreHeadlineFromState = (): void => {
    const latest = store.getState()
    if (!latest.active) return
    syncWakeStatus(latest)
    syncHeadlineFromCurrentState(latest)
  }

  const getPrimaryWakeWord = (): string => {
    const prefs = miniSettings?.getPreferences()
    return prefs ? getWakeAgentDisplayPhrase(prefs.wakeAgent) : 'Jarvis'
  }

  const handleTurnEvent = (event: VoiceTurnEvent): void => {
    if (!store || !store.getState().active) return
    if (!event?.turnId || event.turnId !== activeTurnId || cancelledTurnIds.has(event.turnId)) return

    switch (event.type) {
      case 'phase': {
        if (event.phase === 'done' || event.phase === 'cancelled' || event.phase === 'error') {
          clearThinkingCueTimer()
          if (event.phase === 'cancelled' && !ttsPlaying) {
            const cancelledId = event.turnId
            activeTurnId = null
            activeTurnAssistantBuffer = ''
            let removedCaption = false
            for (let i = captionEntries.length - 1; i >= 0; i--) {
              if (captionEntries[i].turnId === cancelledId) {
                captionEntries.splice(i, 1)
                removedCaption = true
              }
            }
            if (voiceHistory[voiceHistory.length - 1]?.role === 'user') {
              voiceHistory.pop()
            }
            if (removedCaption) renderCaptions()
            syncAssistantBusyState()
            syncContextIndicator()
            restoreHeadlineFromState()
          }
          activeTurnPhase = null
          activeTurnPhaseLabel = ''
        } else {
          activeTurnPhase = event.phase
          activeTurnPhaseLabel = event.label?.trim() || TURN_PHASE_LABELS[event.phase] || ''
        }
        const state = store.getState()
        syncWakeStatus(state)
        syncHeadlineFromCurrentState(state)
        syncHeroVoiceState()
        syncBackgroundOverlay()
        syncTrayVoiceStatus()
        break
      }
      case 'toolkit': {
        const autoHideMs = event.toolkit.state === 'running' ? undefined : 2000
        setToolkitStatus(event.toolkit, autoHideMs)
        break
      }
      case 'action': {
        showActionCard(event.title, event.detail, event.ok)
        break
      }
      case 'token': {
        activeTurnAssistantBuffer += event.content
        const clean = activeTurnAssistantBuffer.trim()
        if (clean) {
          upsertAssistantCaption(event.turnId, clean)
          overlayAnswerText = clean
        }
        if (activeTurnPhase !== 'speaking') {
          activeTurnPhase = 'speaking'
          activeTurnPhaseLabel = TURN_PHASE_LABELS.speaking
          const state = store.getState()
          syncWakeStatus(state)
          syncHeadlineFromCurrentState(state)
        }
        syncBackgroundOverlay()
        break
      }
      case 'final': {
        clearThinkingCueTimer()
        const finalText = (event.text || activeTurnAssistantBuffer).trim()
        if (finalText) {
          lastFinalAssistantText = finalText
          overlayAnswerText = finalText
          upsertAssistantCaption(event.turnId, finalText)
          pushVoiceHistory('assistant', finalText)
        }
        activeTurnId = null
        activeTurnPhase = null
        activeTurnPhaseLabel = ''
        activeTurnAssistantBuffer = ''
        syncAssistantBusyState()
        syncContextIndicator()
        if (!actionCard.hidden) {
          window.clearTimeout(actionCardTimer)
          actionCardTimer = window.setTimeout(hideActionCard, 6000)
        }
        const latest = store.getState()
        if (
          !ttsPlaying &&
          !ttsPlayer?.isPlaying() &&
          latest.active &&
          !latest.micMuted &&
          latest.inputMode === 'vad' &&
          adapterStatus !== 'capturing' &&
          adapterStatus !== 'transcribing'
        ) {
          const followUpMs = assistantReplyExpectsFollowUp(lastFinalAssistantText) ? 7800 : 4800
          adapter.beginFollowUp?.(followUpMs)
        }
        restoreHeadlineFromState()
        syncBackgroundOverlay(finalText ? { lingerMs: 2800 } : undefined)
        break
      }
      case 'error': {
        clearThinkingCueTimer()
        const failedTurnId = event.turnId
        activeTurnId = null
        activeTurnPhase = null
        activeTurnPhaseLabel = ''
        activeTurnAssistantBuffer = ''
        ttsPlayer?.stop(failedTurnId)
        ttsPlaying = false
        ttsDucked = false
        syncAssistantBusyState()
        overlayErrorText = event.message || 'Не удалось выполнить голосовой запрос'
        showTransientBanner(overlayErrorText, 'error', 4500)
        restoreHeadlineFromState()
        syncBackgroundOverlay({ lingerMs: 3200 })
        break
      }
    }
  }

  const stopAudioAnimLoop = (): void => {
    if (audioAnimRafId !== undefined) {
      window.cancelAnimationFrame(audioAnimRafId)
      audioAnimRafId = undefined
    }
    smoothedLevel = 0
    smoothedBands.fill(0)
    hero.style.setProperty('--voice-mic-level', '0')
    hero.style.setProperty('--voice-tts-level', '0')
    resetEqBars()
  }

  const ensureAudioAnimLoop = (): void => {
    if (!uiVisible || document.hidden || host.hidden) return
    if (audioAnimRafId !== undefined) return
    const tick = (): void => {
      const state = store?.getState()
      const speakerMuted = Boolean(state?.speakerMuted)
      const micMuted = Boolean(state?.micMuted)
      const isTts = ttsPlaying && ttsPlayer && !speakerMuted
      const isMic =
        !isTts &&
        !micMuted &&
        (adapterStatus === 'capturing' || adapterStatus === 'followup' || ttsDucked)

      let targetLvl = 0
      let targetBands: number[] | undefined
      if (isTts && ttsPlayer) {
        targetLvl = ttsPlayer.getOutputLevel()
        targetBands = ttsPlayer.getOutputBands(9)
      } else if (isMic) {
        targetLvl = latestAudioLevel
        targetBands = latestAudioBands
      }

      const alphaLvl = targetLvl > smoothedLevel ? 0.36 : 0.15
      smoothedLevel += (targetLvl - smoothedLevel) * alphaLvl
      if (smoothedLevel < 0.004 && targetLvl === 0) smoothedLevel = 0

      let maxBand = 0
      for (let i = 0; i < 9; i++) {
        const distCenter = Math.abs(i - 4)
        const fallback = targetLvl * Math.max(0.28, 1 - distCenter * 0.16)
        const targetVal = targetBands && typeof targetBands[i] === 'number' ? targetBands[i] : fallback
        const alpha = targetVal > smoothedBands[i] ? 0.36 : 0.15
        smoothedBands[i] += (targetVal - smoothedBands[i]) * alpha
        if (smoothedBands[i] < 0.004 && targetVal === 0) smoothedBands[i] = 0
        if (smoothedBands[i] > maxBand) maxBand = smoothedBands[i]
      }

      if (isTts) {
        hero.style.setProperty('--voice-tts-level', smoothedLevel.toFixed(3))
        hero.style.setProperty('--voice-mic-level', '0')
      } else {
        hero.style.setProperty('--voice-mic-level', smoothedLevel.toFixed(3))
        hero.style.setProperty('--voice-tts-level', '0')
      }
      applyEqBands(smoothedBands, smoothedLevel)

      const hearing = Boolean(isMic && latestSpeechActive)
      if (hearing !== lastRenderedSpeech) {
        lastRenderedSpeech = hearing
        hero.classList.toggle('is-hearing-speech', hearing)
      }

      if (isTts || isMic || smoothedLevel > 0.004 || maxBand > 0.004) {
        audioAnimRafId = window.requestAnimationFrame(tick)
      } else {
        audioAnimRafId = undefined
        resetEqBars()
      }
    }
    audioAnimRafId = window.requestAnimationFrame(tick)
  }

  const ensureVoiceBridge = (): void => {
    if (!ttsPlayer) {
      ttsPlayer = createVoiceTtsPlayer({
        onPlaybackStateChange: (playing) => {
          ttsPlaying = playing
          if (playing) {
            clearThinkingCueTimer()
            ensureAudioAnimLoop()
          } else {
            ttsDucked = false
            ensureAudioAnimLoop()
          }
          syncAssistantBusyState()
          syncContextIndicator()
          if (!store) return
          const state = store.getState()
          if (!state.active) return
          if (
            !suppressFollowUpOnStop &&
            !playing &&
            !activeTurnId &&
            !state.micMuted &&
            state.inputMode === 'vad' &&
            adapterStatus !== 'capturing' &&
            adapterStatus !== 'transcribing'
          ) {
            const followUpMs = assistantReplyExpectsFollowUp(lastFinalAssistantText) ? 7800 : 4800
            adapter.beginFollowUp?.(followUpMs)
          }
          syncWakeStatus(state)
          syncHeadlineFromCurrentState(state)
        },
        onError: (msg) => {
          showTransientBanner(msg, 'error', 4000)
        }
      })
      if (store) {
        ttsPlayer.setMuted(store.getState().speakerMuted)
      }
    }
    if (!unsubTurnEvent && window.api?.voice?.onTurnEvent) {
      unsubTurnEvent = window.api.voice.onTurnEvent(handleTurnEvent)
    }
    if (!unsubTtsChunk && window.api?.voice?.onTtsChunk) {
      unsubTtsChunk = window.api.voice.onTtsChunk((chunk) => {
        if (!store || !store.getState().active) return
        if (!chunk?.turnId || cancelledTurnIds.has(chunk.turnId)) return
        ttsPlayer?.enqueueChunk(chunk)
      })
    }
  }

  const teardownVoiceBridge = (): void => {
    cancelActiveTurn()
    stopAudioAnimLoop()
    hideActionCard()
    if (unsubTurnEvent) {
      unsubTurnEvent()
      unsubTurnEvent = null
    }
    if (unsubTtsChunk) {
      unsubTtsChunk()
      unsubTtsChunk = null
    }
    if (ttsPlayer) {
      ttsPlayer.dispose()
      ttsPlayer = null
    }
    ttsPlaying = false
    ttsDucked = false
  }

  let miniSettings: ReturnType<typeof createVoiceMiniSettings> | undefined = undefined
  let calibrationModal: ReturnType<typeof createVoiceCalibrationModal> | undefined = undefined
  let store!: ReturnType<typeof createVoiceStateStore>
  const adapter = createVoiceAudioWakeWord({
    getHistory: () => voiceHistory.slice(-4),
    onInputQualityChange: (quiet) => {
      quietInput = quiet
      if (store) syncWakeStatus(store.getState())
    },
    onEchoCancellationUnavailable: () => {
      showTransientBanner('Эхоподавление недоступно — попробуйте наушники', 'idle', 5000)
    },
    onBargeInDuck: () => {
      ttsDucked = true
      ttsPlayer?.duck(20)
      syncHeroVoiceState()
    },
    onBargeInResume: () => {
      ttsDucked = false
      ttsPlayer?.unduck(35)
      syncHeroVoiceState()
    },
    onBargeInCommit: () => {
      const playedMs = ttsPlayer?.getPlayedDurationMs() ?? 0
      truncateLastAssistantHistoryOnBarge(playedMs)
      cancelActiveTurn(15)
      hideActionCard()
      restoreHeadlineFromState()
      syncHeroVoiceState()
    },
    onFollowUpCountdown: (remainingMs, totalMs) => {
      followUpProgress = totalMs > 0 ? Math.max(0, Math.min(1, remainingMs / totalMs)) : 0
      hero.style.setProperty('--voice-followup-progress', followUpProgress.toFixed(3))
    },
    onAudioLevel: (level, speechActive, bands) => {
      latestAudioLevel = level
      latestAudioBands = bands
      latestSpeechActive = speechActive
      if (store?.getState().active && !store?.getState().micMuted) {
        ensureAudioAnimLoop()
      }
    },
    onStatusChange: (nextStatus, detail) => {
      adapterStatus = nextStatus
      adapterErrorDetail = detail ?? ''
      if (store) {
        const state = store.getState()
        syncWakeStatus(state)
        syncHeadlineFromCurrentState(state)
        syncHeroVoiceState()
        syncBackgroundOverlay()
        syncTrayVoiceStatus()
      }
    },
    onWakeWord: (event) => {
      if (!store) return
      const state = store.getState()
      if (!state.active || state.micMuted) return

      syncEarconsEnabled()
      earcons.playWake()
      overlayQueryText = ''
      overlayAnswerText = ''
      overlayErrorText = ''
      cancelActiveTurn(15)
      hideActionCard()
      clearWakeTimer()
      clearStatusBanner()
      wakeHitText = event.phrase
      hero.classList.add('is-wake-hit')
      syncWakeStatus(state)
      syncHeroVoiceState()
      syncBackgroundOverlay()

      const hitPhrase = 'Говорите…'
      displayedPhrase = hitPhrase
      void rewriteHeadline(hitPhrase)
    },
    onQuerySpeechStart: () => {
      if (!store) return
      const state = store.getState()
      if (!state.active || state.micMuted) return
      cancelActiveTurn(15)
      hideActionCard()
      wakeHitText = null
      hero.classList.add('is-wake-hit')
      syncWakeStatus(state)
      syncHeroVoiceState()
    },
    onQueryCancelled: (reason, detail) => {
      clearWakeTimer()
      wakeHitText = null
      hero.classList.remove('is-wake-hit')
      clearUserDraftCaption()
      adapter.setAssistantBusy?.(false)
      if (reason === 'acknowledged') {
        const label = detail?.trim() ? `«${detail.trim()}» — принято` : 'Принято'
        showTransientBanner(label, 'idle', 2400)
      } else if (reason === 'not_addressed') {
        showTransientBanner('Не обращено ко мне — пропускаю', 'idle', 2000)
      } else if (reason === 'timeout' || reason === 'too_short') {
        showTransientBanner('Не расслышал. Попробуйте говорить громче и ближе к микрофону', 'idle', 4500)
      }
      restoreHeadlineFromState()
      syncHeroVoiceState()
    },
    onPartialTranscript: (text) => {
      if (!store) return
      const state = store.getState()
      if (!state.active || state.micMuted) return
      overlayQueryText = text
      syncBackgroundOverlay()
      upsertUserDraftCaption(text)
    },
    onTranscript: (result, meta) => {
      clearWakeTimer()
      wakeHitText = null
      hero.classList.remove('is-wake-hit')
      if (meta.isStopCommand || meta.isFarewell) {
        clearUserDraftCaption()
        cancelActiveTurn(15)
        hideActionCard()
        syncEarconsEnabled()
        earcons.playDismiss()
        showTransientBanner(meta.isFarewell ? 'До связи' : 'Остановлено', 'idle', 1600)
        restoreHeadlineFromState()
        syncHeroVoiceState()
        return
      }
      const spoken = result.text.trim()
      if (!spoken) {
        clearUserDraftCaption()
        overlayQueryText = ''
        syncBackgroundOverlay()
        showTransientBanner('Не расслышал. Попробуйте говорить громче и ближе к микрофону', 'idle', 4500)
        restoreHeadlineFromState()
        return
      }

      cancelActiveTurn(15)
      hideActionCard()
      overlayQueryText = spoken
      overlayAnswerText = ''
      overlayErrorText = ''
      syncBackgroundOverlay()

      const turnId =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `voice-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

      appendCaptionLine('Вы', spoken, turnId)
      if (!store.getState().captionsOpen && !captionsManuallyHidden) {
        store.toggleCaptions()
      }

      const startTurn = window.api?.voice?.startTurn
      if (!startTurn) {
        showTransientBanner(`Можно продолжать без «${getPrimaryWakeWord()}»…`, 'detected', 2200)
        restoreHeadlineFromState()
        return
      }

      const historySnapshot = voiceHistory.slice(-MAX_VOICE_HISTORY_MESSAGES)
      pushVoiceHistory('user', spoken)

      activeTurnId = turnId
      activeTurnPhase = 'classifying'
      activeTurnPhaseLabel = TURN_PHASE_LABELS.classifying
      activeTurnAssistantBuffer = ''
      lastFinalAssistantText = ''
      syncAssistantBusyState()
      ensureVoiceBridge()
      ttsPlayer?.warmUp()
      syncEarconsEnabled()
      armThinkingCueTimer()
      restoreHeadlineFromState()

      const wsCtx = getActiveWorkspaceContext()
      void startTurn({
        turnId,
        transcript: spoken,
        history: historySnapshot,
        ...(wsCtx.folderPath ? { workspacePath: wsCtx.folderPath } : {}),
        ...(wsCtx.sessionId ? { sessionId: wsCtx.sessionId } : {}),
        speakResponse: !store.getState().speakerMuted,
        isFollowUp: Boolean(meta.isFollowUp),
        concise: meta.concise
      }).catch((err) => {
        if (activeTurnId !== turnId) return
        clearThinkingCueTimer()
        activeTurnId = null
        activeTurnPhase = null
        activeTurnPhaseLabel = ''
        activeTurnAssistantBuffer = ''
        ttsPlayer?.stop(turnId)
        ttsPlaying = false
        ttsDucked = false
        syncAssistantBusyState()
        const msg = unwrapIpcErrorMessage(err) || 'Не удалось запустить голосовой ответ.'
        showTransientBanner(msg, 'error', 4500)
        restoreHeadlineFromState()
      })
    },
    onTranscriptError: (message) => {
      clearWakeTimer()
      wakeHitText = null
      hero.classList.remove('is-wake-hit')
      clearUserDraftCaption()
      adapter.setAssistantBusy?.(false)
      showTransientBanner(message, 'error', 4500)
      restoreHeadlineFromState()
    }
  })
  store = createVoiceStateStore(adapter)

  const stage = document.createElement('div')
  stage.className = 'voice-stage'

  const hero = document.createElement('div')
  hero.className = 'voice-hero'

  const voiceCore = document.createElement('div')
  voiceCore.className = 'voice-core'

  const emblemBtn = document.createElement('button')
  emblemBtn.type = 'button'
  emblemBtn.className = 'voice-emblem-btn'
  emblemBtn.setAttribute('aria-label', 'Говорить или остановить ответ')

  const emblemStage = document.createElement('span')
  emblemStage.className = 'voice-emblem-stage'
  emblemStage.setAttribute('aria-hidden', 'true')

  const emblem = createZipplyEmblemSvg()
  const emblemProps = createZipplyToolkitPropsSvg()
  emblemStage.append(emblem, emblemProps)
  emblemBtn.append(emblemStage)

  const eqRibbon = document.createElement('div')
  eqRibbon.className = 'voice-eq-ribbon'
  eqRibbon.setAttribute('aria-hidden', 'true')
  const eqBarEls: HTMLSpanElement[] = []
  for (let i = 0; i < 9; i++) {
    const bar = document.createElement('span')
    bar.className = 'voice-eq-bar'
    bar.style.setProperty('--eq-idx', String(i))
    eqRibbon.append(bar)
    eqBarEls.push(bar)
  }

  const applyEqBands = (bands: readonly number[] | undefined, fallbackLevel: number): void => {
    for (let i = 0; i < eqBarEls.length; i++) {
      const distCenter = Math.abs(i - 4)
      const fallback = fallbackLevel * Math.max(0.28, 1 - distCenter * 0.16)
      const val = bands && typeof bands[i] === 'number' ? bands[i] : fallback
      const scale = Math.max(0.18, Math.min(1, 0.18 + val * 0.82))
      eqBarEls[i].style.transform = `scaleY(${scale.toFixed(2)})`
    }
  }

  const resetEqBars = (): void => {
    for (let i = 0; i < eqBarEls.length; i++) {
      eqBarEls[i].style.transform = 'scaleY(0.18)'
    }
  }

  const syncHeroVoiceState = (): void => {
    const state = store?.getState()
    if (!state || !state.active) {
      hero.dataset.voiceState = 'idle'
      return
    }
    if (state.micMuted) {
      hero.dataset.voiceState = 'muted'
      return
    }
    if (ttsDucked) {
      hero.dataset.voiceState = 'ducked'
      return
    }
    if (ttsPlaying) {
      hero.dataset.voiceState = 'speaking'
      return
    }
    if (activeTurnId && activeTurnPhase) {
      hero.dataset.voiceState = 'thinking'
      return
    }
    if (wakeHitText) {
      hero.dataset.voiceState = 'wake'
      return
    }
    if (adapterStatus === 'capturing') {
      hero.dataset.voiceState = 'listening'
      return
    }
    if (adapterStatus === 'followup') {
      hero.dataset.voiceState = 'followup'
      return
    }
    hero.dataset.voiceState = 'idle'
  }

  const headline = document.createElement('h1')
  headline.className = 'voice-headline'
  headline.id = 'voice-headline'
  headline.setAttribute('aria-live', 'polite')

  const headlineCopy = document.createElement('span')
  headlineCopy.className = 'voice-headline-copy'
  headline.append(headlineCopy)

  const wakeStatusWrap = document.createElement('div')
  wakeStatusWrap.className = 'voice-wake-status-wrap'

  const wakeStatus = document.createElement('p')
  wakeStatus.className = 'voice-wake-status'
  wakeStatus.id = 'voice-wake-status'
  wakeStatus.textContent = 'Скажите «Zipply»'

  const followUpTrack = document.createElement('span')
  followUpTrack.className = 'voice-followup-track'
  followUpTrack.setAttribute('aria-hidden', 'true')
  const followUpFill = document.createElement('span')
  followUpFill.className = 'voice-followup-fill'
  followUpTrack.append(followUpFill)

  const toolkitPill = document.createElement('div')
  toolkitPill.className = 'voice-toolkit-pill'
  toolkitPill.setAttribute('aria-live', 'polite')
  toolkitPill.setAttribute('aria-hidden', 'true')

  const toolkitPillInner = document.createElement('div')
  toolkitPillInner.className = 'voice-toolkit-pill-inner'

  const toolkitPillIcon = document.createElement('span')
  toolkitPillIcon.className = 'voice-toolkit-pill-icon'

  const toolkitPillLabel = document.createElement('span')
  toolkitPillLabel.className = 'voice-toolkit-pill-label'

  const toolkitPillDetail = document.createElement('span')
  toolkitPillDetail.className = 'voice-toolkit-pill-detail'

  toolkitPillInner.append(toolkitPillIcon, toolkitPillLabel, toolkitPillDetail)
  toolkitPill.append(toolkitPillInner)

  let lastToolkitIconKind: VoiceToolkitKind | null = null
  syncToolkitUi = (status) => {
    if (!status) {
      delete hero.dataset.toolkit
      delete hero.dataset.toolkitState
      toolkitPill.setAttribute('aria-hidden', 'true')
      return
    }
    hero.dataset.toolkit = status.kind
    hero.dataset.toolkitState = status.state
    toolkitPill.setAttribute('aria-hidden', 'false')
    if (lastToolkitIconKind !== status.kind) {
      lastToolkitIconKind = status.kind
      toolkitPillIcon.replaceChildren(createToolkitIconSvg(status.kind, 14))
    }
    toolkitPillLabel.textContent = status.label
    toolkitPillDetail.textContent = status.detail ?? ''
    toolkitPillDetail.hidden = !status.detail
  }

  wakeStatusWrap.append(wakeStatus, followUpTrack, toolkitPill)

  const actionCard = document.createElement('div')
  actionCard.className = 'voice-action-card'
  actionCard.hidden = true
  actionCard.setAttribute('aria-live', 'polite')

  const actionTitle = document.createElement('span')
  actionTitle.className = 'voice-action-title'

  const actionDetail = document.createElement('span')
  actionDetail.className = 'voice-action-detail'
  actionDetail.hidden = true

  actionCard.append(actionTitle, actionDetail)

  const captionsCard = document.createElement('section')
  captionsCard.className = 'voice-captions window-panel'
  captionsCard.id = 'voice-captions'
  captionsCard.setAttribute('aria-label', 'Субтитры голосового режима')
  captionsCard.setAttribute('aria-live', 'polite')
  captionsCard.hidden = true
  captionsCard.inert = true

  const captionsHeader = document.createElement('div')
  captionsHeader.className = 'voice-captions-header'
  const captionsTitleEl = document.createElement('span')
  captionsTitleEl.textContent = 'Субтитры'
  const captionsClearBtn = document.createElement('button')
  captionsClearBtn.type = 'button'
  captionsClearBtn.id = 'voice-captions-clear'
  captionsClearBtn.className = 'voice-captions-clear'
  captionsClearBtn.textContent = 'Сбросить'
  captionsClearBtn.hidden = true
  captionsHeader.append(captionsTitleEl, captionsClearBtn)

  const captionsList = document.createElement('div')
  captionsList.className = 'voice-captions-list'
  captionsCard.append(captionsHeader, captionsList)

  interface CaptionEntry {
    key: string
    speaker: string
    text: string
    turnId?: string
    isDraft?: boolean
  }

  interface RenderedCaptionRow {
    row: HTMLDivElement
    speakerEl: HTMLSpanElement
    textEl: HTMLParagraphElement
    words: string[]
    wordSpans: HTMLSpanElement[]
  }

  const captionEntries: CaptionEntry[] = []
  const captionRowMap = new Map<string, RenderedCaptionRow>()
  let captionEmptyEl: HTMLParagraphElement | null = null
  let captionKeySeq = 0
  let captionsManuallyHidden = false

  const splitWordsForReveal = (text: string): string[] => {
    const tokens = text.match(/\S+\s*/g)
    return tokens ? tokens : [text]
  }

  const syncWordSpans = (state: RenderedCaptionRow, nextText: string, animateNewWords: boolean): void => {
    const nextWords = splitWordsForReveal(nextText)
    const prevWords = state.words
    let commonPrefix = 0
    while (
      commonPrefix < prevWords.length &&
      commonPrefix < nextWords.length &&
      prevWords[commonPrefix] === nextWords[commonPrefix]
    ) {
      commonPrefix++
    }

    // Remove diverging tail spans beyond commonPrefix
    while (state.wordSpans.length > commonPrefix) {
      const removed = state.wordSpans.pop()
      removed?.remove()
    }

    // If the word right at the divergence point was partially typed/grown, update it in place
    let startAppend = commonPrefix
    if (
      commonPrefix < prevWords.length &&
      commonPrefix < nextWords.length &&
      nextWords[commonPrefix].startsWith(prevWords[commonPrefix].trimEnd())
    ) {
      const span = document.createElement('span')
      span.className = 'voice-caption-word'
      span.textContent = nextWords[commonPrefix]
      state.textEl.append(span)
      state.wordSpans.push(span)
      startAppend = commonPrefix + 1
    }

    for (let i = startAppend; i < nextWords.length; i++) {
      const span = document.createElement('span')
      span.className = animateNewWords ? 'voice-caption-word is-entering' : 'voice-caption-word'
      span.textContent = nextWords[i]
      state.textEl.append(span)
      state.wordSpans.push(span)
    }

    state.words = nextWords
  }

  const withSmoothStageLayout = (mutate: () => void): void => {
    const canAnimate =
      stage.isConnected &&
      !host.hidden &&
      !document.hidden &&
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches

    if (!canAnimate) {
      mutate()
      return
    }

    const coreBefore = voiceCore.getBoundingClientRect().top
    const captionsBefore = captionsCard.hidden ? null : captionsCard.getBoundingClientRect().top

    mutate()

    const coreAfter = voiceCore.getBoundingClientRect().top
    const captionsAfter = captionsCard.hidden ? null : captionsCard.getBoundingClientRect().top

    const coreDelta = coreBefore - coreAfter
    if (Math.abs(coreDelta) >= 1) {
      coreFlipAnim?.cancel()
      const anim = voiceCore.animate(
        [{ transform: `translateY(${coreDelta}px)` }, { transform: 'translateY(0)' }],
        { duration: 280, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
      )
      coreFlipAnim = anim
      const clear = (): void => {
        if (coreFlipAnim === anim) coreFlipAnim = undefined
      }
      anim.addEventListener('finish', clear, { once: true })
      anim.addEventListener('cancel', clear, { once: true })
    }

    if (captionsBefore !== null && captionsAfter !== null) {
      const captionsDelta = captionsBefore - captionsAfter
      if (Math.abs(captionsDelta) >= 1) {
        captionsFlipAnim?.cancel()
        const anim = captionsCard.animate(
          [{ transform: `translateY(${captionsDelta}px)` }, { transform: 'translateY(0)' }],
          { duration: 260, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
        )
        captionsFlipAnim = anim
        const clear = (): void => {
          if (captionsFlipAnim === anim) captionsFlipAnim = undefined
        }
        anim.addEventListener('finish', clear, { once: true })
        anim.addEventListener('cancel', clear, { once: true })
      }
    }
  }

  const renderCaptions = (): void => {
    const canAnimate =
      captionsCard.isConnected &&
      !captionsCard.hidden &&
      !host.hidden &&
      !document.hidden &&
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches

    const structureChanged =
      captionRowMap.size !== captionEntries.length ||
      captionEntries.some((e) => !captionRowMap.has(e.key)) ||
      (captionEntries.length === 0 && captionEmptyEl?.parentNode !== captionsList)

    const applyDom = (): void => {
      if (captionEntries.length === 0) {
        for (const item of captionRowMap.values()) {
          item.row.remove()
        }
        captionRowMap.clear()
        if (!captionEmptyEl) {
          captionEmptyEl = document.createElement('p')
          captionEmptyEl.className = 'voice-captions-empty'
          captionEmptyEl.textContent = 'Пока пусто — начните говорить'
        }
        if (captionEmptyEl.parentNode !== captionsList) {
          captionsList.replaceChildren(captionEmptyEl)
        }
        return
      }

      if (captionEmptyEl && captionEmptyEl.parentNode === captionsList) {
        captionEmptyEl.remove()
      }

      const activeKeys = new Set(captionEntries.map((e) => e.key))
      for (const [key, item] of captionRowMap.entries()) {
        if (!activeKeys.has(key)) {
          item.row.remove()
          captionRowMap.delete(key)
        }
      }

      captionEntries.forEach((entry, idx) => {
        let item = captionRowMap.get(entry.key)
        const isNewRow = !item
        if (!item) {
          const row = document.createElement('div')
          row.className = 'voice-captions-line is-entering'
          row.addEventListener(
            'animationend',
            () => {
              row.classList.remove('is-entering')
            },
            { once: true }
          )
          const speakerEl = document.createElement('span')
          speakerEl.className = 'voice-captions-speaker'
          const textEl = document.createElement('p')
          textEl.className = 'voice-captions-text'
          row.append(speakerEl, textEl)
          item = { row, speakerEl, textEl, words: [], wordSpans: [] }
          captionRowMap.set(entry.key, item)
        }

        item.speakerEl.textContent = entry.speaker
        item.row.dataset.speaker = entry.speaker === 'Вы' ? 'user' : 'assistant'
        item.row.dataset.stale = String(idx < captionEntries.length - 1)
        if (entry.isDraft) item.row.dataset.draft = 'true'
        else delete item.row.dataset.draft

        syncWordSpans(item, entry.text, !isNewRow && canAnimate)
        if (captionsList.children[idx] !== item.row) {
          captionsList.insertBefore(item.row, captionsList.children[idx] ?? null)
        }
      })

      if (captionsList.scrollHeight > captionsList.clientHeight) {
        captionsList.scrollTop = captionsList.scrollHeight
      }
    }

    if (structureChanged) {
      withSmoothStageLayout(applyDom)
    } else {
      applyDom()
    }
    syncContextIndicator()
  }

  const upsertUserDraftCaption = (text: string): void => {
    const clean = text.trim()
    if (!clean) return
    const existing = captionEntries.find((entry) => entry.isDraft && entry.speaker === 'Вы')
    if (existing) {
      if (existing.text === clean) return
      existing.text = clean
      renderCaptions()
    } else {
      captionEntries.push({ key: 'draft-user', speaker: 'Вы', text: clean, isDraft: true })
      if (captionEntries.length > 4) captionEntries.shift()
      renderCaptions()
    }
    if (!store.getState().captionsOpen && !captionsManuallyHidden) {
      store.toggleCaptions()
    }
  }

  const clearUserDraftCaption = (): void => {
    let removed = false
    for (let i = captionEntries.length - 1; i >= 0; i--) {
      if (captionEntries[i].isDraft) {
        captionEntries.splice(i, 1)
        removed = true
      }
    }
    if (removed) renderCaptions()
  }

  const appendCaptionLine = (speaker: string, text: string, turnId?: string): void => {
    const clean = text.trim()
    if (!clean) return
    if (speaker === 'Вы') {
      const draft = captionEntries.find((entry) => entry.isDraft && entry.speaker === 'Вы')
      if (draft) {
        const oldRow = captionRowMap.get(draft.key)
        const nextKey = turnId ? `${turnId}:user` : `user:${++captionKeySeq}`
        if (oldRow) {
          captionRowMap.delete(draft.key)
          captionRowMap.set(nextKey, oldRow)
        }
        draft.key = nextKey
        draft.text = clean
        draft.turnId = turnId
        delete draft.isDraft
        renderCaptions()
        return
      }
    }
    const last = captionEntries[captionEntries.length - 1]
    if (last && last.speaker === speaker && last.text === clean) return
    const key = turnId ? `${turnId}:${speaker}` : `${speaker}:${++captionKeySeq}`
    captionEntries.push({ key, speaker, text: clean, turnId })
    if (captionEntries.length > 4) captionEntries.shift()
    renderCaptions()
  }

  const upsertAssistantCaption = (turnId: string, text: string): void => {
    const clean = text.trim()
    if (!clean) return
    const key = `${turnId}:Zipply`
    const existing = captionEntries.find((entry) => entry.key === key)
    if (existing) {
      if (existing.text === clean) return
      existing.text = clean
      renderCaptions()
    } else {
      captionEntries.push({ key, speaker: 'Zipply', text: clean, turnId })
      if (captionEntries.length > 4) captionEntries.shift()
      renderCaptions()
    }
    if (!store.getState().captionsOpen && !captionsManuallyHidden) {
      store.toggleCaptions()
    }
  }

  voiceCore.append(emblemBtn, eqRibbon, headline, wakeStatusWrap)
  hero.append(voiceCore, actionCard, captionsCard)
  stage.append(hero)

  const dock = document.createElement('div')
  dock.className = 'voice-dock'

  const pill = document.createElement('div')
  pill.className = 'voice-pill window-panel'
  pill.setAttribute('role', 'group')
  pill.setAttribute('aria-label', 'Управление голосом')

  const micBtn = document.createElement('button')
  micBtn.type = 'button'
  micBtn.id = 'voice-mic-toggle'
  micBtn.className = 'voice-btn voice-btn-mic'

  const speakerBtn = document.createElement('button')
  speakerBtn.type = 'button'
  speakerBtn.id = 'voice-speaker-toggle'
  speakerBtn.className = 'voice-btn voice-btn-speaker'

  const captionsBtn = document.createElement('button')
  captionsBtn.type = 'button'
  captionsBtn.id = 'voice-captions-toggle'
  captionsBtn.className = 'voice-btn voice-btn-captions'
  captionsBtn.setAttribute('aria-label', 'Субтитры')
  captionsBtn.dataset.tooltip = 'Субтитры'
  const captionsIcon = document.createElement('span')
  captionsIcon.className = 'ui-icon pack-icon icon-captions'
  captionsIcon.setAttribute('aria-hidden', 'true')
  captionsBtn.append(captionsIcon)

  const resetContextBtn = document.createElement('button')
  resetContextBtn.type = 'button'
  resetContextBtn.id = 'voice-reset-context'
  resetContextBtn.className = 'voice-btn voice-btn-reset is-empty'
  resetContextBtn.dataset.hasContext = 'false'
  resetContextBtn.setAttribute('aria-label', 'Сбросить контекст')
  resetContextBtn.dataset.tooltip = 'Контекст пуст'
  resetContextBtn.append(createResetContextSvg())

  const syncContextIndicator = (): void => {
    const hasContext =
      voiceHistory.length > 0 ||
      captionEntries.length > 0 ||
      Boolean(activeTurnId) ||
      ttsPlaying
    resetContextBtn.dataset.hasContext = String(hasContext)
    resetContextBtn.classList.toggle('is-empty', !hasContext)
    resetContextBtn.dataset.tooltip = hasContext
      ? 'Сбросить контекст (новый диалог)'
      : 'Контекст пуст'
    captionsClearBtn.hidden = !hasContext
  }

  renderCaptions()

  const resetVoiceContext = (): void => {
    const hadContext =
      voiceHistory.length > 0 ||
      captionEntries.length > 0 ||
      Boolean(activeTurnId) ||
      ttsPlaying
    cancelActiveTurn(15)
    hideActionCard()
    clearWakeTimer()
    wakeHitText = null
    hero.classList.remove('is-wake-hit')
    voiceHistory.length = 0
    lastFinalAssistantText = ''
    captionEntries.length = 0
    renderCaptions()
    adapter.resetConversation?.()
    syncContextIndicator()
    if (hadContext) {
      syncEarconsEnabled()
      earcons.playDismiss()
    }
    showTransientBanner(hadContext ? 'Контекст сброшен' : 'Контекст чист', 'idle', 1800)
    restoreHeadlineFromState()
  }

  const divider = document.createElement('span')
  divider.className = 'voice-dock-divider'
  divider.setAttribute('aria-hidden', 'true')

  const modeBtn = document.createElement('button')
  modeBtn.type = 'button'
  modeBtn.id = 'voice-mode-toggle'
  modeBtn.className = 'voice-btn voice-btn-mode'
  const modeIcon = document.createElement('span')
  modeIcon.className = 'ui-icon pack-icon icon-voice-mode'
  modeIcon.setAttribute('aria-hidden', 'true')
  const modeLabel = document.createElement('span')
  modeLabel.className = 'voice-mode-label text-reel'
  modeLabel.setAttribute('data-reel-resize', '')
  const initialModeValue = document.createElement('span')
  initialModeValue.className = 'text-reel-value'
  initialModeValue.textContent = 'По голосу'
  modeLabel.append(initialModeValue)
  modeBtn.append(modeIcon, modeLabel)

  const settingsDivider = document.createElement('span')
  settingsDivider.className = 'voice-dock-divider'
  settingsDivider.setAttribute('aria-hidden', 'true')

  const modelsBtn = document.createElement('button')
  modelsBtn.type = 'button'
  modelsBtn.id = 'voice-models-toggle'
  modelsBtn.className = 'voice-btn voice-btn-settings'
  modelsBtn.setAttribute('aria-expanded', 'false')
  modelsBtn.setAttribute('aria-haspopup', 'dialog')
  modelsBtn.setAttribute('aria-controls', 'voice-mini-settings')
  modelsBtn.setAttribute('aria-label', 'Настройки голоса')
  modelsBtn.dataset.tooltip = 'Настройки голоса'
  const modelsIcon = document.createElement('span')
  modelsIcon.className = 'ui-icon pack-icon icon-voice-controls'
  modelsIcon.setAttribute('aria-hidden', 'true')
  modelsBtn.append(modelsIcon)

  const applySelectedVoiceModel = async (modelId: string, downloaded = false): Promise<void> => {
    try {
      await saveVoiceModel(modelId)
      showTransientBanner(
        downloaded ? `Модель ${getShortModelLabel(modelId)} готова` : `Выбрана ${getShortModelLabel(modelId)}`,
        'detected',
        2400
      )
      void window.api?.voice?.warmup?.().catch(() => {})
    } catch {
      /* ignore */
    }
  }

  let pausedAdapterForCalib = false
  calibrationModal = createVoiceCalibrationModal({
    earcons,
    onBeforeAudioStart: async () => {
      syncEarconsEnabled()
      const state = store.getState()
      pausedAdapterForCalib = state.active && !state.micMuted
      if (pausedAdapterForCalib) {
        adapter.setMicMuted(true)
        await new Promise((r) => setTimeout(r, 90))
      }
    },
    onAfterAudioEnd: () => {
      if (pausedAdapterForCalib) {
        pausedAdapterForCalib = false
        if (store.getState().active && !store.getState().micMuted) {
          adapter.setMicMuted(false)
        }
      }
    },
    onComplete: (profile) => {
      adapter.setPreferences?.(loadVoiceWakePreferences())
      adapter.setCalibrationProfile?.(profile)
      miniSettings?.refreshCalibrationStatus()
      if (store) {
        const latest = store.getState()
        syncWakeStatus(latest)
        syncHeadlineFromCurrentState(latest)
      }
      showTransientBanner('Голос настроен', 'detected', 2600)
    },
    onClose: () => {
      adapter.setPreferences?.(loadVoiceWakePreferences())
      miniSettings?.refreshCalibrationStatus()
      if (store) {
        const latest = store.getState()
        syncWakeStatus(latest)
        syncHeadlineFromCurrentState(latest)
      }
    }
  })

  miniSettings = createVoiceMiniSettings({
    onSelectInstalledModel: async (modelId) => {
      await applySelectedVoiceModel(modelId, false)
    },
    onModelDownloaded: async (modelId) => {
      await applySelectedVoiceModel(modelId, true)
    },
    onPreferencesChange: (nextPrefs) => {
      adapter.setPreferences?.(nextPrefs)
      syncEarconsEnabled()
      if (store) {
        const latest = store.getState()
        syncWakeStatus(latest)
        syncHeadlineFromCurrentState(latest)
      }
      showTransientBanner('Параметры голоса обновлены', 'detected', 1800)
    },
    onOpenCalibrationModal: () => {
      calibrationModal?.open('welcome')
    },
    onResetCalibration: () => {
      adapter.setCalibrationProfile?.(null)
      miniSettings?.refreshCalibrationStatus()
      showTransientBanner('Голосовой профиль сброшен', 'detected', 2000)
    },
    onError: (msg) => {
      showTransientBanner(msg, 'error', 4500)
    },
    onClose: () => {
      modelsBtn.setAttribute('aria-expanded', 'false')
    }
  })

  modelsBtn.addEventListener('click', () => {
    if (miniSettings.isOpen) {
      miniSettings.close()
      modelsBtn.setAttribute('aria-expanded', 'false')
      return
    }
    modelsBtn.setAttribute('aria-expanded', 'true')
    void miniSettings.open()
    void loadRouterStatus()
      .then((status) => {
        if (status.voiceModel) miniSettings.setActiveModelLabel(status.voiceModel)
      })
      .catch(() => {})
  })

  const refreshVoiceMiniSetup = async (): Promise<void> => {
    const listModels = window.api?.voice?.listSttModels
    try {
      const [status, models] = await Promise.all([
        loadRouterStatus(),
        listModels ? listModels() : Promise.resolve([])
      ])
      const safeVoiceModel = status.voiceModel || ''
      miniSettings.setActiveModelLabel(safeVoiceModel)
      if (models.length > 0 && !models.some((m) => m.installed)) {
        modelsBtn.setAttribute('aria-expanded', 'true')
        await miniSettings.open(
          safeVoiceModel,
          'Скачайте одну из локальных моделей, чтобы начать говорить без API-ключей.'
        )
        return
      }
      if (window.api?.voice && needsVoiceCalibrationOnboarding() && !calibrationModal?.isOpen) {
        calibrationModal?.open('welcome')
      }
    } catch {
      /* ignore */
    }
  }

  const DEV_NOTICE_KEY = 'zipply.voice.devNoticeDismissed'
  let devNoticeDismissed = false
  try {
    devNoticeDismissed = window.localStorage?.getItem(DEV_NOTICE_KEY) === '1'
  } catch {
    devNoticeDismissed = false
  }

  const devNotice = document.createElement('div')
  devNotice.className = 'voice-dev-notice'
  devNotice.hidden = devNoticeDismissed
  devNotice.setAttribute('role', 'dialog')
  devNotice.setAttribute('aria-modal', 'true')
  devNotice.setAttribute('aria-label', 'Голосовой агент в разработке')

  const devCard = document.createElement('div')
  devCard.className = 'voice-dev-notice-card'

  const devBadge = document.createElement('span')
  devBadge.className = 'voice-dev-notice-badge'
  devBadge.textContent = 'В разработке'

  const devTitle = document.createElement('h2')
  devTitle.className = 'voice-dev-notice-title'
  devTitle.textContent = 'Голосовой агент ещё в разработке'

  const devDesc = document.createElement('p')
  devDesc.className = 'voice-dev-notice-desc'
  devDesc.textContent = 'Распознавание речи и команды продолжают дорабатываться и могут срабатывать неидеально.'

  const devSkipBtn = document.createElement('button')
  devSkipBtn.type = 'button'
  devSkipBtn.className = 'voice-dev-notice-btn'
  devSkipBtn.textContent = 'Пропустить и войти'
  devSkipBtn.addEventListener('click', () => {
    devNotice.hidden = true
    try {
      window.localStorage?.setItem(DEV_NOTICE_KEY, '1')
    } catch {
      /* ignore */
    }
  })

  devCard.append(devBadge, devTitle, devDesc, devSkipBtn)
  devNotice.append(devCard)

  pill.append(micBtn, speakerBtn, captionsBtn, resetContextBtn, divider, modeBtn, settingsDivider, modelsBtn)
  dock.append(pill, miniSettings.element)

  host.replaceChildren(stage, dock, calibrationModal.element, devNotice)

  let lastMicMuted: boolean | undefined
  let lastSpeakerMuted: boolean | undefined
  let activeRewrite: { previous: HTMLSpanElement; animations: Animation[] } | undefined
  let displayedPhrase = ''

  const clearRewrite = (): void => {
    if (!activeRewrite) return
    activeRewrite.animations.forEach(animation => animation.cancel())
    activeRewrite.previous.remove()
    activeRewrite = undefined
  }

  const setImmediateText = (content: string | (() => Node)): void => {
    clearRewrite()
    if (typeof content === 'string') headlineCopy.textContent = content
    else headlineCopy.replaceChildren(content())
  }

  const rewriteHeadline = async (content: string | (() => Node)): Promise<void> => {
    if (typeof content === 'string' && headlineCopy.textContent === content) return

    if (
      !headline.isConnected
      || host.hidden
      || document.hidden
      || window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      setImmediateText(content)
      return
    }

    const before = headline.getBoundingClientRect()
    const oldCopy = headlineCopy.getBoundingClientRect()
    if (oldCopy.width === 0 || oldCopy.height === 0) {
      setImmediateText(content)
      return
    }

    const previous = headlineCopy.cloneNode(true) as HTMLSpanElement
    previous.className = 'voice-headline-previous'
    previous.setAttribute('aria-hidden', 'true')
    previous.style.inlineSize = `${oldCopy.width}px`

    clearRewrite()
    if (typeof content === 'string') headlineCopy.textContent = content
    else headlineCopy.replaceChildren(content())

    const after = headline.getBoundingClientRect()
    const newCopy = headlineCopy.getBoundingClientRect()
    if (newCopy.width === 0 || newCopy.height === 0) {
      previous.remove()
      return
    }

    const style = getComputedStyle(headlineCopy)
    const lineHeight = Number.parseFloat(style.lineHeight) || 38
    const easing = style.getPropertyValue('--voice-motion-ease').trim() || 'cubic-bezier(0.25, 0.15, 0.38, 1)'

    headline.append(previous)

    const resize = headline.animate(
      [{ blockSize: `${before.height}px` }, { blockSize: `${after.height}px` }],
      { duration: rewriteDuration, easing }
    )
    const erase = previous.animate(lineWipe(oldCopy.height, lineHeight), {
      direction: 'reverse',
      duration: revealDelay,
      easing: 'ease-in-out',
      fill: 'forwards'
    })
    const reveal = headlineCopy.animate(lineWipe(newCopy.height, lineHeight), {
      delay: revealDelay,
      duration: rewriteDuration - revealDelay,
      fill: 'backwards'
    })

    const update = { previous, animations: [resize, erase, reveal] }
    activeRewrite = update

    await Promise.allSettled(update.animations.map(animation => animation.finished))
    if (activeRewrite === update) clearRewrite()
  }

  const setWakeStatusText = (nextText: string): void => {
    const changed = nextText !== lastWakeStatusText
    lastWakeStatusText = nextText
    wakeStatus.textContent = nextText
    if (
      changed &&
      wakeStatus.isConnected &&
      !wakeStatus.hidden &&
      !host.hidden &&
      !document.hidden &&
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      wakeStatusAnim?.cancel()
      const anim = wakeStatus.animate(
        [{ opacity: 0.25, transform: 'translateY(3px)' }, { opacity: 1, transform: 'translateY(0)' }],
        { duration: 180, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
      )
      wakeStatusAnim = anim
      const clear = (): void => {
        if (wakeStatusAnim === anim) wakeStatusAnim = undefined
      }
      anim.addEventListener('finish', clear, { once: true })
      anim.addEventListener('cancel', clear, { once: true })
    }
  }

  const syncWakeStatus = (state: VoiceState): void => {
    if (!state.active || state.micMuted) {
      wakeStatus.hidden = true
      wakeStatus.dataset.state = 'idle'
      lastWakeStatusText = ''
      return
    }
    wakeStatus.hidden = false
    if (quietInput && adapterStatus === 'capturing') {
      setWakeStatusText('Вас тихо слышно — говорите громче')
      wakeStatus.title = 'Попробуйте приблизиться к микрофону'
      wakeStatus.dataset.state = 'capturing'
      return
    }
    if (wakeHitText) {
      setWakeStatusText(wakeHitText)
      wakeStatus.title = ''
      wakeStatus.dataset.state = 'detected'
      return
    }
    if (statusBanner) {
      setWakeStatusText(statusBanner.text.slice(0, 140))
      wakeStatus.title = statusBanner.text
      wakeStatus.dataset.state = statusBanner.state
      return
    }
    if (activeTurnId && activeTurnPhase) {
      const bargeInHint = miniSettings?.getPreferences().bargeInEnabled
        ? 'Говорите, чтобы перебить · или нажмите'
        : 'Нажмите, чтобы остановить'
      if (activeTurnPhase === 'speaking') {
        setWakeStatusText(bargeInHint)
        wakeStatus.title = 'Нажмите, чтобы остановить'
        wakeStatus.dataset.state = 'speaking'
        return
      }
      const customLabel =
        activeTurnPhaseLabel && activeTurnPhaseLabel !== TURN_PHASE_LABELS[activeTurnPhase]
          ? activeTurnPhaseLabel
          : ''
      setWakeStatusText(customLabel || 'Нажмите, чтобы отменить')
      wakeStatus.title = 'Нажмите, чтобы отменить'
      wakeStatus.dataset.state = activeTurnPhase
      return
    }
    if (ttsPlaying) {
      setWakeStatusText(
        miniSettings?.getPreferences().bargeInEnabled
          ? 'Говорите, чтобы перебить · или нажмите'
          : 'Нажмите, чтобы остановить'
      )
      wakeStatus.title = 'Нажмите, чтобы остановить'
      wakeStatus.dataset.state = 'speaking'
      return
    }
    const primaryWake = getPrimaryWakeWord()
    switch (adapterStatus) {
      case 'starting':
        setWakeStatusText('Подключаю микрофон…')
        wakeStatus.title = ''
        wakeStatus.dataset.state = 'starting'
        break
      case 'capturing':
        setWakeStatusText('Запись запроса…')
        wakeStatus.title = 'Нажмите, чтобы отправить сразу'
        wakeStatus.dataset.state = 'capturing'
        break
      case 'transcribing':
        setWakeStatusText('Обрабатываю фразу…')
        wakeStatus.title = ''
        wakeStatus.dataset.state = 'transcribing'
        break
      case 'followup':
        setWakeStatusText(`Можно продолжать без «${primaryWake}»…`)
        wakeStatus.title = 'Нажмите на эмблему, чтобы начать говорить сразу'
        wakeStatus.dataset.state = 'followup'
        break
      case 'listening':
        setWakeStatusText(
          state.inputMode === 'ptt' ? 'Удерживайте пробел или эмблему' : `Скажите «${primaryWake}»`
        )
        wakeStatus.title =
          state.inputMode === 'ptt'
            ? 'Удерживайте пробел или эмблему для записи'
            : 'Или нажмите на эмблему, чтобы спросить сразу'
        wakeStatus.dataset.state = 'listening'
        break
      case 'denied':
        setWakeStatusText('Доступ к микрофону запрещён')
        wakeStatus.title = adapterErrorDetail
        wakeStatus.dataset.state = 'error'
        break
      case 'unsupported':
        setWakeStatusText('Микрофон недоступен')
        wakeStatus.title = adapterErrorDetail
        wakeStatus.dataset.state = 'error'
        break
      case 'error':
        setWakeStatusText(
          adapterErrorDetail ? `Ошибка детектора: ${adapterErrorDetail.slice(0, 64)}` : 'Ошибка детектора речи'
        )
        wakeStatus.title = adapterErrorDetail
        wakeStatus.dataset.state = 'error'
        break
      default:
        setWakeStatusText(`Скажите «${primaryWake}»`)
        wakeStatus.title = ''
        wakeStatus.dataset.state = 'idle'
        break
    }
  }

  const deriveHeadlineText = (state: VoiceState): string => {
    if (state.micMuted) return 'Микрофон выключен'
    if (state.inputMode === 'ptt') {
      return state.pttPressed ? 'Говорите…' : 'Режим рации'
    }
    const greeting = getWakeAgentGreeting(miniSettings?.getPreferences().wakeAgent ?? 'jarvis')
    return state.speakerMuted ? 'Без звука' : greeting
  }

  const computeDisplayedHeadline = (state: VoiceState): string => {
    if (!state.active || state.micMuted) return deriveHeadlineText(state)
    if (wakeHitText) return 'Говорите…'
    if (adapterStatus === 'transcribing') return 'Распознаю…'
    if (activeTurnId && activeTurnPhase && TURN_PHASE_LABELS[activeTurnPhase]) {
      return TURN_PHASE_LABELS[activeTurnPhase]
    }
    if (ttsPlaying) return 'Отвечаю…'
    return deriveHeadlineText(state)
  }

  const syncHeadlineFromCurrentState = (state: VoiceState): void => {
    if (!state.active) return
    const nextPhrase = computeDisplayedHeadline(state)
    if (displayedPhrase !== nextPhrase) {
      displayedPhrase = nextPhrase
      void rewriteHeadline(nextPhrase)
    }
  }

  const syncTrayVoiceStatus = (): void => {
    if (!store) return
    const state = store.getState()
    const backgroundEnabled = loadSettings().backgroundVoiceEnabled
    let status: TrayVoiceRuntimeStatus
    let detail: string | undefined

    if (missingLocalModel && !state.active) {
      status = 'needs_model'
    } else if (!state.active) {
      status = 'disabled'
    } else if (state.micMuted) {
      status = 'paused_mic'
    } else if (adapterStatus === 'error' || adapterStatus === 'denied' || adapterStatus === 'unsupported') {
      status = 'error'
      detail = adapterErrorDetail || undefined
    } else if (ttsPlaying || activeTurnPhase === 'speaking') {
      status = 'speaking'
    } else if (activeTurnId) {
      status = 'thinking'
    } else if (adapterStatus === 'transcribing') {
      status = 'transcribing'
    } else if (adapterStatus === 'capturing') {
      status = 'capturing'
    } else {
      status = 'listening'
    }

    updateTrayVoiceSnapshot({
      status,
      micMuted: state.micMuted,
      speakerMuted: state.speakerMuted,
      backgroundEnabled,
      wakePhrase: getPrimaryWakeWord(),
      ...(detail ? { detail } : {})
    })
  }

  const render = (state: VoiceState): void => {
    const wasHidden = host.hidden
    host.dataset.active = String(state.active)
    host.dataset.uiVisible = String(uiVisible)
    host.dataset.status = state.status
    host.hidden = !uiVisible
    host.inert = !uiVisible
    syncTrayVoiceStatus()

    if (captionsCard.hidden !== !state.captionsOpen) {
      withSmoothStageLayout(() => {
        captionsCard.hidden = !state.captionsOpen
        captionsCard.inert = !state.captionsOpen
      })
    } else {
      captionsCard.inert = !state.captionsOpen
    }

    ttsPlayer?.setMuted(state.speakerMuted)
    syncEarconsEnabled()
    adapter.setAssistantSpeaking?.(
      ttsPlaying && !state.speakerMuted,
      ttsPlayer?.getEstimatedLatencyMs()
    )
    syncHeroVoiceState()

    if (!state.active || state.micMuted) {
      clearWakeTimer()
      clearStatusBanner()
      wakeHitText = null
      hero.classList.remove('is-wake-hit')
    }
    syncWakeStatus(state)

    const nextPhrase = computeDisplayedHeadline(state)
    if (!state.active) {
      displayedPhrase = nextPhrase
      setImmediateText(nextPhrase)
    } else if (wasHidden) {
      displayedPhrase = nextPhrase
      setImmediateText(nextPhrase)
    } else if (displayedPhrase !== nextPhrase) {
      displayedPhrase = nextPhrase
      void rewriteHeadline(nextPhrase)
    }

    if (lastMicMuted !== state.micMuted) {
      lastMicMuted = state.micMuted
      micBtn.replaceChildren(createMicSvg(state.micMuted))
    }
    micBtn.setAttribute('aria-pressed', String(state.micMuted))
    const micLabel = state.micMuted ? 'Включить микрофон' : 'Выключить микрофон'
    micBtn.setAttribute('aria-label', micLabel)
    micBtn.dataset.tooltip = micLabel
    micBtn.removeAttribute('title')

    if (lastSpeakerMuted !== state.speakerMuted) {
      lastSpeakerMuted = state.speakerMuted
      speakerBtn.replaceChildren(createSpeakerSvg(state.speakerMuted))
    }
    speakerBtn.setAttribute('aria-pressed', String(state.speakerMuted))
    const speakerLabel = state.speakerMuted ? 'Включить звук агента' : 'Выключить звук агента'
    speakerBtn.setAttribute('aria-label', speakerLabel)
    speakerBtn.dataset.tooltip = speakerLabel
    speakerBtn.removeAttribute('title')

    captionsBtn.setAttribute('aria-pressed', String(state.captionsOpen))
    captionsBtn.dataset.tooltip = state.captionsOpen ? 'Скрыть субтитры' : 'Показать субтитры'
    captionsBtn.removeAttribute('title')

    const isPtt = state.inputMode === 'ptt'
    modeBtn.setAttribute('aria-pressed', String(isPtt))
    rollText(modeLabel, isPtt ? 'Рация' : 'По голосу')
    modeBtn.setAttribute('aria-label', isPtt ? 'Режим ввода: Рация (переключить)' : 'Режим ввода: По голосу (переключить)')
    modeBtn.dataset.tooltip = isPtt ? 'Переключить на свободный голос' : 'Режим рации (Пробел)'
    modeBtn.removeAttribute('title')
  }

  const unsubscribe = store.subscribe(render)

  micBtn.addEventListener('click', () => store.toggleMic())
  speakerBtn.addEventListener('click', () => store.toggleSpeaker())
  captionsBtn.addEventListener('click', () => {
    store.toggleCaptions()
    captionsManuallyHidden = !store.getState().captionsOpen
  })
  resetContextBtn.addEventListener('click', resetVoiceContext)
  captionsClearBtn.addEventListener('click', resetVoiceContext)
  modeBtn.addEventListener('click', () => {
    const nextMode = store.getState().inputMode === 'vad' ? 'ptt' : 'vad'
    store.setInputMode(nextMode)
    modeBtn.blur()
  })

  const handleHeroTap = (): void => {
    const state = store.getState()
    if (!state.active) return
    if (state.micMuted) {
      store.toggleMic()
      return
    }
    if (activeTurnId || ttsPlaying) {
      cancelActiveTurn()
      hideActionCard()
      showTransientBanner('Остановлено', 'idle', 1400)
      restoreHeadlineFromState()
      return
    }
    if (state.inputMode === 'ptt') return
    if (adapterStatus === 'capturing') {
      adapter.finishCapture?.()
      return
    }
    adapter.triggerManualCapture?.()
  }

  emblemBtn.addEventListener('click', handleHeroTap)
  emblemBtn.addEventListener('pointerdown', () => {
    const state = store.getState()
    if (!state.active || state.micMuted || state.inputMode !== 'ptt') return
    if (activeTurnId || ttsPlaying) {
      cancelActiveTurn()
      hideActionCard()
    }
    store.setPttPressed(true)
  })
  const releaseEmblemPtt = (): void => {
    if (store.getState().pttPressed) store.setPttPressed(false)
  }
  emblemBtn.addEventListener('pointerup', releaseEmblemPtt)
  emblemBtn.addEventListener('pointercancel', releaseEmblemPtt)
  emblemBtn.addEventListener('pointerleave', releaseEmblemPtt)
  wakeStatus.addEventListener('click', handleHeroTap)

  const onVisibilityChange = (): void => {
    const state = store.getState()
    if (!state.active) return
    if (document.hidden) {
      stopAudioAnimLoop()
      setImmediateText(displayedPhrase || deriveHeadlineText(state))
    } else {
      if (!state.micMuted) adapter.ensureHealthy?.()
      if (uiVisible) ensureAudioAnimLoop()
    }
  }

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && miniSettings.isOpen) {
      event.preventDefault()
      miniSettings.close()
      modelsBtn.setAttribute('aria-expanded', 'false')
      modelsBtn.focus({ preventScroll: true })
      return
    }
    if (event.code !== 'Space' || event.repeat) return
    const state = store.getState()
    if (!state.active || state.inputMode !== 'ptt' || state.micMuted) return
    const target = event.target as HTMLElement | null
    if (target?.closest('button, input, textarea, [role="dialog"]')) return
    event.preventDefault()
    store.setPttPressed(true)
  }

  const onKeyUp = (event: KeyboardEvent): void => {
    if (event.code !== 'Space') return
    if (store.getState().pttPressed) {
      event.preventDefault()
      store.setPttPressed(false)
    }
  }

  const onWindowBlur = (): void => {
    if (store.getState().pttPressed) store.setPttPressed(false)
  }

  const onDocumentPointerDown = (event: PointerEvent): void => {
    if (!miniSettings.isOpen) return
    const target = event.target as Node | null
    if (!target) return
    if (miniSettings.element.contains(target) || modelsBtn.contains(target)) return
    miniSettings.close()
    modelsBtn.setAttribute('aria-expanded', 'false')
  }

  document.addEventListener('visibilitychange', onVisibilityChange)
  document.addEventListener('pointerdown', onDocumentPointerDown)
  window.addEventListener('keydown', onKeyDown)
  window.addEventListener('keyup', onKeyUp)
  window.addEventListener('blur', onWindowBlur)

  const activateForeground = (): void => {
    backgroundActivateSeq++
    uiVisible = true
    missingLocalModel = false
    ensureVoiceBridge()
    adapter.setPreferences?.(miniSettings.getPreferences())
    syncEarconsEnabled()
    const wasActive = store.getState().active
    store.activate()
    if (wasActive) render(store.getState())
    ensureAudioAnimLoop()
    void refreshVoiceMiniSetup()
  }

  const activateBackground = async (): Promise<void> => {
    const seq = ++backgroundActivateSeq
    if (uiVisible) return
    const listModels = window.api?.voice?.listSttModels
    if (listModels) {
      try {
        const models = await listModels()
        if (seq !== backgroundActivateSeq || uiVisible) return
        if (models.length > 0 && !models.some((m) => m.installed)) {
          missingLocalModel = true
          syncTrayVoiceStatus()
          return
        }
      } catch {
        /* ignore model list probe failure */
      }
    }
    if (seq !== backgroundActivateSeq || uiVisible) return
    missingLocalModel = false
    ensureVoiceBridge()
    adapter.setPreferences?.(miniSettings.getPreferences())
    syncEarconsEnabled()
    const wasActive = store.getState().active
    store.activate()
    if (wasActive) render(store.getState())
  }

  const deactivateUiOnly = (): void => {
    uiVisible = false
    calibrationModal?.close()
    miniSettings.close()
    modelsBtn.setAttribute('aria-expanded', 'false')
    stopAudioAnimLoop()
    coreFlipAnim?.cancel()
    coreFlipAnim = undefined
    captionsFlipAnim?.cancel()
    captionsFlipAnim = undefined
    wakeStatusAnim?.cancel()
    wakeStatusAnim = undefined
    clearRewrite()
    render(store.getState())
    syncBackgroundOverlay()
  }

  const deactivateFull = (): void => {
    backgroundActivateSeq++
    uiVisible = false
    teardownVoiceBridge()
    clearOverlayLinger()
    pushOverlayPayload({ phase: 'hidden' })
    clearUserDraftCaption()
    calibrationModal?.close()
    miniSettings.close()
    modelsBtn.setAttribute('aria-expanded', 'false')
    clearWakeTimer()
    clearStatusBanner()
    stopAudioAnimLoop()
    coreFlipAnim?.cancel()
    coreFlipAnim = undefined
    captionsFlipAnim?.cancel()
    captionsFlipAnim = undefined
    wakeStatusAnim?.cancel()
    wakeStatusAnim = undefined
    hero.style.removeProperty('--voice-mic-level')
    hero.style.removeProperty('--voice-tts-level')
    hero.style.removeProperty('--voice-followup-progress')
    hero.classList.remove('is-hearing-speech', 'is-wake-hit')
    hero.dataset.voiceState = 'idle'
    wakeHitText = null
    clearRewrite()
    store.deactivate()
  }

  const onSttModelsChanged = (): void => {
    if (!uiVisible && missingLocalModel && loadSettings().backgroundVoiceEnabled) {
      void activateBackground()
    }
  }
  window.addEventListener('zipply:stt-models-changed', onSttModelsChanged)

  registerTrayVoiceHandler({
    toggleMic: (muted) => {
      if (typeof muted === 'boolean') store.setMicMuted(muted)
      else store.toggleMic()
    },
    setBackgroundEnabled: (enabled) => {
      if (enabled) {
        if (!store.getState().active && !uiVisible) {
          void activateBackground()
        }
      } else if (!uiVisible && store.getState().active) {
        deactivateFull()
      }
      syncTrayVoiceStatus()
    },
    ensureHealthy: () => {
      if (store.getState().active && !store.getState().micMuted) {
        adapter.ensureHealthy?.()
      }
    }
  })

  return {
    activate(options) {
      if (options?.background) {
        void activateBackground()
      } else {
        activateForeground()
      }
    },
    deactivate(options) {
      if (options?.keepListening && store.getState().active) {
        deactivateUiOnly()
      } else {
        deactivateFull()
      }
    },
    dispose() {
      window.removeEventListener('zipply:stt-models-changed', onSttModelsChanged)
      deactivateFull()
      earcons.dispose()
      calibrationModal?.dispose()
      miniSettings.dispose()
      document.removeEventListener('visibilitychange', onVisibilityChange)
      document.removeEventListener('pointerdown', onDocumentPointerDown)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onWindowBlur)
      unsubscribe()
      store.dispose()
      host.replaceChildren()
    }
  }
}
