import {
  formatModelLockMessage,
  isModelLocked,
  type AuthMode,
  type ZipplyCodeModel
} from '../../../../shared/auth'
import {
  DEFAULT_GUEST_MODELS,
  DEFAULT_ZIPPLY_MODELS,
  GUEST_CLASSIFIER_MODEL_PRESETS,
  GUEST_EMBEDDING_MODEL_PRESETS,
  GUEST_TEXT_MODEL_PRESETS,
  REAL_ZIPPLY_FALLBACK_MODELS,
  formatModelContextCompact,
  formatModelDisplayName,
  getModelContextLength
} from '../../../../shared/models'
import type { ApiMode, ProviderStatus } from '../../../../shared/provider'
import {
  getCachedAuthState,
  isElectronAuthAvailable,
  refreshZipplyModels,
  subscribeAuthState
} from '../../services/authService'
import { activateWorkspaceVectorization } from '../../services/codeContextStore'
import {
  importRouterModels,
  loadRouterStatus,
  PROVIDER_CHANGED_EVENT,
  saveRouterSettings
} from '../../services/settingsService'
import { getActiveWorkspaceContext } from '../../services/workspaceContext'
import { mountLocalSttPicker } from '../../voice/local-stt-picker'
import {
  bindModelCombobox,
  bindSegmentGroup,
  selectSegment,
  type ModelComboboxOption,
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

function uniqueModels(items: readonly ModelComboboxOption[]): ModelComboboxOption[] {
  const seen = new Set<string>()
  const out: ModelComboboxOption[] = []
  for (const item of items) {
    const value = item.value.trim()
    if (!value || seen.has(value)) continue
    seen.add(value)
    out.push({ ...item, value })
  }
  return out
}

function toComboboxOption(model: ZipplyCodeModel): ModelComboboxOption {
  const displayName = formatModelDisplayName(model.id, model.display_name)
  const ctx = formatModelContextCompact(getModelContextLength(model.id, model.context_length))
  const lockMsg = formatModelLockMessage(model)
  const parts: string[] = []
  if (lockMsg) parts.push(lockMsg)
  if (displayName !== model.id) parts.push(model.id)
  if (model.is_cybersecurity) parts.push('Cybersecurity')
  if (ctx) parts.push(ctx)
  if (model.description) parts.push(model.description)
  return {
    value: model.id,
    label: model.category === 'chat' ? displayName : model.id,
    ...(isModelLocked(model) ? { disabled: true } : {}),
    ...(model.is_cybersecurity ? { badge: 'Cybersec' } : {}),
    ...(parts.length > 0 ? { title: parts.join(' · ') } : {})
  }
}

export function mountProvidersModelsSection(ctx: ProvidersModelsContext): ProvidersModelsHandle {
  const { root, isOpen, showStatus, onStorageChanged, onCodeContextChanged } = ctx

  const zipplyInfoCard = root.querySelector<HTMLElement>('#settings-provider-zipply-info')
  const refreshModelsButton = root.querySelector<HTMLButtonElement>('#settings-provider-refresh-models')
  const guestConnectionCard = root.querySelector<HTMLElement>('#settings-guest-connection-card')
  const importGuestModelsButton = root.querySelector<HTMLButtonElement>('#settings-guest-import-models')
  const tavilyCard = root.querySelector<HTMLElement>('#settings-tavily-card')

  const apiModeGroup = root.querySelector<HTMLElement>('[data-setting="apiMode"]')
  const baseUrlInput = root.querySelector<HTMLInputElement>('#settings-router-base-url')
  const apiKeyInput = root.querySelector<HTMLInputElement>('#settings-router-api-key')
  const keyBadge = root.querySelector<HTMLElement>('#settings-router-key-badge')
  const tavilyKeyInput = root.querySelector<HTMLInputElement>('#settings-tavily-api-key')
  const tavilyKeyBadge = root.querySelector<HTMLElement>('#settings-tavily-key-badge')
  const fishAudioEnabledSwitch = root.querySelector<HTMLButtonElement>('#settings-fish-audio-enabled')
  const fishAudioKeyInput = root.querySelector<HTMLInputElement>('#settings-fish-audio-api-key')
  const fishAudioKeyBadge = root.querySelector<HTMLElement>('#settings-fish-audio-key-badge')
  const fishAudioVoiceIdInput = root.querySelector<HTMLInputElement>('#settings-fish-audio-voice-id')

  const modelsResetButton = root.querySelector<HTMLButtonElement>('#settings-models-reset')
  const modelInput = root.querySelector<HTMLInputElement>('#settings-model-main')
  const fastModelInput = root.querySelector<HTMLInputElement>('#settings-model-fast')
  const classifierModelInput = root.querySelector<HTMLInputElement>('#settings-model-classifier')
  const embeddingModelInput = root.querySelector<HTMLInputElement>('#settings-model-embedding')
  const mainModelMeta = root.querySelector<HTMLElement>('#settings-model-main-meta')
  const classifierModelMeta = root.querySelector<HTMLElement>('#settings-model-classifier-meta')
  const embeddingModelMeta = root.querySelector<HTMLElement>('#settings-model-embedding-meta')
  const localSttContainer = root.querySelector<HTMLElement>('#settings-local-stt-picker')

  const routerSaveButton = root.querySelector<HTMLButtonElement>('#settings-router-save')

  const mainCombo = bindModelCombobox(modelInput?.closest('.zipply-combobox') ?? null, GUEST_TEXT_MODEL_PRESETS)
  const fastCombo = bindModelCombobox(fastModelInput?.closest('.zipply-combobox') ?? null, GUEST_TEXT_MODEL_PRESETS)
  const classifierCombo = bindModelCombobox(classifierModelInput?.closest('.zipply-combobox') ?? null, GUEST_CLASSIFIER_MODEL_PRESETS)
  const embeddingCombo = bindModelCombobox(embeddingModelInput?.closest('.zipply-combobox') ?? null, GUEST_EMBEDDING_MODEL_PRESETS)

  let activeAuthMode: AuthMode = isElectronAuthAvailable() ? 'unselected' : 'guest'
  let activeApiMode: ApiMode = 'chat_completions'
  let activeVoiceModel: string = DEFAULT_GUEST_MODELS.voiceModel
  let activeFishAudioEnabled = true
  let activeCatalog: readonly ZipplyCodeModel[] = []
  let routerLoadSeq = 0

  const notifySttModelsChanged = (): void => {
    window.dispatchEvent(new CustomEvent('zipply:stt-models-changed'))
  }

  const localSttPicker = localSttContainer
    ? mountLocalSttPicker({
        container: localSttContainer,
        initialSelectedId: activeVoiceModel,
        onSelectModel: (modelId, installed) => {
          if (installed) {
            activeVoiceModel = modelId
            showStatus('Выбрана локальная модель (нажмите «Сохранить» для закрепления)', 'neutral')
          }
        },
        onModelDownloaded: modelId => {
          activeVoiceModel = modelId
          notifySttModelsChanged()
          showStatus('Локальная модель скачана и готова к работе', 'success')
        },
        onModelDeleted: (modelId, models) => {
          notifySttModelsChanged()
          const nextInstalled = models.find(m => m.installed)
          if (activeVoiceModel === modelId) {
            activeVoiceModel = nextInstalled?.id ?? DEFAULT_GUEST_MODELS.voiceModel
          }
          showStatus('Модель удалена с диска', 'neutral')
        },
        onError: msg => showStatus(msg, 'error')
      })
    : undefined

  const updateKeyBadge = (el: HTMLElement | null, hasKey: boolean): void => {
    if (!el) return
    el.textContent = hasKey ? 'Ключ сохранён' : 'Ключ не задан'
    el.dataset.saved = String(hasKey)
  }

  const findModelMetadata = (modelId: string): ZipplyCodeModel | undefined => {
    const clean = modelId.trim()
    if (!clean) return undefined
    return (
      activeCatalog.find(m => m.id === clean) ??
      getCachedAuthState().models.find(m => m.id === clean) ??
      REAL_ZIPPLY_FALLBACK_MODELS.find(m => m.id === clean)
    )
  }

  const renderModelMeta = (el: HTMLElement | null, modelId: string): void => {
    if (!el) return
    const meta = findModelMetadata(modelId)
    if (!meta || (!meta.is_cybersecurity && !meta.description && !meta.context_length && meta.category !== 'chat')) {
      el.hidden = true
      el.replaceChildren()
      return
    }

    el.replaceChildren()
    const tags = document.createElement('div')
    tags.className = 'settings-model-meta-tags'

    if (meta.is_cybersecurity) {
      const cyber = document.createElement('span')
      cyber.className = 'settings-cyber-badge'
      cyber.title = 'Модель для задач кибербезопасности'
      cyber.textContent = 'Cybersecurity'
      tags.appendChild(cyber)
    }

    const ctx = formatModelContextCompact(getModelContextLength(meta.id, meta.context_length))
    if (ctx) {
      const ctxEl = document.createElement('span')
      ctxEl.className = 'settings-ctx-badge'
      ctxEl.textContent = ctx
      tags.appendChild(ctxEl)
    }

    if (meta.category === 'classifier') {
      const catEl = document.createElement('span')
      catEl.className = 'settings-ctx-badge'
      catEl.textContent = 'Classifier'
      tags.appendChild(catEl)
    } else if (meta.category === 'embeddings') {
      const catEl = document.createElement('span')
      catEl.className = 'settings-ctx-badge'
      catEl.textContent = 'Embeddings'
      tags.appendChild(catEl)
    }

    const lockMsg = formatModelLockMessage(meta)
    if (lockMsg) {
      const lockEl = document.createElement('span')
      lockEl.className = 'settings-ctx-badge'
      lockEl.textContent = lockMsg
      tags.appendChild(lockEl)
    }

    if (tags.childElementCount > 0) el.appendChild(tags)

    if (meta.description) {
      const desc = document.createElement('p')
      desc.className = 'settings-model-meta-desc'
      desc.textContent = meta.description
      el.appendChild(desc)
    }

    el.hidden = false
  }

  const syncAllModelMeta = (): void => {
    renderModelMeta(mainModelMeta, modelInput?.value ?? '')
    renderModelMeta(classifierModelMeta, classifierModelInput?.value ?? '')
    renderModelMeta(embeddingModelMeta, embeddingModelInput?.value ?? '')
  }

  const syncModePresets = (provider: ProviderStatus): void => {
    const isZipply = provider.authMode === 'zipply'
    const authModels = getCachedAuthState().models
    const sourceModels = isZipply
      ? (authModels.length > 0 ? authModels : REAL_ZIPPLY_FALLBACK_MODELS)
      : (Array.isArray(provider.models) ? provider.models : [])
    activeCatalog = sourceModels

    if (isZipply || sourceModels.length > 0) {
      const chats = sourceModels.filter(m => m.category === 'chat').map(toComboboxOption)
      const fallbackChats: ModelComboboxOption[] = isZipply
        ? [{ value: provider.model }, { value: provider.fastModel }]
        : GUEST_TEXT_MODEL_PRESETS.map(id => findModelMetadata(id)).filter((m): m is ZipplyCodeModel => Boolean(m)).map(toComboboxOption)

      const chatOpts = uniqueModels(chats.length > 0 ? chats : fallbackChats)
      mainCombo.setPresets(chatOpts)
      fastCombo.setPresets(chatOpts)

      const classifiers = sourceModels.filter(m => m.category === 'classifier').map(toComboboxOption)
      const classifierOpts = uniqueModels(
        classifiers.length > 0
          ? classifiers
          : isZipply
            ? [{ value: provider.classifierModel }, { value: DEFAULT_ZIPPLY_MODELS.classifierModel }]
            : GUEST_CLASSIFIER_MODEL_PRESETS.map(value => findModelMetadata(value) ? toComboboxOption(findModelMetadata(value)!) : { value })
      )
      classifierCombo.setPresets(classifierOpts)

      const embeddings = sourceModels.filter(m => m.category === 'embeddings').map(toComboboxOption)
      const embeddingOpts = uniqueModels(
        embeddings.length > 0
          ? embeddings
          : isZipply
            ? [{ value: provider.embeddingModel }, { value: DEFAULT_ZIPPLY_MODELS.embeddingModel }]
            : GUEST_EMBEDDING_MODEL_PRESETS.map(value => findModelMetadata(value) ? toComboboxOption(findModelMetadata(value)!) : { value })
      )
      embeddingCombo.setPresets(embeddingOpts)
      return
    }

    const toKnownOpts = (ids: readonly string[]) =>
      ids.map(id => {
        const known = REAL_ZIPPLY_FALLBACK_MODELS.find(m => m.id === id)
        return known ? toComboboxOption(known) : { value: id }
      })

    mainCombo.setPresets(toKnownOpts(GUEST_TEXT_MODEL_PRESETS))
    fastCombo.setPresets(toKnownOpts(GUEST_TEXT_MODEL_PRESETS))
    classifierCombo.setPresets(toKnownOpts(GUEST_CLASSIFIER_MODEL_PRESETS))
    embeddingCombo.setPresets(toKnownOpts(GUEST_EMBEDDING_MODEL_PRESETS))
  }

  const syncRouterForm = (provider: ProviderStatus): void => {
    activeAuthMode = provider.authMode
    const isZipply = provider.authMode === 'zipply'

    if (zipplyInfoCard) zipplyInfoCard.hidden = !isZipply
    if (guestConnectionCard) guestConnectionCard.hidden = isZipply
    if (importGuestModelsButton) importGuestModelsButton.hidden = isZipply || !isElectronAuthAvailable()
    if (tavilyCard) tavilyCard.hidden = isZipply
    if (modelsResetButton) modelsResetButton.hidden = !isZipply

    activeApiMode = provider.apiMode === 'responses' ? 'responses' : 'chat_completions'
    if (baseUrlInput) baseUrlInput.value = provider.baseUrl || ''
    selectSegment(apiModeGroup, activeApiMode)

    syncModePresets(provider)

    if (modelInput) {
      modelInput.placeholder = isZipply ? DEFAULT_ZIPPLY_MODELS.model : DEFAULT_GUEST_MODELS.model
      modelInput.value = provider.model || (isZipply ? DEFAULT_ZIPPLY_MODELS.model : DEFAULT_GUEST_MODELS.model)
    }
    if (fastModelInput) {
      fastModelInput.placeholder = isZipply ? DEFAULT_ZIPPLY_MODELS.fastModel : DEFAULT_GUEST_MODELS.fastModel
      fastModelInput.value = provider.fastModel || (isZipply ? DEFAULT_ZIPPLY_MODELS.fastModel : DEFAULT_GUEST_MODELS.fastModel)
    }
    if (classifierModelInput) {
      classifierModelInput.placeholder = isZipply ? DEFAULT_ZIPPLY_MODELS.classifierModel : DEFAULT_GUEST_MODELS.classifierModel
      classifierModelInput.value = provider.classifierModel || (isZipply ? DEFAULT_ZIPPLY_MODELS.classifierModel : DEFAULT_GUEST_MODELS.classifierModel)
    }
    if (embeddingModelInput) {
      embeddingModelInput.placeholder = isZipply ? DEFAULT_ZIPPLY_MODELS.embeddingModel : DEFAULT_GUEST_MODELS.embeddingModel
      embeddingModelInput.value = provider.embeddingModel || (isZipply ? DEFAULT_ZIPPLY_MODELS.embeddingModel : DEFAULT_GUEST_MODELS.embeddingModel)
    }

    syncAllModelMeta()

    activeVoiceModel = provider.voiceModel || DEFAULT_GUEST_MODELS.voiceModel
    void localSttPicker?.refresh(activeVoiceModel)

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
      showStatus(error instanceof Error ? error.message : 'Не удалось загрузить настройки подключений', 'error')
    }
  }

  modelInput?.addEventListener('input', () => renderModelMeta(mainModelMeta, modelInput.value))
  classifierModelInput?.addEventListener('input', () => renderModelMeta(classifierModelMeta, classifierModelInput.value))
  embeddingModelInput?.addEventListener('input', () => renderModelMeta(embeddingModelMeta, embeddingModelInput.value))

  bindSegmentGroup(apiModeGroup, value => {
    activeApiMode = value === 'responses' ? 'responses' : 'chat_completions'
    selectSegment(apiModeGroup, activeApiMode)
    showStatus('')
  })

  fishAudioEnabledSwitch?.addEventListener('click', () => {
    activeFishAudioEnabled = !activeFishAudioEnabled
    fishAudioEnabledSwitch.setAttribute('aria-checked', String(activeFishAudioEnabled))
    showStatus('')
  })

  refreshModelsButton?.addEventListener('click', async () => {
    refreshModelsButton.disabled = true
    showStatus('Обновляем список моделей Zipply…', 'neutral')
    try {
      await refreshZipplyModels()
      await refresh()
      showStatus('Список моделей Zipply обновлён', 'success')
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'Не удалось обновить модели Zipply', 'error')
    } finally {
      refreshModelsButton.disabled = false
    }
  })

  importGuestModelsButton?.addEventListener('click', async () => {
    importGuestModelsButton.disabled = true
    showStatus('Импорт моделей из /models…', 'neutral')
    try {
      const updated = await importRouterModels(
        baseUrlInput?.value.trim() || undefined,
        apiKeyInput?.value ?? undefined
      )
      syncRouterForm(updated)
      const count = updated.models?.length ?? 0
      showStatus(count > 0 ? `Импортировано моделей: ${count}` : 'Список моделей обновлён', 'success')
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'Не удалось импортировать модели из API', 'error')
    } finally {
      importGuestModelsButton.disabled = false
    }
  })

  modelsResetButton?.addEventListener('click', async () => {
    if (activeAuthMode !== 'zipply') return
    modelsResetButton.disabled = true
    showStatus('Сброс моделей к рекомендациям сервера…', 'neutral')
    try {
      const saved = await saveRouterSettings({
        authMode: 'zipply',
        model: '',
        fastModel: '',
        classifierModel: '',
        embeddingModel: '',
        voiceModel: activeVoiceModel,
        fishAudioApiKey: fishAudioKeyInput?.value ?? '',
        fishAudioVoiceId: fishAudioVoiceIdInput?.value.trim() ?? '',
        fishAudioEnabled: activeFishAudioEnabled
      })
      syncRouterForm(saved)
      showStatus('Восстановлены рекомендованные модели Zipply', 'success')
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'Не удалось сбросить модели', 'error')
    } finally {
      modelsResetButton.disabled = false
    }
  })

  const saveAll = async (): Promise<void> => {
    if (routerSaveButton) routerSaveButton.disabled = true
    showStatus('Сохранение настроек подключений...', 'neutral')
    try {
      const isZipply = activeAuthMode === 'zipply'
      const saved = await saveRouterSettings(
        isZipply
          ? {
              authMode: 'zipply',
              model: modelInput?.value.trim() ?? '',
              fastModel: fastModelInput?.value.trim() ?? '',
              classifierModel: classifierModelInput?.value.trim() ?? '',
              embeddingModel: embeddingModelInput?.value.trim() ?? '',
              voiceModel: activeVoiceModel,
              fishAudioApiKey: fishAudioKeyInput?.value ?? '',
              fishAudioVoiceId: fishAudioVoiceIdInput?.value.trim() ?? '',
              fishAudioEnabled: activeFishAudioEnabled
            }
          : {
              authMode: 'guest',
              baseUrl: baseUrlInput?.value.trim() ?? '',
              apiMode: activeApiMode,
              apiKey: apiKeyInput?.value ?? '',
              tavilyApiKey: tavilyKeyInput?.value ?? '',
              fishAudioApiKey: fishAudioKeyInput?.value ?? '',
              fishAudioVoiceId: fishAudioVoiceIdInput?.value.trim() ?? '',
              fishAudioEnabled: activeFishAudioEnabled,
              model: modelInput?.value.trim() ?? '',
              fastModel: fastModelInput?.value.trim() || DEFAULT_GUEST_MODELS.fastModel,
              classifierModel: classifierModelInput?.value.trim() || DEFAULT_GUEST_MODELS.classifierModel,
              embeddingModel: embeddingModelInput?.value.trim() || DEFAULT_GUEST_MODELS.embeddingModel,
              voiceModel: activeVoiceModel
            }
      )
      syncRouterForm(saved)
      onStorageChanged()
      const activeCtx = getActiveWorkspaceContext()
      if (activeCtx.folderPath && activeCtx.isProject !== false) {
        void activateWorkspaceVectorization(activeCtx.folderPath).then(() => onCodeContextChanged())
      }
      showStatus('Подключения и модели сохранены', 'success')
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'Не удалось сохранить настройки подключений', 'error')
    } finally {
      if (routerSaveButton) routerSaveButton.disabled = false
    }
  }

  routerSaveButton?.addEventListener('click', () => void saveAll())

  subscribeAuthState(() => {
    if (isOpen()) void refresh()
  })

  window.addEventListener(PROVIDER_CHANGED_EVENT, event => {
    const status = (event as CustomEvent<ProviderStatus>).detail
    if (status) {
      syncRouterForm(status)
    } else if (isOpen()) {
      void refresh()
    }
  })

  return {
    refresh,
    refreshSttIfVisible: () => {
      if (isOpen()) {
        void localSttPicker?.refresh(activeVoiceModel)
      }
    }
  }
}
