import { arrayBufferToBase64, encodePcm16Wav } from './wav-encoder'
import { computeHighBandRms, normalizeAudioSliceForStt } from './personal-wake-calibrator'
import { isLikelyNonVoiceBurst, WAKE_WORD_SAMPLE_RATE } from './wakeword-engine'

export type QueryCaptureMode = 'idle' | 'waiting_speech' | 'speaking' | 'ptt'

export interface CapturedSpeechQuery {
  wavBase64: string
  durationMs: number
  mode: 'vad' | 'ptt'
}

export interface SpeechQueryRecorderCallbacks {
  onSpeechStart?: () => void
  onQueryReady?: (query: CapturedSpeechQuery) => void
  onQueryCancelled?: (reason: 'timeout' | 'too_short' | 'aborted') => void
  /**
   * Optional semantic turn detector (e.g. Pipecat Smart Turn v3). Invoked on a short pause
   * after speech; returns probability [0..1] that user finished their turn, or null.
   */
  onPauseProbe?: (frames: readonly Float32Array[]) => Promise<number | null>
  /**
   * Optional hesitation/completeness hook checked when Smart Turn signals end-of-turn.
   * Returning true extends the silence window so a thinking/stuttering speaker isn't cut off.
   */
  shouldHoldTurn?: (frames: readonly Float32Array[]) => Promise<boolean> | boolean
  /**
   * Optional speculative STT hook fired alongside `onPauseProbe` to overlap local ASR with endpointing.
   */
  onSpeculativeProbe?: (frames: readonly Float32Array[]) => void
}

export interface SpeechQueryRecorderOptions extends SpeechQueryRecorderCallbacks {
  sampleRate?: number
  preBufferFrames?: number
  maxWaitFrames?: number // wait for speech onset after wake word (~6s @ 80ms)
  silenceStopFrames?: number // fallback silence stop (~1.44s @ 80ms)
  hesitationSilenceStopFrames?: number // extended silence when user hesitates mid-thought (~2.56s @ 80ms)
  smartProbeAfterSilenceFrames?: number // run semantic turn probe (~480ms @ 80ms)
  smartTurnThreshold?: number
  maxCaptureFrames?: number // hard cap (~60s @ 80ms)
  minSpeechFrames?: number // minimum active speech frames
}

export function computeFrameRms(frame: Float32Array): number {
  if (frame.length === 0) return 0
  let sumSq = 0
  for (let i = 0; i < frame.length; i++) {
    const s = frame[i]
    sumSq += s * s
  }
  return Math.sqrt(sumSq / frame.length)
}

/**
 * Stateful 16 kHz PCM capture & endpointing state machine supporting neural VAD
 * probabilities (Silero VAD) and audio-native semantic turn probing (Smart Turn v3).
 */
export class SpeechQueryRecorder {
  private readonly sampleRate: number
  private readonly preBufferFrames: number
  private readonly maxWaitFrames: number
  private readonly silenceStopFrames: number
  private readonly hesitationSilenceStopFrames: number
  private readonly smartProbeFrames: number
  private readonly smartTurnThreshold: number
  private readonly maxCaptureFrames: number
  private readonly minSpeechFrames: number
  private readonly callbacks: SpeechQueryRecorderCallbacks

  private _mode: QueryCaptureMode = 'idle'
  private preBuffer: Float32Array[] = []
  private capturedFrames: Float32Array[] = []
  private noiseFloorRms = 0.0015
  private speechGateMinVad = 0.38
  private speechGateMinRms = 0.0015
  private speechGateWhisper = false
  private waitFrames = 0
  private waitTimeoutPaused = false
  private speechFrames = 0
  private trailingSilenceFrames = 0
  private activeSilenceStopFrames = 18
  private resumedSpeechFrames = 0
  private smartProbeTriggeredForPause = false
  private pauseGeneration = 0

  constructor(options: SpeechQueryRecorderOptions = {}) {
    this.sampleRate = options.sampleRate ?? WAKE_WORD_SAMPLE_RATE
    this.preBufferFrames = options.preBufferFrames ?? 25 // 2 seconds, including wake-word detection latency
    this.maxWaitFrames = options.maxWaitFrames ?? 62 // ~5.0 s
    this.silenceStopFrames = options.silenceStopFrames ?? 14 // ~1.12 s fallback
    this.hesitationSilenceStopFrames = Math.max(
      this.silenceStopFrames + 8,
      options.hesitationSilenceStopFrames ?? 30 // ~2.4 s when speaker hesitates mid-thought
    )
    this.activeSilenceStopFrames = this.silenceStopFrames
    this.smartProbeFrames = options.smartProbeAfterSilenceFrames ?? (options.onPauseProbe ? 3 : 4) // 240 ms quick pause check with Smart Turn
    this.smartTurnThreshold = options.smartTurnThreshold ?? 0.52
    this.maxCaptureFrames = options.maxCaptureFrames ?? 750 // ~60 s
    this.minSpeechFrames = options.minSpeechFrames ?? 2 // 160 ms, including short commands
    this.callbacks = options
  }

  get mode(): QueryCaptureMode {
    return this._mode
  }

  get isCapturing(): boolean {
    return this._mode !== 'idle'
  }

  get waitFramesElapsed(): number {
    return this._mode === 'waiting_speech' ? this.waitFrames : 0
  }

  get capturedFrameCount(): number {
    return this.capturedFrames.length
  }

  getSnapshotFrames(): Float32Array[] {
    return this.capturedFrames.slice()
  }

  setWaitTimeoutPaused(paused: boolean): void {
    this.waitTimeoutPaused = paused && this._mode === 'waiting_speech'
  }

  updateSpeechGate(tuning: { minVadProb?: number; minRms?: number; whisperEnabled?: boolean }): void {
    if (typeof tuning.minVadProb === 'number' && Number.isFinite(tuning.minVadProb)) {
      this.speechGateMinVad = Math.max(0.18, Math.min(0.55, tuning.minVadProb))
    }
    if (typeof tuning.minRms === 'number' && Number.isFinite(tuning.minRms)) {
      this.speechGateMinRms = Math.max(0.0005, Math.min(0.006, tuning.minRms))
    }
    if (typeof tuning.whisperEnabled === 'boolean') {
      this.speechGateWhisper = tuning.whisperEnabled
    }
  }

  startWakeWordCapture(): void {
    const leadIn = this.preBuffer.slice(-this.preBufferFrames)
    this.capturedFrames = [...leadIn]
    this._mode = 'waiting_speech'
    this.waitFrames = 0
    this.waitTimeoutPaused = false
    this.speechFrames = 0
    this.trailingSilenceFrames = 0
    this.resumedSpeechFrames = 0
    this.smartProbeTriggeredForPause = false
    this.pauseGeneration++
  }

  startFollowUpCapture(initialSpeechFrames = 2): void {
    this.capturedFrames = [...this.preBuffer]
    this._mode = 'speaking'
    this.waitFrames = 0
    this.speechFrames = Math.max(1, initialSpeechFrames)
    this.trailingSilenceFrames = 0
    this.resumedSpeechFrames = 0
    this.smartProbeTriggeredForPause = false
    this.pauseGeneration++
    this.callbacks.onSpeechStart?.()
  }

  /**
   * Transitions seamlessly from passive listening into active VAD capture using an
   * already-recorded frame sequence (so zero speech is lost across async wake probing).
   */
  adoptContinuousSpeech(
    frames: readonly Float32Array[],
    initialSpeechFrames?: number,
    initialSilenceFrames = 0
  ): void {
    const valid = frames.filter((f) => f.length > 0)
    if (valid.length === 0) {
      this.startWakeWordCapture()
      return
    }
    const sliced = valid.length > this.maxCaptureFrames ? valid.slice(-this.maxCaptureFrames) : valid
    this.capturedFrames = sliced.map((f) => {
      const copy = new Float32Array(f.length)
      copy.set(f)
      return copy
    })
    this._mode = 'speaking'
    this.waitFrames = 0
    this.speechFrames = Math.max(1, initialSpeechFrames ?? sliced.length)
    this.trailingSilenceFrames = Math.max(0, initialSilenceFrames)
    this.resumedSpeechFrames = 0
    this.smartProbeTriggeredForPause = false
    this.pauseGeneration++
    this.callbacks.onSpeechStart?.()

    if (this.capturedFrames.length >= this.maxCaptureFrames || this.trailingSilenceFrames >= this.silenceStopFrames) {
      this.finalizeVadQuery()
    }
  }

  startPttCapture(): void {
    this.capturedFrames = this.preBuffer.slice(-5)
    this._mode = 'ptt'
    this.waitFrames = 0
    this.speechFrames = 0
    this.trailingSilenceFrames = 0
    this.resumedSpeechFrames = 0
    this.smartProbeTriggeredForPause = false
    this.pauseGeneration++
    this.callbacks.onSpeechStart?.()
  }

  stopPttCapture(): void {
    if (this._mode !== 'ptt') return
    if (this.speechFrames < 1) {
      this.resetToIdle()
      this.callbacks.onQueryCancelled?.('too_short')
      return
    }
    this.emitCaptured('ptt', this.capturedFrames)
  }

  cancel(): void {
    if (this._mode === 'idle') return
    this.resetToIdle()
    this.callbacks.onQueryCancelled?.('aborted')
  }

  cancelSilently(): void {
    if (this._mode === 'idle') return
    this.resetToIdle()
  }

  finishNow(): boolean {
    if (this._mode === 'speaking') {
      this.finalizeVadQuery()
      return true
    }
    if (this._mode === 'ptt') {
      this.stopPttCapture()
      return true
    }
    if (this._mode === 'waiting_speech') {
      this.cancel()
    }
    return false
  }

  clearAll(): void {
    this.preBuffer = []
    this.resetToIdle()
  }

  pushFrame(frame: Float32Array, vadProb?: number): void {
    if (frame.length === 0) return
    const copy = new Float32Array(frame.length)
    copy.set(frame)
    const rms = computeFrameRms(copy)

    if (this._mode === 'idle') {
      this.preBuffer.push(copy)
      if (this.preBuffer.length > this.preBufferFrames) {
        this.preBuffer.shift()
      }
      // Without neural VAD, do not teach the noise estimator that the wake word is
      // background noise: that would raise the threshold just before the command.
      if ((vadProb !== undefined && vadProb < 0.35) ||
          (vadProb === undefined && rms < Math.max(0.012, this.noiseFloorRms * 2))) {
        this.noiseFloorRms = Math.min(0.035, Math.max(0.001, this.noiseFloorRms * 0.94 + rms * 0.06))
      }
      return
    }

    let framePeakAbs = 0
    for (let i = 0; i < copy.length; i++) {
      const abs = Math.abs(copy[i])
      if (abs > framePeakAbs) framePeakAbs = abs
    }
    const nonVoiceBurst = isLikelyNonVoiceBurst(copy, rms, framePeakAbs, vadProb)
    const rmsThreshold = Math.min(0.09, Math.max(0.003, this.noiseFloorRms * 2.5))
    const hasSpeech =
      !nonVoiceBurst &&
      (vadProb !== undefined
        ? (vadProb >= this.speechGateMinVad && rms >= this.speechGateMinRms) ||
          (this.speechGateWhisper &&
            vadProb >= 0.16 &&
            computeHighBandRms(copy) >= 0.0006 &&
            rms >= 0.0005)
        : rms >= rmsThreshold)

    if (this._mode === 'ptt') {
      this.capturedFrames.push(copy)
      if (hasSpeech) this.speechFrames++
      if (this.capturedFrames.length >= this.maxCaptureFrames) {
        this.stopPttCapture()
      }
      return
    }

    if (this._mode === 'waiting_speech') {
      if (hasSpeech) {
        this._mode = 'speaking'
        this.waitTimeoutPaused = false
        this.speechFrames = 1
        this.trailingSilenceFrames = 0
        this.resumedSpeechFrames = 0
        this.smartProbeTriggeredForPause = false
        this.capturedFrames.push(copy)
        this.callbacks.onSpeechStart?.()
        return
      }

      this.capturedFrames.push(copy)
      if (this.capturedFrames.length > this.preBufferFrames) {
        this.capturedFrames.shift()
      }
      if (!this.waitTimeoutPaused) this.waitFrames++
      if (this.waitFrames >= this.maxWaitFrames) {
        this.resetToIdle()
        this.callbacks.onQueryCancelled?.('timeout')
      }
      return
    }

    // mode === 'speaking'
    this.capturedFrames.push(copy)
    if (hasSpeech) {
      this.speechFrames++
      this.pauseGeneration++
      if (this.trailingSilenceFrames >= this.smartProbeFrames) {
        this.resumedSpeechFrames++
        if (this.resumedSpeechFrames < 2) {
          this.trailingSilenceFrames++
        } else {
          this.trailingSilenceFrames = 0
          this.activeSilenceStopFrames = this.silenceStopFrames
          this.resumedSpeechFrames = 0
          this.smartProbeTriggeredForPause = false
        }
      } else {
        this.trailingSilenceFrames = 0
        this.activeSilenceStopFrames = this.silenceStopFrames
        this.resumedSpeechFrames = 0
        this.smartProbeTriggeredForPause = false
      }
    } else {
      this.trailingSilenceFrames++
      this.resumedSpeechFrames = 0
    }

    if (this.capturedFrames.length >= this.maxCaptureFrames) {
      this.finalizeVadQuery()
      return
    }

    if (
      (this.callbacks.onPauseProbe || this.callbacks.onSpeculativeProbe) &&
      !this.smartProbeTriggeredForPause &&
      this.speechFrames >= this.minSpeechFrames &&
      this.trailingSilenceFrames >= this.smartProbeFrames &&
      this.trailingSilenceFrames < this.activeSilenceStopFrames
    ) {
      this.smartProbeTriggeredForPause = true
      const gen = this.pauseGeneration
      const snapshot = this.capturedFrames.slice()
      this.callbacks.onSpeculativeProbe?.(snapshot)
      if (this.callbacks.onPauseProbe) {
        void this.callbacks
          .onPauseProbe(snapshot)
          .then(async (prob) => {
            if (gen !== this.pauseGeneration || this._mode !== 'speaking') return
            if (prob !== null && prob >= this.smartTurnThreshold) {
              if (this.callbacks.shouldHoldTurn) {
                const hold = await Promise.resolve(this.callbacks.shouldHoldTurn(snapshot)).catch(() => false)
                if (gen !== this.pauseGeneration || this._mode !== 'speaking') return
                if (hold) {
                  this.activeSilenceStopFrames = this.hesitationSilenceStopFrames
                  return
                }
              }
              this.finalizeVadQuery()
            }
          })
          .catch(() => {})
      }
    }

    if (this.trailingSilenceFrames >= this.activeSilenceStopFrames && this.resumedSpeechFrames === 0) {
      this.finalizeVadQuery()
    }
  }

  private finalizeVadQuery(): void {
    if (this.speechFrames < this.minSpeechFrames) {
      this.resetToIdle()
      this.callbacks.onQueryCancelled?.('too_short')
      return
    }

    this.emitCaptured('vad', this.capturedFrames)
  }

  private emitCaptured(mode: 'vad' | 'ptt', frames: Float32Array[]): void {
    let totalSamples = 0
    let sumSq = 0
    for (const f of frames) {
      totalSamples += f.length
      for (let i = 0; i < f.length; i++) sumSq += f[i] * f[i]
    }
    const avgRms = totalSamples > 0 ? Math.sqrt(sumSq / totalSamples) : 0
    const sttFrames = avgRms > 0 && avgRms < 0.01 ? normalizeAudioSliceForStt(frames, 0.024, 4.5) : frames
    // Prepend 200 ms and append 160 ms of clean silence so STT Mel/STFT encoders never clip the first phoneme.
    const headPad = new Float32Array(Math.round(this.sampleRate * 0.2))
    const tailPad = new Float32Array(Math.round(this.sampleRate * 0.16))
    const wav = encodePcm16Wav([headPad, ...sttFrames, tailPad], this.sampleRate)
    const query: CapturedSpeechQuery = {
      wavBase64: arrayBufferToBase64(wav),
      durationMs: Math.round((totalSamples / this.sampleRate) * 1000),
      mode
    }
    this.resetToIdle()
    this.callbacks.onQueryReady?.(query)
  }

  private resetToIdle(): void {
    this._mode = 'idle'
    this.capturedFrames = []
    this.waitFrames = 0
    this.waitTimeoutPaused = false
    this.speechFrames = 0
    this.trailingSilenceFrames = 0
    this.activeSilenceStopFrames = this.silenceStopFrames
    this.resumedSpeechFrames = 0
    this.smartProbeTriggeredForPause = false
    this.pauseGeneration++
  }
}
