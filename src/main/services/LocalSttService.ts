import { STT_MISSING_COMPONENT } from '../../shared/wakeWord'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  LOCAL_STT_MODEL_CATALOG,
  type LocalSttDownloadProgress,
  type LocalSttModelStatus
} from '../../shared/localSttModels'
import { isRecognitionLanguage, type VoiceRecognitionLanguage, type VoiceTranscribeResult } from '../../shared/wakeWord'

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

const ONNX_ASR_GIT_SPEC =
  'onnx-asr @ git+https://github.com/istupakov/onnx-asr@0f2e6efc380e4eeef6f63df97fff3f7cc6813cff'
const ONNX_ASR_ARCHIVE_SPEC =
  'onnx-asr @ https://github.com/istupakov/onnx-asr/archive/0f2e6efc380e4eeef6f63df97fff3f7cc6813cff.tar.gz'
const STT_PIP_PACKAGES = ['faster-whisper', ONNX_ASR_GIT_SPEC, 'huggingface-hub', 'onnxruntime', 'soundfile']
const STT_PIP_PACKAGES_ARCHIVE = ['faster-whisper', ONNX_ASR_ARCHIVE_SPEC, 'huggingface-hub', 'onnxruntime', 'soundfile']

function getManagedVenvDir(userDataDir: string): string {
  return path.join(userDataDir, 'stt-venv')
}

function getVenvPythonPath(venvDir: string): string {
  return process.platform === 'win32'
    ? path.join(venvDir, 'Scripts', 'python.exe')
    : path.join(venvDir, 'bin', 'python')
}

function isCommandName(p: string): boolean {
  return !p.includes(path.sep) && !p.includes('/')
}

function canExecute(exe: string, args: string[] = ['--version'], timeoutMs = 4000): boolean {
  if (!exe) return false
  if (!isCommandName(exe) && !existsSync(exe)) return false
  try {
    const res = spawnSync(exe, args, { stdio: 'ignore', windowsHide: true, timeout: timeoutMs })
    return !res.error && res.status === 0
  } catch {
    return false
  }
}

function hasRequiredSttPackages(pythonExe: string, isOnnxModel: boolean): boolean {
  const checkCode = isOnnxModel
    ? "import onnx_asr, onnxruntime, soundfile, numpy as np, onnx_asr.preprocessors; from importlib.resources import files; from onnx_asr.loader import create_asr_resolver; fb = np.load(str(files(onnx_asr.preprocessors).joinpath('data').joinpath('fbanks.npz'))); assert 'gigaam_v4' in fb.keys(); create_asr_resolver('gigaam-v4-e2e-rnnt', offline=True)"
    : 'import faster_whisper, huggingface_hub, soundfile'
  return canExecute(pythonExe, ['-c', checkCode], 12000)
}

function getSystemPythonCandidates(userDataDir: string): string[] {
  const localAppData = process.env.LOCALAPPDATA || ''
  const winExtra =
    process.platform === 'win32'
      ? [
          localAppData ? path.join(localAppData, 'Programs', 'Python', 'Python311', 'python.exe') : '',
          localAppData ? path.join(localAppData, 'Programs', 'Python', 'Python312', 'python.exe') : '',
          localAppData ? path.join(localAppData, 'Programs', 'Python', 'Python310', 'python.exe') : '',
          localAppData ? path.join(localAppData, 'Programs', 'Python', 'Python313', 'python.exe') : '',
          'C:\\Python311\\python.exe',
          'C:\\Python312\\python.exe',
          'python.exe',
          'python'
        ]
      : ['/usr/bin/python3', '/usr/local/bin/python3', 'python3', 'python']

  return [
    process.env.ZIPPLY_STT_PYTHON || '',
    getVenvPythonPath(getManagedVenvDir(userDataDir)),
    'D:\\tmp\\zipply-ww-venv\\Scripts\\python.exe',
    path.join(process.cwd(), '.venv', 'Scripts', 'python.exe'),
    path.join(process.cwd(), '.venv', 'bin', 'python'),
    ...winExtra
  ].filter(Boolean)
}

function findUvExecutable(): string | null {
  const home = os.homedir()
  const localAppData = process.env.LOCALAPPDATA || ''
  const candidates =
    process.platform === 'win32'
      ? [
          'uv.exe',
          'uv',
          path.join(home, '.local', 'bin', 'uv.exe'),
          localAppData ? path.join(localAppData, 'hermes', 'bin', 'uv.exe') : '',
          path.join(home, '.cargo', 'bin', 'uv.exe')
        ]
      : [
          'uv',
          path.join(home, '.local', 'bin', 'uv'),
          path.join(home, '.cargo', 'bin', 'uv'),
          '/usr/local/bin/uv'
        ]
  for (const c of candidates) {
    if (c && canExecute(c, ['--version'])) return c
  }
  return null
}

function runProcessAsync(exe: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    let stderrTail = ''
    child.stderr?.on('error', err => { stderrTail = err.message })
    child.stderr?.on('data', (c: Buffer) => {
      stderrTail = (stderrTail + c.toString('utf8')).slice(-1200)
    })
    child.on('error', (err) => reject(err))
    child.on('exit', (code) => {
      if (code === 0) resolve()
      else reject(new Error(stderrTail.trim() || `Код завершения ${code ?? 'unknown'}`))
    })
  })
}

function findScriptPath(): string {
  // A packaged app ships the Python entry point outside app.asar. A standalone
  // build has it beside the main bundle, independent of the launch directory.
  const relative = 'scripts/local-stt-server.py'
  const bundled = path.join(__dirname, relative)
  const resources = process.resourcesPath && path.join(process.resourcesPath, relative)
  if (resources && existsSync(resources)) return resources
  if (existsSync(bundled)) return bundled
  return path.join(__dirname, '../..', relative)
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
  private readonly explicitPythonPath?: string
  private verifiedPythonPath = ''
  private bootstrapPromise: Promise<string> | null = null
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
    this.explicitPythonPath = options.pythonPath
    this.scriptPath = options.scriptPath ?? findScriptPath()
    this.modelsDir = options.modelsDir ?? findModelsDir(options.userDataDir)
  }

  private async ensurePythonReady(isOnnxModel: boolean): Promise<string> {
    if (this.explicitPythonPath) return this.explicitPythonPath

    if (
      this.verifiedPythonPath &&
      canExecute(this.verifiedPythonPath) &&
      hasRequiredSttPackages(this.verifiedPythonPath, isOnnxModel)
    ) {
      return this.verifiedPythonPath
    }

    for (const candidate of getSystemPythonCandidates(this.userDataDir)) {
      if (canExecute(candidate) && hasRequiredSttPackages(candidate, isOnnxModel)) {
        this.verifiedPythonPath = candidate
        return candidate
      }
    }

    if (this.bootstrapPromise) {
      return this.bootstrapPromise
    }

    this.bootstrapPromise = this.bootstrapManagedVenv(isOnnxModel).finally(() => {
      this.bootstrapPromise = null
    })
    return this.bootstrapPromise
  }

  private async bootstrapManagedVenv(isOnnxModel: boolean): Promise<string> {
    const venvDir = getManagedVenvDir(this.userDataDir)
    const venvPython = getVenvPythonPath(venvDir)
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PYTHONUNBUFFERED: '1',
      PIP_DISABLE_PIP_VERSION_CHECK: '1'
    }

    if (!canExecute(venvPython)) {
      mkdirSync(path.dirname(venvDir), { recursive: true })
      const uv = findUvExecutable()
      if (uv) {
        try {
          await runProcessAsync(uv, ['venv', '--python', '3.11', venvDir], env)
        } catch {
          await runProcessAsync(uv, ['venv', venvDir], env)
        }
      } else {
        const sysPython = getSystemPythonCandidates(this.userDataDir).find((c) => canExecute(c))
        if (!sysPython) {
          throw new Error(
            'Не найден Python 3.10+ или uv для локального распознавания речи. Установите Python (python.org) или uv (astral.sh/uv) и нажмите «Повторить».'
          )
        }
        await runProcessAsync(sysPython, ['-m', 'venv', venvDir], env)
      }
    }

    if (!hasRequiredSttPackages(venvPython, isOnnxModel)) {
      const uv = findUvExecutable()
      const archiveEnv: NodeJS.ProcessEnv = {
        ...env,
        SETUPTOOLS_SCM_PRETEND_VERSION: '0.10.0',
        SETUPTOOLS_SCM_PRETEND_VERSION_FOR_ONNX_ASR: '0.10.0'
      }
      if (uv) {
        try {
          await runProcessAsync(uv, ['pip', 'install', '--python', venvPython, '--reinstall', ...STT_PIP_PACKAGES], env)
        } catch {
          await runProcessAsync(
            uv,
            ['pip', 'install', '--python', venvPython, '--reinstall', ...STT_PIP_PACKAGES_ARCHIVE],
            archiveEnv
          )
        }
      } else {
        try {
          await runProcessAsync(
            venvPython,
            ['-m', 'pip', 'install', '--force-reinstall', '--no-deps', ONNX_ASR_GIT_SPEC],
            env
          )
        } catch {
          /* fall through to full install */
        }
        if (!hasRequiredSttPackages(venvPython, isOnnxModel)) {
          try {
            await runProcessAsync(venvPython, ['-m', 'pip', 'install', '--upgrade', ...STT_PIP_PACKAGES], env)
          } catch {
            await runProcessAsync(
              venvPython,
              ['-m', 'pip', 'install', '--upgrade', ...STT_PIP_PACKAGES_ARCHIVE],
              archiveEnv
            )
          }
        }
      }
    }

    if (!canExecute(venvPython) || !hasRequiredSttPackages(venvPython, isOnnxModel)) {
      throw new Error('Не удалось подготовить Python-окружение для локального распознавания речи.')
    }

    this.verifiedPythonPath = venvPython
    return venvPython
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
    if (this.disposed) throw new Error('Сервис локального распознавания речи остановлен.')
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

    if (this.downloadPromise) {
      if (this.downloadingRepo === runtimeId) return this.downloadPromise
      throw new Error('Дождитесь завершения загрузки предыдущей модели.')
    }

    if (!existsSync(this.scriptPath)) {
      throw new Error(STT_MISSING_COMPONENT)
    }

    this.downloadingRepo = runtimeId
    this.downloadPromise = (async () => {
      onProgress?.({
        modelId,
        repoId,
        status: 'downloading',
        percent: 1,
        downloadedMb: 0,
        totalMb
      })

      let pythonExe: string
      try {
        pythonExe = await this.ensurePythonReady(Boolean(localFolder))
        if (this.disposed) throw new Error('Сервис локального распознавания речи остановлен.')
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        this.downloadingRepo = ''
        this.downloadPromise = null
        onProgress?.({
          modelId,
          repoId,
          status: 'error',
          percent: 0,
          downloadedMb: 0,
          totalMb,
          error: message
        })
        throw err instanceof Error ? err : new Error(message)
      }

      return new Promise<LocalSttModelStatus[]>((resolve, reject) => {
        const env = {
          ...process.env,
          PYTHONUNBUFFERED: '1',
          HF_HOME: process.env.HF_HOME || path.join(this.userDataDir, 'hf-cache'),
          HF_HUB_DISABLE_TELEMETRY: '1',
          ZIPPLY_STT_MODELS_DIR: this.modelsDir
        }

        const baselineBytes = this.getDirSizeBytes(path.join(this.modelsDir, 'blobs'))
        const child = spawn(
          pythonExe,
          [this.scriptPath, '--download-only', '--model', runtimeId, '--download-root', this.modelsDir],
          { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }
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

      child.stderr?.on('error', err => { stderrTail = err.message })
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
        this.verifiedPythonPath = ''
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
    })()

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

  private async spawnDaemon(model: string): Promise<{ port: number; model: string }> {
    if (!existsSync(this.scriptPath)) {
      throw new Error(STT_MISSING_COMPONENT)
    }

    const isOnnxModel = Boolean(findCatalogEntry(model)?.localFolder)
    const pythonExe = await this.ensurePythonReady(isOnnxModel)
    if (this.disposed) throw new Error('Сервис локального распознавания речи остановлен.')

    return new Promise((resolve, reject) => {
      const token = randomBytes(32).toString('hex')
      const env = {
        ...process.env,
        PYTHONUNBUFFERED: '1',
        HF_HOME: process.env.HF_HOME || path.join(this.userDataDir, 'hf-cache'),
        ZIPPLY_STT_MODELS_DIR: this.modelsDir,
        ZIPPLY_STT_AUTH_TOKEN: token
      }

      const child = spawn(
        pythonExe,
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

      let startupText = ''
      child.stdout?.on('error', err => finishErr(`Ошибка связи с локальным STT: ${err.message}`))
      child.stderr?.on('error', err => { stderrTail = err.message })
      child.stdout?.on('data', (chunk: Buffer) => {
        if (settled) return
        startupText = (startupText + chunk.toString('utf8')).slice(-4096)
        const match = startupText.match(/READY\s+port=(\d+)\s+device=(\S+)\s+model=(\S+)/)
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
        finishErr(`Не удалось запустить Python для локального STT (${pythonExe}): ${err.message}`)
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
    language?: VoiceRecognitionLanguage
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
    if (isRecognitionLanguage(language)) {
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
