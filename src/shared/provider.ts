export type RouterKind = 'openrouter' | 'custom'
export type ApiMode = 'chat_completions' | 'responses'
export type VoiceProviderKind = 'local' | 'router'

export interface RouterModelRoles {
  /** Основная текстовая модель. */
  model: string
  /** Дешёвая / быстрая текстовая модель (в т.ч. для генерации названий чатов). */
  fastModel: string
  /** Модель классификатора. */
  classifierModel: string
  /** Модель векторизации (embeddings). */
  embeddingModel: string
  /** Источник распознавания речи: локальный Whisper (без API) или через роутер. */
  voiceProvider: VoiceProviderKind
  /** Модель распознавания речи (после wake word или нажатия в режиме рации). */
  voiceModel: string
}

export interface ProviderStatus extends RouterModelRoles {
  router: RouterKind
  baseUrl: string
  apiMode: ApiMode
  hasKey: boolean
  hasTavilyKey?: boolean
  hasFishAudioKey?: boolean
  fishAudioVoiceId?: string
  fishAudioEnabled?: boolean
}

export interface ProviderSettingsInput {
  router?: RouterKind
  baseUrl?: string
  apiMode?: ApiMode
  model: string
  fastModel?: string
  classifierModel?: string
  embeddingModel?: string
  voiceProvider?: VoiceProviderKind
  voiceModel?: string
  apiKey?: string
  tavilyApiKey?: string
  fishAudioApiKey?: string
  fishAudioVoiceId?: string
  fishAudioEnabled?: boolean
}
