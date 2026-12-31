import { reservedNativeId } from '../../../../shared/native'
import { nativeSummary } from '../../services/nativeUsage'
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
import {
  importRouterModels,
  loadRouterStatus,
  PROVIDER_CHANGED_EVENT,
  saveRouterSettings,
  saveVoiceModel
} from '../../services/settingsService'
import { mountLocalSttPicker } from '../../voice/local-stt-picker'
import { connectionFeedback, endpointIssue } from '../../services/connectionFeedback'
import { bindProviderEdits } from '../provider-edits'
import {
  bindCustomSelect,
  bindSegmentGroup,
  hideSecrets,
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
}

export interface ProvidersModelsHandle {
  refresh(): Promise<void>
  discard(): void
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
  const offline = !!model.native_limit && model.is_available === false
  if (model.native_limit) parts.push(nativeSummary(model))
  if (lockMsg) parts.push(lockMsg)
  if (displayName !== model.id) parts.push(model.id)
  if (ctx) parts.push(ctx)
  if (model.description) parts.push(model.description)
  return {
    value: model.id,
    label: displayName + (model.native_limit && model.is_beta !== false ? ' · Beta' : '') +
      (offline ? ' · ' + nativeSummary(model) : ''),
    ...(isModelLocked(model) || offline ? { disabled: true } : {}),
    ...(parts.length > 0 ? { title: parts.join(' · ') } : {})
  }
}

export function mountProvidersModelsSection(ctx: ProvidersModelsContext): ProvidersModelsHandle {
  const { root, isOpen, showStatus, onStorageChanged } = ctx

  const source = root.querySelector<HTMLElement>('#settings-provider-source')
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
  const localSttContainer = root.querySelector<HTMLElement>('#settings-local-stt-picker')

  const routerSaveButton = root.querySelector<HTMLButtonElement>('#settings-router-save')
  const edits = bindProviderEdits(root, routerSaveButton)
  const savedForm = (): void => {
    edits.reset()
    draftByPreset.clear()
    manualDraftOverride = false
  }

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
    if (!meta || (!meta.description && !meta.context_length)) {
      el.hidden = true
      el.replaceChildren()
      return
    }

    el.replaceChildren()
    const tags = document.createElement('div')
    tags.className = 'settings-model-meta-tags'

    const ctx = formatModelContextCompact(getModelContextLength(meta.id, meta.context_length))
    if (ctx) {
      const ctxEl = document.createElement('span')
      ctxEl.className = 'settings-ctx-badge'
      ctxEl.textContent = ctx
      tags.appendChild(ctxEl)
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

  const populateCustomModelSelects = (
    preset: ApiPresetDefinition,
    importedModels: readonly ZipplyCodeModel[],
    roles: { model: string; fastModel: string }
  ): void => {
    const hasImported = importedModels.length > 0
    const sourceModels = hasImported ? importedModels : preset.starterModels
    activeCatalog = sourceModels

    if (sourceModels.length > 0) {
      const chatOpts = uniqueSelectOptions(sourceModels.map(toSelectOption))
      mainField.setOptions(chatOpts, roles.model || preset.defaultModels.model, true)
      fastField.setOptions(chatOpts, roles.fastModel || preset.defaultModels.fastModel, true)
      return
    }

    mainField.setOptions(toKnownOpts(GUEST_TEXT_MODEL_PRESETS), roles.model || preset.defaultModels.model, true)
    fastField.setOptions(toKnownOpts(GUEST_TEXT_MODEL_PRESETS), roles.fastModel || preset.defaultModels.fastModel, true)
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
    draftByPreset.set(activePresetId, {
      baseUrl: baseUrlInput?.value.trim() ?? '',
      apiMode: activeApiMode,
      apiKey: apiKeyInput?.value ?? '',
      model: mainField.getValue(),
      fastModel: fastField.getValue()
    })
  }

  const applyPresetToForm = (presetId: ApiPresetId, provider: ProviderStatus, savePreviousDraft: boolean): void => {
    hideSecrets(root)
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

    if (baseUrlInput) baseUrlInput.value = nextBaseUrl
    if (apiKeyInput) {
      apiKeyInput.value = draft?.apiKey ?? ''
      apiKeyInput.placeholder = preset.keyPlaceholder
    }
    updateKeyBadge(keyBadge, Boolean(savedProfile?.hasKey))
    syncApiModeSegments(preset, nextApiMode)
    populateCustomModelSelects(preset, savedProfile?.models ?? [], {
      model: nextModel,
      fastModel: nextFast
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
      }
    }
  })

  const notifySttModelsChanged = (): void => {
    window.dispatchEvent(new CustomEvent('zipply:stt-models-changed'))
  }

  const persistSelectedVoiceModel = async (modelId: string): Promise<void> => {
    try {
      await saveVoiceModel(modelId)
    } catch (error) {
      showStatus(connectionFeedback(error, 'Не удалось сохранить выбор модели распознавания.'), 'error')
      void refresh()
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

    sourceSelect?.setOptions([
      { value: 'zipply', label: 'Аккаунт Zipply', disabled: !electron, title: electron ? '' : 'Доступен в Zipply Desktop' },
      { value: 'guest', label: 'Свой API' }
    ], mode)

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
    if (importGuestModelsButton) importGuestModelsButton.hidden = isZipply || !window.api?.provider?.importModels
    if (tavilyCard) tavilyCard.hidden = isZipply
    if (modelsResetButton) modelsResetButton.hidden = !isZipply || !isZipplyAuthed

    if (isZipply) {
      const authModels = authState.models
      const sourceModels = authModels.length > 0 ? authModels : REAL_ZIPPLY_FALLBACK_MODELS
      activeCatalog = sourceModels

      const chats = sourceModels.map(toSelectOption)
      const chatOpts = uniqueSelectOptions(
        chats.length > 0
          ? chats
          : [{ value: DEFAULT_ZIPPLY_MODELS.model, label: formatModelDisplayName(DEFAULT_ZIPPLY_MODELS.model) }]
      )

      const targetMain = provider.authMode === 'zipply' ? (provider.model || DEFAULT_ZIPPLY_MODELS.model) : DEFAULT_ZIPPLY_MODELS.model
      const targetFast = provider.authMode === 'zipply' ? (provider.fastModel || DEFAULT_ZIPPLY_MODELS.fastModel) : DEFAULT_ZIPPLY_MODELS.fastModel

      if (reservedNativeId(targetMain) && !chatOpts.some(item => item.value === targetMain)) {
        chatOpts.push({ value: targetMain, label: 'Нет доступа', disabled: true })
      }
      mainField.setOptions(chatOpts, targetMain, false)
      const fast = reservedNativeId(targetMain)
        ? chatOpts.filter(item => item.value === targetMain) : chatOpts.filter(item => !reservedNativeId(item.value))
      fastField.setOptions(fast, targetFast, false)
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
    if (tavilyKeyInput && !edits.dirty) tavilyKeyInput.value = ''

    renderProviderModeView(targetViewMode, provider)
  }

  const refresh = async (): Promise<void> => {
    if (edits.pending) return
    const seq = ++routerLoadSeq
    try {
      const provider = await loadRouterStatus()
      if (seq !== routerLoadSeq) return
      if (edits.dirty) {
        latestProviderStatus = provider
        activeVoiceModel = provider.voiceModel || activeVoiceModel
        void localSttPicker?.refresh(activeVoiceModel)
        return
      }
      savedForm()
      syncRouterForm(provider)
    } catch (error) {
      if (seq !== routerLoadSeq) return
      showStatus(connectionFeedback(error, 'Не удалось загрузить настройки подключений'), 'error')
    }
  }

  const sourceSelect = bindCustomSelect(source, value => {
    hideSecrets(root)
    const targetMode: 'zipply' | 'guest' = value === 'zipply' && isElectronAuthAvailable() ? 'zipply' : 'guest'
    if (targetMode === draftMode) return
    if (draftMode === 'guest') saveCurrentPresetDraft()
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
        showStatus(connectionFeedback(next.lastError, 'Не удалось войти в Zipply.'), 'error')
      }
    } catch (error) {
      showStatus(connectionFeedback(error, 'Не удалось выполнить вход'), 'error')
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
      showStatus(connectionFeedback(error, 'Не удалось обновить модели Zipply'), 'error')
    } finally {
      refreshModelsButton.disabled = false
    }
  })

  importGuestModelsButton?.addEventListener('click', async () => {
    if (edits.pending || draftMode !== 'guest') return
    const issue = endpointIssue(baseUrlInput?.value.trim() || '')
    if (issue) { showStatus(issue, 'error'); baseUrlInput?.focus(); return }
    const generation = edits.generation
    edits.begin()
    showStatus('Запрашиваем список моделей…', 'neutral')
    try {
      const updated = await importRouterModels(
        baseUrlInput?.value.trim() || undefined,
        apiKeyInput?.value ?? undefined,
        'guest',
        activePresetId
      )
      if (generation !== edits.generation) return
      const count = updated.customApi?.models?.length ?? updated.models?.length ?? 0
      if (!count) { showStatus('Сервер не вернул доступных моделей.', 'error'); return }
      draftByPreset.delete(activePresetId)
      syncRouterForm(updated, 'guest')
      showStatus(`Подключение сохранено. Получено моделей: ${count}`, 'success')
    } catch (error) {
      if (generation !== edits.generation) return
      showStatus(connectionFeedback(error, 'Не удалось получить список моделей. Проверьте адрес и ключ.'), 'error')
    } finally {
      edits.finish()
      if (generation !== edits.generation && isOpen()) void refresh()
    }
  })

  modelsResetButton?.addEventListener('click', async () => {
    if (edits.pending || draftMode !== 'zipply') return
    const generation = edits.generation
    edits.begin()
    showStatus('Сброс моделей к рекомендациям сервера…', 'neutral')
    try {
      const saved = await saveRouterSettings({
        authMode: 'zipply',
        model: '',
        fastModel: '',
        voiceModel: activeVoiceModel
      })
      if (generation !== edits.generation) return
      savedForm()
      syncRouterForm(saved, 'zipply')
      showStatus('Восстановлены рекомендованные модели Zipply', 'success')
    } catch (error) {
      if (generation !== edits.generation) return
      showStatus(connectionFeedback(error, 'Не удалось сбросить модели.'), 'error')
    } finally {
      edits.finish()
      if (generation !== edits.generation && isOpen()) void refresh()
    }
  })

  const saveAll = async (): Promise<void> => {
    if (edits.pending) return
    const isZipply = draftMode === 'zipply'
    if (isZipply && (!isElectronAuthAvailable() || getCachedAuthState().sessionStatus !== 'authenticated')) {
      showStatus('Войдите через Zipply или переключитесь на «Свой API»', 'error')
      return
    }
    if (!isZipply && baseUrlInput?.value.trim()) {
      const issue = endpointIssue(baseUrlInput.value.trim())
      if (issue) { showStatus(issue, 'error'); baseUrlInput.focus(); return }
    }
    const generation = edits.generation
    edits.begin()
    showStatus('Сохраняем подключение…', 'neutral')
    const preset = getApiPreset(activePresetId)
    try {
      const saved = await saveRouterSettings(
        isZipply
          ? {
              authMode: 'zipply',
              model: mainField.getValue(),
              fastModel: fastField.getValue(),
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
              voiceModel: activeVoiceModel
            }
      )
      if (generation !== edits.generation) return
      savedForm()
      syncRouterForm(saved, isZipply ? 'zipply' : 'guest')
      onStorageChanged()
      showStatus('Подключения и модели сохранены', 'success')
    } catch (error) {
      if (generation !== edits.generation) return
      showStatus(connectionFeedback(error, 'Не удалось сохранить подключение. Проверьте адрес и ключ.'), 'error')
    } finally {
      edits.finish()
      if (generation !== edits.generation && isOpen()) void refresh()
    }
  }

  routerSaveButton?.addEventListener('click', () => void saveAll())

  subscribeAuthState(() => {
    if (!isOpen() || manualDraftOverride || edits.dirty || edits.pending) return
    void refresh()
  })

  window.addEventListener(PROVIDER_CHANGED_EVENT, event => {
    const status = (event as CustomEvent<ProviderStatus>).detail
    if (status) {
      routerLoadSeq++
      latestProviderStatus = status
      activeVoiceModel = status.voiceModel || activeVoiceModel
      if (edits.pending || edits.dirty) return
      draftByPreset.clear()
      syncRouterForm(status)
    } else if (isOpen()) {
      void refresh()
    }
  })

  return {
    refresh,
    discard: () => {
      routerLoadSeq++
      edits.discard()
      savedForm()
    },
    refreshSttIfVisible: () => {
      if (isOpen()) {
        void localSttPicker?.refresh(activeVoiceModel)
      }
    }
  }
}
