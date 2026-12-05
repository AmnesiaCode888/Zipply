import {
  DEFAULT_ROUTER_MODELS,
  ROUTER_CLASSIFIER_MODEL_PRESETS,
  ROUTER_EMBEDDING_MODEL_PRESETS,
  ROUTER_TEXT_MODEL_PRESETS,
  ROUTER_VOICE_MODEL_PRESETS
} from '../../shared/models'
import type { ApiMode, ProviderStatus, RouterKind, VoiceProviderKind } from '../../shared/provider'
import {
  normalizeTerminalCursorStyle,
  normalizeTerminalCwdMode,
  normalizeTerminalFontPreset,
  normalizeTerminalFontSize,
  normalizeTerminalLineHeight,
  normalizeTerminalScrollback,
  normalizeTerminalShell,
  terminalShells,
  type DetectedShellInfo
} from '../../shared/terminal'
import {
  cacheUserPromptPath,
  calculateAppStorageBytes,
  calculateStorageSize,
  loadRouterStatus,
  loadSettings,
  loadUserPromptState,
  OPENROUTER_DEFAULT_BASE_URL,
  removeTrustedFolder,
  resetAppSettings,
  saveRouterSettings,
  saveSettings,
  saveUserPromptState,
  type AccessMode,
  type AppSettings
} from './services/settingsService'
import { countUtf8Bytes, MAX_USER_PROMPT_BYTES, type UserPromptState } from '../../shared/userPrompt'
import { mountLocalSttPicker } from './voice/local-stt-picker'
import { formatByteSize, getActiveWorkspaceContext } from './services/workspaceContext'
import { activateWorkspaceVectorization, formatVectorStatusSummary } from './services/codeContextStore'
import type { CodeContextIndexStatus, CompressionLevel, EmbeddingMode } from '../../shared/codeContext'

type SettingsStatusState = 'neutral' | 'success' | 'error'

const PANEL_META: Record<string, { title: string; subtitle: string }> = {
  general: { title: 'Основные', subtitle: 'Оформление интерфейса и поведение диалогов' },
  router: { title: 'Роутер и модели', subtitle: 'Провайдер API и модели по ролям' },
  agent: { title: 'Агент и терминал', subtitle: 'Права действий, оболочка и личный промпт ИИ' },
  data: { title: 'Система и данные', subtitle: 'Локальное хранилище, сброс и обновления' }
}

const ACCESS_MODES = new Set<AccessMode>(['read-only', 'confirm', 'automatic', 'unrestricted'])

function selectSegment(group: HTMLElement | null, value: string): void {
  if (!group) return
  for (const button of group.querySelectorAll<HTMLButtonElement>('[role="radio"]')) {
    button.setAttribute('aria-checked', String(button.dataset.value === value))
  }
}

function populateDatalist(datalist: HTMLDataListElement | null, values: readonly string[]): void {
  if (!datalist) return
  datalist.replaceChildren(
    ...values.map(value => {
      const option = document.createElement('option')
      option.value = value
      return option
    })
  )
}

const dialog = document.querySelector<HTMLDialogElement>('#settings-dialog')
const trigger = document.querySelector<HTMLButtonElement>('#sidebar-profile')

if (dialog && trigger) {
  const closeButton = dialog.querySelector<HTMLButtonElement>('.settings-close')
  const heading = dialog.querySelector<HTMLElement>('.settings-panel-heading')
  const subtitle = dialog.querySelector<HTMLElement>('#settings-panel-subtitle')
  const content = dialog.querySelector<HTMLElement>('.settings-content')
  const status = dialog.querySelector<HTMLElement>('.settings-status')
  const tabs = [...dialog.querySelectorAll<HTMLButtonElement>('.settings-tab')]
  const panels = [...dialog.querySelectorAll<HTMLElement>('.settings-panel')]
  const storageSize = dialog.querySelector<HTMLOutputElement>('#settings-storage-size')
  const appStorageSizeEl = dialog.querySelector<HTMLOutputElement>('#settings-app-storage-size')
  const vectorStorageSizeEl = dialog.querySelector<HTMLOutputElement>('#settings-vector-storage-size')
  const vectorStorageDescEl = dialog.querySelector<HTMLElement>('#settings-vector-storage-desc')
  const vectorClearButton = dialog.querySelector<HTMLButtonElement>('#settings-vector-clear')

  const autoTitleSwitch = dialog.querySelector<HTMLButtonElement>('[data-setting="autoTitle"]')
  const developerModeSwitch = dialog.querySelector<HTMLButtonElement>('[data-setting="developerMode"]')
  const debugInfo = dialog.querySelector<HTMLElement>('#settings-debug-info')
  const debugOpenFolderBtn = dialog.querySelector<HTMLButtonElement>('#settings-debug-open-folder')
  const debugClearBtn = dialog.querySelector<HTMLButtonElement>('#settings-debug-clear')
  const debugDevToolsBtn = dialog.querySelector<HTMLButtonElement>('#settings-debug-devtools')
  const accessGroup = dialog.querySelector<HTMLElement>('[data-setting="accessMode"]')
  const trustedFoldersRow = dialog.querySelector<HTMLElement>('#settings-trusted-folders-row')
  const trustedFoldersList = dialog.querySelector<HTMLElement>('#settings-trusted-folders-list')
  const promptField = dialog.querySelector<HTMLTextAreaElement>('#settings-system-prompt')
  const promptCounter = dialog.querySelector<HTMLOutputElement>('#settings-user-prompt-counter')
  const promptPathEl = dialog.querySelector<HTMLElement>('#settings-user-prompt-path')
  const terminalShellSelect = dialog.querySelector<HTMLSelectElement>('#settings-terminal-shell')
  const terminalShellDesc = dialog.querySelector<HTMLElement>('#settings-terminal-shell-desc')
  const customShellRow = dialog.querySelector<HTMLElement>('#settings-terminal-custom-shell-row')
  const customShellInput = dialog.querySelector<HTMLInputElement>('#settings-terminal-custom-shell')
  const shellArgsInput = dialog.querySelector<HTMLInputElement>('#settings-terminal-shell-args')
  const loadProfileSwitch = dialog.querySelector<HTMLButtonElement>('[data-setting="terminalLoadProfile"]')
  const cwdModeGroup = dialog.querySelector<HTMLElement>('[data-setting="terminalCwdMode"]')
  const terminalFontSelect = dialog.querySelector<HTMLSelectElement>('#settings-terminal-font')
  const terminalFontSizeSelect = dialog.querySelector<HTMLSelectElement>('#settings-terminal-font-size')
  const terminalLineHeightSelect = dialog.querySelector<HTMLSelectElement>('#settings-terminal-line-height')
  const cursorStyleGroup = dialog.querySelector<HTMLElement>('[data-setting="terminalCursorStyle"]')
  const cursorBlinkSwitch = dialog.querySelector<HTMLButtonElement>('[data-setting="terminalCursorBlink"]')
  const scrollbackSelect = dialog.querySelector<HTMLSelectElement>('#settings-terminal-scrollback')
  const copyOnSelectSwitch = dialog.querySelector<HTMLButtonElement>('[data-setting="terminalCopyOnSelect"]')

  const routerGroup = dialog.querySelector<HTMLElement>('[data-setting="router"]')
  const apiModeGroup = dialog.querySelector<HTMLElement>('[data-setting="apiMode"]')
  const baseUrlInput = dialog.querySelector<HTMLInputElement>('#settings-router-base-url')
  const apiKeyInput = dialog.querySelector<HTMLInputElement>('#settings-router-api-key')
  const keyBadge = dialog.querySelector<HTMLElement>('#settings-router-key-badge')
  const tavilyKeyInput = dialog.querySelector<HTMLInputElement>('#settings-tavily-api-key')
  const tavilyKeyBadge = dialog.querySelector<HTMLElement>('#settings-tavily-key-badge')
  const modelInput = dialog.querySelector<HTMLInputElement>('#settings-model-main')
  const fastModelInput = dialog.querySelector<HTMLInputElement>('#settings-model-fast')
  const classifierModelInput = dialog.querySelector<HTMLInputElement>('#settings-model-classifier')
  const embeddingModelInput = dialog.querySelector<HTMLInputElement>('#settings-model-embedding')
  const voiceProviderGroup = dialog.querySelector<HTMLElement>('[data-setting="voiceProvider"]')
  const voiceModelInput = dialog.querySelector<HTMLInputElement>('#settings-model-voice')
  const localSttRow = dialog.querySelector<HTMLElement>('#settings-local-stt-row')
  const localSttContainer = dialog.querySelector<HTMLElement>('#settings-local-stt-picker')
  const fishAudioEnabledSwitch = dialog.querySelector<HTMLButtonElement>('#settings-fish-audio-enabled')
  const fishAudioKeyInput = dialog.querySelector<HTMLInputElement>('#settings-fish-audio-api-key')
  const fishAudioKeyBadge = dialog.querySelector<HTMLElement>('#settings-fish-audio-key-badge')
  const fishAudioVoiceIdInput = dialog.querySelector<HTMLInputElement>('#settings-fish-audio-voice-id')
  const routerSaveButton = dialog.querySelector<HTMLButtonElement>('#settings-router-save')
  const resetButton = dialog.querySelector<HTMLButtonElement>('#settings-reset')
  const updateButton = dialog.querySelector<HTMLButtonElement>('#settings-update-check')
  const codeContextEnabledSwitch = dialog.querySelector<HTMLButtonElement>('#settings-code-context-enabled')
  const codeContextCompressionGroup = dialog.querySelector<HTMLElement>('#settings-code-context-compression')
  const codeContextEmbeddingGroup = dialog.querySelector<HTMLElement>('#settings-code-context-embedding')
  const codeContextStatusEl = dialog.querySelector<HTMLElement>('#settings-code-context-status')
  const codeContextReindexBtn = dialog.querySelector<HTMLButtonElement>('#settings-code-context-reindex')
  const codeContextClearBtn = dialog.querySelector<HTMLButtonElement>('#settings-code-context-clear')

  populateDatalist(dialog.querySelector<HTMLDataListElement>('#router-text-models'), ROUTER_TEXT_MODEL_PRESETS)
  populateDatalist(
    dialog.querySelector<HTMLDataListElement>('#router-classifier-models'),
    ROUTER_CLASSIFIER_MODEL_PRESETS
  )
  populateDatalist(dialog.querySelector<HTMLDataListElement>('#router-embedding-models'), ROUTER_EMBEDDING_MODEL_PRESETS)
  populateDatalist(dialog.querySelector<HTMLDataListElement>('#router-voice-models'), ROUTER_VOICE_MODEL_PRESETS)

  let appSettings: AppSettings = loadSettings()
  let activeRouter: RouterKind = 'openrouter'
  let activeApiMode: ApiMode = 'chat_completions'
  let activeVoiceProvider: VoiceProviderKind = 'local'
  let activeFishAudioEnabled = true
  let rememberedCustomUrl = ''
  let routerLoadSeq = 0

  const notifySttModelsChanged = (): void => {
    window.dispatchEvent(new CustomEvent('zipply:stt-models-changed'))
  }

  const localSttPicker = localSttContainer
    ? mountLocalSttPicker({
        container: localSttContainer,
        initialSelectedId: voiceModelInput?.value.trim() || DEFAULT_ROUTER_MODELS.voiceModel,
        onSelectModel: (modelId, installed) => {
          if (installed && voiceModelInput) {
            voiceModelInput.value = modelId
            showStatus('Выбрана локальная модель (нажмите «Сохранить роутер» для закрепления)', 'neutral')
          }
        },
        onModelDownloaded: (modelId) => {
          if (voiceModelInput) voiceModelInput.value = modelId
          notifySttModelsChanged()
          showStatus('Локальная модель скачана и готова к работе', 'success')
        },
        onModelDeleted: (modelId, models) => {
          notifySttModelsChanged()
          const nextInstalled = models.find(m => m.installed)
          if (voiceModelInput && voiceModelInput.value.trim() === modelId) {
            voiceModelInput.value = nextInstalled?.id ?? DEFAULT_ROUTER_MODELS.voiceModel
          }
          showStatus('Модель удалена с диска', 'neutral')
        },
        onError: (msg) => {
          showStatus(msg, 'error')
        }
      })
    : undefined

  const syncLocalSttVisibility = (): void => {
    if (localSttRow) localSttRow.hidden = activeVoiceProvider !== 'local'
    if (activeVoiceProvider === 'local') {
      void localSttPicker?.refresh(voiceModelInput?.value.trim() || DEFAULT_ROUTER_MODELS.voiceModel)
    }
  }

  const showStatus = (message: string, state: SettingsStatusState = 'neutral'): void => {
    if (!status) return
    status.textContent = message
    status.dataset.state = state
  }

  let storageRefreshSeq = 0

  const refreshStorageSize = (): void => {
    const seq = ++storageRefreshSeq
    const appBytes = calculateAppStorageBytes()
    if (storageSize) storageSize.textContent = calculateStorageSize()
    if (appStorageSizeEl) appStorageSizeEl.textContent = formatByteSize(appBytes)

    const getStats = window.api?.codeContext?.getStorageStats
    if (!getStats) {
      if (vectorStorageSizeEl) vectorStorageSizeEl.textContent = '0 Б'
      if (vectorStorageDescEl) vectorStorageDescEl.textContent = 'Доступно только в приложении Zipply'
      if (vectorClearButton) vectorClearButton.disabled = true
      return
    }

    void getStats().then(stats => {
      if (seq !== storageRefreshSeq) return
      if (storageSize) storageSize.textContent = formatByteSize(appBytes + stats.totalBytes)
      if (vectorStorageSizeEl) vectorStorageSizeEl.textContent = formatByteSize(stats.totalBytes)
      if (vectorStorageDescEl) {
        if (stats.workspaceCount === 0) {
          vectorStorageDescEl.textContent = 'Нет сохранённых векторных индексов'
        } else {
          const preview = stats.workspaces
            .slice(0, 2)
            .map(item => `${item.projectName} (${formatByteSize(item.sizeBytes)})`)
            .join(', ')
          const more = stats.workspaceCount > 2 ? ` и ещё ${stats.workspaceCount - 2}` : ''
          vectorStorageDescEl.textContent = `Проектов: ${stats.workspaceCount} · ${preview}${more}`
        }
      }
      if (vectorClearButton) vectorClearButton.disabled = stats.workspaceCount === 0
    }).catch(() => {
      if (seq !== storageRefreshSeq) return
      if (vectorStorageDescEl) vectorStorageDescEl.textContent = 'Не удалось определить размер индексов'
    })
  }

  const formatDebugBytes = (bytes: number): string => {
    if (bytes < 1024) return `${bytes} Б`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`
    return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`
  }

  const refreshDebugStatus = async (): Promise<void> => {
    const dbg = window.api?.debug
    if (!dbg?.getStatus) {
      if (debugInfo) debugInfo.textContent = 'Доступно только в приложении Zipply'
      return
    }
    try {
      const st = await dbg.getStatus()
      if (developerModeSwitch) {
        developerModeSwitch.setAttribute('aria-checked', String(st.enabled))
        developerModeSwitch.disabled = st.forcedByFlag
      }
      if (debugInfo) {
        const stateLabel = st.forcedByFlag ? 'Включено флагом --debug' : (st.enabled ? 'Включено' : 'Выключено')
        const sizeLabel = st.fileCount > 0 ? ` · ${st.fileCount} файл(ов), ${formatDebugBytes(st.totalBytes)}` : ''
        debugInfo.textContent = `${stateLabel}${sizeLabel}`
      }
    } catch {
      if (debugInfo) debugInfo.textContent = 'Не удалось получить статус отладки'
    }
  }

  let detectedShells: DetectedShellInfo[] = []
  let userPromptLoadSeq = 0
  let pendingUserPromptSaves = 0
  let userPromptSaveChain: Promise<void> = Promise.resolve()
  let lastUserPromptPath = ''

  const applyUserPromptMeta = (bytes: number, maxBytes = MAX_USER_PROMPT_BYTES, filePath = lastUserPromptPath): void => {
    if (promptCounter) {
      promptCounter.textContent = `${bytes} / ${maxBytes} Б`
      promptCounter.dataset.overLimit = String(bytes > maxBytes)
    }
    if (promptPathEl) {
      if (filePath) {
        promptPathEl.textContent = `Файл: ${filePath}`
        promptPathEl.hidden = false
      } else {
        promptPathEl.textContent = ''
        promptPathEl.hidden = true
      }
    }
  }

  const syncUserPromptControls = async (): Promise<void> => {
    if (!window.api?.userPrompt) {
      if (promptField) promptField.value = appSettings.systemPrompt
      applyUserPromptMeta(countUtf8Bytes(appSettings.systemPrompt), MAX_USER_PROMPT_BYTES, '')
      return
    }
    const seq = ++userPromptLoadSeq
    try {
      const state = await loadUserPromptState()
      if (seq !== userPromptLoadSeq || pendingUserPromptSaves > 0) return
      lastUserPromptPath = state.filePath
      if (promptField) promptField.value = state.content
      applyUserPromptMeta(state.bytes, state.maxBytes, state.filePath)
    } catch {
      if (seq !== userPromptLoadSeq) return
      applyUserPromptMeta(countUtf8Bytes(promptField?.value || ''), MAX_USER_PROMPT_BYTES, lastUserPromptPath)
    }
  }

  const populateShellOptions = (): void => {
    if (!terminalShellSelect) return
    const isWin = /win/i.test(navigator.userAgent || navigator.platform || '')
    const fallbackList: DetectedShellInfo[] = isWin
      ? [
          { id: 'pwsh', label: terminalShells.pwsh, path: 'pwsh.exe', available: true },
          { id: 'powershell', label: terminalShells.powershell, path: 'powershell.exe', available: true },
          { id: 'cmd', label: terminalShells.cmd, path: 'cmd.exe', available: true },
          { id: 'git-bash', label: terminalShells['git-bash'], path: 'bash.exe', available: true }
        ]
      : [
          { id: 'zsh', label: terminalShells.zsh, path: 'zsh', available: true },
          { id: 'bash', label: terminalShells.bash, path: 'bash', available: true },
          { id: 'fish', label: terminalShells.fish, path: 'fish', available: true },
          { id: 'sh', label: terminalShells.sh, path: 'sh', available: true }
        ]
    const list = detectedShells.length > 0 ? detectedShells : fallbackList
    const defaultShell = list.find(s => s.isDefault)
    const options: HTMLOptionElement[] = []

    const autoOpt = document.createElement('option')
    autoOpt.value = 'auto'
    autoOpt.textContent = defaultShell ? `Авто (${defaultShell.label})` : terminalShells.auto
    options.push(autoOpt)

    for (const item of list) {
      const opt = document.createElement('option')
      opt.value = item.id
      opt.textContent = item.available ? item.label : `${item.label} (не найдена)`
      options.push(opt)
    }

    const customOpt = document.createElement('option')
    customOpt.value = 'custom'
    customOpt.textContent = terminalShells.custom
    options.push(customOpt)

    terminalShellSelect.replaceChildren(...options)
    terminalShellSelect.value = appSettings.terminalShell
  }

  const updateShellDescription = (): void => {
    const isCustom = appSettings.terminalShell === 'custom'
    if (customShellRow) customShellRow.hidden = !isCustom
    if (!terminalShellDesc) return
    if (isCustom) {
      terminalShellDesc.textContent = appSettings.terminalCustomShellPath
        ? `Путь: ${appSettings.terminalCustomShellPath}`
        : 'Укажите путь к исполняемому файлу оболочки'
      return
    }
    if (appSettings.terminalShell === 'auto') {
      const def = detectedShells.find(s => s.isDefault)
      terminalShellDesc.textContent = def
        ? `Выбрана автоматически: ${def.path}`
        : 'Определяется автоматически по системе'
      return
    }
    const match = detectedShells.find(s => s.id === appSettings.terminalShell)
    if (match) {
      terminalShellDesc.textContent = match.available
        ? `Путь: ${match.path}`
        : `Не найдена в системе (${match.path})`
    } else {
      terminalShellDesc.textContent = 'Предпочитаемый интерпретатор для команд'
    }
  }

  const refreshDetectedShells = async (): Promise<void> => {
    const fn = window.api?.terminal?.detectShells
    if (!fn) {
      populateShellOptions()
      updateShellDescription()
      return
    }
    try {
      const list = await fn()
      if (Array.isArray(list)) detectedShells = list
    } catch {
      // Ignore detection failure
    }
    populateShellOptions()
    updateShellDescription()
  }

  const renderTrustedFolders = (): void => {
    if (!trustedFoldersRow || !trustedFoldersList) return
    const folders = appSettings.trustedFolders || []
    trustedFoldersRow.hidden = folders.length === 0
    if (folders.length === 0) {
      trustedFoldersList.replaceChildren()
      return
    }
    trustedFoldersList.replaceChildren(...folders.map(folder => {
      const chip = document.createElement('div')
      chip.className = 'settings-trusted-item'
      const pathEl = document.createElement('span')
      pathEl.className = 'settings-trusted-path'
      pathEl.textContent = folder
      pathEl.title = folder
      const removeBtn = document.createElement('button')
      removeBtn.type = 'button'
      removeBtn.className = 'settings-trusted-remove'
      removeBtn.textContent = 'Удалить'
      removeBtn.addEventListener('click', () => {
        const next = removeTrustedFolder(folder)
        appSettings = { ...appSettings, trustedFolders: next }
        renderTrustedFolders()
        showStatus('Папка удалена из доверенных', 'neutral')
      })
      chip.append(pathEl, removeBtn)
      return chip
    }))
  }

  const syncAppControls = (): void => {
    if (autoTitleSwitch) autoTitleSwitch.setAttribute('aria-checked', String(appSettings.autoTitle))
    if (developerModeSwitch) developerModeSwitch.setAttribute('aria-checked', String(appSettings.developerMode))
    selectSegment(accessGroup, appSettings.accessMode)
    renderTrustedFolders()
    populateShellOptions()
    updateShellDescription()
    if (customShellInput) customShellInput.value = appSettings.terminalCustomShellPath
    if (shellArgsInput) shellArgsInput.value = appSettings.terminalShellArgs
    if (loadProfileSwitch) loadProfileSwitch.setAttribute('aria-checked', String(appSettings.terminalLoadProfile))
    selectSegment(cwdModeGroup, appSettings.terminalCwdMode)
    if (terminalFontSelect) terminalFontSelect.value = appSettings.terminalFontPreset
    if (terminalFontSizeSelect) terminalFontSizeSelect.value = String(appSettings.terminalFontSize)
    if (terminalLineHeightSelect) terminalLineHeightSelect.value = String(appSettings.terminalLineHeight)
    selectSegment(cursorStyleGroup, appSettings.terminalCursorStyle)
    if (cursorBlinkSwitch) cursorBlinkSwitch.setAttribute('aria-checked', String(appSettings.terminalCursorBlink))
    if (scrollbackSelect) scrollbackSelect.value = String(appSettings.terminalScrollback)
    if (copyOnSelectSwitch) copyOnSelectSwitch.setAttribute('aria-checked', String(appSettings.terminalCopyOnSelect))
    if (!window.api?.userPrompt && promptField) {
      promptField.value = appSettings.systemPrompt
    }
    void syncUserPromptControls()
    refreshStorageSize()
    void refreshDebugStatus()
    void refreshDetectedShells()
  }

  const applyRouterKind = (router: RouterKind): void => {
    if (activeRouter === 'custom' && baseUrlInput) {
      const current = baseUrlInput.value.trim()
      if (current && current !== OPENROUTER_DEFAULT_BASE_URL) rememberedCustomUrl = current
    }
    activeRouter = router
    selectSegment(routerGroup, router)
    if (!baseUrlInput) return
    if (router === 'openrouter') {
      baseUrlInput.value = OPENROUTER_DEFAULT_BASE_URL
      baseUrlInput.readOnly = true
    } else {
      baseUrlInput.readOnly = false
      const current = baseUrlInput.value.trim()
      if (!current || current === OPENROUTER_DEFAULT_BASE_URL) {
        baseUrlInput.value = rememberedCustomUrl
      }
    }
  }

  const syncRouterForm = (provider: ProviderStatus): void => {
    if (provider.router === 'custom' && provider.baseUrl) {
      rememberedCustomUrl = provider.baseUrl
    }
    activeApiMode = provider.apiMode === 'responses' ? 'responses' : 'chat_completions'
    applyRouterKind(provider.router === 'custom' ? 'custom' : 'openrouter')
    if (baseUrlInput) {
      baseUrlInput.value =
        provider.router === 'openrouter'
          ? OPENROUTER_DEFAULT_BASE_URL
          : provider.baseUrl || rememberedCustomUrl
    }
    selectSegment(apiModeGroup, activeApiMode)
    activeVoiceProvider = provider.voiceProvider === 'router' ? 'router' : 'local'
    selectSegment(voiceProviderGroup, activeVoiceProvider)
    if (modelInput) modelInput.value = provider.model || DEFAULT_ROUTER_MODELS.model
    if (fastModelInput) fastModelInput.value = provider.fastModel || DEFAULT_ROUTER_MODELS.fastModel
    if (classifierModelInput) classifierModelInput.value = provider.classifierModel || DEFAULT_ROUTER_MODELS.classifierModel
    if (embeddingModelInput) embeddingModelInput.value = provider.embeddingModel || DEFAULT_ROUTER_MODELS.embeddingModel
    if (voiceModelInput) voiceModelInput.value = provider.voiceModel || DEFAULT_ROUTER_MODELS.voiceModel
    syncLocalSttVisibility()
    if (keyBadge) keyBadge.textContent = provider.hasKey ? 'Ключ сохранён' : 'Ключ не задан'
    if (apiKeyInput) apiKeyInput.value = ''
    if (tavilyKeyBadge) tavilyKeyBadge.textContent = provider.hasTavilyKey ? 'Ключ сохранён' : 'Ключ не задан'
    if (tavilyKeyInput) tavilyKeyInput.value = ''
    activeFishAudioEnabled = provider.fishAudioEnabled !== false
    if (fishAudioEnabledSwitch) fishAudioEnabledSwitch.setAttribute('aria-checked', String(activeFishAudioEnabled))
    if (fishAudioKeyBadge) fishAudioKeyBadge.textContent = provider.hasFishAudioKey ? 'Ключ сохранён' : 'Ключ не задан'
    if (fishAudioKeyInput) fishAudioKeyInput.value = ''
    if (fishAudioVoiceIdInput) fishAudioVoiceIdInput.value = provider.fishAudioVoiceId || ''
  }

  const refreshRouterForm = async (): Promise<void> => {
    const seq = ++routerLoadSeq
    try {
      const provider = await loadRouterStatus()
      if (seq !== routerLoadSeq) return
      syncRouterForm(provider)
    } catch (error) {
      if (seq !== routerLoadSeq) return
      showStatus(error instanceof Error ? error.message : 'Не удалось загрузить настройки роутера', 'error')
    }
  }

  const selectTab = (panelId: string, moveFocus = false): void => {
    const meta = PANEL_META[panelId]
    if (!meta) return
    for (const tab of tabs) {
      const selected = tab.dataset.panel === panelId
      tab.setAttribute('aria-selected', String(selected))
      tab.tabIndex = selected ? 0 : -1
      if (selected && moveFocus) tab.focus()
    }
    for (const panel of panels) {
      panel.hidden = panel.id !== `settings-panel-${panelId}`
    }
    if (heading) heading.textContent = meta.title
    if (subtitle) subtitle.textContent = meta.subtitle
    if (content) content.scrollTop = 0
  }

  const openDialog = (initialPanel = 'general'): void => {
    if (!dialog.open) {
      appSettings = loadSettings()
      syncAppControls()
      void syncCodeContextControls()
      showStatus('')
      void refreshRouterForm()
      if (typeof dialog.showModal === 'function') dialog.showModal()
      else dialog.setAttribute('open', '')
    } else {
      refreshStorageSize()
    }
    selectTab(initialPanel)
  }

  const closeDialog = (): void => {
    if (typeof dialog.close === 'function') dialog.close()
    else dialog.removeAttribute('open')
  }

  const bindSegmentGroup = (group: HTMLElement | null, onSelect: (value: string) => void): void => {
    if (!group) return
    group.addEventListener('click', event => {
      const target = (event.target as Element | null)?.closest<HTMLButtonElement>('[role="radio"]')
      const value = target?.dataset.value
      if (!target || !value || !group.contains(target)) return
      onSelect(value)
    })
  }

  let closeOnBackdrop = false

  trigger.addEventListener('click', () => openDialog('general'))
  window.addEventListener('zipply:open-settings', event => {
    const detail = (event as CustomEvent<{ panel?: string }>).detail
    openDialog(detail?.panel || 'general')
  })
  window.addEventListener('zipply:stt-models-changed', () => {
    if (dialog.open && activeVoiceProvider === 'local') {
      void localSttPicker?.refresh(voiceModelInput?.value.trim() || DEFAULT_ROUTER_MODELS.voiceModel)
    }
  })
  closeButton?.addEventListener('click', closeDialog)
  dialog.addEventListener('pointerdown', event => {
    closeOnBackdrop = event.target === dialog && event.button === 0
  })
  dialog.addEventListener('pointercancel', () => {
    closeOnBackdrop = false
  })
  dialog.addEventListener('click', event => {
    // Do not close when text selection drag starts inside an input and finishes outside the dialog.
    const shouldClose = closeOnBackdrop && event.target === dialog && event.detail > 0
    closeOnBackdrop = false
    if (shouldClose) closeDialog()
  })

  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      if (tab.dataset.panel) selectTab(tab.dataset.panel)
    })
    tab.addEventListener('keydown', event => {
      const index = tabs.indexOf(tab)
      if (index < 0) return
      let nextIndex = -1
      if (event.key === 'ArrowDown' || event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length
      else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length
      else if (event.key === 'Home') nextIndex = 0
      else if (event.key === 'End') nextIndex = tabs.length - 1
      if (nextIndex < 0) return
      event.preventDefault()
      const panelId = tabs[nextIndex]?.dataset.panel
      if (panelId) selectTab(panelId, true)
    })
  }

  autoTitleSwitch?.addEventListener('click', () => {
    appSettings = { ...appSettings, autoTitle: !appSettings.autoTitle }
    saveSettings(appSettings)
    syncAppControls()
    showStatus(appSettings.autoTitle ? 'Автоназвания чатов включены' : 'Автоназвания чатов отключены', 'neutral')
  })

  developerModeSwitch?.addEventListener('click', () => {
    appSettings = { ...appSettings, developerMode: !appSettings.developerMode }
    saveSettings(appSettings)
    syncAppControls()
    showStatus(appSettings.developerMode ? 'Режим разработчика включён' : 'Режим разработчика отключён', 'neutral')
  })

  debugOpenFolderBtn?.addEventListener('click', async () => {
    const ok = await window.api?.debug?.openFolder?.()
    if (!ok) showStatus('Не удалось открыть папку логов', 'error')
  })

  debugClearBtn?.addEventListener('click', async () => {
    const res = await window.api?.debug?.clearLogs?.()
    if (res?.ok) {
      await refreshDebugStatus()
      showStatus('Логи отладки очищены', 'success')
    } else {
      showStatus(res?.error || 'Не удалось очистить логи', 'error')
    }
  })

  debugDevToolsBtn?.addEventListener('click', () => {
    void window.api?.debug?.openDevTools?.()
  })

  bindSegmentGroup(accessGroup, value => {
    if (!ACCESS_MODES.has(value as AccessMode)) return
    appSettings = { ...appSettings, accessMode: value as AccessMode }
    saveSettings(appSettings)
    syncAppControls()
    showStatus('Режим доступа сохранён', 'neutral')
  })

  terminalShellSelect?.addEventListener('change', () => {
    appSettings = { ...appSettings, terminalShell: normalizeTerminalShell(terminalShellSelect.value) }
    saveSettings(appSettings)
    updateShellDescription()
    showStatus('Оболочка терминала сохранена', 'neutral')
  })

  customShellInput?.addEventListener('input', () => {
    appSettings = { ...appSettings, terminalCustomShellPath: customShellInput.value.trim() }
    saveSettings(appSettings)
    updateShellDescription()
  })

  customShellInput?.addEventListener('change', () => {
    showStatus('Путь к оболочке сохранён', 'neutral')
  })

  shellArgsInput?.addEventListener('input', () => {
    appSettings = { ...appSettings, terminalShellArgs: shellArgsInput.value }
    saveSettings(appSettings)
  })

  shellArgsInput?.addEventListener('change', () => {
    showStatus('Аргументы запуска сохранены', 'neutral')
  })

  loadProfileSwitch?.addEventListener('click', () => {
    const next = !appSettings.terminalLoadProfile
    appSettings = { ...appSettings, terminalLoadProfile: next }
    saveSettings(appSettings)
    syncAppControls()
    showStatus(next ? 'Профиль оболочки включён' : 'Профиль оболочки отключён', 'neutral')
  })

  bindSegmentGroup(cwdModeGroup, value => {
    appSettings = { ...appSettings, terminalCwdMode: normalizeTerminalCwdMode(value) }
    saveSettings(appSettings)
    syncAppControls()
    showStatus('Начальная папка сохранена', 'neutral')
  })

  terminalFontSelect?.addEventListener('change', () => {
    appSettings = { ...appSettings, terminalFontPreset: normalizeTerminalFontPreset(terminalFontSelect.value) }
    saveSettings(appSettings)
    showStatus('Шрифт терминала обновлён', 'neutral')
  })

  terminalFontSizeSelect?.addEventListener('change', () => {
    appSettings = { ...appSettings, terminalFontSize: normalizeTerminalFontSize(terminalFontSizeSelect.value) }
    saveSettings(appSettings)
    showStatus('Размер шрифта обновлён', 'neutral')
  })

  terminalLineHeightSelect?.addEventListener('change', () => {
    appSettings = { ...appSettings, terminalLineHeight: normalizeTerminalLineHeight(terminalLineHeightSelect.value) }
    saveSettings(appSettings)
    showStatus('Межстрочный интервал обновлён', 'neutral')
  })

  bindSegmentGroup(cursorStyleGroup, value => {
    appSettings = { ...appSettings, terminalCursorStyle: normalizeTerminalCursorStyle(value) }
    saveSettings(appSettings)
    syncAppControls()
    showStatus('Стиль курсора обновлён', 'neutral')
  })

  cursorBlinkSwitch?.addEventListener('click', () => {
    const next = !appSettings.terminalCursorBlink
    appSettings = { ...appSettings, terminalCursorBlink: next }
    saveSettings(appSettings)
    syncAppControls()
    showStatus(next ? 'Мигание курсора включено' : 'Мигание курсора отключено', 'neutral')
  })

  scrollbackSelect?.addEventListener('change', () => {
    appSettings = { ...appSettings, terminalScrollback: normalizeTerminalScrollback(scrollbackSelect.value) }
    saveSettings(appSettings)
    showStatus('Буфер прокрутки обновлён', 'neutral')
  })

  copyOnSelectSwitch?.addEventListener('click', () => {
    const next = !appSettings.terminalCopyOnSelect
    appSettings = { ...appSettings, terminalCopyOnSelect: next }
    saveSettings(appSettings)
    syncAppControls()
    showStatus(next ? 'Копирование при выделении включено' : 'Копирование при выделении отключено', 'neutral')
  })

  promptField?.addEventListener('input', () => {
    const value = promptField.value
    const bytes = countUtf8Bytes(value)
    applyUserPromptMeta(bytes, MAX_USER_PROMPT_BYTES, lastUserPromptPath)
    if (!window.api?.userPrompt) {
      appSettings = { ...appSettings, systemPrompt: value }
      saveSettings(appSettings)
      refreshStorageSize()
      if (bytes > MAX_USER_PROMPT_BYTES) {
        showStatus(`Личный промпт превышает лимит (${bytes} из ${MAX_USER_PROMPT_BYTES} байт)`, 'error')
      }
      return
    }
    if (bytes > MAX_USER_PROMPT_BYTES) {
      showStatus(`Личный промпт превышает лимит (${bytes} из ${MAX_USER_PROMPT_BYTES} байт)`, 'error')
      return
    }
    pendingUserPromptSaves++
    userPromptSaveChain = userPromptSaveChain.then(async () => {
      try {
        const saved = await saveUserPromptState(value)
        lastUserPromptPath = saved.filePath
        if (pendingUserPromptSaves === 1 && promptField && promptField.value === value) {
          applyUserPromptMeta(saved.bytes, saved.maxBytes, saved.filePath)
        }
      } catch (error) {
        showStatus(error instanceof Error ? error.message : 'Не удалось сохранить личный промпт', 'error')
      } finally {
        pendingUserPromptSaves--
        refreshStorageSize()
      }
    })
  })

  promptField?.addEventListener('change', () => {
    const bytes = countUtf8Bytes(promptField.value)
    if (bytes <= MAX_USER_PROMPT_BYTES) {
      showStatus('Личный промпт сохранён', 'neutral')
    }
  })

  bindSegmentGroup(routerGroup, value => {
    applyRouterKind(value === 'custom' ? 'custom' : 'openrouter')
    showStatus('')
  })

  bindSegmentGroup(apiModeGroup, value => {
    activeApiMode = value === 'responses' ? 'responses' : 'chat_completions'
    selectSegment(apiModeGroup, activeApiMode)
    showStatus('')
  })

  bindSegmentGroup(voiceProviderGroup, value => {
    activeVoiceProvider = value === 'router' ? 'router' : 'local'
    selectSegment(voiceProviderGroup, activeVoiceProvider)
    syncLocalSttVisibility()
    showStatus('')
  })

  fishAudioEnabledSwitch?.addEventListener('click', () => {
    activeFishAudioEnabled = !activeFishAudioEnabled
    fishAudioEnabledSwitch.setAttribute('aria-checked', String(activeFishAudioEnabled))
    showStatus('')
  })

  routerSaveButton?.addEventListener('click', async () => {
    routerSaveButton.disabled = true
    showStatus('Сохранение настроек роутера...', 'neutral')
    try {
      const saved = await saveRouterSettings({
        router: activeRouter,
        baseUrl: baseUrlInput?.value.trim() || OPENROUTER_DEFAULT_BASE_URL,
        apiMode: activeApiMode,
        apiKey: apiKeyInput?.value ?? '',
        tavilyApiKey: tavilyKeyInput?.value ?? '',
        fishAudioApiKey: fishAudioKeyInput?.value ?? '',
        fishAudioVoiceId: fishAudioVoiceIdInput?.value.trim() ?? '',
        fishAudioEnabled: activeFishAudioEnabled,
        model: modelInput?.value.trim() ?? '',
        fastModel: fastModelInput?.value.trim() || DEFAULT_ROUTER_MODELS.fastModel,
        classifierModel: classifierModelInput?.value.trim() || DEFAULT_ROUTER_MODELS.classifierModel,
        embeddingModel: embeddingModelInput?.value.trim() || DEFAULT_ROUTER_MODELS.embeddingModel,
        voiceProvider: activeVoiceProvider,
        voiceModel: voiceModelInput?.value.trim() || DEFAULT_ROUTER_MODELS.voiceModel
      })
      syncRouterForm(saved)
      refreshStorageSize()
      const activeFolder = getActiveWorkspaceContext().folderPath
      if (activeFolder) {
        void activateWorkspaceVectorization(activeFolder).then(() => syncCodeContextControls())
      }
      showStatus('Настройки роутера и моделей сохранены', 'success')
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'Не удалось сохранить настройки роутера', 'error')
    } finally {
      routerSaveButton.disabled = false
    }
  })

  resetButton?.addEventListener('click', () => {
    appSettings = resetAppSettings()
    if (promptField) promptField.value = ''
    applyUserPromptMeta(0, MAX_USER_PROMPT_BYTES, lastUserPromptPath)
    if (window.api?.userPrompt) {
      pendingUserPromptSaves++
      userPromptSaveChain = userPromptSaveChain.then(async () => {
        try {
          const saved = await saveUserPromptState('')
          lastUserPromptPath = saved.filePath
          applyUserPromptMeta(saved.bytes, saved.maxBytes, saved.filePath)
        } finally {
          pendingUserPromptSaves--
        }
      })
    }
    const defaultSwatch = dialog.querySelector<HTMLButtonElement>('.appearance-swatch[data-accent="#0088ff"]')
    if (defaultSwatch && defaultSwatch.ariaPressed !== 'true') defaultSwatch.click()
    const autoScale = dialog.querySelector<HTMLButtonElement>('.appearance-auto')
    if (autoScale && !autoScale.disabled && autoScale.ariaPressed !== 'true') autoScale.click()
    syncAppControls()
    showStatus('Параметры интерфейса и агента сброшены по умолчанию', 'neutral')
  })

  updateButton?.addEventListener('click', async () => {
    const updater = window.api?.updates
    if (!updater?.check) {
      showStatus('Проверка обновлений доступна только в приложении Zipply', 'neutral')
      return
    }
    updateButton.disabled = true
    showStatus('Проверка обновлений...', 'neutral')
    try {
      const state = await updater.check()
      if (state.status === 'available') {
        showStatus(`Доступна версия ${state.latestVersion || 'новая'}`, 'success')
      } else if (state.status === 'error') {
        showStatus(state.error || 'Не удалось проверить обновления', 'error')
      } else {
        showStatus(`Установлена актуальная версия ${state.currentVersion || '0.1.0'}`, 'success')
      }
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'Не удалось проверить обновления', 'error')
    } finally {
      updateButton.disabled = false
    }
  })

  const renderCodeContextStatus = (status: CodeContextIndexStatus | null, savedTokens = 0, savingsPercent = 0): void => {
    if (!codeContextStatusEl) return
    if (!status) {
      codeContextStatusEl.textContent = 'Откройте папку проекта для индексации'
      return
    }
    const summary = formatVectorStatusSummary(status)
    const savingsText = savedTokens > 0 ? ` · экономия ${savedTokens} tok (${savingsPercent}%)` : ''
    const errText = status.vectorState === 'error' && status.lastError ? ` (${status.lastError})` : ''
    codeContextStatusEl.textContent = `${summary} · ${status.fileCount} файлов, ${status.edgeCount} связей${savingsText}${errText}`
  }

  const syncCodeContextControls = async (): Promise<void> => {
    const api = window.api?.codeContext
    if (!api) {
      if (codeContextStatusEl) codeContextStatusEl.textContent = 'Доступно только в приложении Zipply'
      if (codeContextReindexBtn) codeContextReindexBtn.disabled = true
      return
    }
    try {
      const cfg = await api.getSettings()
      codeContextEnabledSwitch?.setAttribute('aria-checked', String(cfg.enabled))
      selectSegment(codeContextCompressionGroup, cfg.compression)
      selectSegment(codeContextEmbeddingGroup, cfg.embeddingMode)

      const folder = getActiveWorkspaceContext().folderPath
      if (!folder) {
        renderCodeContextStatus(null)
        if (codeContextReindexBtn) codeContextReindexBtn.disabled = true
        return
      }
      if (codeContextReindexBtn) codeContextReindexBtn.disabled = false
      const [status, savings] = await Promise.all([
        api.getStatus(folder),
        api.getSavings(folder)
      ])
      renderCodeContextStatus(status, savings.savedTokens, savings.savingsPercent)
    } catch {
      renderCodeContextStatus(null)
    }
  }

  codeContextEnabledSwitch?.addEventListener('click', async () => {
    const api = window.api?.codeContext
    if (!api) return
    const next = codeContextEnabledSwitch.getAttribute('aria-checked') !== 'true'
    codeContextEnabledSwitch.setAttribute('aria-checked', String(next))
    await api.updateSettings({ enabled: next })
    showStatus(next ? 'Движок контекста кода включён' : 'Движок контекста кода выключен', 'success')
  })

  codeContextCompressionGroup?.addEventListener('click', async (event) => {
    const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-value]')
    const api = window.api?.codeContext
    if (!btn || !api) return
    const level = btn.dataset.value as CompressionLevel
    selectSegment(codeContextCompressionGroup, level)
    await api.updateSettings({ compression: level })
    showStatus(`Сжатие контекста: ${level}`, 'success')
  })

  codeContextEmbeddingGroup?.addEventListener('click', async (event) => {
    const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-value]')
    const api = window.api?.codeContext
    if (!btn || !api) return
    const mode = btn.dataset.value as EmbeddingMode
    selectSegment(codeContextEmbeddingGroup, mode)
    await api.updateSettings({ embeddingMode: mode })
    showStatus(`Режим эмбеддингов: ${mode}`, 'success')
  })

  codeContextReindexBtn?.addEventListener('click', async () => {
    const api = window.api?.codeContext
    const folder = getActiveWorkspaceContext().folderPath
    if (!api || !folder) return
    codeContextReindexBtn.disabled = true
    if (codeContextStatusEl) codeContextStatusEl.textContent = 'Индексация…'
    try {
      const status = await api.reindex(folder, true)
      const savings = await api.getSavings(folder)
      renderCodeContextStatus(status, savings.savedTokens, savings.savingsPercent)
      showStatus(`Индекс обновлён: ${status.chunkCount} чанков`, 'success')
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'Ошибка переиндексации', 'error')
    } finally {
      codeContextReindexBtn.disabled = false
    }
  })

  codeContextClearBtn?.addEventListener('click', async () => {
    const api = window.api?.codeContext
    const folder = getActiveWorkspaceContext().folderPath
    if (!api) return
    codeContextClearBtn.disabled = true
    try {
      await api.clearCache(folder)
      await syncCodeContextControls()
      refreshStorageSize()
      showStatus('Кэш индекса контекста очищен', 'success')
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'Не удалось очистить кэш', 'error')
    } finally {
      codeContextClearBtn.disabled = false
    }
  })

  vectorClearButton?.addEventListener('click', async () => {
    const api = window.api?.codeContext
    if (!api) return
    vectorClearButton.disabled = true
    try {
      await api.clearCache()
      await syncCodeContextControls()
      refreshStorageSize()
      showStatus('Все векторные индексы проектов очищены', 'success')
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'Не удалось очистить индексы', 'error')
    } finally {
      refreshStorageSize()
    }
  })

  window.api?.userPrompt?.onChanged((state: UserPromptState) => {
    cacheUserPromptPath(state.filePath)
    lastUserPromptPath = state.filePath
    if (pendingUserPromptSaves > 0) return
    if (promptField) promptField.value = state.content
    applyUserPromptMeta(state.bytes, state.maxBytes, state.filePath)
    if (dialog.open) refreshStorageSize()
  })

  window.api?.codeContext?.onStatusChanged((status) => {
    const folder = getActiveWorkspaceContext().folderPath
    if (folder && status.workspacePath.toLowerCase() === folder.toLowerCase()) {
      renderCodeContextStatus(status)
    }
    if (dialog.open) {
      refreshStorageSize()
    }
  })

  syncAppControls()
  void syncCodeContextControls()
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('error', (event) => {
    window.api?.debug?.log('window_error', {
      message: event.message,
      filename: event.filename,
      lineno: event.lineno,
      colno: event.colno
    }, 'error')
  })
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason instanceof Error
      ? { name: event.reason.name, message: event.reason.message, stack: event.reason.stack }
      : String(event.reason)
    window.api?.debug?.log('unhandled_rejection', { reason }, 'error')
  })
}
