import { supportsLanguage, type VoiceRecognitionLanguage, type VoiceTranscribeResult } from '../../shared/wakeWord'
import type { LocalSttService } from './LocalSttService'

export interface SpeechRecognitionConfig {
  voiceModel: string
}

/**
 * Local-only speech recognition service backed by installed Whisper / GigaAM / Parakeet models.
 */
export class SpeechRecognitionService {
  constructor(
    private readonly getConfig: () => SpeechRecognitionConfig,
    private readonly localStt?: LocalSttService
  ) {}

  private resolveInstalledLocalModel(requestedModel: string, language?: VoiceRecognitionLanguage): string | null {
    if (!this.localStt) return null
    if (supportsLanguage(requestedModel, language) && this.localStt.isModelInstalled(requestedModel)) return requestedModel
    return this.localStt.listModels().find(m => m.installed && supportsLanguage(m.id, language))?.id ?? null
  }

  async warmup(): Promise<{ ready: boolean; mode: 'local'; installed: boolean }> {
    if (!this.localStt) return { ready: false, mode: 'local', installed: false }
    const localModel = this.resolveInstalledLocalModel(this.getConfig().voiceModel)
    if (!localModel) return { ready: false, mode: 'local', installed: false }
    await this.localStt.ensureRunning(localModel)
    return { ready: true, mode: 'local', installed: true }
  }

  async transcribeWav(
    wavBuffer: Buffer,
    prompt?: string,
    opts?: { preferLocal?: boolean; language?: VoiceRecognitionLanguage }
  ): Promise<VoiceTranscribeResult> {
    if (!wavBuffer || wavBuffer.length <= 44) {
      throw new Error('Запись слишком короткая для распознавания.')
    }
    if (!this.localStt) {
      throw new Error('Локальный сервис распознавания речи не подключён.')
    }
    const localModel = this.resolveInstalledLocalModel(this.getConfig().voiceModel, opts?.language)
    if (!localModel) {
      throw new Error('Нет установленной локальной модели распознавания речи.')
    }
    return this.localStt.transcribeWav(wavBuffer, localModel, prompt, opts?.language)
  }
}
