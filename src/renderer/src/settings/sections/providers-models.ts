import {
  API_PRESETS,
  getApiPreset,
  isApiPresetId,
  matchApiPresetByBaseUrl,
  type ApiPresetDefinition,
  type ApiPresetId
} from '../../../../shared/apiPresets'
import {
  formatModelLockMessage,
  isModelLocked,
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
import type { ApiMode, CustomPresetProfile, ProviderStatus } from '../../../../shared/provider'
import {
  getCachedAuthState,
  isElectronAuthAvailable,
  refreshZipplyModels,
  startZipplySignIn,
  subscribeAuthState
} from '../../services/authService'
import { activateWorkspaceVectorization } from '../../services/codeContextStore'
import {
  importRouterModels,
  loadRouterStatus,
  PROVIDER_CHANGED_EVENT,
  saveRouterSettings,
  saveVoiceModel
} from '../../services/settingsService'
import { getActiveWorkspaceContext } from '../../services/workspaceContext'
import { mountLocalSttPicker } from '../../voice/local-stt-picker'
import {
  bindCustomSelect,
  bindSegmentGroup,
  selectSegment,
  type CustomSelectHandle,
  type SelectOptionItem,
  type SettingsStatusState
} from '../settings-controls'

const CUSTOM_MODEL_SENTINEL = '__custom__'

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

interface ModelRoleFieldHandle {
  getValue(): string
  setOptions(items: readonly SelectOptionItem[], selectedValue: string, allowCustom: boolean): void
}

interface PresetDraftState {
  baseUrl: string
  apiMode: ApiMode
  apiKey: string
  model: string
  fastModel: string
  classifierModel: string
  embeddingModel: string
}

function uniqueSelectOptions(items: readonly SelectOptionItem[]): SelectOptionItem[] {
  const seen = new Set<string>()
  const out: SelectOptionItem[] = []
  for (const item of items) {
    const value = item.value.trim()
    if (!value || seen.has(value)) continue
    seen.add(value)
    out.push({ ...item, value })
  }
  return out
}

function toSelectOption(model: ZipplyCodeModel): SelectOptionItem {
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

  const authModeGroup = root.querySelector<HTMLElement>('[data-setting="authMode"]')
  const zipplyModeBtn = root.querySelector<HTMLButtonElement>('#settings-provider-mode-zipply')
  const zipplyInfoCard = root.querySelector<HTMLElement>('#settings-provider-zipply-info')
  const zipplyAuthedRow = root.querySelector<HTMLElement>('#settings-provider-zipply-authed')
  const zipplyUnauthedRow = root.querySelector<HTMLElement>('#settings-provider-zipply-unauthed')
  const zipplyUnauthedDesc = root.querySelector<HTMLElement>('#settings-provider-zipply-unauthed-desc')
  const zipplySignInButton = root.querySelector<HTMLButtonElement>('#settings-provider-zipply-signin')
  const refreshModelsButton = root.querySelector<HTMLButtonElement>('#settings-provider-refresh-models')
  const guestConnectionCard = root.querySelector<HTMLElement>('#settings-guest-connection-card')
  const importGuestModelsButton = root.querySelector<HTMLButtonElement>('#settings-guest-import-models')
  const tavilyCard = root.querySelector<HTMLElement>('#settings-tavily-card')

  const presetSelectEl = root.querySelector<HTMLElement>('#settings-router-preset-select')
  const apiModeGroup = root.querySelector<HTMLElement>('[data-setting="apiMode"]')
  const baseUrlInput = root.querySelector<HTMLInputElement>('#settings-router-base-url')
  const apiKeyInput = root.querySelector<HTMLInputElement>('#settings-router-api-key')
  const keyBadge = root.querySelector<HTMLElement>('#settings-router-key-badge')
  const tavilyKeyInput = root.querySelector<HTMLInputElement>('#settings-tavily-api-key')
  const tavilyKeyBadge = root.querySelector<HTMLElement>('#settings-tavily-key-badge')

  const modelsResetButton = root.querySelector<HTMLButtonElement>('#settings-models-reset')
  const mainModelMeta = root.querySelector<HTMLElement>('#settings-model-main-meta')
  const classifierModelMeta = root.querySelector<HTMLElement>('#settings-model-classifier-meta')
  const embeddingModelMeta = root.querySelector<HTMLElement>('#settings-model-embedding-meta')
  const embeddingSelectEl = root.querySelector<HTMLElement>('#settings-model-embedding-select')
  const embeddingTrigger = embeddingSelectEl?.querySelector<HTMLButtonElement>('.zipply-select-trigger') ?? null
  const embeddingValueEl = embeddingSelectEl?.querySelector<HTMLElement>('.zipply-select-value') ?? null
  const embeddingCustomWrap = root.querySelector<HTMLElement>('#settings-model-embedding-custom-wrap')
  const embeddingNoteEl = root.querySelector<HTMLElement>('#settings-model-embedding-note')
  const localSttContainer = root.querySelector<HTMLElement>('#settings-local-stt-picker')

  const routerSaveButton = root.querySelector<HTMLButtonElement>('#settings-router-save')

  let draftMode: 'zipply' | 'guest' = isElectronAuthAvailable() ? 'zipply' : 'guest'
  let manualDraftOverride = false
  let activePresetId: ApiPresetId = 'custom'
  let activeApiMode: ApiMode = 'chat_completions'
  let activeVoiceModel: string = DEFAULT_GUEST_MODELS.voiceModel
  let activeCatalog: readonly ZipplyCodeModel[] = []
  let latestProviderStatus: ProviderStatus | null = null
  let routerLoadSeq = 0
  const draftByPreset = new Map<ApiPresetId, PresetDraftState>()

  const createRoleField = (
    selectId: string,
    customWrapId: string,
    customInputId: string,
    metaEl: HTMLElement | null
  ): ModelRoleFieldHandle => {
    const selectEl = root.querySelector<HTMLElement>(selectId)
    const customWrap = root.querySelector<HTMLElement>(customWrapId)
    const customInput = root.querySelector<HTMLInputElement>(customInputId)
    let allowCustomEntry = false
    let selectHandle: CustomSelectHandle | null = null

    const syncCustomVisibility = (selectedValue: string): void => {
      const showCustom = allowCustomEntry && selectedValue === CUSTOM_MODEL_SENTINEL
      if (customWrap) customWrap.hidden = !showCustom
    }

    const emitMeta = (): void => {
      if (metaEl) renderModelMeta(metaEl, getValue())
    }

    selectHandle = bindCustomSelect(selectEl, value => {
      syncCustomVisibility(value)
      if (allowCustomEntry && value === CUSTOM_MODEL_SENTINEL) {
        customInput?.focus()
      }
      emitMeta()
      showStatus('')
    })

    customInput?.addEventListener('input', () => {
      emitMeta()
    })

    const getValue = (): string => {
      const selected = selectHandle?.getValue() || ''
      if (allowCustomEntry && selected === CUSTOM_MODEL_SENTINEL) {
        return customInput?.value.trim() || ''
      }
      return selected.trim()
    }

    const setOptions = (items: readonly SelectOptionItem[], selectedValue: string, allowCustom: boolean): void => {
      allowCustomEntry = allowCustom
      const cleanSelected = selectedValue.trim()
      const knownIds = new Set(items.filter(i => !i.disabled).map(i => i.value))

      const finalItems: SelectOptionItem[] = [...items]
      if (cleanSelected && allowCustom && !knownIds.has(cleanSelected)) {
        const meta = findModelMetadata(cleanSelected)
        finalItems.unshift(meta ? toSelectOption(meta) : { value: cleanSelected, label: cleanSelected })
      }
      if (allowCustom) {
        finalItems.push({ value: CUSTOM_MODEL_SENTINEL, label: 'Указать ID вручную…' })
      }

      const fallbackVal = finalItems.find(i => !i.disabled && i.value !== CUSTOM_MODEL_SENTINEL)?.value ?? ''
      const nextVal = cleanSelected && (allowCustom || knownIds.has(cleanSelected)) ? cleanSelected : fallbackVal
      selectHandle?.setOptions(finalItems, nextVal)
      if (customInput && nextVal !== CUSTOM_MODEL_SENTINEL) {
        customInput.value = cleanSelected
      }
      syncCustomVisibility(nextVal)
      emitMeta()
    }

    return { getValue, setOptions }
  }

  const findModelMetadata = (modelId: string): ZipplyCodeModel | undefined => {
    const clean = modelId.trim()
    if (!clean || clean === CUSTOM_MODEL_SENTINEL) return undefined
    return (
      activeCatalog.find(m => m.id === clean) ??
      getCachedAuthState().models.find(m => m.id === clean) ??
      getApiPreset(activePresetId).starterModels.find(m => m.id === clean) ??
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

  const mainField = createRoleField('#settings-model-main-select', '#settings-model-main-custom-wrap', '#settings-model-main-custom', mainModelMeta)
  const fastField = createRoleField('#settings-model-fast-select', '#settings-model-fast-custom-wrap', '#settings-model-fast-custom', null)
  const classifierField = createRoleField('#settings-model-classifier-select', '#settings-model-classifier-custom-wrap', '#settings-model-classifier-custom', classifierModelMeta)
  const embeddingField = createRoleField('#settings-model-embedding-select', '#settings-model-embedding-custom-wrap', '#settings-model-embedding-custom', embeddingModelMeta)

  const updateKeyBadge = (el: HTMLElement | null, hasKey: boolean): void => {
    if (!el) return
    el.textContent = hasKey ? 'Ключ сохранён' : 'Ключ не задан'
    el.dataset.saved = String(hasKey)
  }

  const toKnownOpts = (ids: readonly string[]): SelectOptionItem[] =>
    ids.map(id => {
      const known = REAL_ZIPPLY_FALLBACK_MODELS.find(m => m.id === id)
      return known ? toSelectOption(known) : { value: id, label: id }
    })

  const getCustomSnapshot = (provider: ProviderStatus) => {
    if (provider.authMode !== 'zipply') {
      return {
        presetId: provider.presetId ?? provider.customApi?.presetId,
        baseUrl: provider.baseUrl,
        apiMode: provider.apiMode,
        model: provider.model,
        fastModel: provider.fastModel,
        classifierModel: provider.classifierModel,
        embeddingModel: provider.embeddingModel,
        hasKey: provider.hasKey,
        models: Array.isArray(provider.models) ? provider.models : [],
        presetProfiles: provider.customApi?.presetProfiles
      }
    }
    return provider.customApi ?? {
      presetId: 'custom' as ApiPresetId,
      baseUrl: '',
      apiMode: 'chat_completions' as ApiMode,
      model: DEFAULT_GUEST_MODELS.model,
      fastModel: DEFAULT_GUEST_MODELS.fastModel,
      classifierModel: DEFAULT_GUEST_MODELS.classifierModel,
      embeddingModel: DEFAULT_GUEST_MODELS.embeddingModel,
      hasKey: false,
      models: [] as ZipplyCodeModel[],
      presetProfiles: {}
    }
  }

  const getSavedPresetProfile = (
    provider: ProviderStatus,
    presetId: ApiPresetId
  ): CustomPresetProfile | undefined => {
    const custom = getCustomSnapshot(provider)
    const fromMap = custom.presetProfiles?.[presetId]
    if (fromMap) return fromMap
    const activeCustomPreset = isApiPresetId(custom.presetId) ? custom.presetId : matchApiPresetByBaseUrl(custom.baseUrl)
    if (presetId === activeCustomPreset && (custom.baseUrl || custom.hasKey || custom.models.length > 0)) {
      return {
        baseUrl: custom.baseUrl,
        apiMode: custom.apiMode,
        model: custom.model,
        fastModel: custom.fastModel,
        classifierModel: custom.classifierModel,
        embeddingModel: custom.embeddingModel,
        hasKey: custom.hasKey,
        models: custom.models
      }
    }
    return undefined
  }

  const syncApiModeSegments = (preset: ApiPresetDefinition, desiredMode: ApiMode): void => {
    activeApiMode = preset.supportedApiModes.includes(desiredMode) ? desiredMode : preset.defaultApiMode
    if (!apiModeGroup) return
    for (const button of apiModeGroup.querySelectorAll<HTMLButtonElement>('[role="radio"]')) {
      const value = button.dataset.value as ApiMode | undefined
      const supported = value ? preset.supportedApiModes.includes(value) : false
      button.hidden = !supported
      button.disabled = !supported
    }
    selectSegment(apiModeGroup, activeApiMode)
  }

  const syncEmbeddingSupport = (preset: ApiPresetDefinition, selectedEmbedding: string, modelPool: readonly ZipplyCodeModel[], hasImportedCatalog: boolean): void => {
    if (!preset.supportsEmbeddings) {
      if (embeddingTrigger) embeddingTrigger.disabled = true
      if (embeddingCustomWrap) embeddingCustomWrap.hidden = true
      if (embeddingValueEl) embeddingValueEl.textContent = 'Не поддерживается'
      if (embeddingModelMeta) {
        embeddingModelMeta.hidden = true
        embeddingModelMeta.replaceChildren()
      }
      if (embeddingNoteEl) {
        embeddingNoteEl.hidden = false
        embeddingNoteEl.textContent = `${preset.label} не поддерживает API эмбеддингов — поиск по коду работает в текстовом режиме.`
      }
      return
    }

    if (embeddingTrigger) embeddingTrigger.disabled = false
    if (embeddingNoteEl) {
      embeddingNoteEl.hidden = true
      embeddingNoteEl.textContent = ''
    }

    if (modelPool.length > 0) {
      const explicitEmbeddings = modelPool.filter(m => m.category === 'embeddings').map(toSelectOption)
      const embeddingOpts = uniqueSelectOptions(
        explicitEmbeddings.length > 0
          ? explicitEmbeddings
          : (hasImportedCatalog
              ? [
                  ...(preset.id === 'custom' ? toKnownOpts(GUEST_EMBEDDING_MODEL_PRESETS) : []),
                  ...modelPool.map(toSelectOption)
                ]
              : modelPool.map(toSelectOption))
      )
      embeddingField.setOptions(embeddingOpts, selectedEmbedding || preset.defaultModels.embeddingModel, true)
    } else {
      embeddingField.setOptions(toKnownOpts(GUEST_EMBEDDING_MODEL_PRESETS), selectedEmbedding || preset.defaultModels.embeddingModel, true)
    }
  }

  const populateCustomModelSelects = (
    preset: ApiPresetDefinition,
    importedModels: readonly ZipplyCodeModel[],
    roles: { model: string; fastModel: string; classifierModel: string; embeddingModel: string }
  ): void => {
    const hasImported = importedModels.length > 0
    const sourceModels = hasImported ? importedModels : preset.starterModels
    activeCatalog = sourceModels

    if (sourceModels.length > 0) {
      const chatModels = sourceModels.filter(m => m.category === 'chat')
      const chatOpts = uniqueSelectOptions(
        (chatModels.length > 0 ? chatModels : sourceModels).map(toSelectOption)
      )

      const explicitClassifiers = sourceModels.filter(m => m.category === 'classifier').map(toSelectOption)
      const classifierFallback = preset.id === 'custom'
        ? [...toKnownOpts(GUEST_CLASSIFIER_MODEL_PRESETS), ...sourceModels.map(toSelectOption)]
        : chatOpts
      const classifierOpts = uniqueSelectOptions(
        explicitClassifiers.length > 0 ? explicitClassifiers : classifierFallback
      )

      mainField.setOptions(chatOpts, roles.model || preset.defaultModels.model, true)
      fastField.setOptions(chatOpts, roles.fastModel || preset.defaultModels.fastModel, true)
      classifierField.setOptions(classifierOpts, roles.classifierModel || preset.defaultModels.classifierModel, true)
      syncEmbeddingSupport(preset, roles.embeddingModel, sourceModels, hasImported)
      return
    }

    mainField.setOptions(toKnownOpts(GUEST_TEXT_MODEL_PRESETS), roles.model || preset.defaultModels.model, true)
    fastField.setOptions(toKnownOpts(GUEST_TEXT_MODEL_PRESETS), roles.fastModel || preset.defaultModels.fastModel, true)
    classifierField.setOptions(toKnownOpts(GUEST_CLASSIFIER_MODEL_PRESETS), roles.classifierModel || preset.defaultModels.classifierModel, true)
    syncEmbeddingSupport(preset, roles.embeddingModel, [], false)
  }

  const buildPresetOptions = (provider: ProviderStatus): SelectOptionItem[] => {
    const custom = getCustomSnapshot(provider)
    const activeCustomPreset = isApiPresetId(custom.presetId) ? custom.presetId : matchApiPresetByBaseUrl(custom.baseUrl)
    return API_PRESETS.map(preset => {
      const hasDraftKey = Boolean(draftByPreset.get(preset.id)?.apiKey.trim())
      const hasSavedKey = Boolean(custom.presetProfiles?.[preset.id]?.hasKey) || (preset.id === activeCustomPreset && Boolean(custom.hasKey))
      return {
        value: preset.id,
        label: preset.label,
        group: preset.group,
        ...(hasDraftKey || hasSavedKey ? { badge: 'Ключ' } : {})
      }
    })
  }

  const saveCurrentPresetDraft = (): void => {
    if (draftMode !== 'guest') return
    const preset = getApiPreset(activePresetId)
    draftByPreset.set(activePresetId, {
      baseUrl: baseUrlInput?.value.trim() ?? '',
      apiMode: activeApiMode,
      apiKey: apiKeyInput?.value ?? '',
      model: mainField.getValue(),
      fastModel: fastField.getValue(),
      classifierModel: classifierField.getValue(),
      embeddingModel: preset.supportsEmbeddings ? embeddingField.getValue() : ''
    })
  }

  const applyPresetToForm = (presetId: ApiPresetId, provider: ProviderStatus, savePreviousDraft: boolean): void => {
    if (savePreviousDraft) {
      saveCurrentPresetDraft()
    }
    activePresetId = presetId
    const preset = getApiPreset(presetId)
    const draft = draftByPreset.get(presetId)
    const savedProfile = getSavedPresetProfile(provider, presetId)

    const nextBaseUrl = draft?.baseUrl ?? savedProfile?.baseUrl ?? preset.baseUrl
    const nextApiMode = draft?.apiMode ?? savedProfile?.apiMode ?? preset.defaultApiMode
    const nextModel = draft?.model || savedProfile?.model || preset.defaultModels.model
    const nextFast = draft?.fastModel || savedProfile?.fastModel || preset.defaultModels.fastModel
    const nextClassifier = draft?.classifierModel || savedProfile?.classifierModel || preset.defaultModels.classifierModel
    const nextEmbedding = preset.supportsEmbeddings
      ? (draft?.embeddingModel || savedProfile?.embeddingModel || preset.defaultModels.embeddingModel)
      : ''

    if (baseUrlInput) baseUrlInput.value = nextBaseUrl
    if (apiKeyInput) {
      apiKeyInput.value = draft?.apiKey ?? ''
      apiKeyInput.placeholder = preset.keyPlaceholder
    }
    updateKeyBadge(keyBadge, Boolean(savedProfile?.hasKey))
    syncApiModeSegments(preset, nextApiMode)
    populateCustomModelSelects(preset, savedProfile?.models ?? [], {
      model: nextModel,
      fastModel: nextFast,
      classifierModel: nextClassifier,
      embeddingModel: nextEmbedding
    })
    presetSelectHandle?.setOptions(buildPresetOptions(provider), presetId)
  }

  const presetSelectHandle = bindCustomSelect(presetSelectEl, value => {
    const nextPreset = isApiPresetId(value) ? value : 'custom'
    if (nextPreset === activePresetId) return
    if (latestProviderStatus) {
      applyPresetToForm(nextPreset, latestProviderStatus, true)
    } else {
      activePresetId = nextPreset
      const preset = getApiPreset(nextPreset)
      if (baseUrlInput) baseUrlInput.value = preset.baseUrl
      if (apiKeyInput) apiKeyInput.placeholder = preset.keyPlaceholder
      syncApiModeSegments(preset, preset.defaultApiMode)
    }
    showStatus('')
  })

  baseUrlInput?.addEventListener('input', () => {
    const matched = matchApiPresetByBaseUrl(baseUrlInput.value)
    if (matched !== activePresetId) {
      activePresetId = matched
      const preset = getApiPreset(matched)
      presetSelectHandle?.setValue(matched)
      if (apiKeyInput) apiKeyInput.placeholder = preset.keyPlaceholder
      syncApiModeSegments(preset, activeApiMode)
      if (latestProviderStatus) {
        const savedProfile = getSavedPresetProfile(latestProviderStatus, matched)
        updateKeyBadge(keyBadge, Boolean(savedProfile?.hasKey))
        syncEmbeddingSupport(
          preset,
          preset.supportsEmbeddings ? (embeddingField.getValue() || savedProfile?.embeddingModel || preset.defaultModels.embeddingModel) : '',
          savedProfile?.models?.length ? savedProfile.models : preset.starterModels,
          Boolean(savedProfile?.models?.length)
        )
      }
    }
  })

  const notifySttModelsChanged = (): void => {
    window.dispatchEvent(new CustomEvent('zipply:stt-models-changed'))
  }

  const persistSelectedVoiceModel = async (modelId: string): Promise<void> => {
    try {
      await saveVoiceModel(modelId)
    } catch {
      /* ignore silent sync error; status shows on explicit action */
    }
  }

  const localSttPicker = localSttContainer
    ? mountLocalSttPicker({
        container: localSttContainer,
        initialSelectedId: activeVoiceModel,
        onSelectModel: (modelId, installed) => {
          if (installed) {
            activeVoiceModel = modelId
            void persistSelectedVoiceModel(modelId)
            showStatus('Выбрана локальная модель распознавания', 'success')
          }
        },
        onModelDownloaded: modelId => {
          activeVoiceModel = modelId
          void persistSelectedVoiceModel(modelId)
          notifySttModelsChanged()
          showStatus('Локальная модель скачана и готова к работе', 'success')
        },
        onModelDeleted: (modelId, models) => {
          notifySttModelsChanged()
          const nextInstalled = models.find(m => m.installed)
          if (activeVoiceModel === modelId) {
            activeVoiceModel = nextInstalled?.id ?? DEFAULT_GUEST_MODELS.voiceModel
            void persistSelectedVoiceModel(activeVoiceModel)
          }
          showStatus('Модель удалена с диска', 'neutral')
        },
        onError: msg => showStatus(msg, 'error')
      })
    : undefined

  const renderProviderModeView = (mode: 'zipply' | 'guest', provider: ProviderStatus): void => {
    draftMode = mode
    const isZipply = mode === 'zipply'
    const electron = isElectronAuthAvailable()
    const authState = getCachedAuthState()
    const isZipplyAuthed = electron && (authState.sessionStatus === 'authenticated' || (provider.authMode === 'zipply' && provider.hasKey))

    selectSegment(authModeGroup, mode)
    if (zipplyModeBtn) {
      zipplyModeBtn.disabled = !electron
      zipplyModeBtn.title = electron ? '' : 'Аккаунт Zipply доступен в приложении Zipply Desktop'
    }

    if (zipplyInfoCard) zipplyInfoCard.hidden = !isZipply
    if (zipplyAuthedRow) zipplyAuthedRow.hidden = !isZipply || !isZipplyAuthed
    if (zipplyUnauthedRow) zipplyUnauthedRow.hidden = !isZipply || isZipplyAuthed
    if (zipplyUnauthedDesc) {
      zipplyUnauthedDesc.textContent = !electron
        ? 'Аккаунт Zipply доступен только в приложении Zipply Desktop'
        : authState.sessionStatus === 'expired'
          ? 'Сессия истекла — войдите снова через Zipply, чтобы получить доступ к моделям'
          : 'Войдите через Zipply, чтобы использовать встроенные модели и лимиты аккаунта'
    }
    if (zipplySignInButton) {
      zipplySignInButton.hidden = !electron
    }

    if (guestConnectionCard) guestConnectionCard.hidden = isZipply
    if (importGuestModelsButton) importGuestModelsButton.hidden = isZipply || !electron
    if (tavilyCard) tavilyCard.hidden = isZipply
    if (modelsResetButton) modelsResetButton.hidden = !isZipply || !isZipplyAuthed

    if (isZipply) {
      if (embeddingTrigger) embeddingTrigger.disabled = false
      if (embeddingNoteEl) {
        embeddingNoteEl.hidden = true
        embeddingNoteEl.textContent = ''
      }
      const authModels = authState.models
      const sourceModels = authModels.length > 0 ? authModels : REAL_ZIPPLY_FALLBACK_MODELS
      activeCatalog = sourceModels

      const chats = sourceModels.filter(m => m.category === 'chat').map(toSelectOption)
      const chatOpts = uniqueSelectOptions(
        chats.length > 0
          ? chats
          : [{ value: DEFAULT_ZIPPLY_MODELS.model, label: formatModelDisplayName(DEFAULT_ZIPPLY_MODELS.model) }]
      )

      const classifiers = sourceModels.filter(m => m.category === 'classifier').map(toSelectOption)
      const classifierOpts = uniqueSelectOptions(
        classifiers.length > 0
          ? classifiers
          : [{ value: DEFAULT_ZIPPLY_MODELS.classifierModel, label: DEFAULT_ZIPPLY_MODELS.classifierModel }]
      )

      const embeddings = sourceModels.filter(m => m.category === 'embeddings').map(toSelectOption)
      const embeddingOpts = uniqueSelectOptions(
        embeddings.length > 0
          ? embeddings
          : [{ value: DEFAULT_ZIPPLY_MODELS.embeddingModel, label: DEFAULT_ZIPPLY_MODELS.embeddingModel }]
      )

      const targetMain = provider.authMode === 'zipply' ? (provider.model || DEFAULT_ZIPPLY_MODELS.model) : DEFAULT_ZIPPLY_MODELS.model
      const targetFast = provider.authMode === 'zipply' ? (provider.fastModel || DEFAULT_ZIPPLY_MODELS.fastModel) : DEFAULT_ZIPPLY_MODELS.fastModel
      const targetClassifier = provider.authMode === 'zipply' ? (provider.classifierModel || DEFAULT_ZIPPLY_MODELS.classifierModel) : DEFAULT_ZIPPLY_MODELS.classifierModel
      const targetEmbedding = provider.authMode === 'zipply' ? (provider.embeddingModel || DEFAULT_ZIPPLY_MODELS.embeddingModel) : DEFAULT_ZIPPLY_MODELS.embeddingModel

      mainField.setOptions(chatOpts, targetMain, false)
      fastField.setOptions(chatOpts, targetFast, false)
      classifierField.setOptions(classifierOpts, targetClassifier, false)
      embeddingField.setOptions(embeddingOpts, targetEmbedding, false)
      return
    }

    const custom = getCustomSnapshot(provider)
    const initialPresetId: ApiPresetId = isApiPresetId(custom.presetId)
      ? custom.presetId
      : matchApiPresetByBaseUrl(custom.baseUrl)
    applyPresetToForm(initialPresetId, provider, false)
  }

  const syncRouterForm = (provider: ProviderStatus, forcedMode?: 'zipply' | 'guest'): void => {
    latestProviderStatus = provider
    if (forcedMode) {
      manualDraftOverride = true
    }

    const targetViewMode: 'zipply' | 'guest' =
      forcedMode ??
      (manualDraftOverride ? draftMode : (isElectronAuthAvailable() && provider.authMode === 'zipply' ? 'zipply' : 'guest'))

    activeVoiceModel = provider.voiceModel || DEFAULT_GUEST_MODELS.voiceModel
    void localSttPicker?.refresh(activeVoiceModel)

    updateKeyBadge(tavilyKeyBadge, Boolean(provider.hasTavilyKey))
    if (tavilyKeyInput) tavilyKeyInput.value = ''

    renderProviderModeView(targetViewMode, provider)
  }

  const refresh = async (): Promise<void> => {
    const seq = ++routerLoadSeq
    try {
      const provider = await loadRouterStatus()
      if (seq !== routerLoadSeq) return
      manualDraftOverride = false
      draftByPreset.clear()
      syncRouterForm(provider)
    } catch (error) {
      if (seq !== routerLoadSeq) return
      showStatus(error instanceof Error ? error.message : 'Не удалось загрузить настройки подключений', 'error')
    }
  }

  bindSegmentGroup(authModeGroup, value => {
    const targetMode: 'zipply' | 'guest' = value === 'zipply' && isElectronAuthAvailable() ? 'zipply' : 'guest'
    manualDraftOverride = true
    if (latestProviderStatus) {
      renderProviderModeView(targetMode, latestProviderStatus)
    }
    showStatus('')
  })

  bindSegmentGroup(apiModeGroup, value => {
    const nextMode: ApiMode = value === 'responses'
      ? 'responses'
      : value === 'anthropic_messages'
        ? 'anthropic_messages'
        : 'chat_completions'
    const preset = getApiPreset(activePresetId)
    activeApiMode = preset.supportedApiModes.includes(nextMode) ? nextMode : preset.defaultApiMode
    selectSegment(apiModeGroup, activeApiMode)
    showStatus('')
  })

  zipplySignInButton?.addEventListener('click', async () => {
    if (!isElectronAuthAvailable()) return
    zipplySignInButton.disabled = true
    showStatus('Откройте окно браузера для входа в Zipply…', 'neutral')
    try {
      const next = await startZipplySignIn()
      if (next.sessionStatus === 'authenticated') {
        await refresh()
        showStatus('Вход через Zipply выполнен', 'success')
      } else if (next.lastError) {
        showStatus(next.lastError, 'error')
      }
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'Не удалось выполнить вход', 'error')
    } finally {
      zipplySignInButton.disabled = false
    }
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
        apiKeyInput?.value ?? undefined,
        'guest',
        activePresetId
      )
      draftByPreset.delete(activePresetId)
      syncRouterForm(updated, 'guest')
      const count = updated.customApi?.models?.length ?? updated.models?.length ?? 0
      showStatus(count > 0 ? `Импортировано моделей: ${count}` : 'Список моделей обновлён', 'success')
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'Не удалось импортировать модели из API', 'error')
    } finally {
      importGuestModelsButton.disabled = false
    }
  })

  modelsResetButton?.addEventListener('click', async () => {
    if (draftMode !== 'zipply') return
    modelsResetButton.disabled = true
    showStatus('Сброс моделей к рекомендациям сервера…', 'neutral')
    try {
      const saved = await saveRouterSettings({
        authMode: 'zipply',
        model: '',
        fastModel: '',
        classifierModel: '',
        embeddingModel: '',
        voiceModel: activeVoiceModel
      })
      syncRouterForm(saved, 'zipply')
      showStatus('Восстановлены рекомендованные модели Zipply', 'success')
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'Не удалось сбросить модели', 'error')
    } finally {
      modelsResetButton.disabled = false
    }
  })

  const saveAll = async (): Promise<void> => {
    const isZipply = draftMode === 'zipply'
    if (isZipply && (!isElectronAuthAvailable() || getCachedAuthState().sessionStatus !== 'authenticated')) {
      showStatus('Войдите через Zipply или переключитесь на «Свой API»', 'error')
      return
    }
    if (routerSaveButton) routerSaveButton.disabled = true
    showStatus('Сохранение настроек подключений...', 'neutral')
    const preset = getApiPreset(activePresetId)
    try {
      const saved = await saveRouterSettings(
        isZipply
          ? {
              authMode: 'zipply',
              model: mainField.getValue(),
              fastModel: fastField.getValue(),
              classifierModel: classifierField.getValue(),
              embeddingModel: embeddingField.getValue(),
              voiceModel: activeVoiceModel
            }
          : {
              authMode: 'guest',
              presetId: activePresetId,
              baseUrl: baseUrlInput?.value.trim() ?? '',
              apiMode: activeApiMode,
              apiKey: apiKeyInput?.value ?? '',
              tavilyApiKey: tavilyKeyInput?.value ?? '',
              model: mainField.getValue(),
              fastModel: fastField.getValue() || preset.defaultModels.fastModel,
              classifierModel: classifierField.getValue() || preset.defaultModels.classifierModel,
              embeddingModel: preset.supportsEmbeddings
                ? (embeddingField.getValue() || preset.defaultModels.embeddingModel)
                : '',
              voiceModel: activeVoiceModel
            }
      )
      draftByPreset.clear()
      manualDraftOverride = false
      syncRouterForm(saved, isZipply ? 'zipply' : 'guest')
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
    if (!isOpen() || manualDraftOverride) return
    void refresh()
  })

  window.addEventListener(PROVIDER_CHANGED_EVENT, event => {
    const status = (event as CustomEvent<ProviderStatus>).detail
    if (status) {
      draftByPreset.clear()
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
