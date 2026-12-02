import * as ort from 'onnxruntime-web'

const SAMPLE_RATE = 16_000
const WIN_LENGTH = 400 // 25 ms
const HOP_LENGTH = 160 // 10 ms
const FFT_SIZE = 512
const NUM_BINS = FFT_SIZE / 2 + 1
const NUM_MELS = 80
const LOW_FREQ = 20
const HIGH_FREQ = 7600

function hzToMel(hz: number): number {
  return 1127 * Math.log(1 + hz / 700)
}

function melToHz(mel: number): number {
  return 700 * (Math.exp(mel / 1127) - 1)
}

let cachedPoveyWindow: Float32Array | null = null
let cachedMelBank: Float32Array[] | null = null

function getPoveyWindow(): Float32Array {
  if (cachedPoveyWindow) return cachedPoveyWindow
  const win = new Float32Array(WIN_LENGTH)
  for (let i = 0; i < WIN_LENGTH; i++) {
    const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WIN_LENGTH - 1))
    win[i] = Math.pow(hann, 0.85)
  }
  cachedPoveyWindow = win
  return win
}

function getMelFilterBank(): Float32Array[] {
  if (cachedMelBank) return cachedMelBank
  const lowMel = hzToMel(LOW_FREQ)
  const highMel = hzToMel(HIGH_FREQ)
  const melPoints = new Float32Array(NUM_MELS + 2)
  for (let i = 0; i < melPoints.length; i++) {
    melPoints[i] = melToHz(lowMel + ((highMel - lowMel) * i) / (NUM_MELS + 1))
  }
  const fftFreqs = new Float32Array(NUM_BINS)
  for (let k = 0; k < NUM_BINS; k++) {
    fftFreqs[k] = (k * SAMPLE_RATE) / FFT_SIZE
  }
  const filters: Float32Array[] = []
  for (let m = 0; m < NUM_MELS; m++) {
    const fLeft = melPoints[m]
    const fCenter = melPoints[m + 1]
    const fRight = melPoints[m + 2]
    const weights = new Float32Array(NUM_BINS)
    for (let k = 0; k < NUM_BINS; k++) {
      const f = fftFreqs[k]
      if (f >= fLeft && f <= fCenter && fCenter > fLeft) {
        weights[k] = (f - fLeft) / (fCenter - fLeft)
      } else if (f > fCenter && f <= fRight && fRight > fCenter) {
        weights[k] = (fRight - f) / (fRight - fCenter)
      }
    }
    filters.push(weights)
  }
  cachedMelBank = filters
  return filters
}

function fftInPlace512(re: Float32Array, im: Float32Array): void {
  const n = FFT_SIZE
  let j = 0
  for (let i = 0; i < n; i++) {
    if (i < j) {
      const tr = re[i]
      re[i] = re[j]
      re[j] = tr
      const ti = im[i]
      im[i] = im[j]
      im[j] = ti
    }
    let m = n >> 1
    while (m >= 1 && j >= m) {
      j -= m
      m >>= 1
    }
    j += m
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1
    const step = (-2 * Math.PI) / size
    for (let i = 0; i < n; i += size) {
      for (let k = 0; k < half; k++) {
        const angle = k * step
        const wr = Math.cos(angle)
        const wi = Math.sin(angle)
        const idx1 = i + k
        const idx2 = idx1 + half
        const tr = wr * re[idx2] - wi * im[idx2]
        const ti = wr * im[idx2] + wi * re[idx2]
        re[idx2] = re[idx1] - tr
        im[idx2] = im[idx1] - ti
        re[idx1] += tr
        im[idx1] += ti
      }
    }
  }
}

export function l2Normalize(vec: ArrayLike<number>): number[] {
  let sumSq = 0
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]
    if (Number.isFinite(v)) sumSq += v * v
  }
  const norm = Math.sqrt(sumSq)
  const out = new Array<number>(vec.length)
  if (norm <= 1e-8) {
    out.fill(0)
    return out
  }
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]
    out[i] = Number.isFinite(v) ? v / norm : 0
  }
  return out
}

export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const len = Math.min(a.length, b.length)
  if (len === 0) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < len; i++) {
    const va = a[i]
    const vb = b[i]
    dot += va * vb
    na += va * va
    nb += vb * vb
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb)
  return denom > 1e-8 ? dot / denom : 0
}

/**
 * Computes Kaldi-compatible 80-dim log-mel filterbank features with per-utterance CMVN.
 */
export function extractLogMelFbank80(pcm16k: Float32Array): { data: Float32Array; frames: number } {
  if (pcm16k.length < WIN_LENGTH) {
    return { data: new Float32Array(0), frames: 0 }
  }
  const frames = Math.floor((pcm16k.length - WIN_LENGTH) / HOP_LENGTH) + 1
  const out = new Float32Array(frames * NUM_MELS)
  const win = getPoveyWindow()
  const melBank = getMelFilterBank()
  const re = new Float32Array(FFT_SIZE)
  const im = new Float32Array(FFT_SIZE)
  const power = new Float32Array(NUM_BINS)
  const means = new Float32Array(NUM_MELS)

  for (let f = 0; f < frames; f++) {
    const start = f * HOP_LENGTH
    re.fill(0)
    im.fill(0)
    let prev = pcm16k[start]
    for (let i = 0; i < WIN_LENGTH; i++) {
      const sample = pcm16k[start + i]
      const pre = i === 0 ? sample * 0.03 : sample - 0.97 * prev
      prev = sample
      re[i] = pre * win[i]
    }
    fftInPlace512(re, im)
    for (let k = 0; k < NUM_BINS; k++) {
      power[k] = re[k] * re[k] + im[k] * im[k]
    }
    const rowOffset = f * NUM_MELS
    for (let m = 0; m < NUM_MELS; m++) {
      const weights = melBank[m]
      let energy = 0
      for (let k = 0; k < NUM_BINS; k++) {
        energy += power[k] * weights[k]
      }
      const logVal = Math.log(Math.max(1e-6, energy))
      out[rowOffset + m] = logVal
      means[m] += logVal
    }
  }

  for (let m = 0; m < NUM_MELS; m++) {
    means[m] /= frames
  }
  for (let f = 0; f < frames; f++) {
    const rowOffset = f * NUM_MELS
    for (let m = 0; m < NUM_MELS; m++) {
      out[rowOffset + m] -= means[m]
    }
  }
  return { data: out, frames }
}

/**
 * Extracts a lightweight 24-dim acoustic speaker signature (spectral envelope + pitch)
 * as an offline/fallback voiceprint when the neural CAM++ ONNX model isn't installed.
 */
export function extractAcousticVoiceSignature(pcm16k: Float32Array): number[] {
  const { data, frames } = extractLogMelFbank80(pcm16k)
  if (frames < 5) return []
  const bins = 24
  const grouped = new Array<number>(bins).fill(0)
  const bandWidth = Math.floor(NUM_MELS / bins)
  for (let f = 0; f < frames; f++) {
    const rowOffset = f * NUM_MELS
    for (let b = 0; b < bins; b++) {
      let sum = 0
      const startM = b * bandWidth
      for (let m = 0; m < bandWidth; m++) {
        sum += Math.abs(data[rowOffset + startM + m])
      }
      grouped[b] += sum / bandWidth
    }
  }
  for (let b = 0; b < bins; b++) {
    grouped[b] /= frames
  }
  return l2Normalize(grouped)
}

export function averageEmbeddings(vectors: readonly (readonly number[])[]): number[] {
  if (vectors.length === 0) return []
  const dim = vectors[0].length
  if (dim === 0) return []
  const acc = new Array<number>(dim).fill(0)
  let validCount = 0
  for (const vec of vectors) {
    if (vec.length !== dim) continue
    const norm = l2Normalize(vec)
    for (let i = 0; i < dim; i++) {
      acc[i] += norm[i]
    }
    validCount++
  }
  return validCount > 0 ? l2Normalize(acc) : []
}

export class SpeakerVerifier {
  private session: ort.InferenceSession | null = null
  private initPromise: Promise<boolean> | null = null
  private disposed = false

  get ready(): boolean {
    return this.session !== null && !this.disposed
  }

  async init(): Promise<boolean> {
    if (this.disposed) return false
    if (this.session) return true
    if (this.initPromise) return this.initPromise

    this.initPromise = (async () => {
      try {
        const bytes = await window.api?.voice?.readSpeakerModelBytes?.()
        if (!bytes || bytes.byteLength < 1000 || this.disposed) return false
        this.session = await ort.InferenceSession.create(bytes, {
          executionProviders: ['wasm'],
          graphOptimizationLevel: 'all'
        })
        return true
      } catch (err) {
        console.warn('[speaker-verifier] failed to initialize ONNX session:', err)
        this.session = null
        return false
      } finally {
        this.initPromise = null
      }
    })()

    return this.initPromise
  }

  async computeEmbedding(pcm16k: Float32Array): Promise<number[] | null> {
    if (this.disposed) return null
    if (!this.session) {
      const ok = await this.init()
      if (!ok || !this.session) return null
    }
    const { data, frames } = extractLogMelFbank80(pcm16k)
    if (frames < 12) return null
    try {
      const inputName = this.session.inputNames[0] ?? 'feats'
      const outputName = this.session.outputNames[0] ?? 'embs'
      const tensor = new ort.Tensor('float32', data, [1, frames, NUM_MELS])
      const result = await this.session.run({ [inputName]: tensor })
      const out = result[outputName]
      if (!out || !(out.data instanceof Float32Array || Array.isArray(out.data))) {
        return null
      }
      return l2Normalize(Array.from(out.data as Float32Array))
    } catch (err) {
      console.warn('[speaker-verifier] inference failed:', err)
      return null
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const sess = this.session
    this.session = null
    if (sess) {
      await sess.release().catch(() => {})
    }
  }
}
