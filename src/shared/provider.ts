import type { ApiPresetId } from './apiPresets'
import type { AuthMode, ZipplyCodeModel } from './auth'

export type ApiMode = 'chat_completions' | 'responses' | 'anthropic_messages'

export interface RouterModelRoles {
  /** Основная текстовая модель. */
  model: string
  /** Дешёвая / быстрая текстовая модель (в т.ч. для автоназваний, компакции и голоса). */
  fastModel: string
  /** Модель классификатора. */
  classifierModel: string
  /** Модель векторизации (embeddings). */
  embeddingModel: string
  /** Локальная модель распознавания речи (Whisper / GigaAM / Parakeet). */
  voiceModel: string
}

export interface CustomPresetProfile {
  baseUrl: string
  apiMode: ApiMode
  model: string
  fastModel: string
  classifierModel: string
  embeddingModel: string
  hasKey: boolean
  models: ZipplyCodeModel[]
}

export interface CustomApiSnapshot extends CustomPresetProfile {
  presetId?: ApiPresetId
  presetProfiles?: Partial<Record<ApiPresetId, CustomPresetProfile>>
}

export interface ProviderStatus extends RouterModelRoles {
  authMode: AuthMode
  presetId?: ApiPresetId
  baseUrl: string
  apiMode: ApiMode
  reasoningEffort: string
  reasoningByModel: Record<string, string>
  hasKey: boolean
  hasTavilyKey: boolean
  hasFishAudioKey: boolean
  fishAudioVoiceId: string
  fishAudioEnabled: boolean
  models?: ZipplyCodeModel[]
  customApi?: CustomApiSnapshot
}

export interface ProviderSettingsInput {
  authMode?: AuthMode
  presetId?: ApiPresetId
  baseUrl?: string
  apiMode?: ApiMode
  model: string
  reasoningEffort?: string
  fastModel?: string
  classifierModel?: string
  embeddingModel?: string
  voiceModel?: string
  apiKey?: string
  tavilyApiKey?: string
  fishAudioApiKey?: string
  fishAudioVoiceId?: string
  fishAudioEnabled?: boolean
}
