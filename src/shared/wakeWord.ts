export const STT_MISSING_COMPONENT = 'Модуль голосового ввода отсутствует. Переустановите Zipply.'
export const STT_MISSING_MODEL = 'Модель распознавания речи не скачана. Скачайте её в настройках голоса.'

export const VOICE_TRANSCRIBE_CHANNEL = 'voice:transcribe'
export const VOICE_WARMUP_CHANNEL = 'voice:warmup'
export const VOICE_STT_MODELS_CHANNEL = 'voice:sttModels'
export const VOICE_STT_DOWNLOAD_CHANNEL = 'voice:downloadSttModel'
export const VOICE_STT_DELETE_CHANNEL = 'voice:deleteSttModel'
export const VOICE_STT_PROGRESS_CHANNEL = 'voice:sttDownloadProgress'
export type VoiceRecognitionProtocol = 'local_whisper'

export const DICTATION_LANGUAGES = {
  ru: 'Русский', en: 'Английский', auto: 'Автоопределение',
  az: 'Азербайджанский', ar: 'Арабский', hy: 'Армянский', be: 'Белорусский',
  bg: 'Болгарский', hu: 'Венгерский', vi: 'Вьетнамский', el: 'Греческий',
  da: 'Датский', he: 'Иврит', id: 'Индонезийский', es: 'Испанский',
  it: 'Итальянский', kk: 'Казахский', zh: 'Китайский', ko: 'Корейский',
  lv: 'Латышский', lt: 'Литовский', de: 'Немецкий', nl: 'Нидерландский',
  no: 'Норвежский', pl: 'Польский', pt: 'Португальский', ro: 'Румынский',
  sr: 'Сербский', sk: 'Словацкий', sl: 'Словенский', th: 'Тайский',
  tr: 'Турецкий', uk: 'Украинский', fi: 'Финский', fr: 'Французский',
  hi: 'Хинди', hr: 'Хорватский', cs: 'Чешский', sv: 'Шведский',
  et: 'Эстонский', ja: 'Японский'
} as const

export type DictationLanguage = keyof typeof DICTATION_LANGUAGES
export type VoiceRecognitionLanguage = Exclude<DictationLanguage, 'auto'>

export function isRecognitionLanguage(value: unknown): value is VoiceRecognitionLanguage {
  return typeof value === 'string' && value !== 'auto' &&
    Object.prototype.hasOwnProperty.call(DICTATION_LANGUAGES, value)
}

export function supportsLanguage(id: string, language?: DictationLanguage): boolean {
  if (!language || language === 'auto' || language === 'ru') return true
  if (language === 'en') return id !== 'gigaam-v3'
  return id.startsWith('faster-whisper-')
}

export interface VoiceTranscribeRequest {
  audioBase64: string
  mimeType: 'audio/wav'
  prompt?: string
  preferLocal?: boolean
  language?: VoiceRecognitionLanguage
}

export interface VoiceTranscribeResult {
  text: string
  model: string
  protocol: VoiceRecognitionProtocol
}
