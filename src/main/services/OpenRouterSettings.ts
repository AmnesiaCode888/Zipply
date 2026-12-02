import type { ApiMode, ProviderStatus, RouterKind, VoiceProviderKind } from '../../shared/provider'
import { DEFAULT_ROUTER_MODELS, getModelContextLength } from '../../shared/models'
import type { ChatConfig } from '../agent/services/chat/types'
import type { SecretStore } from './SecretStore'

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1'
const STORAGE_KEY = 'openrouter_settings_v1'
const TAVILY_SECRET_KEY = 'tavilyApiKey'
const FISH_AUDIO_SECRET_KEY = 'fishAudioApiKey'
const MODEL_ID = /^[!-~]{1,256}$/

interface StoredRouterConnection {
  router?: RouterKind
  baseUrl?: string
  apiMode?: ApiMode
  model: string
  fastModel?: string
  classifierModel?: string
  embeddingModel?: string
  voiceProvider?: VoiceProviderKind
  voiceModel?: string
  fishAudioVoiceId?: string
  fishAudioEnabled?: boolean
  apiKey: string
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

function normalizeBaseUrl(raw: unknown, router: RouterKind): string {
  if (router === 'openrouter') return OPENROUTER_BASE_URL
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('Укажите Base URL для пользовательского роутера.')
  }
  const trimmed = raw.trim().replace(/\/+$/, '')
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Укажите корректный Base URL (http:// или https://).')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Base URL должен начинаться с http:// или https://.')
  }
  return trimmed
}

/**
 * Persistent encrypted router & 4-model configuration stored in SecretStore.
 */
export class OpenRouterSettings {
  constructor(private readonly secrets: Pick<SecretStore, 'get' | 'set'>) {}

  private load(): StoredRouterConnection {
    const raw = this.secrets.get(STORAGE_KEY)
    if (!raw) {
      return {
        router: 'openrouter',
        baseUrl: OPENROUTER_BASE_URL,
        apiMode: 'chat_completions',
        model: DEFAULT_ROUTER_MODELS.model,
        fastModel: DEFAULT_ROUTER_MODELS.fastModel,
        classifierModel: DEFAULT_ROUTER_MODELS.classifierModel,
        embeddingModel: DEFAULT_ROUTER_MODELS.embeddingModel,
        voiceProvider: 'local',
        voiceModel: DEFAULT_ROUTER_MODELS.voiceModel,
        fishAudioVoiceId: '',
        fishAudioEnabled: true,
        apiKey: ''
      }
    }
    const parsed = JSON.parse(raw) as Partial<StoredRouterConnection>
    const router: RouterKind = parsed.router === 'custom' ? 'custom' : 'openrouter'
    return {
      router,
      baseUrl: router === 'custom' && parsed.baseUrl ? parsed.baseUrl : OPENROUTER_BASE_URL,
      apiMode: parsed.apiMode === 'responses' ? 'responses' : 'chat_completions',
      model: parsed.model?.trim() || DEFAULT_ROUTER_MODELS.model,
      fastModel: parsed.fastModel?.trim() || DEFAULT_ROUTER_MODELS.fastModel,
      classifierModel: parsed.classifierModel?.trim() || DEFAULT_ROUTER_MODELS.classifierModel,
      embeddingModel: parsed.embeddingModel?.trim() || DEFAULT_ROUTER_MODELS.embeddingModel,
      voiceProvider: parsed.voiceProvider === 'router' ? 'router' : 'local',
      voiceModel: parsed.voiceModel?.trim() || DEFAULT_ROUTER_MODELS.voiceModel,
      fishAudioVoiceId: typeof parsed.fishAudioVoiceId === 'string' ? parsed.fishAudioVoiceId.trim() : '',
      fishAudioEnabled: parsed.fishAudioEnabled !== false,
      apiKey: parsed.apiKey || ''
    }
  }

  getStatus(): ProviderStatus {
    const saved = this.load()
    const tavilyKey = (this.secrets.get(TAVILY_SECRET_KEY) || '').trim()
    const fishKey = (this.secrets.get(FISH_AUDIO_SECRET_KEY) || '').trim()
    return {
      router: saved.router ?? 'openrouter',
      baseUrl: saved.baseUrl ?? OPENROUTER_BASE_URL,
      apiMode: saved.apiMode ?? 'chat_completions',
      model: saved.model,
      fastModel: saved.fastModel ?? DEFAULT_ROUTER_MODELS.fastModel,
      classifierModel: saved.classifierModel ?? DEFAULT_ROUTER_MODELS.classifierModel,
      embeddingModel: saved.embeddingModel ?? DEFAULT_ROUTER_MODELS.embeddingModel,
      voiceProvider: saved.voiceProvider === 'router' ? 'router' : 'local',
      voiceModel: saved.voiceModel ?? DEFAULT_ROUTER_MODELS.voiceModel,
      hasKey: Boolean(saved.apiKey),
      hasTavilyKey: Boolean(tavilyKey),
      hasFishAudioKey: Boolean(fishKey),
      fishAudioVoiceId: saved.fishAudioVoiceId || '',
      fishAudioEnabled: saved.fishAudioEnabled !== false
    }
  }

  save(input: unknown): ProviderStatus {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('Некорректные настройки роутера.')
    }
    const raw = input as Record<string, unknown>
    const router: RouterKind = raw.router === 'custom' ? 'custom' : 'openrouter'
    const baseUrl = normalizeBaseUrl(raw.baseUrl, router)
    const apiMode: ApiMode = raw.apiMode === 'responses' ? 'responses' : 'chat_completions'

    const previous = this.load()
    const model = normalizeModelId(raw.model, 'основная', true, previous.model || DEFAULT_ROUTER_MODELS.model)
    const fastModel = normalizeModelId(
      raw.fastModel,
      'дешёвая текстовая',
      false,
      previous.fastModel || DEFAULT_ROUTER_MODELS.fastModel
    )
    const classifierModel = normalizeModelId(
      raw.classifierModel,
      'классификатор',
      false,
      previous.classifierModel || DEFAULT_ROUTER_MODELS.classifierModel
    )
    const embeddingModel = normalizeModelId(
      raw.embeddingModel,
      'векторизация',
      false,
      previous.embeddingModel || DEFAULT_ROUTER_MODELS.embeddingModel
    )
    const voiceProvider: VoiceProviderKind =
      raw.voiceProvider === 'router'
        ? 'router'
        : raw.voiceProvider === 'local'
          ? 'local'
          : (previous.voiceProvider ?? 'local')
    const voiceModel = normalizeModelId(
      raw.voiceModel,
      'распознавание речи',
      false,
      previous.voiceModel || DEFAULT_ROUTER_MODELS.voiceModel
    )

    if (raw.apiKey !== undefined && typeof raw.apiKey !== 'string') {
      throw new Error('Некорректный API-ключ.')
    }
    const incomingKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : ''
    const previousKey = previous.apiKey
    const apiKey = incomingKey || previousKey
    if (apiKey && (apiKey.length > 1024 || /[^!-~]/.test(apiKey))) {
      throw new Error('API-ключ содержит недопустимые символы.')
    }
    if (router === 'openrouter' && !apiKey) {
      throw new Error('Введите API-ключ роутера OpenRouter.')
    }

    const fishAudioVoiceId =
      typeof raw.fishAudioVoiceId === 'string'
        ? raw.fishAudioVoiceId.trim()
        : (previous.fishAudioVoiceId ?? '')
    const fishAudioEnabled =
      typeof raw.fishAudioEnabled === 'boolean'
        ? raw.fishAudioEnabled
        : (previous.fishAudioEnabled !== false)

    const stored: StoredRouterConnection = {
      router,
      baseUrl,
      apiMode,
      model,
      fastModel,
      classifierModel,
      embeddingModel,
      voiceProvider,
      voiceModel,
      fishAudioVoiceId,
      fishAudioEnabled,
      apiKey
    }
    this.secrets.set(STORAGE_KEY, JSON.stringify(stored))

    if (raw.tavilyApiKey !== undefined && typeof raw.tavilyApiKey !== 'string') {
      throw new Error('Некорректный Tavily API-ключ.')
    }
    const incomingTavily = typeof raw.tavilyApiKey === 'string' ? raw.tavilyApiKey.trim() : ''
    if (incomingTavily) {
      if (incomingTavily.length > 1024 || /[^!-~]/.test(incomingTavily)) {
        throw new Error('Tavily API-ключ содержит недопустимые символы.')
      }
      this.secrets.set(TAVILY_SECRET_KEY, incomingTavily)
    }
    const activeTavily = incomingTavily || (this.secrets.get(TAVILY_SECRET_KEY) || '').trim()

    if (raw.fishAudioApiKey !== undefined && typeof raw.fishAudioApiKey !== 'string') {
      throw new Error('Некорректный Fish Audio API-ключ.')
    }
    const incomingFish = typeof raw.fishAudioApiKey === 'string' ? raw.fishAudioApiKey.trim() : ''
    if (incomingFish) {
      if (incomingFish.length > 1024 || /[^!-~]/.test(incomingFish)) {
        throw new Error('Fish Audio API-ключ содержит недопустимые символы.')
      }
      this.secrets.set(FISH_AUDIO_SECRET_KEY, incomingFish)
    }
    const activeFish = incomingFish || (this.secrets.get(FISH_AUDIO_SECRET_KEY) || '').trim()

    return {
      router,
      baseUrl,
      apiMode,
      model,
      fastModel,
      classifierModel,
      embeddingModel,
      voiceProvider,
      voiceModel,
      hasKey: Boolean(apiKey),
      hasTavilyKey: Boolean(activeTavily),
      hasFishAudioKey: Boolean(activeFish),
      fishAudioVoiceId,
      fishAudioEnabled
    }
  }

  getFishAudioConfig(): { apiKey: string; voiceId: string; enabled: boolean } {
    const saved = this.load()
    const envKey = typeof process.env.FISH_AUDIO_API_KEY === 'string' ? process.env.FISH_AUDIO_API_KEY.trim() : ''
    const apiKey = (this.secrets.get(FISH_AUDIO_SECRET_KEY) || '').trim() || envKey
    return {
      apiKey,
      voiceId: saved.fishAudioVoiceId?.trim() || '',
      enabled: saved.fishAudioEnabled !== false
    }
  }

  getChatConfig(): ChatConfig {
    const saved = this.load()
    const router = saved.router ?? 'openrouter'
    if (router === 'openrouter' && !saved.apiKey) {
      throw new Error('Укажите API-ключ роутера в настройках.')
    }
    if (!saved.model) {
      throw new Error('Укажите основную модель роутера в настройках.')
    }
    const tavilyKey = (this.secrets.get(TAVILY_SECRET_KEY) || '').trim()
    return {
      apiKey: saved.apiKey,
      model: saved.model,
      fastModel: saved.fastModel || DEFAULT_ROUTER_MODELS.fastModel,
      classifierModel: saved.classifierModel || DEFAULT_ROUTER_MODELS.classifierModel,
      embeddingModel: saved.embeddingModel || DEFAULT_ROUTER_MODELS.embeddingModel,
      voiceModel: saved.voiceModel || DEFAULT_ROUTER_MODELS.voiceModel,
      baseUrl: saved.baseUrl || OPENROUTER_BASE_URL,
      apiMode: saved.apiMode ?? 'chat_completions',
      contextLength: getModelContextLength(saved.model),
      ...(tavilyKey ? { tavilyKey } : {})
    }
  }

  /** Configuration tailored for post-wake-word speech recognition. */
  getSpeechConfig(): {
    router: RouterKind
    baseUrl: string
    apiKey: string
    voiceProvider: VoiceProviderKind
    voiceModel: string
  } {
    const saved = this.load()
    const router = saved.router ?? 'openrouter'
    const voiceProvider: VoiceProviderKind = saved.voiceProvider === 'router' ? 'router' : 'local'
    if (voiceProvider === 'router' && router === 'openrouter' && !saved.apiKey) {
      throw new Error('Укажите API-ключ роутера в настройках для облачного распознавания речи.')
    }
    const voiceModel = saved.voiceModel?.trim() || DEFAULT_ROUTER_MODELS.voiceModel
    return {
      router,
      baseUrl: saved.baseUrl || OPENROUTER_BASE_URL,
      apiKey: saved.apiKey,
      voiceProvider,
      voiceModel
    }
  }

  /** Configuration tailored for lightweight tasks like chat title generation. */
  getTitleConfig(): ChatConfig {
    const base = this.getChatConfig()
    return {
      ...base,
      model: base.fastModel?.trim() || base.model
    }
  }
}

export const RouterSettings = OpenRouterSettings
export type RouterSettings = OpenRouterSettings
