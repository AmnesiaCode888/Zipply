import {
  CALIBRATION_STEPS,
  createVoiceCalibrationSession,
  getCalibrationStepPrompt,
  type VoiceCalibrationProfile,
  type VoiceCalibrationSession,
  type VoiceCalibrationTakeMetrics
} from './personal-wake-calibrator'
import type { VoiceEarcons } from './voice-earcons'
import {
  evaluateMicInputQuality,
  getCustomWakeWords,
  getPresetWakeWords,
  getWakeAgentDisplayPhrase,
  loadVoiceWakePreferences,
  normalizeWordList,
  saveVoiceWakePreferences,
  type VoiceWakeAgentPreset
} from './wakeword-preferences'

export interface VoiceCalibrationModalOptions {
  earcons?: VoiceEarcons
  createSession?: () => VoiceCalibrationSession
  onBeforeAudioStart?: () => Promise<void> | void
  onAfterAudioEnd?: () => void
  onComplete?: (profile: VoiceCalibrationProfile) => void
  onClose?: () => void
}

export interface VoiceCalibrationModalController {
  readonly element: HTMLDialogElement
  readonly isOpen: boolean
  open(initialView?: 'welcome' | 'start'): void
  close(): void
  dispose(): void
}

type ModalScreen = 'welcome' | 'stage' | 'done'
type StepPhase = 'preparing' | 'listening' | 'analyzing' | 'review' | 'retry'

const STEP_SHORT_LABELS = ['Обычный', 'Команда', 'Шёпот', 'Издалека', 'Разговор']
const BAR_COUNT = 24
const SAMPLE_RATE = 16000

function createCloseIcon(): HTMLSpanElement {
  const icon = document.createElement('span')
  icon.className = 'ui-icon pack-icon icon-close'
  icon.setAttribute('aria-hidden', 'true')
  return icon
}

function createWelcomeEmblemSvg(): SVGSVGElement {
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

  const leftEye = document.createElementNS(ns, 'ellipse')
  leftEye.setAttribute('cx', '137.5')
  leftEye.setAttribute('cy', '220')
  leftEye.setAttribute('rx', '43.5')
  leftEye.setAttribute('ry', '37')
  leftEye.setAttribute('fill', '#f1f0e6')

  const rightEye = document.createElementNS(ns, 'ellipse')
  rightEye.setAttribute('cx', '261.5')
  rightEye.setAttribute('cy', '220')
  rightEye.setAttribute('rx', '43.5')
  rightEye.setAttribute('ry', '37')
  rightEye.setAttribute('fill', '#f1f0e6')

  svg.append(arch, leftEye, rightEye)
  return svg
}

function createPlayIcon(playing: boolean): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('fill', 'currentColor')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('width', '12')
  svg.setAttribute('height', '12')

  if (playing) {
    const rect = document.createElementNS(ns, 'rect')
    rect.setAttribute('x', '3.5')
    rect.setAttribute('y', '3.5')
    rect.setAttribute('width', '9')
    rect.setAttribute('height', '9')
    rect.setAttribute('rx', '1.8')
    svg.append(rect)
  } else {
    const poly = document.createElementNS(ns, 'path')
    poly.setAttribute('d', 'M4.5 3.1a.6.6 0 0 1 .9-.52l7.8 4.9a.6.6 0 0 1 0 1.04l-7.8 4.9a.6.6 0 0 1-.9-.52V3.1Z')
    svg.append(poly)
  }
  return svg
}

/**
 * Dedicated centered dark modal guiding the user through 5 acoustic voice variations
 * (normal, co-articulated command, whisper/quiet, far-field, and natural conversation).
 */
export function createVoiceCalibrationModal(
  options: VoiceCalibrationModalOptions = {}
): VoiceCalibrationModalController {
  const dialog = document.createElement('dialog')
  dialog.id = 'voice-calibration-modal'
  dialog.className = 'voice-calib-dialog'
  dialog.setAttribute('aria-label', 'Настройка голоса Zipply')

  let isOpenState = false
  let session: VoiceCalibrationSession | null = null
  let stepAbort: AbortController | null = null
  let testAbort: AbortController | null = null
  let audioHookActive = false
  let currentStepIdx = 0
  let savedTakes: VoiceCalibrationTakeMetrics[] = []
  let completedProfile: VoiceCalibrationProfile | null = null
  let singleStepRedoMode = false
  let sessionEpoch = 0
  let stepPhase: StepPhase = 'preparing'
  let pendingTake: VoiceCalibrationTakeMetrics | null = null
  let pendingAudio: Float32Array | null = null
  let pendingBars: number[] | undefined = undefined
  let stopPlayback: (() => void) | null = null
  let playbackRaf: number | undefined = undefined
  let playbackStartMs = 0
  let playbackDurationMs = 0

  const header = document.createElement('div')
  header.className = 'voice-calib-header'

  const headerMeta = document.createElement('div')
  headerMeta.className = 'voice-calib-header-meta'
  const titleEl = document.createElement('span')
  titleEl.className = 'voice-calib-title'
  titleEl.textContent = 'Настройка голоса'
  const stepCounter = document.createElement('span')
  stepCounter.className = 'voice-calib-counter'
  headerMeta.append(titleEl, stepCounter)

  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'voice-mini-close'
  closeBtn.setAttribute('aria-label', 'Закрыть настройку голоса')
  closeBtn.append(createCloseIcon())
  header.append(headerMeta, closeBtn)

  // --- Welcome screen ---
  const welcomeView = document.createElement('div')
  welcomeView.id = 'voice-calib-welcome'
  welcomeView.className = 'voice-calib-screen'

  const welcomeEmblem = document.createElement('div')
  welcomeEmblem.className = 'voice-calib-welcome-emblem'
  welcomeEmblem.append(createWelcomeEmblemSvg())

  const activeWakePhrase = (): string => getWakeAgentDisplayPhrase(loadVoiceWakePreferences().wakeAgent)

  const welcomeHeading = document.createElement('h2')
  welcomeHeading.className = 'voice-calib-heading'
  welcomeHeading.textContent = `Настройте «${activeWakePhrase()}» под ваш голос`

  const welcomeDesc = document.createElement('p')
  welcomeDesc.className = 'voice-calib-desc'
  welcomeDesc.textContent =
    'Выберите удобное имя и произнесите пять коротких фраз (~30 секунд) — этого хватит для повседневной работы.'

  const welcomeAgentRow = document.createElement('div')
  welcomeAgentRow.className = 'voice-mini-segments voice-calib-agent-switch'
  welcomeAgentRow.setAttribute('role', 'radiogroup')
  welcomeAgentRow.setAttribute('aria-label', 'Как обращаться')

  const welcomeAgentButtons = new Map<VoiceWakeAgentPreset, HTMLButtonElement>()
  const syncWelcomeAgent = (): void => {
    const currentPrefs = loadVoiceWakePreferences()
    for (const [agent, btn] of welcomeAgentButtons) {
      btn.setAttribute('aria-checked', String(currentPrefs.wakeAgent === agent))
    }
    const phrase = activeWakePhrase()
    welcomeHeading.textContent = `Настройте «${phrase}» под ваш голос`
    liveTestStatus.textContent = `Скажите «${phrase}», чтобы увидеть отклик`
  }

  for (const item of [
    { value: 'jarvis' as const, label: 'Jarvis' },
    { value: 'zipply' as const, label: 'Zipply' }
  ]) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'voice-mini-seg'
    btn.setAttribute('role', 'radio')
    btn.textContent = item.label
    btn.addEventListener('click', () => {
      const current = loadVoiceWakePreferences()
      if (current.wakeAgent === item.value) return
      const customWords = getCustomWakeWords(current.wakeWords, current.wakeAgent)
      saveVoiceWakePreferences({
        ...current,
        wakeAgent: item.value,
        wakeWords: normalizeWordList([...getPresetWakeWords(item.value), ...customWords])
      })
      syncWelcomeAgent()
    })
    welcomeAgentButtons.set(item.value, btn)
    welcomeAgentRow.append(btn)
  }

  const WELCOME_BAR_COUNT = 32
  const welcomeMicCard = document.createElement('div')
  welcomeMicCard.className = 'voice-calib-mic-card'

  const welcomeMicHead = document.createElement('div')
  welcomeMicHead.className = 'voice-calib-mic-head'
  const welcomeMicTitle = document.createElement('span')
  welcomeMicTitle.className = 'voice-calib-mic-title'
  welcomeMicTitle.textContent = 'Проверка микрофона'
  const welcomeMicStatusGroup = document.createElement('div')
  welcomeMicStatusGroup.className = 'voice-calib-mic-status'
  const welcomeMicQuality = document.createElement('span')
  welcomeMicQuality.className = 'voice-calib-mic-quality'
  welcomeMicQuality.dataset.quality = 'idle'
  const welcomeMicDot = document.createElement('span')
  welcomeMicDot.className = 'voice-calib-mic-dot'
  welcomeMicDot.setAttribute('aria-hidden', 'true')
  const welcomeMicQualityLabel = document.createElement('span')
  welcomeMicQualityLabel.textContent = 'Подключаю микрофон…'
  welcomeMicQuality.append(welcomeMicDot, welcomeMicQualityLabel)
  const welcomeMicRetryBtn = document.createElement('button')
  welcomeMicRetryBtn.type = 'button'
  welcomeMicRetryBtn.className = 'voice-calib-inline-btn'
  welcomeMicRetryBtn.textContent = 'Повторить'
  welcomeMicRetryBtn.hidden = true
  welcomeMicStatusGroup.append(welcomeMicQuality, welcomeMicRetryBtn)
  welcomeMicHead.append(welcomeMicTitle, welcomeMicStatusGroup)

  const welcomeMeterTrack = document.createElement('div')
  welcomeMeterTrack.className = 'voice-mic-meter'
  welcomeMeterTrack.dataset.quality = 'idle'
  welcomeMeterTrack.dataset.active = 'false'
  const welcomeMeterBars: HTMLSpanElement[] = []
  const smoothedWelcomeBars = new Array<number>(WELCOME_BAR_COUNT).fill(0)
  for (let i = 0; i < WELCOME_BAR_COUNT; i++) {
    const bar = document.createElement('span')
    bar.className = 'voice-mic-meter-bar'
    bar.style.transform = 'scaleY(0.22)'
    welcomeMeterBars.push(bar)
    welcomeMeterTrack.append(bar)
  }

  const welcomeGainRow = document.createElement('div')
  welcomeGainRow.className = 'voice-gain-row'
  const welcomeGainLabel = document.createElement('span')
  welcomeGainLabel.className = 'voice-gain-label'
  welcomeGainLabel.textContent = 'Усиление'
  const welcomeGainSlider = document.createElement('input')
  welcomeGainSlider.type = 'range'
  welcomeGainSlider.className = 'voice-gain-slider'
  welcomeGainSlider.min = '0.5'
  welcomeGainSlider.max = '2.5'
  welcomeGainSlider.step = '0.05'
  welcomeGainSlider.setAttribute('aria-label', 'Усиление микрофона')
  const welcomeGainValue = document.createElement('button')
  welcomeGainValue.type = 'button'
  welcomeGainValue.className = 'voice-gain-value'
  welcomeGainValue.title = 'Нажмите, чтобы сбросить на 100%'

  const applyGainUi = (gain: number): void => {
    const clamped = Math.max(0.5, Math.min(2.5, gain))
    const fillPct = ((clamped - 0.5) / 2.0) * 100
    welcomeGainSlider.value = String(clamped)
    welcomeGainSlider.style.setProperty('--gain-fill', `${fillPct.toFixed(1)}%`)
    welcomeGainValue.textContent = `${Math.round(clamped * 100)}%`
  }

  welcomeGainValue.addEventListener('click', () => {
    const current = loadVoiceWakePreferences()
    saveVoiceWakePreferences({ ...current, micGain: 1.0 })
    applyGainUi(1.0)
    session?.setMicGain?.(1.0)
    void session?.resumeAudio?.()
  })
  welcomeGainRow.append(welcomeGainLabel, welcomeGainSlider, welcomeGainValue)

  welcomeMicCard.append(welcomeMicHead, welcomeMeterTrack, welcomeGainRow)

  let welcomeMonitorAbort: AbortController | null = null
  let smoothedWelcomeLevel = 0
  let qualityHoldUntil = 0
  let qualityHoldState: 'idle' | 'quiet' | 'good' | 'loud' = 'idle'
  let monitorHasFrame = false

  const setWelcomeBars = (bars: readonly number[] | undefined, level: number, speechActive: boolean): void => {
    welcomeMeterTrack.dataset.active = String(speechActive)
    for (let i = 0; i < welcomeMeterBars.length; i++) {
      let target: number
      if (bars && bars.length > 0) {
        const pos = (i / Math.max(1, WELCOME_BAR_COUNT - 1)) * (bars.length - 1)
        const lo = Math.floor(pos)
        const hi = Math.min(bars.length - 1, lo + 1)
        const frac = pos - lo
        target = (bars[lo] ?? level) * (1 - frac) + (bars[hi] ?? level) * frac
      } else {
        target = level * (0.42 + 0.58 * Math.abs(Math.sin((i + 1) * 0.45)))
      }
      smoothedWelcomeBars[i] = smoothedWelcomeBars[i] * 0.42 + target * 0.58
      const scale = Math.max(0.22, Math.min(1, 0.22 + smoothedWelcomeBars[i] * 0.78))
      welcomeMeterBars[i].style.transform = `scaleY(${scale.toFixed(2)})`
    }
  }

  const syncWelcomeMicGainUi = (): void => {
    applyGainUi(loadVoiceWakePreferences().micGain ?? 1.0)
  }

  welcomeGainSlider.addEventListener('input', () => {
    const nextGain = Number(welcomeGainSlider.value) || 1.0
    const current = loadVoiceWakePreferences()
    saveVoiceWakePreferences({ ...current, micGain: nextGain })
    applyGainUi(nextGain)
    session?.setMicGain?.(nextGain)
    void session?.resumeAudio?.()
  })

  const stopWelcomeMonitor = (): void => {
    welcomeMonitorAbort?.abort()
    welcomeMonitorAbort = null
    smoothedWelcomeLevel = 0
    monitorHasFrame = false
    smoothedWelcomeBars.fill(0)
    setWelcomeBars(undefined, 0, false)
    welcomeMeterTrack.dataset.quality = 'idle'
    welcomeMicQuality.dataset.quality = 'idle'
    welcomeMicQualityLabel.textContent = 'Подключаю микрофон…'
    welcomeMicRetryBtn.hidden = true
  }

  const formatMicMonitorError = (err: unknown): string => {
    const name = err instanceof Error ? err.name : ''
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return 'Разрешите доступ к микрофону'
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return 'Микрофон не найден'
    }
    return 'Микрофон недоступен'
  }

  const startWelcomeMonitor = async (): Promise<void> => {
    stopWelcomeMonitor()
    if (options.createSession) {
      welcomeMicQualityLabel.textContent = 'Скажите пару слов для проверки'
      return
    }
    const controller = new AbortController()
    welcomeMonitorAbort = controller
    welcomeMicQuality.dataset.quality = 'connecting'
    welcomeMicQualityLabel.textContent = 'Подключаю микрофон…'
    welcomeMicRetryBtn.hidden = true
    try {
      audioHookActive = true
      await options.onBeforeAudioStart?.()
      if (!isOpenState || controller.signal.aborted) return
      const nextSession = session ?? createVoiceCalibrationSession()
      session = nextSession
      await nextSession.resumeAudio?.()
      if (!isOpenState || controller.signal.aborted) return
      nextSession.setMicGain?.(loadVoiceWakePreferences().micGain ?? 1.0)
      await nextSession.startMicMonitor?.((level, speechActive, bars) => {
        if (!isOpenState || controller.signal.aborted) return
        if (!monitorHasFrame) {
          monitorHasFrame = true
          welcomeMicQuality.dataset.quality = 'idle'
          welcomeMicQualityLabel.textContent = 'Скажите пару слов для проверки'
        }
        smoothedWelcomeLevel = smoothedWelcomeLevel * 0.5 + level * 0.5
        setWelcomeBars(bars, smoothedWelcomeLevel, speechActive)
        const q = evaluateMicInputQuality(smoothedWelcomeLevel, speechActive)
        const ts = Date.now()
        if (q.state !== 'idle') {
          qualityHoldState = q.state
          qualityHoldUntil = ts + 1400
          welcomeMicQuality.dataset.quality = q.state
          welcomeMeterTrack.dataset.quality = q.state
          welcomeMicQualityLabel.textContent = q.label
        } else if (ts > qualityHoldUntil && qualityHoldState !== 'idle') {
          qualityHoldState = 'idle'
          welcomeMicQuality.dataset.quality = 'idle'
          welcomeMeterTrack.dataset.quality = 'idle'
          welcomeMicQualityLabel.textContent = q.label
        }
      }, controller.signal)
    } catch (err) {
      if (!isOpenState || controller.signal.aborted) return
      if (err instanceof DOMException && err.name === 'AbortError') return
      welcomeMicQuality.dataset.quality = 'error'
      welcomeMeterTrack.dataset.quality = 'error'
      welcomeMicQualityLabel.textContent = formatMicMonitorError(err)
      welcomeMicRetryBtn.hidden = false
    }
  }

  welcomeMicRetryBtn.addEventListener('click', () => {
    void startWelcomeMonitor()
  })
  dialog.addEventListener('pointerdown', () => {
    void session?.resumeAudio?.()
  })

  const welcomeChips = document.createElement('div')
  welcomeChips.className = 'voice-calib-chip-row'
  for (const label of STEP_SHORT_LABELS) {
    const chip = document.createElement('span')
    chip.className = 'voice-calib-chip'
    chip.textContent = label
    welcomeChips.append(chip)
  }

  const welcomeActions = document.createElement('div')
  welcomeActions.className = 'voice-calib-actions'
  const startBtn = document.createElement('button')
  startBtn.type = 'button'
  startBtn.id = 'voice-calib-start'
  startBtn.className = 'voice-calib-btn is-primary'
  startBtn.textContent = 'Начать настройку'

  const laterBtn = document.createElement('button')
  laterBtn.type = 'button'
  laterBtn.id = 'voice-calib-later'
  laterBtn.className = 'voice-calib-btn is-ghost'
  laterBtn.textContent = 'Позже'

  welcomeActions.append(laterBtn, startBtn)
  welcomeView.append(welcomeEmblem, welcomeHeading, welcomeDesc, welcomeAgentRow, welcomeMicCard, welcomeChips, welcomeActions)

  // --- 5-Step Stage screen ---
  const stageView = document.createElement('div')
  stageView.id = 'voice-calib-stage'
  stageView.className = 'voice-calib-screen'
  stageView.hidden = true

  const progressRail = document.createElement('div')
  progressRail.id = 'voice-calib-progress'
  progressRail.className = 'voice-calib-progress'
  const railSegments: Array<{ wrap: HTMLDivElement; bar: HTMLSpanElement; label: HTMLSpanElement }> = []
  for (let i = 0; i < CALIBRATION_STEPS.length; i++) {
    const wrap = document.createElement('div')
    wrap.className = 'voice-calib-seg-wrap'
    const bar = document.createElement('span')
    bar.className = 'voice-calib-seg'
    const label = document.createElement('span')
    label.className = 'voice-calib-seg-label'
    label.textContent = STEP_SHORT_LABELS[i]
    wrap.append(bar, label)
    progressRail.append(wrap)
    railSegments.push({ wrap, bar, label })
  }

  const promptCard = document.createElement('div')
  promptCard.className = 'voice-calib-card'

  const modeBadge = document.createElement('span')
  modeBadge.className = 'voice-calib-mode-badge'

  const promptPhrase = document.createElement('p')
  promptPhrase.className = 'voice-calib-prompt'

  const coachingText = document.createElement('p')
  coachingText.className = 'voice-calib-coach'

  const meterWrap = document.createElement('div')
  meterWrap.className = 'voice-calib-meter-wrap'
  const comfortBand = document.createElement('span')
  comfortBand.className = 'voice-calib-comfort-band'
  comfortBand.setAttribute('aria-hidden', 'true')
  const noiseTick = document.createElement('span')
  noiseTick.className = 'voice-calib-noise-tick'
  noiseTick.setAttribute('aria-hidden', 'true')
  const barsRow = document.createElement('div')
  barsRow.className = 'voice-calib-bars'
  const barEls: HTMLSpanElement[] = []
  for (let i = 0; i < BAR_COUNT; i++) {
    const b = document.createElement('span')
    b.className = 'voice-calib-bar'
    barsRow.append(b)
    barEls.push(b)
  }
  meterWrap.append(comfortBand, noiseTick, barsRow)

  const verdictSlot = document.createElement('div')
  verdictSlot.className = 'voice-calib-verdict'
  verdictSlot.dataset.state = 'idle'
  const verdictText = document.createElement('span')
  verdictText.className = 'voice-calib-verdict-text'
  verdictSlot.append(verdictText)

  const reviewActions = document.createElement('div')
  reviewActions.className = 'voice-calib-review-actions'
  reviewActions.hidden = true

  const replayBtn = document.createElement('button')
  replayBtn.type = 'button'
  replayBtn.id = 'voice-calib-replay'
  replayBtn.className = 'voice-calib-btn voice-calib-replay-btn'
  replayBtn.dataset.playing = 'false'
  const replayLabel = document.createElement('span')
  replayLabel.textContent = 'Переслушать'
  replayBtn.append(createPlayIcon(false), replayLabel)

  const retryStepBtn = document.createElement('button')
  retryStepBtn.type = 'button'
  retryStepBtn.id = 'voice-calib-retry'
  retryStepBtn.className = 'voice-calib-btn'
  retryStepBtn.textContent = 'Перезаписать'

  const confirmStepBtn = document.createElement('button')
  confirmStepBtn.type = 'button'
  confirmStepBtn.id = 'voice-calib-confirm'
  confirmStepBtn.className = 'voice-calib-btn is-primary'
  confirmStepBtn.textContent = 'Подтвердить'

  reviewActions.append(replayBtn, retryStepBtn, confirmStepBtn)

  promptCard.append(modeBadge, promptPhrase, coachingText, meterWrap, verdictSlot, reviewActions)

  const stageFooter = document.createElement('div')
  stageFooter.className = 'voice-calib-footer'
  const footerLeft = document.createElement('div')
  footerLeft.className = 'voice-calib-footer-group'
  const backBtn = document.createElement('button')
  backBtn.type = 'button'
  backBtn.className = 'voice-calib-btn is-ghost'
  backBtn.textContent = 'Назад'
  const skipBtn = document.createElement('button')
  skipBtn.type = 'button'
  skipBtn.id = 'voice-calib-skip'
  skipBtn.className = 'voice-calib-btn is-ghost'
  skipBtn.textContent = 'Пропустить шаг'
  footerLeft.append(backBtn, skipBtn)

  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.className = 'voice-calib-btn is-ghost'
  cancelBtn.textContent = 'Отмена'
  stageFooter.append(footerLeft, cancelBtn)

  stageView.append(progressRail, promptCard, stageFooter)

  // --- Done screen ---
  const doneView = document.createElement('div')
  doneView.id = 'voice-calib-done'
  doneView.className = 'voice-calib-screen'
  doneView.hidden = true

  const doneBadge = document.createElement('div')
  doneBadge.className = 'voice-calib-done-badge'
  doneBadge.setAttribute('aria-hidden', 'true')
  doneBadge.textContent = '✓'

  const doneHeading = document.createElement('h2')
  doneHeading.className = 'voice-calib-heading'
  doneHeading.textContent = 'Голос настроен'

  const doneGrid = document.createElement('div')
  doneGrid.className = 'voice-calib-coverage-grid'

  const liveTestCard = document.createElement('div')
  liveTestCard.className = 'voice-calib-live-test'
  const liveTestBtn = document.createElement('button')
  liveTestBtn.type = 'button'
  liveTestBtn.id = 'voice-calib-test-btn'
  liveTestBtn.className = 'voice-calib-btn'
  liveTestBtn.textContent = 'Проверить сейчас'
  const liveTestStatus = document.createElement('span')
  liveTestStatus.className = 'voice-calib-test-status'
  liveTestStatus.textContent = `Скажите «${activeWakePhrase()}», чтобы увидеть отклик`
  liveTestCard.append(liveTestBtn, liveTestStatus)

  const doneActions = document.createElement('div')
  doneActions.className = 'voice-calib-actions'
  const redoBtn = document.createElement('button')
  redoBtn.type = 'button'
  redoBtn.className = 'voice-calib-btn is-ghost'
  redoBtn.textContent = 'Пройти заново'
  const finishBtn = document.createElement('button')
  finishBtn.type = 'button'
  finishBtn.id = 'voice-calib-finish'
  finishBtn.className = 'voice-calib-btn is-primary'
  finishBtn.textContent = 'Готово'
  doneActions.append(redoBtn, finishBtn)

  doneView.append(doneBadge, doneHeading, doneGrid, liveTestCard, doneActions)

  dialog.append(header, welcomeView, stageView, doneView)

  const setMeterBars = (bars: number[] | undefined, level: number, speechActive: boolean, noiseLevel?: number): void => {
    if (typeof noiseLevel === 'number') {
      noiseTick.style.insetInlineStart = `${Math.round(Math.max(4, Math.min(45, noiseLevel * 100)))}%`
    }
    barsRow.dataset.active = String(speechActive)
    for (let i = 0; i < barEls.length; i++) {
      const val = bars ? bars[i] ?? level : level * (0.5 + 0.5 * Math.sin(i * 0.6))
      const pct = Math.max(12, Math.min(100, Math.round(val * 100)))
      barEls[i].style.transform = `scaleY(${(pct / 100).toFixed(2)})`
    }
  }

  const setScreen = (next: ModalScreen): void => {
    welcomeView.hidden = next !== 'welcome'
    stageView.hidden = next !== 'stage'
    doneView.hidden = next !== 'done'
    stepCounter.hidden = next !== 'stage'
  }

  const updateRail = (): void => {
    for (let i = 0; i < railSegments.length; i++) {
      const seg = railSegments[i]
      const take = savedTakes[i]
      let state = 'upcoming'
      if (i === currentStepIdx) state = 'active'
      else if (take?.skipped) state = 'skipped'
      else if (take) state = take.peakScore >= 0.68 ? 'strong' : 'moderate'
      seg.wrap.dataset.state = state
    }
  }

  const clearPlaybackBars = (): void => {
    for (const bar of barEls) {
      bar.classList.remove('is-played')
    }
  }

  const stopPreviewPlayback = (): void => {
    if (playbackRaf !== undefined) {
      window.cancelAnimationFrame(playbackRaf)
      playbackRaf = undefined
    }
    const stop = stopPlayback
    stopPlayback = null
    if (stop) {
      try {
        stop()
      } catch {
        /* ignore */
      }
    }
    replayBtn.dataset.playing = 'false'
    replayLabel.textContent = 'Переслушать'
    replayBtn.replaceChildren(createPlayIcon(false), replayLabel)
    clearPlaybackBars()
  }

  const togglePreviewPlayback = (): void => {
    if (stopPlayback) {
      stopPreviewPlayback()
      return
    }
    if (!session || !pendingAudio || pendingAudio.length === 0) return

    playbackDurationMs = Math.max(250, (pendingAudio.length / SAMPLE_RATE) * 1000)
    playbackStartMs = performance.now()
    replayBtn.dataset.playing = 'true'
    replayLabel.textContent = 'Остановить'
    replayBtn.replaceChildren(createPlayIcon(true), replayLabel)

    const tick = (): void => {
      if (!stopPlayback) return
      const elapsed = performance.now() - playbackStartMs
      const ratio = Math.max(0, Math.min(1, elapsed / playbackDurationMs))
      const litCount = Math.ceil(ratio * barEls.length)
      for (let i = 0; i < barEls.length; i++) {
        barEls[i].classList.toggle('is-played', i < litCount)
      }
      if (ratio < 1) {
        playbackRaf = window.requestAnimationFrame(tick)
      } else {
        playbackRaf = undefined
      }
    }

    stopPlayback = session.playAudioPreview(pendingAudio, () => {
      if (playbackRaf !== undefined) {
        window.cancelAnimationFrame(playbackRaf)
        playbackRaf = undefined
      }
      stopPlayback = null
      replayBtn.dataset.playing = 'false'
      replayLabel.textContent = 'Переслушать'
      replayBtn.replaceChildren(createPlayIcon(false), replayLabel)
      clearPlaybackBars()
    })
    playbackRaf = window.requestAnimationFrame(tick)
  }

  const syncReviewControls = (): void => {
    const inReviewOrRetry = stepPhase === 'review' || stepPhase === 'retry'
    reviewActions.hidden = !inReviewOrRetry
    if (!inReviewOrRetry) {
      replayBtn.hidden = true
      retryStepBtn.hidden = true
      confirmStepBtn.hidden = true
      return
    }
    replayBtn.hidden = !pendingAudio || pendingAudio.length === 0
    retryStepBtn.hidden = false
    if (stepPhase === 'review') {
      retryStepBtn.textContent = 'Перезаписать'
      retryStepBtn.classList.remove('is-primary')
      confirmStepBtn.hidden = false
      confirmStepBtn.textContent =
        singleStepRedoMode || currentStepIdx === CALIBRATION_STEPS.length - 1 ? 'Сохранить' : 'Подтвердить'
    } else {
      retryStepBtn.textContent = 'Повторить запись'
      retryStepBtn.classList.add('is-primary')
      confirmStepBtn.hidden = true
    }
  }

  const cleanupAudioSession = async (): Promise<void> => {
    stopPreviewPlayback()
    stepAbort?.abort()
    stepAbort = null
    testAbort?.abort()
    testAbort = null
    const current = session
    session = null
    if (current) {
      await current.dispose().catch(() => {})
    }
    if (audioHookActive) {
      audioHookActive = false
      options.onAfterAudioEnd?.()
    }
  }

  const renderDoneCoverage = (profile: VoiceCalibrationProfile): void => {
    const items: Array<{ label: string; value: string; accent?: boolean; stepIdx?: number }> = [
      {
        label: 'Обычная речь',
        value: profile.quality === 'strong' ? 'Отлично' : profile.quality === 'moderate' ? 'Хорошо' : 'С проверкой',
        accent: profile.quality !== 'weak',
        stepIdx: 0
      },
      {
        label: 'Шёпот',
        value: profile.whisperEnabled ? 'Активен' : 'Пропущен',
        accent: profile.whisperEnabled,
        stepIdx: 2
      },
      {
        label: 'Издалека',
        value: profile.farFieldAdapted ? 'Учтён' : 'Базовый',
        accent: profile.farFieldAdapted,
        stepIdx: 3
      },
      {
        label: 'Фон комнаты',
        value: profile.roomNoiseDb <= -44 ? `Тихо (${profile.roomNoiseDb} дБ)` : `Шумно (${profile.roomNoiseDb} дБ)`
      }
    ]
    doneGrid.replaceChildren(
      ...items.map((item) => {
        const card = item.stepIdx !== undefined ? document.createElement('button') : document.createElement('div')
        if (card instanceof HTMLButtonElement) {
          card.type = 'button'
          card.title = 'Нажмите, чтобы перезаписать этот шаг'
          const targetIdx = item.stepIdx!
          card.addEventListener('click', () => {
            if (!session) return
            singleStepRedoMode = true
            currentStepIdx = targetIdx
            setScreen('stage')
            void runCurrentStep(sessionEpoch)
          })
        }
        card.className = 'voice-calib-coverage-item'
        if (item.accent) card.dataset.accent = 'true'
        const lbl = document.createElement('span')
        lbl.className = 'voice-calib-coverage-label'
        lbl.textContent = item.label
        const val = document.createElement('span')
        val.className = 'voice-calib-coverage-val'
        val.textContent = item.value
        card.append(lbl, val)
        return card
      })
    )
  }

  const runCurrentStep = async (epoch: number): Promise<void> => {
    if (!isOpenState || epoch !== sessionEpoch || !session) return
    const spec = CALIBRATION_STEPS[currentStepIdx]
    if (!spec) {
      const profile = session.finalize(savedTakes)
      completedProfile = profile
      singleStepRedoMode = false
      options.earcons?.playComplete()
      renderDoneCoverage(profile)
      setScreen('done')
      options.onComplete?.(profile)
      return
    }

    stopPreviewPlayback()
    pendingTake = null
    pendingAudio = null
    pendingBars = undefined

    stepAbort?.abort()
    const controller = new AbortController()
    stepAbort = controller

    stepPhase = 'listening'
    stepCounter.textContent = `Шаг ${currentStepIdx + 1} из ${CALIBRATION_STEPS.length}`
    modeBadge.textContent = spec.modeLabel
    const phrase = getCalibrationStepPrompt(spec, loadVoiceWakePreferences().wakeAgent)
    promptPhrase.textContent = `«${phrase}»`
    coachingText.textContent = spec.coachingHint
    meterWrap.dataset.whisper = String(spec.isWhisper)
    skipBtn.hidden = !spec.optional
    backBtn.disabled = currentStepIdx === 0 || singleStepRedoMode
    verdictSlot.dataset.state = 'listening'
    verdictText.textContent = 'Слушаю… скажите фразу'
    syncReviewControls()
    setMeterBars(undefined, 0, false)
    updateRail()

    try {
      const res = await session.captureStep(currentStepIdx, controller.signal, (ev) => {
        if (controller.signal.aborted || epoch !== sessionEpoch) return
        if (ev.phase === 'analyzing') {
          stepPhase = 'analyzing'
          verdictSlot.dataset.state = 'analyzing'
          verdictText.textContent = 'Проверяю запись…'
          setMeterBars(undefined, 0, false)
          return
        }
        verdictText.textContent = ev.speechActive ? 'Записываю…' : 'Слушаю… скажите фразу'
        setMeterBars(ev.bars, ev.level, ev.speechActive, ev.noiseLevel)
      })
      if (controller.signal.aborted || epoch !== sessionEpoch) return

      if (res.accepted) {
        stepPhase = 'review'
        pendingTake = res.take
        pendingAudio = res.previewAudio ?? null
        pendingBars = res.previewBars
        verdictSlot.dataset.state = res.verdict
        const scorePct = Math.round(res.take.peakScore * 100)
        const heardWord = res.take.transcript?.trim()
        verdictText.textContent =
          res.verdict === 'strong'
            ? heardWord
              ? `Отлично · отклик ${scorePct}% · «${heardWord.slice(0, 24)}»`
              : `Отлично · отклик ${scorePct}%`
            : spec.isWhisper
              ? `Шёпот учтён (${scorePct}%)`
              : heardWord
                ? `Принято · «${heardWord.slice(0, 24)}» (${scorePct}%)`
                : `Принято · сигнал учтён (${scorePct}%)`
        setMeterBars(pendingBars, pendingBars ? 0.25 : 0, false)
        syncReviewControls()
        confirmStepBtn.focus({ preventScroll: true })
        return
      }

      stepPhase = 'retry'
      pendingTake = null
      pendingAudio = res.previewAudio ?? null
      pendingBars = res.previewBars
      verdictSlot.dataset.state = 'retry'
      verdictText.textContent = res.coachingHint
      setMeterBars(pendingBars, 0, false)
      syncReviewControls()
    } catch (err) {
      if (controller.signal.aborted || epoch !== sessionEpoch) return
      if (err instanceof DOMException && err.name === 'AbortError') return
      stepPhase = 'retry'
      pendingTake = null
      pendingAudio = null
      pendingBars = undefined
      verdictSlot.dataset.state = 'retry'
      verdictText.textContent = err instanceof Error ? err.message : 'Ошибка записи шага.'
      syncReviewControls()
    }
  }

  const startCalibrationFlow = async (): Promise<void> => {
    stopWelcomeMonitor()
    const epoch = ++sessionEpoch
    await cleanupAudioSession()
    if (!isOpenState || epoch !== sessionEpoch) return

    currentStepIdx = 0
    savedTakes = []
    completedProfile = null
    stepPhase = 'preparing'
    pendingTake = null
    pendingAudio = null
    pendingBars = undefined
    setScreen('stage')
    stepCounter.textContent = `Шаг 1 из ${CALIBRATION_STEPS.length}`
    modeBadge.textContent = 'Подготовка'
    promptPhrase.textContent = 'Тишина секунду…'
    coachingText.textContent = 'Измеряем фоновый шум комнаты и подключаем микрофон'
    skipBtn.hidden = true
    backBtn.disabled = true
    syncReviewControls()
    verdictSlot.dataset.state = 'analyzing'
    verdictText.textContent = 'Подключаю микрофон…'
    setMeterBars(undefined, 0, false)
    updateRail()

    try {
      audioHookActive = true
      await options.onBeforeAudioStart?.()
      if (!isOpenState || epoch !== sessionEpoch) return

      const nextSession = session ?? (options.createSession ? options.createSession() : createVoiceCalibrationSession())
      session = nextSession
      const baseline = await nextSession.init()
      if (!isOpenState || epoch !== sessionEpoch) return

      if (baseline.noisyRoom) {
        verdictSlot.dataset.state = 'retry'
        verdictText.textContent = `В комнате шумно (${baseline.roomNoiseDb} дБ) — точность будет с проверкой`
        await new Promise((r) => setTimeout(r, 950))
        if (!isOpenState || epoch !== sessionEpoch) return
      }

      void runCurrentStep(epoch)
    } catch (err) {
      if (!isOpenState || epoch !== sessionEpoch) return
      stepPhase = 'retry'
      verdictSlot.dataset.state = 'retry'
      verdictText.textContent = err instanceof Error ? err.message : 'Не удалось подключить микрофон.'
      syncReviewControls()
    }
  }

  startBtn.addEventListener('click', () => {
    void startCalibrationFlow()
  })

  redoBtn.addEventListener('click', () => {
    void startCalibrationFlow()
  })

  replayBtn.addEventListener('click', () => {
    togglePreviewPlayback()
  })

  confirmStepBtn.addEventListener('click', () => {
    if (stepPhase !== 'review' || !pendingTake || !session) return
    stopPreviewPlayback()
    savedTakes[currentStepIdx] = pendingTake
    pendingTake = null
    pendingAudio = null
    pendingBars = undefined
    options.earcons?.playStepOk()
    updateRail()
    if (singleStepRedoMode) {
      singleStepRedoMode = false
      const profile = session.finalize(savedTakes)
      completedProfile = profile
      renderDoneCoverage(profile)
      setScreen('done')
      options.onComplete?.(profile)
      return
    }
    currentStepIdx++
    void runCurrentStep(sessionEpoch)
  })

  retryStepBtn.addEventListener('click', () => {
    stopPreviewPlayback()
    if (!session) {
      void startCalibrationFlow()
      return
    }
    void runCurrentStep(sessionEpoch)
  })

  backBtn.addEventListener('click', () => {
    stopPreviewPlayback()
    if (currentStepIdx <= 0 || !session) return
    currentStepIdx--
    void runCurrentStep(sessionEpoch)
  })

  skipBtn.addEventListener('click', () => {
    stopPreviewPlayback()
    const spec = CALIBRATION_STEPS[currentStepIdx]
    if (!spec || !spec.optional || !session) return
    stepAbort?.abort()
    savedTakes[currentStepIdx] = {
      regime: spec.id,
      skipped: true,
      peakScore: 0,
      hitsAboveBorderline: 0,
      speechRms: 0,
      noiseRms: 0.0015
    }
    currentStepIdx++
    void runCurrentStep(sessionEpoch)
  })

  liveTestBtn.addEventListener('click', () => {
    if (!completedProfile || !session) return
    if (testAbort) {
      testAbort.abort()
      testAbort = null
      liveTestBtn.textContent = 'Проверить сейчас'
      liveTestCard.dataset.active = 'false'
      return
    }
    const controller = new AbortController()
    testAbort = controller
    liveTestBtn.textContent = 'Остановить тест'
    liveTestCard.dataset.active = 'true'
    liveTestStatus.textContent = `Слушаю… скажите «${activeWakePhrase()}»`
    void session
      .startLiveTest(
        completedProfile,
        ({ score, viaWhisper, voiceSimilarity }) => {
          options.earcons?.playWake()
          const simText = voiceSimilarity > 0.5 ? ` · голос ${Math.round(voiceSimilarity * 100)}%` : ''
          liveTestStatus.textContent = viaWhisper
            ? `Услышал шёпотом (${Math.round(score * 100)}%${simText})`
            : `Услышал чётко (${Math.round(score * 100)}%${simText})`
          liveTestCard.dataset.hit = 'true'
          setTimeout(() => {
            if (liveTestCard.dataset.hit === 'true') delete liveTestCard.dataset.hit
          }, 800)
        },
        (level) => {
          liveTestCard.style.setProperty('--voice-calib-test-level', level.toFixed(2))
        },
        controller.signal
      )
      .catch(() => {})
  })

  const close = (): void => {
    sessionEpoch++
    void cleanupAudioSession()
    if (!isOpenState) return
    stopWelcomeMonitor()
    isOpenState = false
    try {
      if (dialog.open) dialog.close()
    } catch {
      /* ignore */
    }
    options.onClose?.()
  }

  laterBtn.addEventListener('click', close)
  cancelBtn.addEventListener('click', close)
  finishBtn.addEventListener('click', close)
  closeBtn.addEventListener('click', close)
  dialog.addEventListener('cancel', (ev) => {
    ev.preventDefault()
    close()
  })
  dialog.addEventListener('click', (ev) => {
    if (ev.target === dialog && stageView.hidden) {
      close()
    }
  })

  return {
    element: dialog,
    get isOpen() {
      return isOpenState
    },
    open(initialView: 'welcome' | 'start' = 'welcome'): void {
      if (isOpenState) return
      isOpenState = true
      syncWelcomeAgent()
      syncWelcomeMicGainUi()
      setScreen(initialView === 'start' ? 'stage' : 'welcome')
      try {
        if (dialog.isConnected && !dialog.open) {
          dialog.showModal()
        }
      } catch {
        /* ignore in non-DOM test environments */
      }
      if (initialView === 'start') {
        void startCalibrationFlow()
      } else {
        void startWelcomeMonitor()
      }
    },
    close,
    dispose(): void {
      close()
      dialog.remove()
    }
  }
}
