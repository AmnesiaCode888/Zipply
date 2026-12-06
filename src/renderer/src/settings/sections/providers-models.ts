import {
  DEFAULT_ROUTER_MODELS,
  ROUTER_CLASSIFIER_MODEL_PRESETS,
  ROUTER_EMBEDDING_MODEL_PRESETS,
  ROUTER_TEXT_MODEL_PRESETS,
  ROUTER_VOICE_MODEL_PRESETS
} from '../../../../shared/models'
import type { ApiMode, ProviderStatus, RouterKind, VoiceProviderKind } from '../../../../shared/provider'
import { activateWorkspaceVectorization } from '../../services/codeContextStore'
import {
  loadRouterStatus,
  OPENROUTER_DEFAULT_BASE_URL,
  saveRouterSettings
} from '../../services/settingsService'
import { getActiveWorkspaceContext } from '../../services/workspaceContext'
import { mountLocalSttPicker } from '../../voice/local-stt-picker'
import {
  bindModelCombobox,
  bindSegmentGroup,
  selectSegment,
  type SettingsStatusState
} from '../settings-controls'

export interface ProvidersModelsContext {
  root: HTMLElement
  isOpen: () => boolean
  showStatus: (message: string, state?: SettingsStatusState) => void
  onStorageChanged: () => void
  onCodeContextChanged: () => void
}

export interface ProvidersModelsHandle {
  refresh(): Promise<void>
  refreshSttIfVisible(): void
}

export function mountProvidersModelsSection(ctx: ProvidersModelsContext): ProvidersModelsHandle {
  const { root, isOpen, showStatus, onStorageChanged, onCodeContextChanged } = ctx

  const routerGroup = root.querySelector<HTMLElement>('[data-setting="router"]')
  const apiModeGroup = root.querySelector<HTMLElement>('[data-setting="apiMode"]')
  const baseUrlRow = root.querySelector<HTMLElement>('#settings-router-base-url-row')
  const baseUrlInput = root.querySelector<HTMLInputElement>('#settings-router-base-url')
  const apiKeyInput = root.querySelector<HTMLInputElement>('#settings-router-api-key')
  const keyBadge = root.querySelector<HTMLElement>('#settings-router-key-badge')
  const tavilyKeyInput = root.querySelector<HTMLInputElement>('#settings-tavily-api-key')
  const tavilyKeyBadge = root.querySelector<HTMLElement>('#settings-tavily-key-badge')
  const fishAudioEnabledSwitch = root.querySelector<HTMLButtonElement>('#settings-fish-audio-enabled')
  const fishAudioKeyInput = root.querySelector<HTMLInputElement>('#settings-fish-audio-api-key')
  const fishAudioKeyBadge = root.querySelector<HTMLElement>('#settings-fish-audio-key-badge')
  const fishAudioVoiceIdInput = root.querySelector<HTMLInputElement>('#settings-fish-audio-voice-id')

  const modelInput = root.querySelector<HTMLInputElement>('#settings-model-main')
  const fastModelInput = root.querySelector<HTMLInputElement>('#settings-model-fast')
  const classifierModelInput = root.querySelector<HTMLInputElement>('#settings-model-classifier')
  const embeddingModelInput = root.querySelector<HTMLInputElement>('#settings-model-embedding')
  const voiceProviderGroup = root.querySelector<HTMLElement>('[data-setting="voiceProvider"]')
  const voiceModelInput = root.querySelector<HTMLInputElement>('#settings-model-voice')
  const localSttRow = root.querySelector<HTMLElement>('#settings-local-stt-row')
  const localSttContainer = root.querySelector<HTMLElement>('#settings-local-stt-picker')

  const routerSaveButton = root.querySelector<HTMLButtonElement>('#settings-router-save')

  bindModelCombobox(modelInput?.closest('.zipply-combobox') ?? null, ROUTER_TEXT_MODEL_PRESETS)
  bindModelCombobox(fastModelInput?.closest('.zipply-combobox') ?? null, ROUTER_TEXT_MODEL_PRESETS)
  bindModelCombobox(classifierModelInput?.closest('.zipply-combobox') ?? null, ROUTER_CLASSIFIER_MODEL_PRESETS)
  bindModelCombobox(embeddingModelInput?.closest('.zipply-combobox') ?? null, ROUTER_EMBEDDING_MODEL_PRESETS)
  bindModelCombobox(voiceModelInput?.closest('.zipply-combobox') ?? null, ROUTER_VOICE_MODEL_PRESETS)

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
            showStatus('Выбрана локальная модель (нажмите «Сохранить» для закрепления)', 'neutral')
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
        onError: (msg) => showStatus(msg, 'error')
      })
    : undefined

  const syncLocalSttVisibility = (): void => {
    if (localSttRow) localSttRow.hidden = activeVoiceProvider !== 'local'
    if (activeVoiceProvider === 'local') {
      void localSttPicker?.refresh(voiceModelInput?.value.trim() || DEFAULT_ROUTER_MODELS.voiceModel)
    }
  }

  const updateKeyBadge = (el: HTMLElement | null, hasKey: boolean): void => {
    if (!el) return
    el.textContent = hasKey ? 'Ключ сохранён' : 'Ключ не задан'
    el.dataset.saved = String(hasKey)
  }

  const applyRouterKind = (router: RouterKind): void => {
    if (activeRouter === 'custom' && baseUrlInput) {
      const current = baseUrlInput.value.trim()
      if (current && current !== OPENROUTER_DEFAULT_BASE_URL) rememberedCustomUrl = current
    }
    activeRouter = router
    selectSegment(routerGroup, router)
    if (baseUrlRow) baseUrlRow.hidden = router === 'openrouter'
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
    updateKeyBadge(keyBadge, Boolean(provider.hasKey))
    if (apiKeyInput) apiKeyInput.value = ''
    updateKeyBadge(tavilyKeyBadge, Boolean(provider.hasTavilyKey))
    if (tavilyKeyInput) tavilyKeyInput.value = ''
    activeFishAudioEnabled = provider.fishAudioEnabled !== false
    if (fishAudioEnabledSwitch) fishAudioEnabledSwitch.setAttribute('aria-checked', String(activeFishAudioEnabled))
    updateKeyBadge(fishAudioKeyBadge, Boolean(provider.hasFishAudioKey))
    if (fishAudioKeyInput) fishAudioKeyInput.value = ''
    if (fishAudioVoiceIdInput) fishAudioVoiceIdInput.value = provider.fishAudioVoiceId || ''
  }

  const refresh = async (): Promise<void> => {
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

  const saveAll = async (): Promise<void> => {
    if (routerSaveButton) routerSaveButton.disabled = true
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
      onStorageChanged()
      const activeFolder = getActiveWorkspaceContext().folderPath
      if (activeFolder) {
        void activateWorkspaceVectorization(activeFolder).then(() => onCodeContextChanged())
      }
      showStatus('Подключения и модели сохранены', 'success')
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'Не удалось сохранить настройки роутера', 'error')
    } finally {
      if (routerSaveButton) routerSaveButton.disabled = false
    }
  }

  routerSaveButton?.addEventListener('click', () => void saveAll())

  return {
    refresh,
    refreshSttIfVisible: () => {
      if (isOpen() && activeVoiceProvider === 'local') {
        void localSttPicker?.refresh(voiceModelInput?.value.trim() || DEFAULT_ROUTER_MODELS.voiceModel)
      }
    }
  }
}
