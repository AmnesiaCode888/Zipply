import * as ort from 'onnxruntime-web'
import { extractWhisperMel8s, SMART_TURN_FRAMES, SMART_TURN_SAMPLES } from './whisper-mel'

function resolveAssetUrl(relativePath: string): string {
  if (typeof window !== 'undefined' && window.location?.href) {
    return new URL(relativePath, window.location.href).href
  }
  return relativePath
}

export function concatTailSamples(frames: readonly Float32Array[], maxSamples = SMART_TURN_SAMPLES): Float32Array {
  let total = 0
  for (const f of frames) total += f.length
  const targetLen = Math.min(total, maxSamples)
  const out = new Float32Array(targetLen)
  let skip = Math.max(0, total - targetLen)
  let writePos = 0

  for (const f of frames) {
    if (skip >= f.length) {
      skip -= f.length
      continue
    }
    const slice = skip > 0 ? f.subarray(skip) : f
    skip = 0
    out.set(slice, writePos)
    writePos += slice.length
  }
  return out
}

/**
 * Semantic audio-native turn-completion detector powered by Pipecat Smart Turn v3 ONNX.
 * Evaluates trailing 8 seconds of 16 kHz speech on pause onset (~10-20 ms WASM) to avoid
 * cutting users off during mid-thought hesitations.
 */
export class SmartTurnRunner {
  private readonly modelUrl: string
  private readonly wasmPaths: string
  private session: ort.InferenceSession | null = null
  private initPromise: Promise<boolean> | null = null
  private _ready = false
  private _disposed = false

  constructor(options: { modelUrl?: string; wasmPaths?: string } = {}) {
    this.modelUrl = options.modelUrl ?? resolveAssetUrl('./models/wakeword/smart_turn_v3.onnx')
    this.wasmPaths = options.wasmPaths ?? resolveAssetUrl('./ort/')
  }

  get ready(): boolean {
    return this._ready && !this._disposed
  }

  async init(): Promise<boolean> {
    if (this._disposed) return false
    if (this._ready) return true
    if (this.initPromise) return this.initPromise

    this.initPromise = this.loadInternal()
    return this.initPromise
  }

  private async loadInternal(): Promise<boolean> {
    try {
      ort.env.wasm.wasmPaths = this.wasmPaths
      ort.env.wasm.numThreads = 1
      ort.env.wasm.proxy = false

      this.session = await ort.InferenceSession.create(this.modelUrl, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all'
      })
      this._ready = true
      return true
    } catch (err) {
      console.warn('[wakeword] Smart Turn v3 unavailable, using VAD timeout fallback:', err)
      this.initPromise = null
      return false
    }
  }

  async predictCompletion(frames: readonly Float32Array[]): Promise<number | null> {
    if (!this._ready || !this.session || this._disposed) return null
    const tail = concatTailSamples(frames)
    if (tail.length === 0) return null

    const features = extractWhisperMel8s(tail)
    const inputName = this.session.inputNames[0] ?? 'input_features'
    const outName = this.session.outputNames[0] ?? 'logits'
    const tensor = new ort.Tensor('float32', features, [1, 80, SMART_TURN_FRAMES])
    const res = await this.session.run({ [inputName]: tensor })
    const prob = Number((res[outName]?.data as Float32Array | undefined)?.[0] ?? 0)
    return Number.isFinite(prob) ? prob : null
  }

  async dispose(): Promise<void> {
    this._disposed = true
    this._ready = false
    this.initPromise = null
    const s = this.session
    this.session = null
    if (s && typeof (s as unknown as { release?: () => Promise<void> }).release === 'function') {
      await (s as unknown as { release: () => Promise<void> }).release().catch(() => {})
    }
  }
}
