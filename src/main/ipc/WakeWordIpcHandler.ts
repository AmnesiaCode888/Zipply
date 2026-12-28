import { ipcMain } from 'electron'
import type { LocalSttDownloadProgress, LocalSttModelStatus } from '../../shared/localSttModels'
import {
  VOICE_STT_DELETE_CHANNEL,
  VOICE_STT_DOWNLOAD_CHANNEL,
  VOICE_STT_MODELS_CHANNEL,
  VOICE_STT_PROGRESS_CHANNEL,
  VOICE_TRANSCRIBE_CHANNEL,
  VOICE_WARMUP_CHANNEL,
  isRecognitionLanguage,
  type VoiceTranscribeRequest,
  type VoiceTranscribeResult,
} from '../../shared/wakeWord'
import type { LocalSttService } from '../services/LocalSttService'
import type { SpeechRecognitionService } from '../services/SpeechRecognitionService'
import { requireMainFrame } from './agentIpcTypes'

const MAX_AUDIO_BASE64_CHARS = 12 * 1024 * 1024 // ~9 MB WAV limit (~4.5 min @ 16 kHz PCM16)

function isValidTranscribePayload(value: unknown): value is VoiceTranscribeRequest {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<VoiceTranscribeRequest>
  return (
    candidate.mimeType === 'audio/wav' &&
    typeof candidate.audioBase64 === 'string' &&
    candidate.audioBase64.length > 0 &&
    candidate.audioBase64.length <= MAX_AUDIO_BASE64_CHARS &&
    (candidate.prompt === undefined || (typeof candidate.prompt === 'string' && candidate.prompt.length <= 2048)) &&
    (candidate.preferLocal === undefined || typeof candidate.preferLocal === 'boolean') &&
    (candidate.language === undefined || isRecognitionLanguage(candidate.language))
  )
}

export class WakeWordIpcHandler {
  constructor(
    private readonly speechRecognition?: SpeechRecognitionService,
    private readonly localStt?: LocalSttService,
  ) {}

  public register(): void {
    if (typeof ipcMain.handle === 'function') {
      ipcMain.handle(
        VOICE_WARMUP_CHANNEL,
        async (event): Promise<{ ready: boolean; installed?: boolean }> => {
          requireMainFrame(event)
          if (!this.speechRecognition) return { ready: false }
          const res = await this.speechRecognition.warmup()
          return { ready: res.ready, installed: res.installed }
        }
      )

      ipcMain.handle(VOICE_STT_MODELS_CHANNEL, (event): LocalSttModelStatus[] => {
        requireMainFrame(event)
        return this.localStt ? this.localStt.listModels() : []
      })

      ipcMain.handle(
        VOICE_STT_DOWNLOAD_CHANNEL,
        async (event, modelId: unknown): Promise<LocalSttModelStatus[]> => {
          requireMainFrame(event)
          if (!this.localStt) {
            throw new Error('Локальный менеджер моделей недоступен.')
          }
          if (typeof modelId !== 'string' || !modelId.trim()) {
            throw new Error('Укажите модель для загрузки.')
          }
          return this.localStt.downloadModel(modelId.trim(), (progress: LocalSttDownloadProgress) => {
            if (!event.sender.isDestroyed()) {
              event.sender.send(VOICE_STT_PROGRESS_CHANNEL, progress)
            }
          })
        }
      )

      ipcMain.handle(
        VOICE_STT_DELETE_CHANNEL,
        (event, modelId: unknown): LocalSttModelStatus[] => {
          requireMainFrame(event)
          if (!this.localStt) {
            throw new Error('Локальный менеджер моделей недоступен.')
          }
          if (typeof modelId !== 'string' || !modelId.trim()) {
            throw new Error('Укажите модель для удаления.')
          }
          return this.localStt.deleteModel(modelId.trim())
        }
      )

      ipcMain.handle(VOICE_TRANSCRIBE_CHANNEL, async (event, payload: unknown): Promise<VoiceTranscribeResult> => {
        requireMainFrame(event)
        if (!this.speechRecognition) {
          throw new Error('Сервис распознавания речи не инициализирован.')
        }
        if (!isValidTranscribePayload(payload)) {
          throw new Error('Некорректные аудиоданные для распознавания речи.')
        }
        const wavBuffer = Buffer.from(payload.audioBase64, 'base64')
        const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() || undefined : undefined
        return this.speechRecognition.transcribeWav(
          wavBuffer,
          prompt,
          payload.preferLocal || payload.language
            ? { ...(payload.preferLocal ? { preferLocal: true } : {}), ...(payload.language ? { language: payload.language } : {}) }
            : undefined
        )
      })
    }
  }
}
