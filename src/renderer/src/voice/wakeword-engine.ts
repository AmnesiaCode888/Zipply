import type { WakeWordDetectionEvent } from '../../../shared/wakeWord'
import { computeFrameRms } from './speech-query-recorder'
import {
  computeHighBandRms,
  computeZeroCrossingRate,
  cosineSimilarity
} from './personal-wake-calibrator'

export const WAKE_WORD_SAMPLE_RATE = 16000
export const WAKE_WORD_CHUNK_SAMPLES = 1280
export const WAKE_WORD_DEFAULT_THRESHOLD = 0.68
export const WAKE_WORD_DEFAULT_COOLDOWN_MS = 1500
export const WAKE_WORD_DEFAULT_MIN_CONSECUTIVE_HITS = 2
export const WAKE_WORD_DEFAULT_MIN_RMS = 0.005
export const WAKE_WORD_DEFAULT_MIN_VAD_PROB = 0.42
export const WAKE_WORD_DEFAULT_MIN_SPEECH_FRAMES = 2
export const WAKE_WORD_DEFAULT_NOISE_FLOOR_MULTIPLIER = 2.3
export const WAKE_WORD_RECEPTIVE_FRAMES = 16 // matches zipply.onnx 16-frame (1.28 s) lookback window
export const WAKE_WORD_DEFAULT_PHRASE = 'Zipply'

export function isLikelyNonVoiceBurst(
  frame: Float32Array,
  rms: number,
  peakAbs: number,
  vadProb?: number
): boolean {
  const crestFactor = peakAbs / Math.max(1e-5, rms)
  if (crestFactor >= 7.2 && (vadProb === undefined || vadProb < 0.45)) {
    return true
  }
  if (vadProb !== undefined && vadProb < 0.28 && rms >= 0.025) {
    return true
  }
  if (vadProb !== undefined && vadProb < 0.22 && computeZeroCrossingRate(frame) >= 0.48 && rms >= 0.008) {
    return true
  }
  if (vadProb !== undefined && vadProb < 0.40 && rms >= 0.006 && frame.length >= 320) {
    const subLen = 160 // 10 ms @ 16 kHz
    let totalEnergy = 0
    let maxSubEnergy = 0
    for (let start = 0; start + subLen <= frame.length; start += subLen) {
      let subEnergy = 0
      for (let i = start; i < start + subLen; i++) {
        const s = frame[i]
        subEnergy += s * s
      }
      totalEnergy += subEnergy
      if (subEnergy > maxSubEnergy) maxSubEnergy = subEnergy
    }
    if (totalEnergy > 1e-8 && maxSubEnergy / totalEnergy >= 0.85) {
      return true
    }
  }
  return false
}

export interface WakeWordRunner {
  readonly ready: boolean
  init(): Promise<void>
  processFrame(frame1280: Float32Array): Promise<number>
  getLatestEmbedding?(): Float32Array | null
  getTemporalTemplate?(): Float32Array | null
  reset(preserveAudioHistory?: boolean): void
  dispose(): Promise<void> | void
}

export interface WakeWordEngineOptions {
  runner: WakeWordRunner
  phrase?: string
  threshold?: number
  borderlineThreshold?: number
  instantScoreThreshold?: number
  cooldownMs?: number
  minConsecutiveHits?: number
  minRms?: number
  minVadProb?: number
  minActiveSpeechFrames?: number
  noiseFloorMultiplier?: number
  whisperEnabled?: boolean
  whisperThreshold?: number
  whisperHighBandMultiplier?: number
  calibratedNoiseFloorRms?: number
  prototypes?: readonly (readonly number[])[]
  temporalTemplates?: readonly (readonly number[])[]
  now?: () => number
  onDetected?: (event: WakeWordDetectionEvent) => void
  onBorderline?: (event: WakeWordDetectionEvent) => void
  onScore?: (score: number) => void
}

/**
 * Stateful streaming wake-word detector that slices arbitrary incoming 16 kHz mono
 * float chunks into fixed 1280-sample (80 ms) frames, serializes runner inference,
 * and enforces sustained multi-frame patience + adaptive noise-floor RMS + neural VAD
 * + guarded sub-band whisper path + cooldown gating.
 */
export class WakeWordEngine {
  private readonly runner: WakeWordRunner
  private readonly phrase: string
  private threshold: number
  private borderlineThreshold: number
  private instantScoreThreshold: number
  private readonly cooldownMs: number
  private minConsecutiveHits: number
  private minRms: number
  private minVadProb: number
  private minActiveSpeechFrames: number
  private noiseFloorMultiplier: number
  private whisperEnabled: boolean
  private whisperThreshold: number
  private whisperHighBandMultiplier: number
  private calibratedNoiseFloorRms: number | null
  private prototypes: readonly (readonly number[])[]
  private temporalTemplates: readonly (readonly number[])[]
  private readonly now: () => number
  private readonly onDetected?: (event: WakeWordDetectionEvent) => void
  private readonly onBorderline?: (event: WakeWordDetectionEvent) => void
  private readonly onScore?: (score: number) => void

  private remainder = new Float32Array(0)
  private recentSpeechFlags: boolean[] = []
  private recentWhisperFlags: boolean[] = []
  private noiseFloorRms = 0.002
  private highBandNoiseFloorRms = 0.0012
  private consecutiveHits = 0
  private streakPeakScore = 0
  private lastTriggerAt = -Infinity
  private borderlineHits = 0
  private borderlinePeakScore = 0
  private lastBorderlineAt = -Infinity
  private consecutiveSilentFrames = 0
  private coldOnsetGuardFrames = 0
  private queue: Promise<void> = Promise.resolve()
  private disposed = false

  constructor(options: WakeWordEngineOptions) {
    this.runner = options.runner
    this.phrase = options.phrase ?? WAKE_WORD_DEFAULT_PHRASE
    this.threshold = options.threshold ?? WAKE_WORD_DEFAULT_THRESHOLD
    this.borderlineThreshold = options.borderlineThreshold ?? Infinity
    this.instantScoreThreshold = options.instantScoreThreshold ?? Infinity
    this.cooldownMs = options.cooldownMs ?? WAKE_WORD_DEFAULT_COOLDOWN_MS
    this.minConsecutiveHits = Math.max(1, options.minConsecutiveHits ?? WAKE_WORD_DEFAULT_MIN_CONSECUTIVE_HITS)
    this.minRms = options.minRms ?? WAKE_WORD_DEFAULT_MIN_RMS
    this.minVadProb = options.minVadProb ?? WAKE_WORD_DEFAULT_MIN_VAD_PROB
    this.minActiveSpeechFrames = Math.max(1, options.minActiveSpeechFrames ?? WAKE_WORD_DEFAULT_MIN_SPEECH_FRAMES)
    this.noiseFloorMultiplier = options.noiseFloorMultiplier ?? WAKE_WORD_DEFAULT_NOISE_FLOOR_MULTIPLIER
    this.whisperEnabled = Boolean(options.whisperEnabled)
    this.whisperThreshold = options.whisperThreshold ?? 0.44
    this.whisperHighBandMultiplier = options.whisperHighBandMultiplier ?? 2.2
    this.calibratedNoiseFloorRms = options.calibratedNoiseFloorRms ?? null
    this.prototypes = options.prototypes ?? []
    this.temporalTemplates = options.temporalTemplates ?? []
    this.now = options.now ?? (() => Date.now())
    this.onDetected = options.onDetected
    this.onBorderline = options.onBorderline
    this.onScore = options.onScore
  }

  updateTuning(tuning: {
    threshold?: number
    borderlineThreshold?: number
    instantScoreThreshold?: number
    minConsecutiveHits?: number
    minRms?: number
    minVadProb?: number
    minActiveSpeechFrames?: number
    noiseFloorMultiplier?: number
    whisperEnabled?: boolean
    whisperThreshold?: number
    whisperHighBandMultiplier?: number
    calibratedNoiseFloorRms?: number | null
    prototypes?: readonly (readonly number[])[]
    temporalTemplates?: readonly (readonly number[])[]
  }): void {
    if (typeof tuning.threshold === 'number') this.threshold = tuning.threshold
    if (typeof tuning.borderlineThreshold === 'number') {
      this.borderlineThreshold = tuning.borderlineThreshold
    }
    if (typeof tuning.instantScoreThreshold === 'number') {
      this.instantScoreThreshold = tuning.instantScoreThreshold
    }
    if (typeof tuning.minConsecutiveHits === 'number') {
      this.minConsecutiveHits = Math.max(1, tuning.minConsecutiveHits)
    }
    if (typeof tuning.minRms === 'number') this.minRms = tuning.minRms
    if (typeof tuning.minVadProb === 'number') this.minVadProb = tuning.minVadProb
    if (typeof tuning.minActiveSpeechFrames === 'number') {
      this.minActiveSpeechFrames = Math.max(1, tuning.minActiveSpeechFrames)
    }
    if (typeof tuning.noiseFloorMultiplier === 'number') {
      this.noiseFloorMultiplier = tuning.noiseFloorMultiplier
    }
    if (typeof tuning.whisperEnabled === 'boolean') {
      this.whisperEnabled = tuning.whisperEnabled
    }
    if (typeof tuning.whisperThreshold === 'number') {
      this.whisperThreshold = tuning.whisperThreshold
    }
    if (typeof tuning.whisperHighBandMultiplier === 'number') {
      this.whisperHighBandMultiplier = tuning.whisperHighBandMultiplier
    }
    if (tuning.calibratedNoiseFloorRms !== undefined) {
      this.calibratedNoiseFloorRms = tuning.calibratedNoiseFloorRms
    }
    if (Array.isArray(tuning.prototypes)) {
      this.prototypes = tuning.prototypes
    }
    if (Array.isArray(tuning.temporalTemplates)) {
      this.temporalTemplates = tuning.temporalTemplates
    }
  }

  get isReady(): boolean {
    return this.runner.ready && !this.disposed
  }

  async init(): Promise<void> {
    if (this.disposed) return
    await this.runner.init()
  }

  /**
   * Queues an audio chunk for sequential frame processing. Returns the queued promise
   * so tests and callers can await completion deterministically.
   */
  pushAudio(samples: Float32Array, vadProb?: number): Promise<void> {
    if (this.disposed || samples.length === 0) return this.queue

    const copy = new Float32Array(samples.length)
    copy.set(samples)

    this.queue = this.queue.then(() => this.processChunkInternal(copy, vadProb))
    return this.queue
  }

  reset(clearCooldown = false, resetRunnerStream = false): void {
    this.remainder = new Float32Array(0)
    this.recentSpeechFlags = []
    this.recentWhisperFlags = []
    this.consecutiveHits = 0
    this.streakPeakScore = 0
    this.borderlineHits = 0
    this.borderlinePeakScore = 0
    this.consecutiveSilentFrames = 0
    this.coldOnsetGuardFrames = 0
    if (clearCooldown) {
      this.lastTriggerAt = -Infinity
      this.lastBorderlineAt = -Infinity
    }
    if (resetRunnerStream) {
      this.runner.reset(false)
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.remainder = new Float32Array(0)
    this.recentSpeechFlags = []
    this.recentWhisperFlags = []
    this.consecutiveHits = 0
    this.streakPeakScore = 0
    this.borderlineHits = 0
    this.borderlinePeakScore = 0
    this.consecutiveSilentFrames = 0
    this.coldOnsetGuardFrames = 0
    await this.queue.catch(() => {})
    await this.runner.dispose()
  }

  private computePersonalVoiceSimilarity(): number {
    if (this.temporalTemplates.length === 0) return 0
    const current = this.runner.getTemporalTemplate?.()
    if (!current) return 0
    let best = 0
    for (const tmpl of this.temporalTemplates) {
      const sim = cosineSimilarity(current, tmpl)
      if (sim > best) best = sim
    }
    return best
  }

  private matchesPrototypeIfAvailable(): boolean {
    if (this.temporalTemplates.length > 0 && this.runner.getTemporalTemplate) {
      const currentTmpl = this.runner.getTemporalTemplate()
      if (currentTmpl) {
        return this.computePersonalVoiceSimilarity() >= 0.62
      }
    }
    if (this.prototypes.length === 0) return true
    const current = this.runner.getLatestEmbedding?.()
    if (!current) return true
    let best = -1
    for (const proto of this.prototypes) {
      const sim = cosineSimilarity(current, proto)
      if (sim > best) best = sim
    }
    return best >= 0.65
  }

  private async processChunkInternal(samples: Float32Array, vadProb?: number): Promise<void> {
    if (this.disposed) return
    if (!this.runner.ready) {
      await this.runner.init()
    }
    if (this.disposed) return

    let combined: Float32Array
    if (this.remainder.length > 0) {
      combined = new Float32Array(this.remainder.length + samples.length)
      combined.set(this.remainder, 0)
      combined.set(samples, this.remainder.length)
    } else {
      combined = samples
    }

    let offset = 0
    while (offset + WAKE_WORD_CHUNK_SAMPLES <= combined.length) {
      if (this.disposed) return
      const frame = combined.subarray(offset, offset + WAKE_WORD_CHUNK_SAMPLES)
      const frameRms = computeFrameRms(frame)
      const highBandRms = computeHighBandRms(frame)
      const vad = vadProb ?? 1.0
      let framePeakAbs = 0
      for (let i = 0; i < frame.length; i++) {
        const abs = Math.abs(frame[i])
        if (abs > framePeakAbs) framePeakAbs = abs
      }
      const isImpulseClick = isLikelyNonVoiceBurst(frame, frameRms, framePeakAbs, vadProb)

      // Slowly adapt stationary noise floors during non-speech segments; recover downward faster after TV chatter.
      if (vad < 0.18 && frameRms < 0.025) {
        const rate = frameRms < this.noiseFloorRms ? 0.12 : 0.06
        this.noiseFloorRms = Math.min(0.025, Math.max(0.0005, this.noiseFloorRms * (1 - rate) + frameRms * rate))
        const hbRate = highBandRms < this.highBandNoiseFloorRms ? 0.12 : 0.06
        this.highBandNoiseFloorRms = Math.min(
          0.02,
          Math.max(0.0003, this.highBandNoiseFloorRms * (1 - hbRate) + highBandRms * hbRate)
        )
      }

      const requiredRms = Math.max(this.minRms, this.noiseFloorRms * this.noiseFloorMultiplier)
      const isFrameSpeech = !isImpulseClick && frameRms >= requiredRms && vad >= this.minVadProb
      this.recentSpeechFlags.push(isFrameSpeech)
      if (this.recentSpeechFlags.length > WAKE_WORD_RECEPTIVE_FRAMES) {
        this.recentSpeechFlags.shift()
      }

      let isWhisperFrame = false
      const roomStillQuiet =
        this.noiseFloorRms < Math.max(0.0045, (this.calibratedNoiseFloorRms ?? 0.002) * 2.5)
      if (this.whisperEnabled && roomStillQuiet && !isImpulseClick) {
        const zcr = computeZeroCrossingRate(frame)
        const requiredHighBand = Math.max(0.0005, this.highBandNoiseFloorRms * this.whisperHighBandMultiplier)
        isWhisperFrame =
          frameRms >= Math.max(0.0008, this.noiseFloorRms * 1.15) &&
          highBandRms >= requiredHighBand &&
          (vad >= 0.16 || (zcr >= 0.1 && zcr <= 0.48))
      }
      this.recentWhisperFlags.push(isWhisperFrame)
      if (this.recentWhisperFlags.length > WAKE_WORD_RECEPTIVE_FRAMES) {
        this.recentWhisperFlags.shift()
      }

      let speechCount = 0
      for (const flag of this.recentSpeechFlags) {
        if (flag) speechCount++
      }
      let recentSpeechCount6 = 0
      const recentStart = Math.max(0, this.recentSpeechFlags.length - 6)
      for (let i = recentStart; i < this.recentSpeechFlags.length; i++) {
        if (this.recentSpeechFlags[i]) recentSpeechCount6++
      }
      let whisperCount = 0
      for (const flag of this.recentWhisperFlags) {
        if (flag) whisperCount++
      }

      if (!isFrameSpeech && !isWhisperFrame) {
        this.consecutiveSilentFrames++
      } else {
        if (this.consecutiveSilentFrames >= 75) {
          this.coldOnsetGuardFrames = 3
        }
        this.consecutiveSilentFrames = 0
        if (this.coldOnsetGuardFrames > 0) {
          this.coldOnsetGuardFrames--
        }
      }

      const score = await this.runner.processFrame(frame)
      this.onScore?.(score)

      const ts = this.now()
      const minSpeechRequired = this.coldOnsetGuardFrames > 0 ? Math.max(2, this.minActiveSpeechFrames) : this.minActiveSpeechFrames
      const hasSpeechEnergy = speechCount >= minSpeechRequired && recentSpeechCount6 >= 1
      const hasWhisperEnergy = whisperCount >= minSpeechRequired
      const inCooldown = ts - this.lastTriggerAt < this.cooldownMs
      let effectiveScore = score
      if (
        hasSpeechEnergy &&
        !inCooldown &&
        score < this.threshold &&
        score >= this.threshold - 0.24 &&
        this.temporalTemplates.length > 0
      ) {
        const voiceSim = this.computePersonalVoiceSimilarity()
        if (voiceSim >= 0.76) {
          effectiveScore = score + Math.min(0.22, (voiceSim - 0.74) * 0.85)
        }
      }
      const isInstantSpike =
        this.coldOnsetGuardFrames === 0 &&
        score >= this.instantScoreThreshold &&
        hasSpeechEnergy &&
        !inCooldown

      if ((effectiveScore >= this.threshold && hasSpeechEnergy && !inCooldown) || isInstantSpike) {
        this.consecutiveHits = isInstantSpike
          ? Math.max(this.consecutiveHits + 1, this.minConsecutiveHits)
          : this.consecutiveHits + 1
        this.streakPeakScore = Math.max(this.streakPeakScore, effectiveScore)
        if (this.consecutiveHits >= this.minConsecutiveHits) {
          const hitScore = this.streakPeakScore
          this.consecutiveHits = 0
          this.streakPeakScore = 0
          this.borderlineHits = 0
          this.borderlinePeakScore = 0
          this.lastTriggerAt = ts
          this.onDetected?.({
            phrase: this.phrase,
            score: hitScore,
            threshold: this.threshold,
            timestamp: ts
          })
        } else if (
          ts - this.lastBorderlineAt >= this.cooldownMs &&
          effectiveScore >= this.borderlineThreshold
        ) {
          this.borderlineHits++
          this.borderlinePeakScore = Math.max(this.borderlinePeakScore, effectiveScore)
          if (this.borderlineHits >= this.minConsecutiveHits) {
            const hitScore = this.borderlinePeakScore
            this.borderlineHits = 0
            this.borderlinePeakScore = 0
            this.lastBorderlineAt = ts
            this.onBorderline?.({
              phrase: this.phrase,
              score: hitScore,
              threshold: this.threshold,
              timestamp: ts
            })
          }
        }
      } else if (
        !inCooldown &&
        ts - this.lastBorderlineAt >= this.cooldownMs &&
        (
          (score >= this.borderlineThreshold && hasSpeechEnergy) ||
          (this.whisperEnabled &&
            hasWhisperEnergy &&
            score >= this.whisperThreshold &&
            this.matchesPrototypeIfAvailable())
        )
      ) {
        this.consecutiveHits = 0
        this.streakPeakScore = 0
        this.borderlineHits++
        this.borderlinePeakScore = Math.max(this.borderlinePeakScore, score)
        if (this.borderlineHits >= this.minConsecutiveHits) {
          const hitScore = this.borderlinePeakScore
          this.borderlineHits = 0
          this.borderlinePeakScore = 0
          this.lastBorderlineAt = ts
          this.onBorderline?.({
            phrase: this.phrase,
            score: hitScore,
            threshold: this.threshold,
            timestamp: ts
          })
        }
      } else {
        this.consecutiveHits = 0
        this.streakPeakScore = 0
        this.borderlineHits = 0
        this.borderlinePeakScore = 0
      }
      offset += WAKE_WORD_CHUNK_SAMPLES
    }

    this.remainder =
      offset < combined.length ? combined.slice(offset) : new Float32Array(0)
  }
}
