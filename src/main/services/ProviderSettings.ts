import {
  getApiPreset,
  isApiPresetId,
  matchApiPresetByBaseUrl,
  normalizePresetBaseUrl,
  resolvePresetAuthScheme,
  type ApiPresetId
} from '../../shared/apiPresets'
import {
  isModelLocked,
  normalizeCodeModelsResponse,
  type AuthMode,
  type ZipplyAuthState,
  type ZipplyCodeModel
} from '../../shared/auth'
import { DEFAULT_GUEST_MODELS, DEFAULT_ZIPPLY_MODELS, getModelContextLength } from '../../shared/models'
import type { ApiMode, CustomApiSnapshot, CustomPresetProfile, ProviderStatus } from '../../shared/provider'
import type { ChatConfig } from '../agent/services/chat/types'
import type { SecretStore } from './SecretStore'

const STORAGE_KEY_V2 = 'provider_settings_v2'
const LEGACY_STORAGE_KEY_V1 = 'openrouter_settings_v1'
const TAVILY_SECRET_KEY = 'tavilyApiKey'
const FISH_AUDIO_SECRET_KEY = 'fishAudioApiKey'
const MODEL_ID = /^[!-~]{1,256}$/
export const ZIPPLY_CODE_BASE_URL = 'https://api.zipply.my/api/code'

export interface ZipplyAuthBridge {
  hasTokens(): boolean
  createAuthorizedFetch(): typeof fetch
  getState(): ZipplyAuthState
  setAuthMode?(mode: AuthMode): void
  invalidateModelsCache?(): void
}

interface StoredCustomPresetProfile {
  baseUrl: string
  apiMode: ApiMode
  model: string
  fastModel: string
  classifierModel: string
  embeddingModel: string
  apiKey: string
  models: ZipplyCodeModel[]
}

interface StoredProviderSettingsV2 {
  authMode: AuthMode
  zipplyModel: string
  zipplyFastModel: string
  zipplyClassifierModel: string
  zipplyEmbeddingModel: string
  guestPresetId: ApiPresetId
  guestPresetProfiles: Partial<Record<ApiPresetId, StoredCustomPresetProfile>>
  guestBaseUrl: string
  guestApiMode: ApiMode
  guestModel: string
  guestFastModel: string
  guestClassifierModel: string
  guestEmbeddingModel: string
  guestApiKey: string
  guestModels?: ZipplyCodeModel[]
  reasoningByModel: Record<string, string>
  voiceModel: string
  fishAudioVoiceId: string
  fishAudioEnabled: boolean
}

function normalizeModelId(raw: unknown, label: string, required: boolean, fallback: string): string {
  if (raw === undefined || raw === null) {
    if (required) throw new Error(`Укажите корректный ID модели (${label}).`)
    return fallback
  }
  if (typeof raw !== 'string') throw new Error(`Укажите корректный ID модели (${label}).`)
  const trimmed = raw.trim()
  if (!trimmed) {
    if (required) throw new Error(`Укажите корректный ID модели (${label}).`)
    return fallback
  }
  if (!MODEL_ID.test(trimmed)) throw new Error(`Некорректный ID модели (${label}).`)
  return trimmed
}

function normalizeGuestBaseUrl(raw: unknown, required: boolean): string {
  const candidate = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : ''
  if (!candidate) {
    if (required) throw new Error('Укажите Base URL для OpenAI-совместимого сервера.')
    return ''
  }
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new Error('Укажите корректный Base URL (http:// или https://).')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Base URL должен начинаться с http:// или https://.')
  }
  return candidate
}

function hasOriginChanged(prevUrl: string, nextUrl: string): boolean {
  if (!prevUrl || !nextUrl) return false
  try {
    return new URL(prevUrl).origin !== new URL(nextUrl).origin
  } catch {
    return prevUrl !== nextUrl
  }
}

function normalizeGuestApiMode(raw: unknown, presetId: ApiPresetId): ApiMode {
  const preset = getApiPreset(presetId)
  const candidate: ApiMode = raw === 'responses'
    ? 'responses'
    : raw === 'anthropic_messages'
      ? 'anthropic_messages'
      : raw === 'chat_completions'
        ? 'chat_completions'
        : preset.defaultApiMode
  return preset.supportedApiModes.includes(candidate) ? candidate : preset.defaultApiMode
}

function defaultProfileForPreset(presetId: ApiPresetId): StoredCustomPresetProfile {
  const preset = getApiPreset(presetId)
  return {
    baseUrl: preset.baseUrl,
    apiMode: preset.defaultApiMode,
    model: preset.defaultModels.model,
    fastModel: preset.defaultModels.fastModel,
    classifierModel: preset.defaultModels.classifierModel,
    embeddingModel: preset.defaultModels.embeddingModel,
    apiKey: '',
    models: []
  }
}

function normalizeStoredProfile(presetId: ApiPresetId, raw: unknown): StoredCustomPresetProfile {
  const defaults = defaultProfileForPreset(presetId)
  const preset = getApiPreset(presetId)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults
  }
  const obj = raw as Record<string, unknown>
  const rawBase = typeof obj.baseUrl === 'string' ? obj.baseUrl.trim().replace(/\/+$/, '') : ''
  const embeddingRaw = typeof obj.embeddingModel === 'string' ? obj.embeddingModel.trim() : ''
  return {
    baseUrl: presetId === 'custom' ? rawBase : (rawBase || defaults.baseUrl),
    apiMode: normalizeGuestApiMode(obj.apiMode, presetId),
    model: typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : defaults.model,
    fastModel: typeof obj.fastModel === 'string' && obj.fastModel.trim() ? obj.fastModel.trim() : defaults.fastModel,
    classifierModel: typeof obj.classifierModel === 'string' && obj.classifierModel.trim() ? obj.classifierModel.trim() : defaults.classifierModel,
    embeddingModel: preset.supportsEmbeddings ? (embeddingRaw || defaults.embeddingModel) : '',
    apiKey: typeof obj.apiKey === 'string' ? obj.apiKey.trim() : '',
    models: Array.isArray(obj.models) ? normalizeCodeModelsResponse({ data: obj.models }) : []
  }
}

function enrichPresetModels(presetId: ApiPresetId, imported: ZipplyCodeModel[]): ZipplyCodeModel[] {
  const preset = getApiPreset(presetId)
  const starterById = new Map(preset.starterModels.map(m => [m.id, m]))
  return imported.map(model => {
    const starter = starterById.get(model.id)
    const contextLen = model.context_length > 0
      ? model.context_length
      : (starter?.context_length || getModelContextLength(model.id))
    const reasoningLevels = model.reasoning_levels?.length
      ? model.reasoning_levels
      : starter?.reasoning_levels
    const defaultEffort = model.default_reasoning_effort ?? starter?.default_reasoning_effort ?? null
    return {
      ...model,
      context_length: contextLen,
      ...(reasoningLevels && reasoningLevels.length > 0 ? { reasoning_levels: [...reasoningLevels] } : {}),
      ...(defaultEffort ? { default_reasoning_effort: defaultEffort } : {})
    }
  })
}

function pickDefaultCategoryModel(
  models: readonly ZipplyCodeModel[],
  category: ZipplyCodeModel['category'],
  preferredId?: string
): ZipplyCodeModel | undefined {
  const byCategory = models.filter(m => m.category === category)
  const unlocked = byCategory.filter(m => !isModelLocked(m))
  const pool = unlocked.length > 0 ? unlocked : byCategory
  return (preferredId ? pool.find(m => m.id === preferredId) : undefined)
    ?? pool.find(m => m.is_default)
    ?? pool[0]
}

function defaultState(): StoredProviderSettingsV2 {
  return {
    authMode: 'unselected',
    zipplyModel: '',
    zipplyFastModel: '',
    zipplyClassifierModel: '',
    zipplyEmbeddingModel: '',
    guestPresetId: 'custom',
    guestPresetProfiles: {},
    guestBaseUrl: '',
    guestApiMode: 'chat_completions',
    guestModel: DEFAULT_GUEST_MODELS.model,
    guestFastModel: DEFAULT_GUEST_MODELS.fastModel,
    guestClassifierModel: DEFAULT_GUEST_MODELS.classifierModel,
    guestEmbeddingModel: DEFAULT_GUEST_MODELS.embeddingModel,
    guestApiKey: '',
    reasoningByModel: {},
    voiceModel: DEFAULT_GUEST_MODELS.voiceModel,
    fishAudioVoiceId: '',
    fishAudioEnabled: true
  }
}

/**
 * Persistent encrypted settings for Zipply OAuth mode and Guest Custom API mode.
 */
export class ProviderSettings {
  constructor(
    private readonly secrets: Pick<SecretStore, 'get' | 'set'>,
    private readonly auth?: ZipplyAuthBridge,
    private readonly fetchFn: typeof fetch = fetch
  ) {
    // Ensure upgraded users with legacy openrouter_settings_v1 skip #auth-gate cleanly.
    const initial = this.load()
    if (this.auth && this.auth.getState().authMode === 'unselected' && initial.authMode !== 'unselected') {
      this.auth.setAuthMode?.(initial.authMode)
    }
  }

  private load(): StoredProviderSettingsV2 {
    const rawV2 = this.secrets.get(STORAGE_KEY_V2)
    if (rawV2) {
      let parsed: Partial<StoredProviderSettingsV2> | null = null
      try {
        const candidate = JSON.parse(rawV2)
        if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
          parsed = candidate as Partial<StoredProviderSettingsV2>
        }
      } catch {
        parsed = null
      }
      if (parsed) {
        const base = defaultState()
        const authMode: AuthMode = parsed.authMode === 'zipply' || parsed.authMode === 'guest'
          ? parsed.authMode
          : this.auth?.hasTokens() ? 'zipply' : 'unselected'

        const flatBaseUrl = typeof parsed.guestBaseUrl === 'string' ? parsed.guestBaseUrl.trim().replace(/\/+$/, '') : ''
        const guestPresetId: ApiPresetId = isApiPresetId(parsed.guestPresetId)
          ? parsed.guestPresetId
          : matchApiPresetByBaseUrl(flatBaseUrl)

        const guestPresetProfiles: Partial<Record<ApiPresetId, StoredCustomPresetProfile>> = {}
        if (parsed.guestPresetProfiles && typeof parsed.guestPresetProfiles === 'object' && !Array.isArray(parsed.guestPresetProfiles)) {
          for (const [key, value] of Object.entries(parsed.guestPresetProfiles)) {
            if (isApiPresetId(key)) {
              guestPresetProfiles[key] = normalizeStoredProfile(key, value)
            }
          }
        }

        const flatModels = Array.isArray(parsed.guestModels) ? normalizeCodeModelsResponse({ data: parsed.guestModels }) : []
        if (!guestPresetProfiles[guestPresetId]) {
          guestPresetProfiles[guestPresetId] = normalizeStoredProfile(guestPresetId, {
            baseUrl: flatBaseUrl,
            apiMode: parsed.guestApiMode,
            model: parsed.guestModel,
            fastModel: parsed.guestFastModel,
            classifierModel: parsed.guestClassifierModel,
            embeddingModel: parsed.guestEmbeddingModel,
            apiKey: parsed.guestApiKey,
            models: flatModels
          })
        }

        const activeProfile = guestPresetProfiles[guestPresetId] ?? defaultProfileForPreset(guestPresetId)
        return {
          ...base,
          ...parsed,
          authMode,
          guestPresetId,
          guestPresetProfiles,
          guestBaseUrl: activeProfile.baseUrl,
          guestApiMode: activeProfile.apiMode,
          guestModel: activeProfile.model,
          guestFastModel: activeProfile.fastModel,
          guestClassifierModel: activeProfile.classifierModel,
          guestEmbeddingModel: activeProfile.embeddingModel,
          guestApiKey: activeProfile.apiKey,
          guestModels: activeProfile.models,
          reasoningByModel: parsed.reasoningByModel && typeof parsed.reasoningByModel === 'object' ? parsed.reasoningByModel : {},
          voiceModel: parsed.voiceModel?.trim() || DEFAULT_GUEST_MODELS.voiceModel,
          fishAudioVoiceId: typeof parsed.fishAudioVoiceId === 'string' ? parsed.fishAudioVoiceId.trim() : '',
          fishAudioEnabled: parsed.fishAudioEnabled !== false
        }
      }
    }

    const base = defaultState()
    const rawLegacy = this.secrets.get(LEGACY_STORAGE_KEY_V1)
    if (rawLegacy) {
      try {
        const legacy = JSON.parse(rawLegacy) as Record<string, unknown>
        const legacyKey = typeof legacy.apiKey === 'string' ? legacy.apiKey.trim() : ''
        const legacyRouter = legacy.router === 'custom' ? 'custom' : 'openrouter'
        const legacyUrl = typeof legacy.baseUrl === 'string' && legacy.baseUrl.trim()
          ? legacy.baseUrl.trim().replace(/\/+$/, '')
          : 'https://openrouter.ai/api/v1'
        const hasLegacyGuestConfig = Boolean(legacyKey) || (legacyRouter === 'custom' && Boolean(legacy.baseUrl))
        const legacyPresetId: ApiPresetId = hasLegacyGuestConfig ? matchApiPresetByBaseUrl(legacyUrl) : 'custom'
        const legacyProfile = normalizeStoredProfile(legacyPresetId, {
          baseUrl: hasLegacyGuestConfig ? legacyUrl : '',
          apiMode: legacy.apiMode,
          model: legacy.model,
          fastModel: legacy.fastModel,
          classifierModel: legacy.classifierModel,
          embeddingModel: legacy.embeddingModel,
          apiKey: legacyKey,
          models: []
        })
        const migrated: StoredProviderSettingsV2 = {
          ...base,
          authMode: this.auth?.hasTokens() ? 'zipply' : hasLegacyGuestConfig ? 'guest' : 'unselected',
          guestPresetId: legacyPresetId,
          guestPresetProfiles: hasLegacyGuestConfig ? { [legacyPresetId]: legacyProfile } : {},
          guestBaseUrl: legacyProfile.baseUrl,
          guestApiMode: legacyProfile.apiMode,
          guestModel: legacyProfile.model,
          guestFastModel: legacyProfile.fastModel,
          guestClassifierModel: legacyProfile.classifierModel,
          guestEmbeddingModel: legacyProfile.embeddingModel,
          guestApiKey: legacyProfile.apiKey,
          guestModels: [],
          voiceModel: typeof legacy.voiceModel === 'string' && legacy.voiceModel.trim() ? legacy.voiceModel.trim() : base.voiceModel,
          fishAudioVoiceId: typeof legacy.fishAudioVoiceId === 'string' ? legacy.fishAudioVoiceId.trim() : '',
          fishAudioEnabled: legacy.fishAudioEnabled !== false
        }
        this.secrets.set(STORAGE_KEY_V2, JSON.stringify(migrated))
        return migrated
      } catch { /* ignore corrupted legacy payload */ }
    }

    if (this.auth?.hasTokens()) {
      return { ...base, authMode: 'zipply' }
    }
    return base
  }

  private resolveZipplyModels(saved: StoredProviderSettingsV2): {
    chatModel: ZipplyCodeModel | undefined
    model: string
    fastModel: string
    classifierModel: string
    embeddingModel: string
    reasoningEffort: string
  } {
    const models = this.auth?.getState().models ?? []
    const chatModels = models.filter(m => m.category === 'chat')
    const defaultChat = pickDefaultCategoryModel(models, 'chat', DEFAULT_ZIPPLY_MODELS.model)
    const savedChat = chatModels.find(m => m.id === saved.zipplyModel)
    const chatModel = (savedChat && !isModelLocked(savedChat) ? savedChat : undefined) ?? defaultChat
    const model = chatModel?.id || (!isModelLocked(savedChat) ? saved.zipplyModel : '') || DEFAULT_ZIPPLY_MODELS.model
    const fastModel = (saved.zipplyFastModel && chatModels.some(m => m.id === saved.zipplyFastModel && !isModelLocked(m))
      ? saved.zipplyFastModel
      : defaultChat?.id) || DEFAULT_ZIPPLY_MODELS.fastModel
    const classifierModels = models.filter(m => m.category === 'classifier')
    const defaultClassifier = pickDefaultCategoryModel(models, 'classifier')
    const savedClassifier = classifierModels.find(m => m.id === saved.zipplyClassifierModel)
    const classifierModel = classifierModels.length > 0
      ? ((savedClassifier && !isModelLocked(savedClassifier)
          ? savedClassifier.id
          : defaultClassifier?.id) || DEFAULT_ZIPPLY_MODELS.classifierModel)
      : (saved.zipplyClassifierModel && !chatModels.some(m => m.id === saved.zipplyClassifierModel)
          ? saved.zipplyClassifierModel
          : DEFAULT_ZIPPLY_MODELS.classifierModel)
    const embeddingModels = models.filter(m => m.category === 'embeddings')
    const defaultEmbedding = pickDefaultCategoryModel(models, 'embeddings')
    const savedEmbedding = embeddingModels.find(m => m.id === saved.zipplyEmbeddingModel)
    const embeddingModel = embeddingModels.length > 0
      ? ((savedEmbedding && !isModelLocked(savedEmbedding)
          ? savedEmbedding.id
          : defaultEmbedding?.id) || DEFAULT_ZIPPLY_MODELS.embeddingModel)
      : (saved.zipplyEmbeddingModel && !chatModels.some(m => m.id === saved.zipplyEmbeddingModel)
          ? saved.zipplyEmbeddingModel
          : DEFAULT_ZIPPLY_MODELS.embeddingModel)

    const allowedLevels = chatModel?.reasoning_levels ?? []
    const storedEffort = saved.reasoningByModel[model]
    const fallbackEffort = chatModel?.default_reasoning_effort || allowedLevels[0] || 'default'
    const reasoningEffort = storedEffort && (allowedLevels.length === 0 || allowedLevels.includes(storedEffort))
      ? storedEffort
      : fallbackEffort

    return { chatModel, model, fastModel, classifierModel, embeddingModel, reasoningEffort }
  }

  private toPublicPresetProfile(profile: StoredCustomPresetProfile): CustomPresetProfile {
    return {
      baseUrl: profile.baseUrl,
      apiMode: profile.apiMode,
      model: profile.model,
      fastModel: profile.fastModel,
      classifierModel: profile.classifierModel,
      embeddingModel: profile.embeddingModel,
      hasKey: Boolean(profile.apiKey),
      models: Array.isArray(profile.models) ? profile.models : []
    }
  }

  private buildCustomApiSnapshot(saved: StoredProviderSettingsV2): CustomApiSnapshot {
    const presetProfiles: Partial<Record<ApiPresetId, CustomPresetProfile>> = {}
    for (const [id, profile] of Object.entries(saved.guestPresetProfiles || {})) {
      if (isApiPresetId(id) && profile) {
        presetProfiles[id] = this.toPublicPresetProfile(profile)
      }
    }
    const presetDefaults = defaultProfileForPreset(saved.guestPresetId)
    return {
      presetId: saved.guestPresetId,
      baseUrl: saved.guestBaseUrl,
      apiMode: saved.guestApiMode,
      model: saved.guestModel || presetDefaults.model,
      fastModel: saved.guestFastModel || presetDefaults.fastModel,
      classifierModel: saved.guestClassifierModel || presetDefaults.classifierModel,
      embeddingModel: getApiPreset(saved.guestPresetId).supportsEmbeddings
        ? (saved.guestEmbeddingModel || presetDefaults.embeddingModel)
        : '',
      hasKey: Boolean(saved.guestApiKey),
      models: Array.isArray(saved.guestModels) ? saved.guestModels : [],
      presetProfiles
    }
  }

  public getStatus(): ProviderStatus {
    const saved = this.load()
    const authMode: AuthMode = this.auth ? this.auth.getState().authMode : saved.authMode
    const tavilyKey = (this.secrets.get(TAVILY_SECRET_KEY) || '').trim()
    const fishKey = (this.secrets.get(FISH_AUDIO_SECRET_KEY) || '').trim()
    const customApi = this.buildCustomApiSnapshot(saved)

    if (authMode === 'zipply') {
      const resolved = this.resolveZipplyModels(saved)
      const zipplyCatalog = this.auth?.getState().models ?? []
      return {
        authMode,
        baseUrl: ZIPPLY_CODE_BASE_URL,
        apiMode: 'chat_completions',
        model: resolved.model,
        reasoningEffort: resolved.reasoningEffort,
        reasoningByModel: { ...saved.reasoningByModel },
        fastModel: resolved.fastModel,
        classifierModel: resolved.classifierModel,
        embeddingModel: resolved.embeddingModel,
        voiceModel: saved.voiceModel,
        hasKey: Boolean(this.auth?.hasTokens()),
        hasTavilyKey: Boolean(tavilyKey),
        hasFishAudioKey: Boolean(fishKey),
        fishAudioVoiceId: saved.fishAudioVoiceId,
        fishAudioEnabled: saved.fishAudioEnabled,
        models: zipplyCatalog,
        customApi
      }
    }

    const activeGuestModel = customApi.model
    const guestCatalog = customApi.models
    const matchedGuest = guestCatalog.find(m => m.id === activeGuestModel)
    const fallbackGuestEffort = matchedGuest?.default_reasoning_effort || matchedGuest?.reasoning_levels?.[0] || 'medium'
    return {
      authMode,
      presetId: customApi.presetId,
      baseUrl: customApi.baseUrl,
      apiMode: customApi.apiMode,
      model: activeGuestModel,
      reasoningEffort: saved.reasoningByModel[activeGuestModel] || fallbackGuestEffort,
      reasoningByModel: { ...saved.reasoningByModel },
      fastModel: customApi.fastModel,
      classifierModel: customApi.classifierModel,
      embeddingModel: customApi.embeddingModel,
      voiceModel: saved.voiceModel,
      hasKey: customApi.hasKey,
      hasTavilyKey: Boolean(tavilyKey),
      hasFishAudioKey: Boolean(fishKey),
      fishAudioVoiceId: saved.fishAudioVoiceId,
      fishAudioEnabled: saved.fishAudioEnabled,
      models: guestCatalog,
      customApi
    }
  }

  public setActiveModel(model: string, reasoningEffort?: string): ProviderStatus {
    const saved = this.load()
    const cleanModel = normalizeModelId(model, 'основная', true, saved.guestModel)
    const authMode: AuthMode = this.auth ? this.auth.getState().authMode : saved.authMode
    const nextReasoning = { ...saved.reasoningByModel }
    if (typeof reasoningEffort === 'string' && reasoningEffort.trim()) {
      nextReasoning[cleanModel] = reasoningEffort.trim()
    }
    let next: StoredProviderSettingsV2
    if (authMode === 'zipply') {
      next = { ...saved, authMode, zipplyModel: cleanModel, reasoningByModel: nextReasoning }
    } else {
      const currentProfile = saved.guestPresetProfiles[saved.guestPresetId] ?? defaultProfileForPreset(saved.guestPresetId)
      next = {
        ...saved,
        guestModel: cleanModel,
        guestPresetProfiles: {
          ...saved.guestPresetProfiles,
          [saved.guestPresetId]: { ...currentProfile, model: cleanModel }
        },
        reasoningByModel: nextReasoning
      }
    }
    this.secrets.set(STORAGE_KEY_V2, JSON.stringify(next))
    this.auth?.setAuthMode?.(next.authMode)
    return this.getStatus()
  }

  public setVoiceModel(voiceModel: string): ProviderStatus {
    const saved = this.load()
    const clean = normalizeModelId(voiceModel, 'распознавание речи', false, saved.voiceModel || DEFAULT_GUEST_MODELS.voiceModel)
    this.secrets.set(STORAGE_KEY_V2, JSON.stringify({ ...saved, voiceModel: clean }))
    return this.getStatus()
  }

  public save(input: unknown): ProviderStatus {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('Некорректные настройки провайдера.')
    }
    const raw = input as Record<string, unknown>
    const previous = this.load()
    const targetMode: AuthMode =
      raw.authMode === 'zipply' || raw.authMode === 'guest' || raw.authMode === 'unselected'
        ? raw.authMode
        : (this.auth ? this.auth.getState().authMode : previous.authMode)

    const voiceModel = normalizeModelId(raw.voiceModel, 'распознавание речи', false, previous.voiceModel || DEFAULT_GUEST_MODELS.voiceModel)
    const fishAudioVoiceId = typeof raw.fishAudioVoiceId === 'string' ? raw.fishAudioVoiceId.trim() : previous.fishAudioVoiceId
    const fishAudioEnabled = typeof raw.fishAudioEnabled === 'boolean' ? raw.fishAudioEnabled : previous.fishAudioEnabled
    const nextReasoning = { ...previous.reasoningByModel }

    let next: StoredProviderSettingsV2
    if (targetMode === 'zipply') {
      if (this.auth && !this.auth.hasTokens()) {
        throw new Error('Войдите через Zipply, чтобы использовать аккаунт Zipply.')
      }
      const model = raw.model ? normalizeModelId(raw.model, 'основная', false, previous.zipplyModel) : ''
      const fastModel = raw.fastModel ? normalizeModelId(raw.fastModel, 'быстрая', false, previous.zipplyFastModel) : ''
      const classifierModel = raw.classifierModel ? normalizeModelId(raw.classifierModel, 'классификатор', false, previous.zipplyClassifierModel) : ''
      const embeddingModel = raw.embeddingModel ? normalizeModelId(raw.embeddingModel, 'векторизация', false, previous.zipplyEmbeddingModel) : ''
      if (model && typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.trim()) {
        nextReasoning[model] = raw.reasoningEffort.trim()
      }
      next = {
        ...previous,
        authMode: 'zipply',
        zipplyModel: model,
        zipplyFastModel: fastModel,
        zipplyClassifierModel: classifierModel,
        zipplyEmbeddingModel: embeddingModel,
        reasoningByModel: nextReasoning,
        voiceModel,
        fishAudioVoiceId,
        fishAudioEnabled
      }
    } else {
      const candidatePreset: ApiPresetId = isApiPresetId(raw.presetId)
        ? raw.presetId
        : (typeof raw.baseUrl === 'string' && raw.baseUrl.trim()
            ? matchApiPresetByBaseUrl(raw.baseUrl)
            : previous.guestPresetId)
      const candidateDef = getApiPreset(candidatePreset)
      const prevCandidateProfile = previous.guestPresetProfiles[candidatePreset] ?? defaultProfileForPreset(candidatePreset)
      const rawUrlValue = raw.baseUrl !== undefined
        ? raw.baseUrl
        : (candidatePreset !== 'custom' ? candidateDef.baseUrl : prevCandidateProfile.baseUrl)
      const guestBaseUrl = normalizeGuestBaseUrl(rawUrlValue, targetMode === 'guest')

      const resolvedPresetId: ApiPresetId =
        candidatePreset !== 'custom' && normalizePresetBaseUrl(guestBaseUrl) !== normalizePresetBaseUrl(candidateDef.baseUrl)
          ? matchApiPresetByBaseUrl(guestBaseUrl)
          : candidatePreset
      const resolvedDef = getApiPreset(resolvedPresetId)
      const prevProfile = previous.guestPresetProfiles[resolvedPresetId] ?? defaultProfileForPreset(resolvedPresetId)

      const guestApiMode = normalizeGuestApiMode(raw.apiMode ?? prevProfile.apiMode, resolvedPresetId)
      const guestModel = normalizeModelId(raw.model, 'основная', true, prevProfile.model || resolvedDef.defaultModels.model)
      const guestFastModel = normalizeModelId(raw.fastModel, 'быстрая', false, prevProfile.fastModel || resolvedDef.defaultModels.fastModel)
      const guestClassifierModel = normalizeModelId(raw.classifierModel, 'классификатор', false, prevProfile.classifierModel || resolvedDef.defaultModels.classifierModel)
      const guestEmbeddingModel = resolvedDef.supportsEmbeddings
        ? normalizeModelId(raw.embeddingModel, 'векторизация', false, prevProfile.embeddingModel || resolvedDef.defaultModels.embeddingModel)
        : (typeof raw.embeddingModel === 'string' && raw.embeddingModel.trim()
            ? normalizeModelId(raw.embeddingModel, 'векторизация', false, '')
            : '')
      if (typeof raw.apiKey !== 'undefined' && typeof raw.apiKey !== 'string') {
        throw new Error('Некорректный API-ключ.')
      }
      const incomingKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : ''
      const originChanged = resolvedPresetId === 'custom' && hasOriginChanged(prevProfile.baseUrl, guestBaseUrl)
      const guestApiKey = incomingKey || (originChanged ? '' : prevProfile.apiKey)
      if (guestApiKey && (guestApiKey.length > 1024 || /[^!-~]/.test(guestApiKey))) {
        throw new Error('API-ключ содержит недопустимые символы.')
      }
      if (typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.trim()) {
        nextReasoning[guestModel] = raw.reasoningEffort.trim()
      }
      const baseChanged = guestBaseUrl !== prevProfile.baseUrl
      const nextModels = baseChanged ? [] : prevProfile.models
      const updatedProfile: StoredCustomPresetProfile = {
        baseUrl: guestBaseUrl,
        apiMode: guestApiMode,
        model: guestModel,
        fastModel: guestFastModel,
        classifierModel: guestClassifierModel,
        embeddingModel: guestEmbeddingModel,
        apiKey: guestApiKey,
        models: nextModels
      }

      next = {
        ...previous,
        authMode: targetMode,
        guestPresetId: resolvedPresetId,
        guestPresetProfiles: {
          ...previous.guestPresetProfiles,
          [resolvedPresetId]: updatedProfile
        },
        guestBaseUrl,
        guestApiMode,
        guestModel,
        guestFastModel,
        guestClassifierModel,
        guestEmbeddingModel,
        guestApiKey,
        guestModels: nextModels,
        reasoningByModel: nextReasoning,
        voiceModel,
        fishAudioVoiceId,
        fishAudioEnabled
      }
    }

    const incomingTavily = typeof raw.tavilyApiKey === 'string' ? raw.tavilyApiKey.trim() : ''
    if (incomingTavily && (incomingTavily.length > 1024 || /[^!-~]/.test(incomingTavily))) {
      throw new Error('Tavily API-ключ содержит недопустимые символы.')
    }
    const incomingFish = typeof raw.fishAudioApiKey === 'string' ? raw.fishAudioApiKey.trim() : ''
    if (incomingFish && (incomingFish.length > 1024 || /[^!-~]/.test(incomingFish))) {
      throw new Error('Fish Audio API-ключ содержит недопустимые символы.')
    }

    this.secrets.set(STORAGE_KEY_V2, JSON.stringify(next))
    this.auth?.setAuthMode?.(next.authMode)

    if (incomingTavily) {
      this.secrets.set(TAVILY_SECRET_KEY, incomingTavily)
    }
    if (incomingFish) {
      this.secrets.set(FISH_AUDIO_SECRET_KEY, incomingFish)
    }

    return this.getStatus()
  }

  public getFishAudioConfig(): { apiKey: string; voiceId: string; enabled: boolean } {
    const saved = this.load()
    const envKey = typeof process.env.FISH_AUDIO_API_KEY === 'string' ? process.env.FISH_AUDIO_API_KEY.trim() : ''
    const apiKey = (this.secrets.get(FISH_AUDIO_SECRET_KEY) || '').trim() || envKey
    return {
      apiKey,
      voiceId: saved.fishAudioVoiceId.trim(),
      enabled: saved.fishAudioEnabled
    }
  }

  public getChatConfig(): ChatConfig {
    const saved = this.load()
    const authMode: AuthMode = this.auth ? this.auth.getState().authMode : saved.authMode
    if (authMode === 'unselected') {
      throw new Error('Войдите через Zipply или выберите гостевой режим «Свой API» в настройках.')
    }

    if (authMode === 'zipply') {
      if (!this.auth || !this.auth.hasTokens()) {
        throw new Error('Сессия Zipply не активна. Войдите через Zipply или переключитесь на свой API.')
      }
      const resolved = this.resolveZipplyModels(saved)
      return {
        authMode: 'zipply',
        apiKey: '',
        model: resolved.model,
        fastModel: resolved.fastModel,
        classifierModel: resolved.classifierModel,
        embeddingModel: resolved.embeddingModel,
        voiceModel: saved.voiceModel,
        baseUrl: ZIPPLY_CODE_BASE_URL,
        apiMode: 'chat_completions',
        reasoningEffort: resolved.reasoningEffort,
        contextLength: getModelContextLength(resolved.model, resolved.chatModel?.context_length),
        requestTransport: this.auth.createAuthorizedFetch(),
        onModelError: () => this.auth?.invalidateModelsCache?.()
      }
    }

    const preset = getApiPreset(saved.guestPresetId)
    if (!saved.guestBaseUrl.trim()) {
      throw new Error('Укажите Base URL сервера в настройках «Провайдер и модели».')
    }
    if (!saved.guestModel.trim()) {
      throw new Error('Укажите основную модель в настройках «Провайдер и модели».')
    }
    const tavilyKey = (this.secrets.get(TAVILY_SECRET_KEY) || '').trim()
    const matchedGuest = Array.isArray(saved.guestModels)
      ? saved.guestModels.find(m => m.id === saved.guestModel)
      : undefined
    const fallbackGuestEffort = matchedGuest?.default_reasoning_effort || matchedGuest?.reasoning_levels?.[0] || 'medium'
    return {
      authMode: 'guest',
      presetId: saved.guestPresetId,
      apiKey: saved.guestApiKey,
      model: saved.guestModel,
      fastModel: saved.guestFastModel || preset.defaultModels.fastModel,
      classifierModel: saved.guestClassifierModel || preset.defaultModels.classifierModel,
      embeddingModel: preset.supportsEmbeddings ? (saved.guestEmbeddingModel || preset.defaultModels.embeddingModel) : '',
      voiceModel: saved.voiceModel,
      baseUrl: saved.guestBaseUrl,
      apiMode: saved.guestApiMode,
      reasoningEffort: saved.reasoningByModel[saved.guestModel] || fallbackGuestEffort,
      contextLength: getModelContextLength(saved.guestModel, matchedGuest?.context_length),
      ...(tavilyKey ? { tavilyKey } : {})
    }
  }

  public async importGuestModels(
    overrideBaseUrl?: string,
    overrideApiKey?: string,
    overridePresetId?: ApiPresetId
  ): Promise<ProviderStatus> {
    const previous = this.load()
    const hasOverrideUrl = typeof overrideBaseUrl === 'string' && overrideBaseUrl.trim().length > 0
    const candidatePresetId: ApiPresetId = isApiPresetId(overridePresetId)
      ? overridePresetId
      : (hasOverrideUrl ? matchApiPresetByBaseUrl(overrideBaseUrl) : previous.guestPresetId)
    const candidateDef = getApiPreset(candidatePresetId)
    const rawTargetUrl = hasOverrideUrl
      ? overrideBaseUrl
      : (previous.guestPresetProfiles[candidatePresetId]?.baseUrl || candidateDef.baseUrl)
    const targetBaseUrl = normalizeGuestBaseUrl(rawTargetUrl, true)

    const targetPresetId: ApiPresetId =
      candidatePresetId !== 'custom' && normalizePresetBaseUrl(targetBaseUrl) !== normalizePresetBaseUrl(candidateDef.baseUrl)
        ? matchApiPresetByBaseUrl(targetBaseUrl)
        : candidatePresetId
    const targetDef = getApiPreset(targetPresetId)
    const prevProfile = previous.guestPresetProfiles[targetPresetId] ?? defaultProfileForPreset(targetPresetId)

    const originChanged = hasOriginChanged(prevProfile.baseUrl, targetBaseUrl)
    const incomingKey = typeof overrideApiKey === 'string' ? overrideApiKey.trim() : ''
    const apiKey = incomingKey || (originChanged ? '' : prevProfile.apiKey)
    const targetApiMode = normalizeGuestApiMode(prevProfile.apiMode, targetPresetId)
    const authScheme = resolvePresetAuthScheme(targetPresetId, targetApiMode)

    const headers: Record<string, string> = { Accept: 'application/json' }
    if (authScheme === 'anthropic_x_api_key') {
      headers['anthropic-version'] = '2023-06-01'
      if (apiKey) headers['x-api-key'] = apiKey
    } else if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`
    }

    const res = await this.fetchFn(`${targetBaseUrl}/models`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(12_000)
    })
    if (!res.ok) {
      throw new Error(`Не удалось импортировать модели из API (HTTP ${res.status}).`)
    }

    const imported = enrichPresetModels(targetPresetId, normalizeCodeModelsResponse(await res.json()))
    if (imported.length === 0) {
      throw new Error(`Сервер ${targetBaseUrl}/models не вернул доступных моделей.`)
    }

    const chatModels = imported.filter(m => m.category === 'chat')
    const defaultChat = pickDefaultCategoryModel(imported, 'chat')
    const classifierModels = imported.filter(m => m.category === 'classifier')
    const defaultClassifier = pickDefaultCategoryModel(imported, 'classifier')
    const embeddingModels = imported.filter(m => m.category === 'embeddings')
    const defaultEmbedding = pickDefaultCategoryModel(imported, 'embeddings')

    const nextGuestModel = chatModels.some(m => m.id === prevProfile.model)
      ? prevProfile.model
      : (defaultChat?.id || prevProfile.model)
    const nextGuestFastModel = chatModels.some(m => m.id === prevProfile.fastModel)
      ? prevProfile.fastModel
      : (defaultChat?.id || nextGuestModel)
    const nextGuestClassifierModel = classifierModels.length > 0
      ? (classifierModels.some(m => m.id === prevProfile.classifierModel)
          ? prevProfile.classifierModel
          : defaultClassifier!.id)
      : prevProfile.classifierModel
    const nextGuestEmbeddingModel = targetDef.supportsEmbeddings
      ? (embeddingModels.length > 0
          ? (embeddingModels.some(m => m.id === prevProfile.embeddingModel)
              ? prevProfile.embeddingModel
              : defaultEmbedding!.id)
          : prevProfile.embeddingModel)
      : ''

    const updatedProfile: StoredCustomPresetProfile = {
      baseUrl: targetBaseUrl,
      apiMode: targetApiMode,
      model: nextGuestModel,
      fastModel: nextGuestFastModel,
      classifierModel: nextGuestClassifierModel,
      embeddingModel: nextGuestEmbeddingModel,
      apiKey,
      models: imported
    }

    const next: StoredProviderSettingsV2 = {
      ...previous,
      authMode: previous.authMode === 'zipply' ? 'zipply' : 'guest',
      guestPresetId: targetPresetId,
      guestPresetProfiles: {
        ...previous.guestPresetProfiles,
        [targetPresetId]: updatedProfile
      },
      guestBaseUrl: targetBaseUrl,
      guestApiMode: targetApiMode,
      guestApiKey: apiKey,
      guestModel: nextGuestModel,
      guestFastModel: nextGuestFastModel,
      guestClassifierModel: nextGuestClassifierModel,
      guestEmbeddingModel: nextGuestEmbeddingModel,
      guestModels: imported
    }
    this.secrets.set(STORAGE_KEY_V2, JSON.stringify(next))
    this.auth?.setAuthMode?.(next.authMode)
    return this.getStatus()
  }

  public getSpeechConfig(): { voiceModel: string } {
    const saved = this.load()
    return { voiceModel: saved.voiceModel || DEFAULT_GUEST_MODELS.voiceModel }
  }

  public getTitleConfig(): ChatConfig {
    const base = this.getChatConfig()
    return { ...base, model: base.fastModel?.trim() || base.model }
  }
}
