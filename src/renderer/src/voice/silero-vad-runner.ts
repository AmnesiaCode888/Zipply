import * as ort from 'onnxruntime-web'
import { WAKE_WORD_SAMPLE_RATE } from './wakeword-engine'

const SILERO_CHUNK_SAMPLES = 512 // 32 ms @ 16 kHz (native Silero VAD frame size)
const STATE_SIZE = 2 * 1 * 64 // [2, 1, 64]

function resolveAssetUrl(relativePath: string): string {
  if (typeof window !== 'undefined' && window.location?.href) {
    return new URL(relativePath, window.location.href).href
  }
  return relativePath
}

/**
 * Streaming Silero VAD ONNX runner operating on 16 kHz mono frames via 512-sample
 * (32 ms) RNN steps and preserving hidden state across chunks.
 */
export class SileroVadRunner {
  private readonly modelUrl: string
  private readonly wasmPaths: string
  private session: ort.InferenceSession | null = null
  private initPromise: Promise<void> | null = null
  private _ready = false
  private _disposed = false

  private h = new Float32Array(STATE_SIZE)
  private c = new Float32Array(STATE_SIZE)
  private srTensor: ort.Tensor | null = null
  private remainder: Float32Array = new Float32Array(0)
  private lastProb = 0

  constructor(options: { modelUrl?: string; wasmPaths?: string } = {}) {
    this.modelUrl = options.modelUrl ?? resolveAssetUrl('./models/wakeword/silero_vad.onnx')
    this.wasmPaths = options.wasmPaths ?? resolveAssetUrl('./ort/')
  }

  get ready(): boolean {
    return this._ready && !this._disposed
  }

  async init(): Promise<void> {
    if (this._disposed || this._ready) return
    if (this.initPromise) return this.initPromise

    this.initPromise = this.loadInternal().catch((err) => {
      this.initPromise = null
      throw err
    })
    return this.initPromise
  }

  private async loadInternal(): Promise<void> {
    ort.env.wasm.wasmPaths = this.wasmPaths
    ort.env.wasm.numThreads = 1
    ort.env.wasm.proxy = false

    this.session = await ort.InferenceSession.create(this.modelUrl, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all'
    })
    this.srTensor = new ort.Tensor('int64', BigInt64Array.from([BigInt(WAKE_WORD_SAMPLE_RATE)]), [])
    this.reset()
    this._ready = true
  }

  reset(): void {
    this.h.fill(0)
    this.c.fill(0)
    this.remainder = new Float32Array(0)
    this.lastProb = 0
  }

  async processAudio(samples: Float32Array): Promise<number> {
    if (!this._ready || !this.session || !this.srTensor || samples.length === 0) {
      return this.lastProb
    }

    let combined: Float32Array
    if (this.remainder.length > 0) {
      combined = new Float32Array(this.remainder.length + samples.length)
      combined.set(this.remainder, 0)
      combined.set(samples, this.remainder.length)
    } else {
      combined = samples
    }

    let maxProb = 0
    let ranStep = false
    let offset = 0

    while (offset + SILERO_CHUNK_SAMPLES <= combined.length) {
      if (this._disposed) return 0
      const chunk = combined.slice(offset, offset + SILERO_CHUNK_SAMPLES)
      const inputTensor = new ort.Tensor('float32', chunk, [1, SILERO_CHUNK_SAMPLES])
      const hTensor = new ort.Tensor('float32', this.h, [2, 1, 64])
      const cTensor = new ort.Tensor('float32', this.c, [2, 1, 64])

      const out = await this.session.run({
        input: inputTensor,
        sr: this.srTensor,
        h: hTensor,
        c: cTensor
      })

      const prob = Number((out.output?.data as Float32Array | undefined)?.[0] ?? 0)
      const hn = out.hn?.data as Float32Array | undefined
      const cn = out.cn?.data as Float32Array | undefined
      if (hn && hn.length === STATE_SIZE) this.h.set(hn)
      if (cn && cn.length === STATE_SIZE) this.c.set(cn)

      if (Number.isFinite(prob) && prob > maxProb) {
        maxProb = prob
      }
      ranStep = true
      offset += SILERO_CHUNK_SAMPLES
    }

    this.remainder = offset < combined.length ? combined.slice(offset) : new Float32Array(0)
    if (ranStep) this.lastProb = maxProb
    return this.lastProb
  }

  async dispose(): Promise<void> {
    this._disposed = true
    this._ready = false
    this.initPromise = null
    this.remainder = new Float32Array(0)
    const s = this.session
    this.session = null
    this.srTensor = null
    if (s && typeof (s as unknown as { release?: () => Promise<void> }).release === 'function') {
      await (s as unknown as { release: () => Promise<void> }).release().catch(() => {})
    }
  }
}
