import { WAKE_WORD_CHUNK_SAMPLES } from './voice-audio-dsp'

const RNNOISE_FRAME_SIZE = 480 // 10 ms @ 48 kHz

export interface DenoisedFrameResult {
  denoised: Float32Array
  rnnoiseVad: number
}

/**
 * Wraps @shiguredo/rnnoise-wasm for 16 kHz mono 1280-sample chunks by smoothly
 * upsampling 3x -> 48 kHz (8 x 480-sample frames) and decimating back with a
 * 3-tap anti-alias filter. Degrades safely to passthrough if unavailable.
 */
export class RnnoiseDenoiser {
  private denoiseState: { processFrame(frame: Float32Array): number; destroy(): void } | null = null
  private initPromise: Promise<boolean> | null = null
  private ready = false
  private disposed = false
  private lastSample = 0
  private hasLastSample = false

  get isReady(): boolean {
    return this.ready && !this.disposed
  }

  async init(): Promise<boolean> {
    if (this.disposed) return false
    if (this.ready) return true
    if (this.initPromise) return this.initPromise

    this.initPromise = this.loadInternal()
    return this.initPromise
  }

  private async loadInternal(): Promise<boolean> {
    if (typeof window !== 'object') return false
    try {
      const mod = await import('@shiguredo/rnnoise-wasm')
      const rnnoise = await mod.Rnnoise.load()
      if (this.disposed) return false
      this.denoiseState = rnnoise.createDenoiseState()
      this.ready = true
      return true
    } catch (err) {
      console.warn('[wakeword] RNNoise init failed, falling back to raw mic audio:', err)
      this.initPromise = null
      return false
    }
  }

  reset(): void {
    this.lastSample = 0
    this.hasLastSample = false
  }

  processFrame16k(frame16k: Float32Array): DenoisedFrameResult {
    if (!this.ready || !this.denoiseState || frame16k.length !== WAKE_WORD_CHUNK_SAMPLES) {
      return { denoised: frame16k, rnnoiseVad: 0 }
    }

    // 1280 @ 16 kHz -> 3840 @ 48 kHz (exact 8 frames of 480 samples)
    const upLen = frame16k.length * 3
    const up = new Float32Array(upLen)
    const prev = this.hasLastSample ? this.lastSample : frame16k[0]
    for (let i = 0; i < frame16k.length; i++) {
      const s0 = i === 0 ? prev : frame16k[i - 1]
      const s1 = frame16k[i]
      const base = i * 3
      up[base] = (s0 + (s1 - s0) * (1 / 3)) * 32767
      up[base + 1] = (s0 + (s1 - s0) * (2 / 3)) * 32767
      up[base + 2] = s1 * 32767
    }
    this.lastSample = frame16k[frame16k.length - 1]
    this.hasLastSample = true

    const sub = new Float32Array(RNNOISE_FRAME_SIZE)
    let maxVad = 0
    for (let off = 0; off + RNNOISE_FRAME_SIZE <= upLen; off += RNNOISE_FRAME_SIZE) {
      sub.set(up.subarray(off, off + RNNOISE_FRAME_SIZE))
      const vad = this.denoiseState.processFrame(sub)
      if (vad > maxVad) maxVad = vad
      up.set(sub, off)
    }

    // Anti-alias [0.25, 0.5, 0.25] decimation back to 16 kHz [-1..1]
    const out = new Float32Array(frame16k.length)
    const inv = 1 / 32767
    for (let i = 0; i < frame16k.length; i++) {
      const c = i * 3 + 1
      const filtered = up[c - 1] * 0.25 + up[c] * 0.5 + up[c + 1] * 0.25
      out[i] = Math.max(-1, Math.min(1, filtered * inv))
    }

    return { denoised: out, rnnoiseVad: maxVad }
  }

  dispose(): void {
    this.disposed = true
    this.ready = false
    this.initPromise = null
    if (this.denoiseState) {
      try {
        this.denoiseState.destroy()
      } catch {
        /* ignore */
      }
      this.denoiseState = null
    }
  }
}
