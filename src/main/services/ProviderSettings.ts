import {
  isModelLocked,
  normalizeCodeModelsResponse,
  type AuthMode,
  type ZipplyAuthState,
  type ZipplyCodeModel
} from '../../shared/auth'
import { DEFAULT_GUEST_MODELS, DEFAULT_ZIPPLY_MODELS, getModelContextLength } from '../../shared/models'
import type { ApiMode, ProviderStatus } from '../../shared/provider'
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

interface StoredProviderSettingsV2 {
  authMode: AuthMode
  zipplyModel: string
  zipplyFastModel: string
  zipplyClassifierModel: string
  zipplyEmbeddingModel: string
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
        return {
          ...base,
          ...parsed,
          authMode,
          guestApiMode: parsed.guestApiMode === 'responses' ? 'responses' : 'chat_completions',
          guestModels: Array.isArray(parsed.guestModels) ? normalizeCodeModelsResponse({ data: parsed.guestModels }) : [],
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
        const migrated: StoredProviderSettingsV2 = {
          ...base,
          authMode: this.auth?.hasTokens() ? 'zipply' : hasLegacyGuestConfig ? 'guest' : 'unselected',
          guestBaseUrl: hasLegacyGuestConfig ? legacyUrl : '',
          guestApiMode: legacy.apiMode === 'responses' ? 'responses' : 'chat_completions',
          guestModel: typeof legacy.model === 'string' && legacy.model.trim() ? legacy.model.trim() : base.guestModel,
          guestFastModel: typeof legacy.fastModel === 'string' && legacy.fastModel.trim() ? legacy.fastModel.trim() : base.guestFastModel,
          guestClassifierModel: typeof legacy.classifierModel === 'string' && legacy.classifierModel.trim() ? legacy.classifierModel.trim() : base.guestClassifierModel,
          guestEmbeddingModel: typeof legacy.embeddingModel === 'string' && legacy.embeddingModel.trim() ? legacy.embeddingModel.trim() : base.guestEmbeddingModel,
          guestApiKey: legacyKey,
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

  public getStatus(): ProviderStatus {
    const saved = this.load()
    const authMode: AuthMode = this.auth ? this.auth.getState().authMode : saved.authMode
    const tavilyKey = (this.secrets.get(TAVILY_SECRET_KEY) || '').trim()
    const fishKey = (this.secrets.get(FISH_AUDIO_SECRET_KEY) || '').trim()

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
        models: zipplyCatalog
      }
    }

    const activeGuestModel = saved.guestModel || DEFAULT_GUEST_MODELS.model
    const guestCatalog = Array.isArray(saved.guestModels) ? saved.guestModels : []
    const matchedGuest = guestCatalog.find(m => m.id === activeGuestModel)
    const fallbackGuestEffort = matchedGuest?.default_reasoning_effort || matchedGuest?.reasoning_levels?.[0] || 'medium'
    return {
      authMode,
      baseUrl: saved.guestBaseUrl,
      apiMode: saved.guestApiMode,
      model: activeGuestModel,
      reasoningEffort: saved.reasoningByModel[activeGuestModel] || fallbackGuestEffort,
      reasoningByModel: { ...saved.reasoningByModel },
      fastModel: saved.guestFastModel || DEFAULT_GUEST_MODELS.fastModel,
      classifierModel: saved.guestClassifierModel || DEFAULT_GUEST_MODELS.classifierModel,
      embeddingModel: saved.guestEmbeddingModel || DEFAULT_GUEST_MODELS.embeddingModel,
      voiceModel: saved.voiceModel,
      hasKey: Boolean(saved.guestApiKey),
      hasTavilyKey: Boolean(tavilyKey),
      hasFishAudioKey: Boolean(fishKey),
      fishAudioVoiceId: saved.fishAudioVoiceId,
      fishAudioEnabled: saved.fishAudioEnabled,
      models: guestCatalog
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
    const next: StoredProviderSettingsV2 = authMode === 'zipply'
      ? { ...saved, authMode, zipplyModel: cleanModel, reasoningByModel: nextReasoning }
      : { ...saved, guestModel: cleanModel, reasoningByModel: nextReasoning }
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
      const guestBaseUrl = normalizeGuestBaseUrl(raw.baseUrl ?? previous.guestBaseUrl, targetMode === 'guest')
      const guestApiMode: ApiMode = raw.apiMode === 'responses' ? 'responses' : 'chat_completions'
      const guestModel = normalizeModelId(raw.model, 'основная', true, previous.guestModel || DEFAULT_GUEST_MODELS.model)
      const guestFastModel = normalizeModelId(raw.fastModel, 'быстрая', false, previous.guestFastModel || DEFAULT_GUEST_MODELS.fastModel)
      const guestClassifierModel = normalizeModelId(raw.classifierModel, 'классификатор', false, previous.guestClassifierModel || DEFAULT_GUEST_MODELS.classifierModel)
      const guestEmbeddingModel = normalizeModelId(raw.embeddingModel, 'векторизация', false, previous.guestEmbeddingModel || DEFAULT_GUEST_MODELS.embeddingModel)
      if (typeof raw.apiKey !== 'undefined' && typeof raw.apiKey !== 'string') {
        throw new Error('Некорректный API-ключ.')
      }
      const incomingKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : ''
      const originChanged = hasOriginChanged(previous.guestBaseUrl, guestBaseUrl)
      const guestApiKey = incomingKey || (originChanged ? '' : previous.guestApiKey)
      if (guestApiKey && (guestApiKey.length > 1024 || /[^!-~]/.test(guestApiKey))) {
        throw new Error('API-ключ содержит недопустимые символы.')
      }
      if (typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.trim()) {
        nextReasoning[guestModel] = raw.reasoningEffort.trim()
      }
      const baseChanged = guestBaseUrl !== previous.guestBaseUrl
      next = {
        ...previous,
        authMode: targetMode,
        guestBaseUrl,
        guestApiMode,
        guestModel,
        guestFastModel,
        guestClassifierModel,
        guestEmbeddingModel,
        guestApiKey,
        ...(baseChanged ? { guestModels: [] } : {}),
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
      apiKey: saved.guestApiKey,
      model: saved.guestModel,
      fastModel: saved.guestFastModel || DEFAULT_GUEST_MODELS.fastModel,
      classifierModel: saved.guestClassifierModel || DEFAULT_GUEST_MODELS.classifierModel,
      embeddingModel: saved.guestEmbeddingModel || DEFAULT_GUEST_MODELS.embeddingModel,
      voiceModel: saved.voiceModel,
      baseUrl: saved.guestBaseUrl,
      apiMode: saved.guestApiMode,
      reasoningEffort: saved.reasoningByModel[saved.guestModel] || fallbackGuestEffort,
      contextLength: getModelContextLength(saved.guestModel, matchedGuest?.context_length),
      ...(tavilyKey ? { tavilyKey } : {})
    }
  }

  public async importGuestModels(overrideBaseUrl?: string, overrideApiKey?: string): Promise<ProviderStatus> {
    const previous = this.load()
    const targetBaseUrl = normalizeGuestBaseUrl(
      typeof overrideBaseUrl === 'string' && overrideBaseUrl.trim() ? overrideBaseUrl : previous.guestBaseUrl,
      true
    )
    const originChanged = hasOriginChanged(previous.guestBaseUrl, targetBaseUrl)
    const incomingKey = typeof overrideApiKey === 'string' ? overrideApiKey.trim() : ''
    const apiKey = incomingKey || (originChanged ? '' : previous.guestApiKey)

    const headers: Record<string, string> = { Accept: 'application/json' }
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`

    const res = await this.fetchFn(`${targetBaseUrl}/models`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(12_000)
    })
    if (!res.ok) {
      throw new Error(`Не удалось импортировать модели из API (HTTP ${res.status}).`)
    }

    const imported = normalizeCodeModelsResponse(await res.json())
    if (imported.length === 0) {
      throw new Error(`Сервер ${targetBaseUrl}/models не вернул доступных моделей.`)
    }

    const chatModels = imported.filter(m => m.category === 'chat')
    const defaultChat = pickDefaultCategoryModel(imported, 'chat')
    const classifierModels = imported.filter(m => m.category === 'classifier')
    const defaultClassifier = pickDefaultCategoryModel(imported, 'classifier')
    const embeddingModels = imported.filter(m => m.category === 'embeddings')
    const defaultEmbedding = pickDefaultCategoryModel(imported, 'embeddings')

    const nextGuestModel = chatModels.some(m => m.id === previous.guestModel)
      ? previous.guestModel
      : (defaultChat?.id || previous.guestModel)
    const nextGuestFastModel = chatModels.some(m => m.id === previous.guestFastModel)
      ? previous.guestFastModel
      : (defaultChat?.id || nextGuestModel)
    const nextGuestClassifierModel = classifierModels.length > 0
      ? (classifierModels.some(m => m.id === previous.guestClassifierModel)
          ? previous.guestClassifierModel
          : defaultClassifier!.id)
      : previous.guestClassifierModel
    const nextGuestEmbeddingModel = embeddingModels.length > 0
      ? (embeddingModels.some(m => m.id === previous.guestEmbeddingModel)
          ? previous.guestEmbeddingModel
          : defaultEmbedding!.id)
      : previous.guestEmbeddingModel

    const next: StoredProviderSettingsV2 = {
      ...previous,
      authMode: previous.authMode === 'zipply' ? 'zipply' : 'guest',
      guestBaseUrl: targetBaseUrl,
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
