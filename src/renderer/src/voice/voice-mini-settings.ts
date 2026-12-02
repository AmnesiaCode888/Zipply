import type { LocalSttModelStatus } from '../../../shared/localSttModels'
import { mountLocalSttPicker } from './local-stt-picker'
import {
  clearVoiceCalibrationProfile,
  loadVoiceCalibrationProfile,
  type CalibrationProgressEvent,
  type VoiceCalibrationProfile
} from './personal-wake-calibrator'
import {
  getCustomWakeWords,
  getPresetWakeWords,
  getWakeAgentDisplayPhrase,
  loadVoiceWakePreferences,
  normalizeWordList,
  saveVoiceWakePreferences,
  type VoiceLanguagePreference,
  type VoiceSensitivityPreset,
  type VoiceWakeAgentPreset,
  type VoiceWakePreferences
} from './wakeword-preferences'

export interface VoiceMiniSettingsOptions {
  initialModelId?: string
  onSelectInstalledModel: (modelId: string) => Promise<void> | void
  onModelDownloaded: (modelId: string, models: LocalSttModelStatus[]) => Promise<void> | void
  onPreferencesChange: (prefs: VoiceWakePreferences) => void
  onCalibrateVoice?: (
    signal: AbortSignal,
    onProgress: (event: CalibrationProgressEvent) => void
  ) => Promise<VoiceCalibrationProfile>
  onOpenCalibrationModal?: () => void
  onResetCalibration?: () => void
  onError?: (message: string) => void
  onClose?: () => void
}

export interface VoiceMiniSettingsController {
  readonly element: HTMLElement
  readonly isOpen: boolean
  open(selectedModelId?: string, hint?: string): Promise<LocalSttModelStatus[]>
  close(): void
  refreshModels(selectedModelId?: string): Promise<LocalSttModelStatus[]>
  refreshCalibrationStatus(): void
  setActiveModelLabel(modelId?: string): void
  getPreferences(): VoiceWakePreferences
  dispose(): void
}

type MiniTab = 'models' | 'words'
type WordTargetTab = 'wake' | 'dictionary'

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')

const SENSITIVITY_LABELS: Array<{ value: VoiceSensitivityPreset; label: string; hint: string }> = [
  { value: 'strict', label: 'Строго', hint: 'Меньше ложных срабатываний в шуме' },
  { value: 'balanced', label: 'Обычно', hint: 'Оптимальный баланс для повседневной речи' },
  { value: 'sensitive', label: 'Чутко', hint: 'Легче слышит тихий голос' }
]

function createPackIcon(iconClass: string): HTMLSpanElement {
  const icon = document.createElement('span')
  icon.className = `ui-icon pack-icon ${iconClass}`
  icon.setAttribute('aria-hidden', 'true')
  return icon
}

export function createVoiceMiniSettings(options: VoiceMiniSettingsOptions): VoiceMiniSettingsController {
  let prefs = loadVoiceWakePreferences()
  let activeTab: MiniTab = 'words'
  let activeWordTab: WordTargetTab = 'wake'
  let activeModelId = options.initialModelId?.trim() || 'gigaam-v4'
  let isOpenState = false
  let bodyResizeAnim: Animation | undefined
  let calibrationProfile = loadVoiceCalibrationProfile()
  let calibrationAbort: AbortController | null = null
  let calibrationProgress: CalibrationProgressEvent | null = null

  const panel = document.createElement('section')
  panel.id = 'voice-mini-settings'
  panel.className = 'voice-mini-popover'
  panel.setAttribute('role', 'dialog')
  panel.setAttribute('aria-label', 'Расширенные настройки голоса')
  panel.setAttribute('aria-hidden', 'true')
  panel.popover = 'manual'
  panel.inert = true

  const header = document.createElement('div')
  header.className = 'voice-mini-header'

  const title = document.createElement('span')
  title.className = 'voice-mini-title'
  title.textContent = 'Настройки голоса'

  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'voice-mini-close'
  closeBtn.setAttribute('aria-label', 'Закрыть настройки')
  closeBtn.append(createPackIcon('icon-close'))
  closeBtn.addEventListener('click', () => {
    close()
    options.onClose?.()
  })

  header.append(title, closeBtn)

  const tabBar = document.createElement('div')
  tabBar.className = 'voice-mini-tabs'
  tabBar.setAttribute('role', 'tablist')

  const wordsTabBtn = document.createElement('button')
  wordsTabBtn.type = 'button'
  wordsTabBtn.className = 'voice-mini-tab'
  wordsTabBtn.id = 'voice-mini-tab-words'
  wordsTabBtn.setAttribute('role', 'tab')
  wordsTabBtn.setAttribute('aria-controls', 'voice-mini-pane-words')
  wordsTabBtn.textContent = 'Основное'

  const modelsTabBtn = document.createElement('button')
  modelsTabBtn.type = 'button'
  modelsTabBtn.className = 'voice-mini-tab'
  modelsTabBtn.id = 'voice-mini-tab-models'
  modelsTabBtn.setAttribute('role', 'tab')
  modelsTabBtn.setAttribute('aria-controls', 'voice-mini-pane-models')
  modelsTabBtn.textContent = 'Распознавание'

  tabBar.append(wordsTabBtn, modelsTabBtn)

  const hintBanner = document.createElement('p')
  hintBanner.className = 'voice-mini-hint'
  hintBanner.hidden = true

  const body = document.createElement('div')
  body.className = 'voice-mini-body'

  const modelsPane = document.createElement('div')
  modelsPane.className = 'voice-mini-pane'
  modelsPane.id = 'voice-mini-pane-models'
  modelsPane.setAttribute('role', 'tabpanel')
  modelsPane.setAttribute('aria-labelledby', 'voice-mini-tab-models')

  const modelsHost = document.createElement('div')
  modelsHost.id = 'voice-mini-models-host'
  const languageSection = document.createElement('div')
  languageSection.className = 'voice-mini-section'
  const languageLabel = document.createElement('span')
  languageLabel.className = 'voice-mini-section-title'
  languageLabel.textContent = 'Язык речи'
  const languageSegments = document.createElement('div')
  languageSegments.className = 'voice-mini-segments'
  languageSegments.setAttribute('role', 'radiogroup')
  languageSegments.setAttribute('aria-label', 'Язык распознавания речи')
  const languageButtons = new Map<VoiceLanguagePreference, HTMLButtonElement>()
  for (const item of [
    { value: 'auto', label: 'Авто' },
    { value: 'ru', label: 'Русский' },
    { value: 'en', label: 'English' }
  ] as const) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'voice-mini-seg'
    btn.setAttribute('role', 'radio')
    btn.textContent = item.label
    btn.addEventListener('click', () => {
      prefs = saveVoiceWakePreferences({ ...prefs, language: item.value })
      syncControls()
      options.onPreferencesChange(prefs)
    })
    languageButtons.set(item.value, btn)
    languageSegments.append(btn)
  }
  const languageNote = document.createElement('span')
  languageNote.className = 'voice-mini-toggle-sub'
  languageNote.textContent = 'Выберите язык, если чаще говорите на одном'
  languageSection.append(languageLabel, languageSegments, languageNote)
  modelsPane.append(languageSection, modelsHost)

  const picker = mountLocalSttPicker({
    container: modelsHost,
    initialSelectedId: activeModelId,
    onSelectModel: (modelId, installed) => {
      if (!installed) return
      activeModelId = modelId
      hintBanner.hidden = true
      void options.onSelectInstalledModel(modelId)
    },
    onModelDownloaded: (modelId, list) => {
      activeModelId = modelId
      hintBanner.hidden = true
      void options.onModelDownloaded(modelId, list)
    },
    onError: options.onError
  })

  const wordsPane = document.createElement('div')
  wordsPane.className = 'voice-mini-pane'
  wordsPane.id = 'voice-mini-pane-words'
  wordsPane.setAttribute('role', 'tabpanel')
  wordsPane.setAttribute('aria-labelledby', 'voice-mini-tab-words')

  const wakeAgentSection = document.createElement('div')
  wakeAgentSection.className = 'voice-mini-section'

  const wakeAgentLabel = document.createElement('span')
  wakeAgentLabel.className = 'voice-mini-section-title'
  wakeAgentLabel.textContent = 'Как обращаться'

  const wakeAgentSegments = document.createElement('div')
  wakeAgentSegments.className = 'voice-mini-segments'
  wakeAgentSegments.setAttribute('role', 'radiogroup')
  wakeAgentSegments.setAttribute('aria-label', 'Выбор голосового имени')

  const wakeAgentButtons = new Map<VoiceWakeAgentPreset, HTMLButtonElement>()
  for (const item of [
    {
      value: 'jarvis' as const,
      label: 'Jarvis',
      hint: 'Говорите «Jarvis» или «Джарвис»'
    },
    {
      value: 'zipply' as const,
      label: 'Zipply',
      hint: 'Говорите «Hey Zipply» или «Привет Зипли»'
    }
  ]) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'voice-mini-seg'
    btn.setAttribute('role', 'radio')
    btn.title = item.hint
    btn.textContent = item.label
    btn.addEventListener('click', () => {
      if (prefs.wakeAgent === item.value) return
      const customWords = getCustomWakeWords(prefs.wakeWords, prefs.wakeAgent)
      const nextWords = normalizeWordList([...getPresetWakeWords(item.value), ...customWords])
      prefs = saveVoiceWakePreferences({
        ...prefs,
        wakeAgent: item.value,
        wakeWords: nextWords
      })
      animateBodyTransition(syncControls)
      options.onPreferencesChange(prefs)
    })
    wakeAgentButtons.set(item.value, btn)
    wakeAgentSegments.append(btn)
  }

  const wakeAgentNote = document.createElement('span')
  wakeAgentNote.className = 'voice-mini-toggle-sub'
  wakeAgentSection.append(wakeAgentLabel, wakeAgentSegments, wakeAgentNote)

  const detectSection = document.createElement('div')
  detectSection.className = 'voice-mini-section'

  const detectLabel = document.createElement('span')
  detectLabel.className = 'voice-mini-section-title'
  detectLabel.textContent = 'Реакция на обращение'

  const segWrap = document.createElement('div')
  segWrap.className = 'voice-mini-segments'
  segWrap.setAttribute('role', 'radiogroup')
  segWrap.setAttribute('aria-label', 'Чувствительность активации')

  const micGainLabel = document.createElement('span')
  micGainLabel.className = 'voice-mini-section-title'
  micGainLabel.textContent = 'Громкость микрофона'

  const micGainRow = document.createElement('div')
  micGainRow.className = 'voice-gain-row'
  const micGainSlider = document.createElement('input')
  micGainSlider.type = 'range'
  micGainSlider.className = 'voice-gain-slider'
  micGainSlider.min = '0.5'
  micGainSlider.max = '2.5'
  micGainSlider.step = '0.05'
  micGainSlider.setAttribute('aria-label', 'Громкость микрофона')
  const micGainValue = document.createElement('span')
  micGainValue.className = 'voice-gain-value'
  micGainRow.append(micGainSlider, micGainValue)

  const applyMiniGainUi = (gain: number): void => {
    const clamped = Math.max(0.5, Math.min(2.5, gain))
    const fillPct = ((clamped - 0.5) / 2.0) * 100
    micGainSlider.value = String(clamped)
    micGainSlider.style.setProperty('--gain-fill', `${fillPct.toFixed(1)}%`)
    micGainValue.textContent = `${Math.round(clamped * 100)}%`
  }

  micGainSlider.addEventListener('input', () => {
    const nextGain = Number(micGainSlider.value) || 1.0
    prefs = saveVoiceWakePreferences({ ...prefs, micGain: nextGain })
    applyMiniGainUi(nextGain)
    options.onPreferencesChange(prefs)
  })

  const segButtons = new Map<VoiceSensitivityPreset, HTMLButtonElement>()
  for (const item of SENSITIVITY_LABELS) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'voice-mini-seg'
    btn.setAttribute('role', 'radio')
    btn.title = item.hint
    btn.textContent = item.label
    btn.addEventListener('click', () => {
      prefs = saveVoiceWakePreferences({ ...prefs, sensitivity: item.value })
      syncControls()
      options.onPreferencesChange(prefs)
    })
    segButtons.set(item.value, btn)
    segWrap.append(btn)
  }

  const assistRow = document.createElement('button')
  assistRow.type = 'button'
  assistRow.className = 'voice-mini-toggle-row'
  assistRow.id = 'voice-mini-custom-assist'
  assistRow.setAttribute('role', 'switch')

  const assistTextWrap = document.createElement('span')
  assistTextWrap.className = 'voice-mini-toggle-copy'
  const assistTitle = document.createElement('span')
  assistTitle.className = 'voice-mini-toggle-title'
  assistTitle.textContent = 'Дополнительные слова вызова'
  const assistSub = document.createElement('span')
  assistSub.className = 'voice-mini-toggle-sub'
  assistSub.textContent = 'Распознаёт свои слова локальной моделью'
  assistTextWrap.append(assistTitle, assistSub)

  const assistKnob = document.createElement('span')
  assistKnob.className = 'voice-mini-switch-track'
  assistKnob.setAttribute('aria-hidden', 'true')
  assistRow.append(assistTextWrap, assistKnob)

  assistRow.addEventListener('click', () => {
    const nextAssist = !prefs.customWordsAssist
    prefs = saveVoiceWakePreferences({
      ...prefs,
      customWordsAssist: nextAssist,
      antiNoiseVerify: nextAssist || prefs.antiNoiseVerify
    })
    syncControls()
    options.onPreferencesChange(prefs)
  })

  const calibRow = document.createElement('div')
  calibRow.className = 'voice-mini-calib-card'
  calibRow.id = 'voice-mini-calib-card'

  const calibCopy = document.createElement('span')
  calibCopy.className = 'voice-mini-toggle-copy'
  const calibTitle = document.createElement('span')
  calibTitle.className = 'voice-mini-toggle-title'
  calibTitle.textContent = 'Настройка под голос'
  const calibSub = document.createElement('span')
  calibSub.className = 'voice-mini-toggle-sub'
  calibCopy.append(calibTitle, calibSub)

  const calibActions = document.createElement('span')
  calibActions.className = 'voice-mini-calib-actions'
  const calibDot = document.createElement('span')
  calibDot.className = 'voice-mini-calib-dot'
  calibDot.setAttribute('aria-hidden', 'true')
  calibDot.hidden = true

  const calibBtn = document.createElement('button')
  calibBtn.type = 'button'
  calibBtn.id = 'voice-mini-calib-btn'
  calibBtn.className = 'voice-mini-btn'

  const calibResetBtn = document.createElement('button')
  calibResetBtn.type = 'button'
  calibResetBtn.id = 'voice-mini-calib-reset'
  calibResetBtn.className = 'voice-mini-btn is-ghost'
  calibResetBtn.textContent = 'Сброс'

  calibActions.append(calibDot, calibBtn, calibResetBtn)
  calibRow.append(calibCopy, calibActions)

  const makeToggleSwitch = (
    id: string,
    titleText: string,
    subText: string,
    getValue: () => boolean,
    onToggle: (next: boolean) => void
  ): { row: HTMLButtonElement; sync: () => void } => {
    const row = document.createElement('button')
    row.type = 'button'
    row.className = 'voice-mini-toggle-row'
    row.id = id
    row.setAttribute('role', 'switch')

    const copy = document.createElement('span')
    copy.className = 'voice-mini-toggle-copy'
    const t = document.createElement('span')
    t.className = 'voice-mini-toggle-title'
    t.textContent = titleText
    const s = document.createElement('span')
    s.className = 'voice-mini-toggle-sub'
    s.textContent = subText
    copy.append(t, s)

    const knob = document.createElement('span')
    knob.className = 'voice-mini-switch-track'
    knob.setAttribute('aria-hidden', 'true')
    row.append(copy, knob)

    row.addEventListener('click', () => {
      onToggle(!getValue())
    })

    return {
      row,
      sync: () => row.setAttribute('aria-checked', String(getValue()))
    }
  }

  const continuedToggle = makeToggleSwitch(
    'voice-mini-continued-dialog',
    'Живой диалог',
    'Можно продолжить разговор без повторения имени',
    () => prefs.continuedConversation,
    (next) => {
      prefs = saveVoiceWakePreferences({ ...prefs, continuedConversation: next })
      syncControls()
      options.onPreferencesChange(prefs)
    }
  )

  const bargeInToggle = makeToggleSwitch(
    'voice-mini-barge-in',
    'Перебивание голосом',
    'Замолчать, когда вы начинаете говорить',
    () => prefs.bargeInEnabled,
    (next) => {
      prefs = saveVoiceWakePreferences({ ...prefs, bargeInEnabled: next })
      syncControls()
      options.onPreferencesChange(prefs)
    }
  )

  const soundCuesToggle = makeToggleSwitch(
    'voice-mini-sound-cues',
    'Звуковые сигналы',
    'Короткий звук при начале и завершении',
    () => prefs.soundCuesEnabled,
    (next) => {
      prefs = saveVoiceWakePreferences({ ...prefs, soundCuesEnabled: next })
      syncControls()
      options.onPreferencesChange(prefs)
    }
  )

  const speakerVerifyToggle = makeToggleSwitch(
    'voice-mini-speaker-verify',
    'Только мой голос',
    'Не реагировать на чужие голоса и звук из колонок',
    () => prefs.speakerVerifyEnabled,
    (next) => {
      prefs = saveVoiceWakePreferences({ ...prefs, speakerVerifyEnabled: next })
      if (next && window.api?.voice?.getSpeakerModelStatus && window.api?.voice?.downloadSpeakerModel) {
        void window.api.voice
          .getSpeakerModelStatus()
          .then((st) => {
            if (!st.installed && !st.downloading) {
              return window.api?.voice?.downloadSpeakerModel?.()
            }
            return st
          })
          .catch(() => {})
      }
      syncControls()
      options.onPreferencesChange(prefs)
    }
  )

  detectSection.append(
    calibRow,
    micGainLabel,
    micGainRow,
    detectLabel,
    segWrap,
    speakerVerifyToggle.row,
    continuedToggle.row,
    bargeInToggle.row,
    soundCuesToggle.row
  )

  const wordsSection = document.createElement('div')
  wordsSection.className = 'voice-mini-section'

  const wordsHeader = document.createElement('div')
  wordsHeader.className = 'voice-mini-row-between'
  const wordsLabel = document.createElement('span')
  wordsLabel.className = 'voice-mini-section-title'
  wordsLabel.textContent = 'Свои слова'

  const wordTabs = document.createElement('div')
  wordTabs.className = 'voice-mini-word-tabs'
  const wakeTabBtn = document.createElement('button')
  wakeTabBtn.type = 'button'
  wakeTabBtn.className = 'voice-mini-word-tab'
  wakeTabBtn.textContent = 'Вызов'
  const dictTabBtn = document.createElement('button')
  dictTabBtn.type = 'button'
  dictTabBtn.className = 'voice-mini-word-tab'
  dictTabBtn.textContent = 'Словарь'
  wordTabs.append(wakeTabBtn, dictTabBtn)
  wordsHeader.append(wordsLabel, wordTabs)

  const wordInputRow = document.createElement('div')
  wordInputRow.className = 'voice-mini-input-row'

  const wordInput = document.createElement('input')
  wordInput.type = 'text'
  wordInput.id = 'voice-mini-word-input'
  wordInput.className = 'voice-mini-input'
  wordInput.autocomplete = 'off'

  const wordAddBtn = document.createElement('button')
  wordAddBtn.type = 'button'
  wordAddBtn.id = 'voice-mini-word-add'
  wordAddBtn.className = 'voice-mini-btn is-primary'
  wordAddBtn.textContent = 'Добавить'

  wordInputRow.append(wordInput, wordAddBtn)

  const chipsWrap = document.createElement('div')
  chipsWrap.className = 'voice-mini-chips'
  chipsWrap.id = 'voice-mini-chips'

  const wordsUsageNote = document.createElement('p')
  wordsUsageNote.className = 'voice-mini-word-note'

  const animateBodyTransition = (mutate: () => void): void => {
    if (!isOpenState || !body.isConnected || reducedMotion.matches) {
      mutate()
      return
    }
    const startHeight = body.getBoundingClientRect().height
    bodyResizeAnim?.cancel()
    bodyResizeAnim = undefined
    mutate()
    const endHeight = body.getBoundingClientRect().height
    if (startHeight <= 0 || endHeight <= 0 || Math.abs(endHeight - startHeight) < 1) return

    const anim = body.animate(
      [
        { blockSize: `${startHeight}px`, overflowY: 'clip' },
        { blockSize: `${endHeight}px`, overflowY: 'clip' }
      ],
      { duration: 190, easing: 'cubic-bezier(0.36, 0.04, 0.25, 1)' }
    )
    bodyResizeAnim = anim
    const cleanup = (): void => {
      if (bodyResizeAnim === anim) bodyResizeAnim = undefined
    }
    anim.addEventListener('finish', cleanup, { once: true })
    anim.addEventListener('cancel', cleanup, { once: true })
  }

  const addWordFromInput = (): void => {
    const raw = wordInput.value.trim()
    if (!raw) return
    const items = raw.split(',').map((s) => s.trim()).filter(Boolean)
    if (items.length === 0) return

    if (activeWordTab === 'wake') {
      const nextWords = normalizeWordList([...prefs.wakeWords, ...items], prefs.wakeWords)
      const hasCustom = nextWords.some((w) => {
        const lower = w.trim().toLowerCase()
        return lower !== 'zipply' && lower !== 'зипли'
      })
      prefs = saveVoiceWakePreferences({
        ...prefs,
        wakeWords: nextWords,
        customWordsAssist: hasCustom ? true : prefs.customWordsAssist
      })
    } else {
      prefs = saveVoiceWakePreferences({
        ...prefs,
        dictionaryWords: normalizeWordList([...prefs.dictionaryWords, ...items])
      })
    }
    wordInput.value = ''
    animateBodyTransition(syncControls)
    options.onPreferencesChange(prefs)
  }

  wordAddBtn.addEventListener('click', addWordFromInput)
  wordInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault()
      addWordFromInput()
    }
  })

  wakeTabBtn.addEventListener('click', () => {
    if (activeWordTab === 'wake') return
    activeWordTab = 'wake'
    animateBodyTransition(syncControls)
  })
  dictTabBtn.addEventListener('click', () => {
    if (activeWordTab === 'dictionary') return
    activeWordTab = 'dictionary'
    animateBodyTransition(syncControls)
  })

  modelsTabBtn.addEventListener('click', () => {
    if (activeTab === 'models') return
    activeTab = 'models'
    animateBodyTransition(syncControls)
  })
  wordsTabBtn.addEventListener('click', () => {
    if (activeTab === 'words') return
    activeTab = 'words'
    animateBodyTransition(syncControls)
  })

  wordsSection.append(wordsHeader, wordInputRow, chipsWrap, wordsUsageNote)
  wordsPane.append(wakeAgentSection, detectSection, wordsSection)
  body.append(modelsPane, wordsPane)
  panel.append(header, tabBar, hintBanner, body)

  const syncCalibrationControls = (): void => {
    const running = calibrationAbort !== null
    const wakePhrase = getWakeAgentDisplayPhrase(prefs.wakeAgent)
    calibRow.hidden = !options.onCalibrateVoice && !options.onOpenCalibrationModal && !calibrationProfile
    if (running) {
      const prog = calibrationProgress
      calibDot.hidden = false
      calibDot.dataset.active = String(Boolean(prog?.speechActive))
      if (prog?.phase === 'listening') {
        calibSub.textContent = `Скажите «${wakePhrase}» (${prog.takeIndex + 1} из ${prog.totalTakes})…`
      } else if (prog?.phase === 'analyzing') {
        calibSub.textContent = 'Проверяю отклик и сохраняю…'
      } else {
        calibSub.textContent = 'Подключаю микрофон…'
      }
      calibBtn.textContent = 'Отмена'
      calibBtn.classList.remove('is-primary')
      calibResetBtn.hidden = true
      return
    }

    calibDot.hidden = true
    calibDot.dataset.active = 'false'
    if (calibrationProfile) {
      calibSub.textContent = 'Настроено под ваш голос'
      calibBtn.textContent = 'Пройти заново'
      calibBtn.classList.remove('is-primary')
      calibResetBtn.hidden = false
    } else {
      calibSub.textContent = 'Займёт ~30 секунд — проходится один раз'
      calibBtn.textContent = 'Пройти настройку'
      calibBtn.classList.add('is-primary')
      calibResetBtn.hidden = true
    }
  }

  calibBtn.addEventListener('click', () => {
    if (options.onOpenCalibrationModal) {
      close()
      options.onClose?.()
      options.onOpenCalibrationModal()
      return
    }
    if (calibrationAbort) {
      calibrationAbort.abort()
      return
    }
    if (!options.onCalibrateVoice) return
    const controller = new AbortController()
    calibrationAbort = controller
    calibrationProgress = {
      takeIndex: 0,
      totalTakes: 3,
      phase: 'preparing',
      level: 0,
      speechActive: false
    }
    syncCalibrationControls()
    void options
      .onCalibrateVoice(controller.signal, (event) => {
        if (calibrationAbort !== controller) return
        calibrationProgress = event
        syncCalibrationControls()
      })
      .then((profile) => {
        if (calibrationAbort !== controller) return
        calibrationProfile = profile
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return
        const msg = err instanceof Error ? err.message : 'Не удалось настроить голосовой профиль.'
        options.onError?.(msg)
      })
      .finally(() => {
        if (calibrationAbort !== controller) return
        calibrationAbort = null
        calibrationProgress = null
        animateBodyTransition(syncCalibrationControls)
      })
  })

  calibResetBtn.addEventListener('click', () => {
    clearVoiceCalibrationProfile()
    calibrationProfile = null
    options.onResetCalibration?.()
    animateBodyTransition(syncCalibrationControls)
  })

  const syncControls = (): void => {
    panel.dataset.activeTab = activeTab
    modelsTabBtn.setAttribute('aria-selected', String(activeTab === 'models'))
    wordsTabBtn.setAttribute('aria-selected', String(activeTab === 'words'))
    modelsPane.hidden = activeTab !== 'models'
    modelsPane.inert = activeTab !== 'models'
    wordsPane.hidden = activeTab !== 'words'
    wordsPane.inert = activeTab !== 'words'

    for (const [agent, btn] of wakeAgentButtons) {
      btn.setAttribute('aria-checked', String(prefs.wakeAgent === agent))
    }
    detectLabel.textContent = 'Чуткость микрофона'
    wakeAgentNote.textContent =
      prefs.wakeAgent === 'jarvis'
        ? 'Обращайтесь «Jarvis» или «Джарвис».'
        : 'Обращайтесь «Hey Zipply» или «Привет Зипли».'

    for (const [preset, btn] of segButtons) {
      btn.setAttribute('aria-checked', String(prefs.sensitivity === preset))
    }
    applyMiniGainUi(prefs.micGain ?? 1.0)
    for (const [language, btn] of languageButtons) {
      btn.setAttribute('aria-checked', String(prefs.language === language))
    }
    assistRow.setAttribute('aria-checked', String(prefs.customWordsAssist))
    speakerVerifyToggle.sync()
    continuedToggle.sync()
    bargeInToggle.sync()
    soundCuesToggle.sync()
    syncCalibrationControls()
    wakeTabBtn.setAttribute('aria-pressed', String(activeWordTab === 'wake'))
    dictTabBtn.setAttribute('aria-pressed', String(activeWordTab === 'dictionary'))
    wordInput.placeholder =
      activeWordTab === 'wake'
        ? 'Слово для вызова (напр. Джарвис)'
        : 'Слово в словарь для Whisper'

    const list = activeWordTab === 'wake' ? prefs.wakeWords : prefs.dictionaryWords
    const sampleWord = getWakeAgentDisplayPhrase(prefs.wakeAgent)
    wordsUsageNote.textContent =
      activeWordTab === 'wake'
        ? `Например: «${sampleWord}, какая сегодня погода?»`
        : 'Добавьте редкие слова или имена, чтобы их точнее распознавало.'
    chipsWrap.replaceChildren()
    if (list.length === 0) {
      const empty = document.createElement('span')
      empty.className = 'voice-mini-empty'
      empty.textContent =
        activeWordTab === 'dictionary'
          ? 'Добавьте термины или имена, чтобы модель лучше их узнавала'
          : 'Добавьте свои слова вызова'
      chipsWrap.append(empty)
      return
    }

    for (const word of list) {
      const chip = document.createElement('span')
      chip.className = 'voice-mini-chip'
      const textSpan = document.createElement('span')
      textSpan.textContent = word

      const removeBtn = document.createElement('button')
      removeBtn.type = 'button'
      removeBtn.className = 'voice-mini-chip-del'
      removeBtn.setAttribute('aria-label', `Удалить «${word}»`)
      removeBtn.append(createPackIcon('icon-close'))
      removeBtn.disabled = activeWordTab === 'wake' && prefs.wakeWords.length <= 1
      removeBtn.addEventListener('click', () => {
        if (activeWordTab === 'wake') {
          if (prefs.wakeWords.length <= 1) return
          const next = prefs.wakeWords.filter((w) => w !== word)
          prefs = saveVoiceWakePreferences({ ...prefs, wakeWords: next })
        } else {
          const next = prefs.dictionaryWords.filter((w) => w !== word)
          prefs = saveVoiceWakePreferences({ ...prefs, dictionaryWords: next })
        }
        animateBodyTransition(syncControls)
        options.onPreferencesChange(prefs)
      })

      chip.append(textSpan, removeBtn)
      chipsWrap.append(chip)
    }
  }

  syncControls()

  const close = (): void => {
    if (calibrationAbort) {
      calibrationAbort.abort()
      calibrationAbort = null
      calibrationProgress = null
    }
    if (!isOpenState) return
    isOpenState = false
    bodyResizeAnim?.cancel()
    bodyResizeAnim = undefined
    panel.setAttribute('aria-hidden', 'true')
    panel.inert = true
    hintBanner.hidden = true
    try {
      if (panel.matches(':popover-open')) panel.hidePopover()
    } catch {
      /* ignore if disconnected */
    }
  }

  return {
    element: panel,
    get isOpen() {
      return isOpenState
    },
    async open(selectedModelId?: string, hint?: string): Promise<LocalSttModelStatus[]> {
      if (selectedModelId?.trim()) {
        activeModelId = selectedModelId.trim()
      }
      if (hint) {
        activeTab = 'models'
        hintBanner.textContent = hint
        hintBanner.hidden = false
      } else {
        hintBanner.hidden = true
      }
      isOpenState = true
      panel.removeAttribute('aria-hidden')
      panel.inert = false
      syncControls()
      try {
        if (panel.isConnected && !panel.matches(':popover-open')) {
          panel.showPopover()
        }
      } catch {
        /* ignore if host is hidden */
      }
      return picker.refresh(activeModelId)
    },
    close,
    async refreshModels(selectedModelId?: string): Promise<LocalSttModelStatus[]> {
      if (selectedModelId?.trim()) {
        activeModelId = selectedModelId.trim()
      }
      return picker.refresh(activeModelId)
    },
    refreshCalibrationStatus(): void {
      prefs = loadVoiceWakePreferences()
      calibrationProfile = loadVoiceCalibrationProfile()
      syncControls()
    },
    setActiveModelLabel(modelId?: string): void {
      const safe = (modelId || '').trim()
      if (!safe) return
      activeModelId = safe
      picker.setSelectedModel(activeModelId)
    },
    getPreferences(): VoiceWakePreferences {
      return prefs
    },
    dispose(): void {
      close()
      picker.dispose()
      panel.remove()
    }
  }
}
