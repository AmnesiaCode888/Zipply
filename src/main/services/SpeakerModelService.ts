import * as fs from 'fs'
import * as fsp from 'fs/promises'
import * as path from 'path'
import type { SpeakerModelDownloadProgress, SpeakerModelStatus } from '../../shared/wakeWord'

const SPEAKER_MODEL_FILE = '3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx'
const SPEAKER_MODEL_URL =
  `https://huggingface.co/csukuangfj/speaker-embedding-models/resolve/main/${SPEAKER_MODEL_FILE}`
const SPEAKER_MODEL_DISPLAY = 'CAM++ Voiceprint'
const SPEAKER_MODEL_APPROX_MB = 28

/**
 * Manages downloading and serving the local ONNX speaker verification model (CAM++).
 */
export class SpeakerModelService {
  private readonly modelsDir: string
  private readonly modelPath: string
  private downloading = false
  private progressPercent = 0
  private downloadPromise: Promise<SpeakerModelStatus> | null = null

  constructor(options: { userDataDir: string; modelsDir?: string }) {
    this.modelsDir = options.modelsDir ?? path.join(options.userDataDir, 'speaker-models')
    this.modelPath = path.join(this.modelsDir, SPEAKER_MODEL_FILE)
  }

  public isInstalled(): boolean {
    try {
      const stat = fs.statSync(this.modelPath)
      return stat.isFile() && stat.size > 1_000_000
    } catch {
      return false
    }
  }

  public getStatus(): SpeakerModelStatus {
    return {
      installed: this.isInstalled(),
      downloading: this.downloading,
      progressPercent: this.isInstalled() ? 100 : this.progressPercent,
      modelName: SPEAKER_MODEL_DISPLAY,
      sizeMb: SPEAKER_MODEL_APPROX_MB
    }
  }

  public async readModelBytes(): Promise<Uint8Array | null> {
    if (!this.isInstalled()) return null
    try {
      const buf = await fsp.readFile(this.modelPath)
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    } catch {
      return null
    }
  }

  public async downloadModel(
    onProgress?: (progress: SpeakerModelDownloadProgress) => void
  ): Promise<SpeakerModelStatus> {
    if (this.isInstalled()) {
      const status = this.getStatus()
      onProgress?.({ status: 'ready', percent: 100 })
      return status
    }
    if (this.downloadPromise) {
      return this.downloadPromise
    }

    this.downloading = true
    this.progressPercent = 1
    onProgress?.({ status: 'downloading', percent: 1 })

    this.downloadPromise = (async () => {
      const tmpPath = `${this.modelPath}.tmp`
      try {
        await fsp.mkdir(this.modelsDir, { recursive: true })
        const res = await fetch(SPEAKER_MODEL_URL, { redirect: 'follow' })
        if (!res.ok || !res.body) {
          throw new Error(`Не удалось скачать модель голоса (HTTP ${res.status}).`)
        }
        const totalBytes = Number(res.headers.get('content-length') || '0') || SPEAKER_MODEL_APPROX_MB * 1024 * 1024
        const reader = res.body.getReader()
        const chunks: Uint8Array[] = []
        let received = 0
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (value && value.byteLength > 0) {
            chunks.push(value)
            received += value.byteLength
            const pct = Math.min(99, Math.max(1, Math.round((received / totalBytes) * 100)))
            if (pct !== this.progressPercent) {
              this.progressPercent = pct
              onProgress?.({ status: 'downloading', percent: pct })
            }
          }
        }
        await fsp.writeFile(tmpPath, Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))))
        await fsp.rename(tmpPath, this.modelPath)
        this.downloading = false
        this.progressPercent = 100
        onProgress?.({ status: 'ready', percent: 100 })
        return this.getStatus()
      } catch (err) {
        await fsp.rm(tmpPath, { force: true }).catch(() => {})
        this.downloading = false
        this.progressPercent = 0
        const message = err instanceof Error ? err.message : 'Ошибка загрузки модели голоса.'
        onProgress?.({ status: 'error', percent: 0, error: message })
        throw err
      } finally {
        this.downloadPromise = null
      }
    })()

    return this.downloadPromise
  }
}
