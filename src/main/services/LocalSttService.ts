import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'
import {
  LOCAL_STT_MODEL_CATALOG,
  type LocalSttDownloadProgress,
  type LocalSttModelStatus
} from '../../shared/localSttModels'
import type { VoiceTranscribeResult } from '../../shared/wakeWord'

const DEFAULT_LOCAL_STT_MODEL = 'gigaam-v4-e2e-rnnt'
const WHISPER_TURBO_MODEL = 'deepdml/faster-whisper-large-v3-turbo-ct2'
const STARTUP_TIMEOUT_MS = 120_000
const TRANSCRIBE_TIMEOUT_MS = 30_000

const ALIAS_MAP: Record<string, string> = {
  'local-whisper': DEFAULT_LOCAL_STT_MODEL,
  'gigaam-v4': 'gigaam-v4-e2e-rnnt',
  'gigaam-v4-e2e-rnnt': 'gigaam-v4-e2e-rnnt',
  'gigaam-v4-e2e-ctc': 'gigaam-v4-e2e-ctc',
  'istupakov/gigaam-v4-onnx': 'gigaam-v4-e2e-rnnt',
  'gigaam-v3': 'gigaam-v3-e2e-rnnt',
  'gigaam-v3-e2e-rnnt': 'gigaam-v3-e2e-rnnt',
  'gigaam-v3-e2e-ctc': 'gigaam-v3-e2e-ctc',
  'istupakov/gigaam-v3-onnx': 'gigaam-v3-e2e-rnnt',
  'parakeet-v3': 'nemo-parakeet-tdt-0.6b-v3',
  'nemo-parakeet-tdt-0.6b-v3': 'nemo-parakeet-tdt-0.6b-v3',
  'istupakov/parakeet-tdt-0.6b-v3-onnx': 'nemo-parakeet-tdt-0.6b-v3',
  'faster-whisper-large-v3-turbo': WHISPER_TURBO_MODEL,
  'whisper-large-v3-turbo': WHISPER_TURBO_MODEL,
  'large-v3-turbo': WHISPER_TURBO_MODEL,
  'faster-whisper-small': 'Systran/faster-whisper-small',
  'whisper-small': 'Systran/faster-whisper-small',
  'small': 'Systran/faster-whisper-small',
  'faster-whisper-medium': 'Systran/faster-whisper-medium',
  'whisper-medium': 'Systran/faster-whisper-medium',
  'faster-whisper-base': 'Systran/faster-whisper-base',
  'whisper-base': 'Systran/faster-whisper-base'
}

function findCatalogEntry(rawModel?: string) {
  const trimmed = (rawModel || '').trim()
  const lower = trimmed.toLowerCase()
  const resolved = resolveLocalWhisperModelId(rawModel)
  return LOCAL_STT_MODEL_CATALOG.find(
    (entry) =>
      entry.id === lower ||
      entry.runtimeId.toLowerCase() === resolved.toLowerCase() ||
      entry.repoId.toLowerCase() === lower
  )
}

export function resolveLocalWhisperModelId(rawModel?: string): string {
  const trimmed = (rawModel || '').trim()
  if (!trimmed) return DEFAULT_LOCAL_STT_MODEL
  const lower = trimmed.toLowerCase()
  if (ALIAS_MAP[lower]) return ALIAS_MAP[lower]
  // Cloud-only STT IDs saved previously (e.g. Grok/Gemini/OpenAI) fall back cleanly to local Whisper Turbo
  if (
    lower.includes('grok-stt') ||
    lower.startsWith('google/') ||
    lower.startsWith('openai/') ||
    lower === 'whisper-1' ||
    lower === 'whisper-large-v3'
  ) {
    return DEFAULT_LOCAL_STT_MODEL
  }
  return trimmed
}

function findPythonExecutable(): string {
  const candidates = [
    process.env.ZIPPLY_STT_PYTHON,
    'D:\\tmp\\zipply-ww-venv\\Scripts\\python.exe',
    path.join(process.cwd(), '.venv', 'Scripts', 'python.exe'),
    path.join(process.cwd(), '.venv', 'bin', 'python'),
    process.platform === 'win32' ? 'python.exe' : 'python3'
  ]
  for (const c of candidates) {
    if (!c) continue
    if (!c.includes(path.sep) && !c.includes('/')) return c
    if (existsSync(c)) return c
  }
  return process.platform === 'win32' ? 'python' : 'python3'
}

function findScriptPath(): string {
  const candidates = [
    path.join(process.cwd(), 'scripts', 'local-stt-server.py'),
    path.join(__dirname, '../../scripts/local-stt-server.py'),
    path.join(process.resourcesPath ?? '', 'scripts', 'local-stt-server.py')
  ]
  for (const c of candidates) {
    if (c && existsSync(c)) return c
  }
  return candidates[0]
}

function findModelsDir(userDataDir: string): string {
  const dTmp = 'D:\\tmp\\zipply-ww-data\\models\\stt'
  if (process.env.ZIPPLY_STT_MODELS_DIR) return process.env.ZIPPLY_STT_MODELS_DIR
  if (existsSync(dTmp)) return dTmp
  return path.join(userDataDir, 'stt-models')
}

export interface LocalSttServiceOptions {
  userDataDir: string
  pythonPath?: string
  scriptPath?: string
  modelsDir?: string
}

/**
 * Manages an on-demand, warm local faster-whisper (CUDA/CPU) HTTP sidecar so
 * offline Russian/English speech recognition stays <300ms with zero API cost.
 */
export class LocalSttService {
  private readonly userDataDir: string
  private readonly pythonPath: string
  private readonly scriptPath: string
  private readonly modelsDir: string
  private child: ChildProcess | null = null
  private downloadChild: ChildProcess | null = null
  private downloadPoll: NodeJS.Timeout | null = null
  private activeModel = ''
  private activePort = 0
  private activeToken = ''
  private activeDevice = 'cpu'
  private startPromise: Promise<{ port: number; model: string }> | null = null
  private downloadingRepo = ''
  private downloadPromise: Promise<LocalSttModelStatus[]> | null = null
  private disposed = false

  constructor(options: LocalSttServiceOptions) {
    this.userDataDir = options.userDataDir
    this.pythonPath = options.pythonPath ?? findPythonExecutable()
    this.scriptPath = options.scriptPath ?? findScriptPath()
    this.modelsDir = options.modelsDir ?? findModelsDir(options.userDataDir)
  }

  private resolveInsideModelsDir(subdir: string): string {
    const clean = subdir.trim()
    if (!clean || clean === '.' || clean === '..' || clean.includes('/') || clean.includes('\\') || clean.includes('\0')) {
      throw new Error('Недопустимое имя каталога модели STT.')
    }
    const base = path.resolve(this.modelsDir)
    const target = path.resolve(base, clean)
    const normBase = process.platform === 'win32' ? base.toLowerCase() : base
    const normTarget = process.platform === 'win32' ? target.toLowerCase() : target
    if (!normTarget.startsWith(normBase.endsWith(path.sep) ? normBase : `${normBase}${path.sep}`)) {
      throw new Error('Путь к модели STT выходит за пределы каталога моделей.')
    }
    return target
  }

  private getHfRepoCacheDir(repoId: string): string {
    return this.resolveInsideModelsDir(`models--${repoId.replaceAll('/', '--')}`)
  }

  private getDirSizeBytes(dir: string): number {
    if (!existsSync(dir)) return 0
    let total = 0
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) total += this.getDirSizeBytes(full)
        else if (entry.isFile()) {
          try {
            total += statSync(full).size
          } catch {
            /* ignore */
          }
        }
      }
    } catch {
      /* ignore */
    }
    return total
  }

  private getOnnxModelDir(localFolder: string): string {
    return this.resolveInsideModelsDir(localFolder)
  }

  isModelInstalled(rawModel?: string): boolean {
    const entry = findCatalogEntry(rawModel)
    if (entry?.localFolder) {
      const dir = this.getOnnxModelDir(entry.localFolder)
      if (!existsSync(dir)) return false
      try {
        if (entry.requiredFiles?.length) {
          return entry.requiredFiles.every((file) => existsSync(path.join(dir, file)))
        }
        const files = readdirSync(dir)
        return files.some((f) => f.endsWith('.onnx')) && files.includes('config.json')
      } catch {
        return false
      }
    }

    const runtimeId = entry?.runtimeId ?? resolveLocalWhisperModelId(rawModel)
    const cacheDir = this.getHfRepoCacheDir(runtimeId)
    const snapshotsDir = path.join(cacheDir, 'snapshots')
    if (!existsSync(snapshotsDir)) return false
    try {
      for (const snap of readdirSync(snapshotsDir, { withFileTypes: true })) {
        if (!snap.isDirectory()) continue
        const binPath = path.join(snapshotsDir, snap.name, 'model.bin')
        if (existsSync(binPath)) return true
      }
    } catch {
      return false
    }
    return false
  }

  listModels(): LocalSttModelStatus[] {
    return LOCAL_STT_MODEL_CATALOG.map((entry) => ({
      ...entry,
      installed: this.isModelInstalled(entry.id),
      downloading: this.downloadingRepo === entry.runtimeId
    }))
  }

  async downloadModel(
    rawModelId: string,
    onProgress?: (progress: LocalSttDownloadProgress) => void
  ): Promise<LocalSttModelStatus[]> {
    const catalogEntry = findCatalogEntry(rawModelId)
    if (!catalogEntry) {
      throw new Error('Указанная модель STT отсутствует в каталоге.')
    }
    const runtimeId = catalogEntry.runtimeId
    const repoId = catalogEntry.repoId
    const modelId = catalogEntry.id
    const localFolder = catalogEntry.localFolder
    const totalMb = catalogEntry.sizeMb

    if (this.isModelInstalled(modelId)) {
      onProgress?.({
        modelId,
        repoId,
        status: 'completed',
        percent: 100,
        downloadedMb: totalMb,
        totalMb
      })
      return this.listModels()
    }

    if (this.downloadPromise && this.downloadingRepo === runtimeId) {
      return this.downloadPromise
    }

    if (!existsSync(this.scriptPath)) {
      throw new Error(`Не найден скрипт загрузки STT: ${this.scriptPath}`)
    }

    this.downloadingRepo = runtimeId
    this.downloadPromise = new Promise<LocalSttModelStatus[]>((resolve, reject) => {
      const env = {
        ...process.env,
        PYTHONUNBUFFERED: '1',
        HF_HOME: process.env.HF_HOME || path.join(this.userDataDir, 'hf-cache'),
        HF_HUB_DISABLE_TELEMETRY: '1',
        ZIPPLY_STT_MODELS_DIR: this.modelsDir
      }

      const baselineBytes = this.getDirSizeBytes(path.join(this.modelsDir, 'blobs'))
      const child = spawn(
        this.pythonPath,
        [this.scriptPath, '--download-only', '--model', runtimeId, '--download-root', this.modelsDir],
        { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
      )
      this.downloadChild = child

      let stderrTail = ''
      const poll = setInterval(() => {
        const curBlobs = Math.max(0, this.getDirSizeBytes(path.join(this.modelsDir, 'blobs')) - baselineBytes)
        const curRepo = localFolder
          ? this.getDirSizeBytes(this.getOnnxModelDir(localFolder)) +
            this.getDirSizeBytes(this.getOnnxModelDir(`.tmp-${localFolder}`))
          : this.getDirSizeBytes(this.getHfRepoCacheDir(runtimeId))
        const downloadedMb = Math.round(((curBlobs + curRepo) / (1024 * 1024)) * 10) / 10
        const percent = Math.min(99, Math.max(1, Math.round((downloadedMb / totalMb) * 100)))
        onProgress?.({
          modelId,
          repoId,
          status: 'downloading',
          percent,
          downloadedMb,
          totalMb
        })
      }, 450)
      this.downloadPoll = poll

      child.stderr?.on('data', (c: Buffer) => {
        stderrTail = (stderrTail + c.toString('utf8')).slice(-1200)
      })

      const clearDownloadState = (): void => {
        clearInterval(poll)
        if (this.downloadPoll === poll) this.downloadPoll = null
        if (this.downloadChild === child) this.downloadChild = null
        this.downloadingRepo = ''
        this.downloadPromise = null
      }

      child.on('error', (err) => {
        clearDownloadState()
        onProgress?.({
          modelId,
          repoId,
          status: 'error',
          percent: 0,
          downloadedMb: 0,
          totalMb,
          error: err.message
        })
        reject(new Error(`Ошибка запуска Python для загрузки модели: ${err.message}`))
      })

      child.on('exit', (code) => {
        clearDownloadState()
        if (code === 0 && this.isModelInstalled(modelId)) {
          onProgress?.({
            modelId,
            repoId,
            status: 'completed',
            percent: 100,
            downloadedMb: totalMb,
            totalMb
          })
          resolve(this.listModels())
        } else {
          const msg = stderrTail.trim() || `Код завершения ${code ?? 'unknown'}`
          onProgress?.({
            modelId,
            repoId,
            status: 'error',
            percent: 0,
            downloadedMb: 0,
            totalMb,
            error: msg
          })
          reject(new Error(`Не удалось скачать модель ${modelId}: ${msg.slice(-180)}`))
        }
      })
    })

    return this.downloadPromise
  }

  deleteModel(rawModelId: string): LocalSttModelStatus[] {
    const catalogEntry = findCatalogEntry(rawModelId)
    if (!catalogEntry) {
      throw new Error('Указанная модель STT отсутствует в каталоге.')
    }
    const runtimeId = catalogEntry.runtimeId

    if (this.downloadingRepo === runtimeId) {
      throw new Error('Нельзя удалить модель, пока она скачивается.')
    }

    if (this.activeModel === runtimeId) {
      this.stopChild()
    }

    const targets = catalogEntry?.localFolder
      ? [
          this.getOnnxModelDir(catalogEntry.localFolder),
          this.getOnnxModelDir(`.tmp-${catalogEntry.localFolder}`)
        ]
      : [this.getHfRepoCacheDir(runtimeId)]

    for (const dir of targets) {
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true })
      }
    }

    return this.listModels()
  }

  async ensureRunning(requestedModel?: string): Promise<{ port: number; model: string }> {
    if (this.disposed) throw new Error('Сервис локального распознавания речи остановлен.')
    const catalogEntry = findCatalogEntry(requestedModel)
    const model = catalogEntry?.runtimeId ?? resolveLocalWhisperModelId(requestedModel)
    const safeModel = findCatalogEntry(model)?.runtimeId ?? DEFAULT_LOCAL_STT_MODEL

    if (this.child && this.activePort > 0 && this.activeModel === safeModel && !this.child.killed) {
      return { port: this.activePort, model: safeModel }
    }

    if (this.startPromise) {
      const res = await this.startPromise
      if (this.activeModel === safeModel) return res
    }

    this.stopChild()
    this.startPromise = this.spawnDaemon(safeModel).finally(() => {
      this.startPromise = null
    })
    return this.startPromise
  }

  private spawnDaemon(model: string): Promise<{ port: number; model: string }> {
    if (!existsSync(this.scriptPath)) {
      return Promise.reject(new Error(`Не найден скрипт локального STT: ${this.scriptPath}`))
    }

    return new Promise((resolve, reject) => {
      const token = randomBytes(32).toString('hex')
      const env = {
        ...process.env,
        PYTHONUNBUFFERED: '1',
        HF_HOME: process.env.HF_HOME || 'D:\\tmp\\hf-cache',
        ZIPPLY_STT_MODELS_DIR: this.modelsDir,
        ZIPPLY_STT_AUTH_TOKEN: token
      }

      const child = spawn(
        this.pythonPath,
        [this.scriptPath, '--model', model, '--download-root', this.modelsDir],
        { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
      )
      this.child = child
      this.activeModel = model
      this.activePort = 0
      this.activeToken = token

      let settled = false
      let stderrTail = ''
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        this.stopChild()
        reject(new Error('Таймаут запуска локального Whisper-сервера.'))
      }, STARTUP_TIMEOUT_MS)

      const finishErr = (msg: string) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.stopChild()
        reject(new Error(msg))
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8')
        const match = text.match(/READY\s+port=(\d+)\s+device=(\S+)\s+model=(\S+)/)
        if (match && !settled) {
          settled = true
          clearTimeout(timer)
          this.activePort = Number(match[1])
          this.activeDevice = match[2]
          console.info(`[local-stt] ready port=${this.activePort} device=${this.activeDevice} model=${model}`)
          resolve({ port: this.activePort, model })
        }
      })

      child.stderr?.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1500)
      })

      child.on('error', (err) => {
        finishErr(`Не удалось запустить Python для локального STT (${this.pythonPath}): ${err.message}`)
      })

      child.on('exit', (code) => {
        if (this.child === child) {
          this.child = null
          this.activePort = 0
        }
        if (!settled) {
          finishErr(`Локальный STT завершился (код ${code ?? 'unknown'}): ${stderrTail.trim()}`)
        }
      })
    })
  }

  async transcribeWav(
    wavBuffer: Buffer,
    requestedModel?: string,
    prompt?: string,
    language?: 'ru' | 'en'
  ): Promise<VoiceTranscribeResult> {
    if (!wavBuffer || wavBuffer.length <= 44) {
      throw new Error('Запись слишком короткая для распознавания.')
    }

    const { port, model } = await this.ensureRunning(requestedModel)
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(wavBuffer)], { type: 'audio/wav' }), 'query.wav')
    form.append('model', model)
    if (prompt?.trim()) {
      form.append('prompt', prompt.trim())
    }
    if (language === 'ru' || language === 'en') {
      form.append('language', language)
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TRANSCRIBE_TIMEOUT_MS)
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/v1/audio/transcriptions`, {
        method: 'POST',
        headers: this.activeToken ? { 'X-Zipply-Stt-Token': this.activeToken } : undefined,
        body: form,
        signal: controller.signal
      })
      const raw = await resp.text()
      if (!resp.ok) {
        throw new Error(`Ошибка локального STT (${resp.status}): ${raw.slice(0, 200)}`)
      }
      const parsed = JSON.parse(raw) as { text?: unknown }
      const text = typeof parsed.text === 'string' ? parsed.text.trim() : ''
      return {
        text,
        model: `${model} (${this.activeDevice})`,
        protocol: 'local_whisper'
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error('Таймаут локального распознавания речи.')
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  private stopChild(): void {
    if (!this.child) return
    try {
      this.child.kill()
    } catch {
      /* ignore */
    }
    this.child = null
    this.activePort = 0
    this.activeToken = ''
    this.activeModel = ''
  }

  dispose(): void {
    this.disposed = true
    this.stopChild()
    if (this.downloadPoll) {
      clearInterval(this.downloadPoll)
      this.downloadPoll = null
    }
    if (this.downloadChild) {
      try {
        this.downloadChild.kill()
      } catch {
        /* ignore */
      }
      this.downloadChild = null
    }
  }
}
