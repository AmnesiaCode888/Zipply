import type { AuthMode, ZipplyCodeModel } from './auth'

export type ApiMode = 'chat_completions' | 'responses'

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

export interface ProviderStatus extends RouterModelRoles {
  authMode: AuthMode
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
}

export interface ProviderSettingsInput {
  authMode?: AuthMode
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
