import * as ort from 'onnxruntime-web'
import { configureOrtWasm, releaseOrtSessions, resolveVoiceAssetUrl } from './onnx-env'
import { WAKE_WORD_CHUNK_SAMPLES } from './voice-audio-dsp'
import type { WakeWordRunner } from './wakeword-engine'

const RAW_OVERLAP_SAMPLES = 480 // 160 * 3 overlap used by openWakeWord AudioFeatures._streaming_melspectrogram
const MEL_FRAMES_WINDOW = 76
const MEL_BINS = 32
const MEL_BUFFER_MAX_FRAMES = 970
const EMBED_WINDOW_FRAMES = 16
const COLD_WARMUP_FRAMES = 6 // 0.48 s initial stabilization on fresh stream; early_neg training keeps frames 6..15 clean
const EMBED_DIM = 96
const EMBED_BUFFER_MAX_FRAMES = 120

export interface WakeWordModelUrls {
  melspecUrl?: string
  embeddingUrl?: string
  classifierUrl?: string
  wasmPaths?: string
}

function clampInt16Scale(frame: Float32Array): Float32Array {
  const out = new Float32Array(frame.length)
  for (let i = 0; i < frame.length; i++) {
    const clamped = Math.max(-1, Math.min(1, frame[i]))
    out[i] = Math.trunc(clamped * 32767)
  }
  return out
}

/**
 * Browser/Renderer ONNX Runtime Web implementation of openWakeWord v0.5.1 streaming
 * inference (`melspectrogram.onnx` -> `embedding_model.onnx` -> `zipply.onnx`).
 */
export class WakeWordOnnxRunner implements WakeWordRunner {
  private readonly urls: Required<WakeWordModelUrls>
  private melspecSession: ort.InferenceSession | null = null
  private embeddingSession: ort.InferenceSession | null = null
  private classifierSession: ort.InferenceSession | null = null
  private initPromise: Promise<void> | null = null
  private baselineEmbedding: Float32Array = new Float32Array(EMBED_DIM)

  private rawTail: Float32Array = new Float32Array(0)
  private melBuffer: Float32Array[] = []
  private featureBuffer: Float32Array[] = []
  private validEmbeddings = 0
  private _ready = false
  private _disposed = false

  constructor(urls: WakeWordModelUrls = {}) {
    this.urls = {
      melspecUrl: urls.melspecUrl ?? resolveVoiceAssetUrl('./models/wakeword/melspectrogram.onnx'),
      embeddingUrl: urls.embeddingUrl ?? resolveVoiceAssetUrl('./models/wakeword/embedding_model.onnx'),
      classifierUrl: urls.classifierUrl ?? resolveVoiceAssetUrl('./models/wakeword/zipply.onnx'),
      wasmPaths: urls.wasmPaths ?? resolveVoiceAssetUrl('./ort/')
    }
  }

  get ready(): boolean {
    return this._ready && !this._disposed
  }

  async init(): Promise<void> {
    if (this._disposed || this._ready) return
    if (this.initPromise) return this.initPromise

    this.initPromise = this.loadSessions().catch((err) => {
      this.initPromise = null
      throw err
    })
    return this.initPromise
  }

  private async loadSessions(): Promise<void> {
    configureOrtWasm(this.urls.wasmPaths)

    const sessionOpts: ort.InferenceSession.SessionOptions = {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all'
    }

    const [mel, emb, cls] = await Promise.all([
      ort.InferenceSession.create(this.urls.melspecUrl, sessionOpts),
      ort.InferenceSession.create(this.urls.embeddingUrl, sessionOpts),
      ort.InferenceSession.create(this.urls.classifierUrl, sessionOpts)
    ])

    if (this._disposed) {
      await releaseOrtSessions(mel, emb, cls)
      return
    }

    this.melspecSession = mel
    this.embeddingSession = emb
    this.classifierSession = cls

    // Compute baseline embedding once from initial ones(76, 32) mel buffer (matches openWakeWord init without random noise spikes)
    this.resetBuffersOnly()
    try {
      this.baselineEmbedding = await this.computeLatestEmbedding()
    } catch (err) {
      if (this._disposed) return
      throw err
    }
    if (this._disposed) return
    this.seedFeatureBuffer()
    this._ready = true
  }

  reset(preserveAudioHistory = false): void {
    if (!this._ready || preserveAudioHistory) return
    this.resetBuffersOnly()
    this.seedFeatureBuffer()
  }

  async setClassifierUrl(classifierUrl: string): Promise<void> {
    if (this._disposed) return
    const resolved = resolveVoiceAssetUrl(classifierUrl)
    if (this.urls.classifierUrl === resolved) return
    this.urls.classifierUrl = resolved
    if (!this._ready && !this.initPromise) return
    if (this.initPromise) await this.initPromise
    if (this._disposed || this.urls.classifierUrl !== resolved) return
    const nextSession = await ort.InferenceSession.create(resolved, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all'
    })
    if (this._disposed || this.urls.classifierUrl !== resolved) {
      await releaseOrtSessions(nextSession)
      return
    }
    const prev = this.classifierSession
    this.classifierSession = nextSession
    this.reset()
    await releaseOrtSessions(prev)
  }

  getLatestEmbedding(): Float32Array | null {
    if (!this._ready || this.featureBuffer.length < 8) return null
    const count = 8
    const start = this.featureBuffer.length - count
    const avg = new Float32Array(EMBED_DIM)
    for (let i = 0; i < count; i++) {
      const vec = this.featureBuffer[start + i]
      for (let d = 0; d < EMBED_DIM; d++) {
        avg[d] += vec[d]
      }
    }
    let normSq = 0
    for (let d = 0; d < EMBED_DIM; d++) {
      avg[d] /= count
      normSq += avg[d] * avg[d]
    }
    const norm = Math.sqrt(normSq)
    if (norm < 1e-6) return null
    for (let d = 0; d < EMBED_DIM; d++) {
      avg[d] /= norm
    }
    return avg
  }

  /**
   * Returns an L2-normalized 384-dim temporal template (4 consecutive quarters of 4 frames each)
   * capturing syllable progression across the 1.28 s wake window.
   */
  getTemporalTemplate(): Float32Array | null {
    if (!this._ready || this.featureBuffer.length < EMBED_WINDOW_FRAMES) return null
    const start = this.featureBuffer.length - EMBED_WINDOW_FRAMES
    const out = new Float32Array(EMBED_DIM * 4)
    let normSq = 0
    for (let q = 0; q < 4; q++) {
      const qBase = q * EMBED_DIM
      for (let f = 0; f < 4; f++) {
        const vec = this.featureBuffer[start + q * 4 + f]
        for (let d = 0; d < EMBED_DIM; d++) {
          out[qBase + d] += vec[d]
        }
      }
      for (let d = 0; d < EMBED_DIM; d++) {
        out[qBase + d] /= 4
        normSq += out[qBase + d] * out[qBase + d]
      }
    }
    const norm = Math.sqrt(normSq)
    if (norm < 1e-6) return null
    for (let i = 0; i < out.length; i++) {
      out[i] /= norm
    }
    return out
  }

  async dispose(): Promise<void> {
    this._disposed = true
    this._ready = false
    this.initPromise = null
    this.rawTail = new Float32Array(0)
    this.melBuffer = []
    this.featureBuffer = []

    const sessions = [this.melspecSession, this.embeddingSession, this.classifierSession]
    this.melspecSession = null
    this.embeddingSession = null
    this.classifierSession = null

    await releaseOrtSessions(...sessions)
  }

  async processFrame(frame1280: Float32Array): Promise<number> {
    if (!this._ready || !this.melspecSession || !this.embeddingSession || !this.classifierSession) {
      throw new Error('WakeWordOnnxRunner is not initialized')
    }
    if (frame1280.length !== WAKE_WORD_CHUNK_SAMPLES) {
      throw new Error(`Expected ${WAKE_WORD_CHUNK_SAMPLES} samples, got ${frame1280.length}`)
    }

    const pcmScaled = clampInt16Scale(frame1280)
    const melInputData = new Float32Array(this.rawTail.length + pcmScaled.length)
    melInputData.set(this.rawTail, 0)
    melInputData.set(pcmScaled, this.rawTail.length)

    // Preserve last 480 samples for next overlapping melspec call
    this.rawTail = melInputData.slice(Math.max(0, melInputData.length - RAW_OVERLAP_SAMPLES))

    const melInputName = this.melspecSession.inputNames[0] ?? 'input'
    const melTensor = new ort.Tensor('float32', melInputData, [1, melInputData.length])
    const melOutMap = await this.melspecSession.run({ [melInputName]: melTensor })
    const melOutName = this.melspecSession.outputNames[0]
    const melOut = melOutMap[melOutName]

    const melRaw = melOut.data as Float32Array
    const totalMelFrames = Math.floor(melRaw.length / MEL_BINS)
    for (let f = 0; f < totalMelFrames; f++) {
      const row = new Float32Array(MEL_BINS)
      const base = f * MEL_BINS
      for (let b = 0; b < MEL_BINS; b++) {
        row[b] = melRaw[base + b] / 10 + 2
      }
      this.melBuffer.push(row)
    }

    if (this.melBuffer.length > MEL_BUFFER_MAX_FRAMES) {
      this.melBuffer.splice(0, this.melBuffer.length - MEL_BUFFER_MAX_FRAMES)
    }

    if (this.melBuffer.length < MEL_FRAMES_WINDOW) {
      return 0
    }

    const emb = await this.computeLatestEmbedding()
    this.featureBuffer.push(emb)
    this.validEmbeddings++
    if (this.featureBuffer.length > EMBED_BUFFER_MAX_FRAMES) {
      this.featureBuffer.splice(0, this.featureBuffer.length - EMBED_BUFFER_MAX_FRAMES)
    }

    // Wait through brief cold stream warmup (~0.48 s); post-reset soft calls preserve validEmbeddings
    if (this.validEmbeddings < COLD_WARMUP_FRAMES || this.featureBuffer.length < EMBED_WINDOW_FRAMES) {
      return 0
    }

    const clsInput = new Float32Array(EMBED_WINDOW_FRAMES * EMBED_DIM)
    const startIdx = this.featureBuffer.length - EMBED_WINDOW_FRAMES
    for (let i = 0; i < EMBED_WINDOW_FRAMES; i++) {
      clsInput.set(this.featureBuffer[startIdx + i], i * EMBED_DIM)
    }

    const clsInputName = this.classifierSession.inputNames[0] ?? 'input'
    const clsTensor = new ort.Tensor('float32', clsInput, [1, EMBED_WINDOW_FRAMES, EMBED_DIM])
    const clsOutMap = await this.classifierSession.run({ [clsInputName]: clsTensor })
    const clsOutName = this.classifierSession.outputNames[0]
    const probData = clsOutMap[clsOutName].data as Float32Array
    const score = Number(probData[0] ?? 0)
    return Number.isFinite(score) ? score : 0
  }

  private resetBuffersOnly(): void {
    this.rawTail = new Float32Array(0)
    this.melBuffer = Array.from({ length: MEL_FRAMES_WINDOW }, () => new Float32Array(MEL_BINS).fill(1))
    this.featureBuffer = []
    this.validEmbeddings = 0
  }

  private seedFeatureBuffer(): void {
    this.featureBuffer = Array.from({ length: EMBED_WINDOW_FRAMES }, () =>
      new Float32Array(this.baselineEmbedding)
    )
  }

  private async computeLatestEmbedding(): Promise<Float32Array> {
    if (!this.embeddingSession) {
      throw new Error('Embedding session missing')
    }

    const melWindow = new Float32Array(MEL_FRAMES_WINDOW * MEL_BINS)
    const melStart = this.melBuffer.length - MEL_FRAMES_WINDOW
    for (let r = 0; r < MEL_FRAMES_WINDOW; r++) {
      melWindow.set(this.melBuffer[melStart + r], r * MEL_BINS)
    }

    const embInputName = this.embeddingSession.inputNames[0] ?? 'input_1'
    const embTensor = new ort.Tensor('float32', melWindow, [1, MEL_FRAMES_WINDOW, MEL_BINS, 1])
    const embOutMap = await this.embeddingSession.run({ [embInputName]: embTensor })
    const embOutName = this.embeddingSession.outputNames[0]
    const embData = embOutMap[embOutName].data as Float32Array

    const out = new Float32Array(EMBED_DIM)
    out.set(embData.subarray(0, EMBED_DIM))
    return out
  }
}
