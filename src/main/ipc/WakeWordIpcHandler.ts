import { ipcMain } from 'electron'
import type { LocalSttDownloadProgress, LocalSttModelStatus } from '../../shared/localSttModels'
import {
  VOICE_SPEAKER_DOWNLOAD_CHANNEL,
  VOICE_SPEAKER_MODEL_BYTES_CHANNEL,
  VOICE_SPEAKER_PROGRESS_CHANNEL,
  VOICE_SPEAKER_STATUS_CHANNEL,
  VOICE_STT_DELETE_CHANNEL,
  VOICE_STT_DOWNLOAD_CHANNEL,
  VOICE_STT_MODELS_CHANNEL,
  VOICE_STT_PROGRESS_CHANNEL,
  VOICE_TRANSCRIBE_CHANNEL,
  VOICE_WARMUP_CHANNEL,
  WAKE_WORD_CHANNEL,
  type SpeakerModelDownloadProgress,
  type SpeakerModelStatus,
  type VoiceTranscribeRequest,
  type VoiceTranscribeResult,
  type WakeWordDetectionEvent
} from '../../shared/wakeWord'
import type { SpeakerModelService } from '../services/SpeakerModelService'
import type { LocalSttService } from '../services/LocalSttService'
import type { SpeechRecognitionService } from '../services/SpeechRecognitionService'
import { requireMainFrame } from './agentIpcTypes'

const MAX_AUDIO_BASE64_CHARS = 12 * 1024 * 1024 // ~9 MB WAV limit (~4.5 min @ 16 kHz PCM16)

function isValidWakeWordPayload(value: unknown): value is WakeWordDetectionEvent {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<WakeWordDetectionEvent>
  return (
    typeof candidate.phrase === 'string' &&
    candidate.phrase.length > 0 &&
    typeof candidate.score === 'number' &&
    Number.isFinite(candidate.score) &&
    typeof candidate.threshold === 'number' &&
    Number.isFinite(candidate.threshold) &&
    typeof candidate.timestamp === 'number' &&
    Number.isFinite(candidate.timestamp)
  )
}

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
    (candidate.language === undefined || candidate.language === 'ru' || candidate.language === 'en')
  )
}

export class WakeWordIpcHandler {
  private lastDetection: WakeWordDetectionEvent | null = null

  constructor(
    private readonly speechRecognition?: SpeechRecognitionService,
    private readonly localStt?: LocalSttService,
    private readonly speakerModel?: SpeakerModelService
  ) {}

  public register(onDetected?: (payload: WakeWordDetectionEvent) => void): void {
    ipcMain.on(WAKE_WORD_CHANNEL, (event, payload: unknown) => {
      try {
        requireMainFrame(event)
      } catch {
        return
      }
      if (!isValidWakeWordPayload(payload)) return
      this.lastDetection = payload
      onDetected?.(payload)
    })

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

      ipcMain.handle(VOICE_SPEAKER_STATUS_CHANNEL, (event): SpeakerModelStatus => {
        requireMainFrame(event)
        return this.speakerModel
          ? this.speakerModel.getStatus()
          : { installed: false, downloading: false, progressPercent: 0, modelName: 'CAM++ Voiceprint', sizeMb: 28 }
      })

      ipcMain.handle(VOICE_SPEAKER_DOWNLOAD_CHANNEL, async (event): Promise<SpeakerModelStatus> => {
        requireMainFrame(event)
        if (!this.speakerModel) {
          throw new Error('Сервис модели голоса недоступен.')
        }
        return this.speakerModel.downloadModel((progress: SpeakerModelDownloadProgress) => {
          if (!event.sender.isDestroyed()) {
            event.sender.send(VOICE_SPEAKER_PROGRESS_CHANNEL, progress)
          }
        })
      })

      ipcMain.handle(VOICE_SPEAKER_MODEL_BYTES_CHANNEL, async (event): Promise<Uint8Array | null> => {
        requireMainFrame(event)
        return this.speakerModel ? this.speakerModel.readModelBytes() : null
      })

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

  public getLastDetection(): WakeWordDetectionEvent | null {
    return this.lastDetection
  }
}
