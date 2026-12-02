export const WAKE_WORD_CHANNEL = 'wake-word'
export const VOICE_TRANSCRIBE_CHANNEL = 'voice:transcribe'
export const VOICE_WARMUP_CHANNEL = 'voice:warmup'
export const VOICE_STT_MODELS_CHANNEL = 'voice:sttModels'
export const VOICE_STT_DOWNLOAD_CHANNEL = 'voice:downloadSttModel'
export const VOICE_STT_DELETE_CHANNEL = 'voice:deleteSttModel'
export const VOICE_STT_PROGRESS_CHANNEL = 'voice:sttDownloadProgress'
export const VOICE_SPEAKER_STATUS_CHANNEL = 'voice:speakerStatus'
export const VOICE_SPEAKER_DOWNLOAD_CHANNEL = 'voice:speakerDownload'
export const VOICE_SPEAKER_PROGRESS_CHANNEL = 'voice:speakerDownloadProgress'
export const VOICE_SPEAKER_MODEL_BYTES_CHANNEL = 'voice:speakerModelBytes'

export interface SpeakerModelStatus {
  installed: boolean
  downloading: boolean
  progressPercent: number
  modelName: string
  sizeMb: number
}

export interface SpeakerModelDownloadProgress {
  status: 'downloading' | 'ready' | 'error'
  percent: number
  error?: string
}

export interface WakeWordDetectionEvent {
  phrase: string
  score: number
  threshold: number
  timestamp: number
}

export type VoiceRecognitionProtocol =
  | 'local_whisper'
  | 'transcriptions'
  | 'openrouter_transcriptions'
  | 'chat_input_audio'

export type VoiceRecognitionLanguage = 'ru' | 'en'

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
