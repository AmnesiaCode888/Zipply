import type { VoiceTranscribeResult, WakeWordDetectionEvent } from '../../../shared/wakeWord'
import type { VoiceHistoryTurn } from '../../../shared/voiceAssistant'
import type { VoiceAudioAdapter, VoiceInputMode } from './voice-types'
import { SileroVadRunner } from './silero-vad-runner'
import { SmartTurnRunner } from './smart-turn-runner'
import { computeFrameRms, SpeechQueryRecorder } from './speech-query-recorder'
import { arrayBufferToBase64, encodePcm16Wav } from './wav-encoder'
import { applyDictionaryCorrections } from './dictionary-corrector'
import {
  computeHighBandRms,
  computeZeroCrossingRate,
  loadVoiceCalibrationProfile,
  normalizeAudioSliceForStt,
  recordVerifiedWakeTemplate,
  rmsToLogLevel,
  verifySpeakerMatch,
  type VoiceCalibrationProfile
} from './personal-wake-calibrator'
import { extractAcousticVoiceSignature, SpeakerVerifier } from './speaker-verifier'
import {
  assessTranscriptTurnCompleteness,
  buildDictionaryPrompt,
  buildWakeDetectionPrompt,
  getCustomWakeWords,
  getSensitivityParams,
  getWakeAgentModelUrl,
  isBareZipplyInvocation,
  isContextDependentAcknowledgement,
  isFollowUpFarewell,
  isLikelyBackchannel,
  isLikelySttNoise,
  isStandaloneFarewellCommand,
  isUnrelatedMultiWordTranscript,
  loadVoiceWakePreferences,
  matchWakePhrase,
  shouldIgnoreTranscriptAsSelfTalkOrNoise,
  type VoiceWakePreferences
} from './wakeword-preferences'
import {
  isLikelyNonVoiceBurst,
  WAKE_WORD_CHUNK_SAMPLES,
  WAKE_WORD_SAMPLE_RATE,
  WakeWordEngine,
  type WakeWordRunner
} from './wakeword-engine'
import { WakeWordOnnxRunner } from './wakeword-onnx-runner'
import { InputQualityMonitor } from './input-quality'

export type WakeWordAdapterStatus =
  | 'idle'
  | 'starting'
  | 'listening'
  | 'followup'
  | 'capturing'
  | 'transcribing'
  | 'unsupported'
  | 'denied'
  | 'error'

export interface VoiceAudioWakeWordOptions {
  runner?: WakeWordRunner
  enablePassiveSttProbe?: boolean
  phrase?: string
  threshold?: number
  cooldownMs?: number
  followUpWindowMs?: number
  preferences?: VoiceWakePreferences
  calibration?: VoiceCalibrationProfile | null
  workletUrl?: string
  now?: () => number
  onWakeWord?: (event: WakeWordDetectionEvent) => void
  onQuerySpeechStart?: () => void
  onQueryCancelled?: (
    reason: 'timeout' | 'too_short' | 'aborted' | 'acknowledged' | 'not_addressed',
    detail?: string
  ) => void
  onPartialTranscript?: (text: string) => void
  getHistory?: () => VoiceHistoryTurn[]
  onTranscript?: (
    result: VoiceTranscribeResult,
    meta: { isStopCommand: boolean; isFarewell?: boolean; isFollowUp?: boolean; concise?: boolean }
  ) => void
  onTranscriptError?: (message: string) => void
  onStatusChange?: (status: WakeWordAdapterStatus, detail?: string) => void
  onAudioLevel?: (level: number, speechActive: boolean, bands?: number[]) => void
  onInputQualityChange?: (quiet: boolean) => void
  onEchoCancellationUnavailable?: () => void
  onBargeInDuck?: () => void
  onBargeInCommit?: () => void
  onBargeInResume?: () => void
  onFollowUpCountdown?: (remainingMs: number, totalMs: number) => void
}

const DEFAULT_FOLLOWUP_WINDOW_MS = 15_000
const DIRECT_WAKE_BYPASS_SCORE = 0.86
const getBorderlineThreshold = (threshold: number, antiNoiseVerify: boolean): number =>
  antiNoiseVerify ? Math.max(0.42, threshold - 0.28) : Infinity
const PLAYBACK_ECHO_TAIL_MS = 650
const BARGE_ONSET_GRACE_MS = 200
const BARGE_DUCK_FRAMES = 4 // ~320 ms
const BARGE_COMMIT_FRAMES = 8 // ~640 ms
const BARGE_RESUME_TIMEOUT_MS = 1150
const STOP_COMMAND_RE =
  /^(?:стоп|помолчи|хватит|тих|тихо|тише|тсс+|замолчи|заткнись|прекрати|остановись|стой|погоди|подожди|не\s+надо|отмена|stop|be\s+quiet|quiet|shut\s+up|cancel)[.!?,…\s]*$/i
const CONVERSATIONAL_STOP_RE =
  /(?:^|[\s,])(?:замолчи|помолчи|молчи|заткнись|не\s+говори(?:\s+мне)?|не\s+отвечай|хватит\s+(?:болтать|говорить)|вс[её],?\s*тихо|будь\s+тише|shut\s+up|be\s+quiet|stop\s+talking)(?:[\s,.!?…]*$|\b)/i

export function unwrapIpcErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw
    .replace(/^Error invoking remote method ['"][^'"]+['"]:\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .trim()
}

export function isStopCommandText(text: string): boolean {
  const clean = text.trim()
  if (!clean) return false
  if (STOP_COMMAND_RE.test(clean)) return true
  const words = clean.split(/\s+/).filter(Boolean)
  return words.length <= 9 && CONVERSATIONAL_STOP_RE.test(clean)
}

function resolveWorkletUrl(url?: string): string {
  if (url) return url
  if (typeof window !== 'undefined' && window.location?.href) {
    return new URL('./audio/wakeword-processor.js', window.location.href).href
  }
  return './audio/wakeword-processor.js'
}

function computeAverageSliceRms(frames: readonly Float32Array[]): number {
  let sumSq = 0
  let count = 0
  for (const f of frames) {
    for (let i = 0; i < f.length; i++) {
      sumSq += f[i] * f[i]
      count++
    }
  }
  return count > 0 ? Math.sqrt(sumSq / count) : 0
}

function computeActiveSpeechRms(frames: readonly Float32Array[], topK = 4): number {
  if (frames.length === 0) return 0
  const frameRms = frames.map((f) => computeFrameRms(f)).sort((a, b) => b - a)
  const count = Math.min(topK, frameRms.length)
  let sumSq = 0
  for (let i = 0; i < count; i++) {
    sumSq += frameRms[i] * frameRms[i]
  }
  return Math.sqrt(sumSq / count)
}

function computeMicBands(frame: Float32Array, barCount = 9): number[] {
  if (frame.length === 0) return new Array<number>(barCount).fill(0)
  const step = Math.max(1, Math.floor(frame.length / barCount))
  const out = new Array<number>(barCount).fill(0)
  for (let b = 0; b < barCount; b++) {
    const start = b * step
    const end = Math.min(frame.length, start + step)
    let sumSq = 0
    for (let i = start; i < end; i++) sumSq += frame[i] * frame[i]
    const rms = end > start ? Math.sqrt(sumSq / (end - start)) : 0
    out[b] = rmsToLogLevel(rms)
  }
  return out
}

/**
 * Full local voice pipeline adapter:
 * WebAudio capture with AEC + noise suppression -> Silero VAD -> openWakeWord (`zipply.onnx` + whisper sub-band)
 * -> full-duplex soft barge-in + adaptive follow-up -> SpeechQueryRecorder + Smart Turn v3 + speculative STT -> IPC STT.
 */
export function createVoiceAudioWakeWord(
  options: VoiceAudioWakeWordOptions = {}
): VoiceAudioAdapter {
  let prefs: VoiceWakePreferences = options.preferences ?? loadVoiceWakePreferences()
  const runner = options.runner ?? new WakeWordOnnxRunner({ classifierUrl: getWakeAgentModelUrl(prefs.wakeAgent) })
  const useCustomRunnerOnly = Boolean(options.runner)
  const passiveProbeEnabled = options.enablePassiveSttProbe ?? !useCustomRunnerOnly
  const sileroVad = useCustomRunnerOnly ? null : new SileroVadRunner()
  const smartTurn = useCustomRunnerOnly ? null : new SmartTurnRunner()
  const workletUrl = resolveWorkletUrl(options.workletUrl)
  const explicitFollowUpWindowMs = options.followUpWindowMs
  const now = options.now ?? Date.now
  let calibration: VoiceCalibrationProfile | null =
    options.calibration !== undefined
      ? options.calibration
      : useCustomRunnerOnly
        ? null
        : loadVoiceCalibrationProfile()

  let active = false
  let micMuted = false
  let inputMode: VoiceInputMode = 'vad'
  let disposed = false
  let captureEpoch = 0
  let startingEpoch: number | null = null
  let queryGeneration = 0
  let vadFailed = false
  let echoCancellationUnavailable = false
  let micGainNode: GainNode | null = null
  let frameQueue: Promise<void> = Promise.resolve()

  let followUpTimer: ReturnType<typeof setTimeout> | undefined
  let followUpInterval: ReturnType<typeof setInterval> | undefined
  let followUpActive = false
  let followUpHits = 0
  let followUpTotalMs = 0
  let followUpStartedAt = 0

  type BargeState = 'none' | 'monitoring' | 'ducked'
  let bargeState: BargeState = 'none'
  let speakingStartedAt = 0
  let bargeMonitorHits = 0
  let bargeSpeechFrames = 0
  let bargeSilenceFrames = 0
  let bargeOnsetSeq = 0
  let bargeResumeTimer: ReturnType<typeof setTimeout> | undefined
  let bargeSttChecking = false

  interface BufferedFrameEntry {
    seq: number
    frame: Float32Array
    speechActive: boolean
  }

  let frameSeq = 0
  const recentFrames: BufferedFrameEntry[] = []
  let passiveRing: Array<{ seq: number; frame: Float32Array }> = []
  let passiveUtterance: Float32Array[] = []
  let passiveStartSeq = 0
  let passiveSpeechFrames = 0
  let passiveSilenceFrames = 0
  let passiveProbedFirst = false
  let passiveProbedSecond = false
  let passiveProbeBusy = false
  let wakeVerifyBusy = false
  const speakerVerifier = new SpeakerVerifier()
  let assistantBusy = false
  let assistantSpeaking = false
  let pendingFrameCount = 0
  let echoTailUntil = 0
  let startupSuppressUntil = 0
  let playbackGeneration = 0
  const qualityMonitor = new InputQualityMonitor()
  let qualityQuiet = false
  let qualityCaptureActive = false
  let wakeDetectSeq = 0
  let wakeFastRecoverPending = false
  let captureHasWakePrefix = false
  let captureIsFollowUp = false
  let lastWakeTemporalTemplate: Float32Array | null = null
  let pendingPassiveBatch: {
    frames: Float32Array[]
    startSeq: number
    endSeq: number
    epoch: number
  } | null = null
  let localPassiveCapabilities: { hasAnyInstalled: boolean; hasFastOnnx: boolean } | null = null
  let localPassiveCheckedAt = 0
  let partialBusy = false
  let lastPartialFrameCount = 0
  let lastPartialText = ''
  let pendingIncompleteTranscript = ''

  let speculativeStt: {
    generation: number
    frameCount: number
    promise: Promise<VoiceTranscribeResult>
  } | null = null

  const resetPartialState = (): void => {
    lastPartialFrameCount = 0
    lastPartialText = ''
  }

  const resetPassiveBuffer = (): void => {
    passiveUtterance = []
    passiveStartSeq = 0
    passiveSpeechFrames = 0
    passiveSilenceFrames = 0
    passiveProbedFirst = false
    passiveProbedSecond = false
  }

  const clearBargeTimersAndState = (nextState: BargeState = 'none'): void => {
    if (bargeResumeTimer) {
      clearTimeout(bargeResumeTimer)
      bargeResumeTimer = undefined
    }
    bargeState = nextState
    bargeMonitorHits = 0
    bargeSpeechFrames = 0
    bargeSilenceFrames = 0
    bargeOnsetSeq = 0
    bargeSttChecking = false
  }

  let stream: MediaStream | null = null
  let audioCtx: AudioContext | null = null
  let sourceNode: MediaStreamAudioSourceNode | null = null
  let workletNode: AudioWorkletNode | null = null
  let sinkGain: GainNode | null = null
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined
  let deviceChangeTimer: ReturnType<typeof setTimeout> | undefined
  let deviceChangeAttached = false

  const setStatus = (status: WakeWordAdapterStatus, detail?: string): void => {
    const capturing = status === 'capturing'
    if (capturing !== qualityCaptureActive) {
      qualityCaptureActive = capturing
      qualityMonitor.reset()
      if (qualityQuiet) {
        qualityQuiet = false
        options.onInputQualityChange?.(false)
      }
    }
    options.onStatusChange?.(status, detail)
  }

  const shouldCapture = (): boolean => active && !micMuted && !disposed
  const isFullDuplexBargeInActive = (): boolean =>
    prefs.bargeInEnabled && !echoCancellationUnavailable && inputMode === 'vad'
  const suppressPlaybackAudio = (): boolean =>
    (assistantSpeaking && !isFullDuplexBargeInActive()) || (!assistantSpeaking && now() < echoTailUntil)

  const clearFollowUp = (): void => {
    if (followUpTimer) {
      clearTimeout(followUpTimer)
      followUpTimer = undefined
    }
    if (followUpInterval) {
      clearInterval(followUpInterval)
      followUpInterval = undefined
    }
    if (followUpActive) {
      options.onFollowUpCountdown?.(0, 0)
    }
    followUpActive = false
    followUpHits = 0
    followUpTotalMs = 0
    followUpStartedAt = 0
  }

  const resolveFollowUpDuration = (customDurationMs?: number): number => {
    if (!prefs.continuedConversation) return 0
    if (typeof explicitFollowUpWindowMs === 'number') {
      if (explicitFollowUpWindowMs <= 0) return 0
      return typeof customDurationMs === 'number' && customDurationMs > 0 ? customDurationMs : explicitFollowUpWindowMs
    }
    if (typeof customDurationMs === 'number' && customDurationMs > 0) return customDurationMs
    return DEFAULT_FOLLOWUP_WINDOW_MS
  }

  const openFollowUpWindow = (epoch: number, customDurationMs?: number): void => {
    const durationMs = resolveFollowUpDuration(customDurationMs)
    if (epoch !== captureEpoch || !shouldCapture() || inputMode !== 'vad' || durationMs <= 0) {
      if (epoch === captureEpoch && shouldCapture() && !recorder.isCapturing) setStatus('listening')
      return
    }
    clearFollowUp()
    followUpActive = true
    followUpTotalMs = durationMs
    followUpStartedAt = now()
    setStatus('followup')
    options.onFollowUpCountdown?.(durationMs, durationMs)

    followUpInterval = setInterval(() => {
      if (!followUpActive) return
      const elapsed = Math.max(0, now() - followUpStartedAt)
      const remaining = Math.max(0, followUpTotalMs - elapsed)
      options.onFollowUpCountdown?.(remaining, followUpTotalMs)
    }, 100)

    followUpTimer = setTimeout(() => {
      followUpTimer = undefined
      clearFollowUp()
      if (epoch === captureEpoch && shouldCapture() && !recorder.isCapturing) {
        setStatus('listening')
      }
    }, durationMs)
  }

  const recorder = new SpeechQueryRecorder({
    ...(smartTurn
      ? {
          smartProbeAfterSilenceFrames: 9,
          silenceStopFrames: 20,
          hesitationSilenceStopFrames: 32,
          smartTurnThreshold: 0.72,
          minSpeechFrames: 3
        }
      : { hesitationSilenceStopFrames: 28, minSpeechFrames: 3 }),
    onSpeechStart: () => {
      queryGeneration++
      speculativeStt = null
      resetPartialState()
      setStatus('capturing')
      options.onQuerySpeechStart?.()
    },
    onPauseProbe: smartTurn
      ? async (frames) => {
          if (!smartTurn.ready) return null
          return smartTurn.predictCompletion(frames)
        }
      : undefined,
    shouldHoldTurn: async () => {
      if (lastPartialText && !assessTranscriptTurnCompleteness(lastPartialText).complete) {
        return true
      }
      if (speculativeStt?.promise) {
        try {
          const quick = await Promise.race([
            speculativeStt.promise,
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 220))
          ])
          if (quick?.text && !assessTranscriptTurnCompleteness(quick.text).complete) {
            return true
          }
        } catch {
          /* ignore */
        }
      }
      return false
    },
    onSpeculativeProbe: (frames) => {
      if (!localPassiveCapabilities?.hasFastOnnx || !window.api?.voice?.transcribe) return
      if (captureHasWakePrefix || speculativeStt?.generation === queryGeneration) return
      const transcribe = window.api.voice.transcribe
      const gen = queryGeneration
      const frameCount = frames.length
      const headPad = new Float32Array(Math.round(WAKE_WORD_SAMPLE_RATE * 0.2))
      const tailPad = new Float32Array(Math.round(WAKE_WORD_SAMPLE_RATE * 0.16))
      const wav = encodePcm16Wav([headPad, ...frames, tailPad], WAKE_WORD_SAMPLE_RATE)
      const prompt = buildDictionaryPrompt(prefs)
      const promise = transcribe({
        audioBase64: arrayBufferToBase64(wav),
        mimeType: 'audio/wav',
        prompt: prompt || undefined,
        ...(prefs.language !== 'auto' ? { language: prefs.language } : {}),
        preferLocal: true
      })
      speculativeStt = { generation: gen, frameCount, promise }
      void promise.catch(() => {})
    },
    onQueryCancelled: (reason) => {
      const wasFollowUp = captureIsFollowUp
      wakeFastRecoverPending = false
      captureHasWakePrefix = false
      captureIsFollowUp = false
      speculativeStt = null
      resetPartialState()
      options.onQueryCancelled?.(wasFollowUp && reason === 'timeout' ? 'aborted' : reason)
      engine.reset()
      setStatus(shouldCapture() ? 'listening' : 'idle')
    },
    onQueryReady: (query) => {
      wakeFastRecoverPending = false
      const epoch = captureEpoch
      const stripWakePrefix = captureHasWakePrefix
      const isFollowUp = captureIsFollowUp
      captureHasWakePrefix = false
      captureIsFollowUp = false
      resetPartialState()
      if (isFollowUp && prefs.speakerVerifyEnabled) {
        const slice = recentFrames.slice(-22).map((e) => e.frame)
        if (slice.length >= 2) {
          void checkSpeakerMatch(slice).then((ok) => {
            if (epoch !== captureEpoch || disposed) return
            if (!ok) {
              options.onQueryCancelled?.('aborted')
              if (shouldCapture() && !assistantBusy) openFollowUpWindow(epoch)
              return
            }
            void transcribeQuery(query.wavBase64, epoch, stripWakePrefix, isFollowUp, query.durationMs)
          })
          return
        }
      }
      void transcribeQuery(query.wavBase64, epoch, stripWakePrefix, isFollowUp, query.durationMs)
    }
  })

  const getEffectiveWakeWords = (): string[] => {
    const learned = calibration?.learnedAliases ?? []
    if (learned.length === 0) return prefs.wakeWords
    const seen = new Set(prefs.wakeWords.map((w) => w.toLowerCase()))
    const merged = [...prefs.wakeWords]
    for (const alias of learned) {
      if (!seen.has(alias.toLowerCase())) merged.push(alias)
    }
    return merged
  }

  const computeEffectiveTuning = () => {
    const base = getSensitivityParams(prefs.sensitivity, prefs.antiNoiseVerify)
    let threshold = options.threshold ?? base.threshold
    let minRms = base.minRms
    let minVadProb = base.minVadProb
    let borderlineThreshold = getBorderlineThreshold(threshold, prefs.antiNoiseVerify)
    let whisperEnabled = false
    let whisperThreshold = 0.44
    let whisperHighBandMultiplier = 2.2
    let calibratedNoiseFloorRms: number | null = null
    let prototypes: readonly (readonly number[])[] = []
    let temporalTemplates: readonly (readonly number[])[] = []

    if (calibration && options.threshold === undefined && prefs.sensitivity !== 'strict') {
      threshold = Math.max(0.52, Math.min(threshold, calibration.calibratedThreshold))
      minRms = Math.min(minRms, calibration.calibratedMinRms)
      minVadProb = Math.max(0.30, Math.min(minVadProb, calibration.calibratedMinVad ?? minVadProb))
      borderlineThreshold = getBorderlineThreshold(threshold, prefs.antiNoiseVerify)
      if (prefs.antiNoiseVerify) {
        borderlineThreshold = Math.min(borderlineThreshold, calibration.calibratedBorderline)
      }
      whisperEnabled = calibration.whisperEnabled
      whisperThreshold = calibration.whisperThreshold
      calibratedNoiseFloorRms = calibration.noiseFloorRms
      prototypes = calibration.prototypes
      temporalTemplates = [...(calibration.temporalTemplates ?? []), ...(calibration.adaptiveTemplates ?? [])]
    }
    const useZipplyStrictGuard =
      !useCustomRunnerOnly &&
      !calibration &&
      prefs.wakeAgent === 'zipply' &&
      options.threshold === undefined &&
      prefs.sensitivity !== 'strict'
    if (useZipplyStrictGuard) {
      threshold = Math.min(threshold, 0.72)
      borderlineThreshold = getBorderlineThreshold(threshold, prefs.antiNoiseVerify)
    }
    const minActiveSpeechFrames = base.minActiveSpeechFrames
    const instantScoreThreshold =
      !useCustomRunnerOnly && options.threshold === undefined
        ? prefs.sensitivity === 'strict'
          ? Infinity
          : 0.86
        : base.instantScoreThreshold
    return {
      ...base,
      threshold,
      instantScoreThreshold,
      minRms,
      minVadProb,
      minActiveSpeechFrames,
      borderlineThreshold,
      whisperEnabled,
      whisperThreshold,
      whisperHighBandMultiplier,
      calibratedNoiseFloorRms,
      prototypes,
      temporalTemplates
    }
  }

  const initialTuning = computeEffectiveTuning()
  recorder.updateSpeechGate({
    minVadProb: initialTuning.minVadProb,
    minRms: initialTuning.minRms,
    whisperEnabled: initialTuning.whisperEnabled
  })
  const engine = new WakeWordEngine({
    runner,
    phrase: options.phrase,
    threshold: initialTuning.threshold,
    borderlineThreshold: initialTuning.borderlineThreshold,
    instantScoreThreshold: initialTuning.instantScoreThreshold,
    cooldownMs: options.cooldownMs,
    minConsecutiveHits: initialTuning.minConsecutiveHits,
    minRms: initialTuning.minRms,
    minVadProb: initialTuning.minVadProb,
    minActiveSpeechFrames: initialTuning.minActiveSpeechFrames,
    noiseFloorMultiplier: initialTuning.noiseFloorMultiplier,
    whisperEnabled: initialTuning.whisperEnabled,
    whisperThreshold: initialTuning.whisperThreshold,
    whisperHighBandMultiplier: initialTuning.whisperHighBandMultiplier,
    calibratedNoiseFloorRms: initialTuning.calibratedNoiseFloorRms ?? undefined,
    prototypes: initialTuning.prototypes,
    temporalTemplates: initialTuning.temporalTemplates,
    now,
    onDetected: (event) => {
      if (assistantSpeaking || now() < echoTailUntil || now() < startupSuppressUntil) return
      const hasLocalVerify =
        localPassiveCapabilities?.hasFastOnnx === true ||
        localPassiveCapabilities?.hasAnyInstalled === true
      const shouldVerifyHit =
        prefs.antiNoiseVerify &&
        event.score < DIRECT_WAKE_BYPASS_SCORE &&
        (hasLocalVerify ||
          (localPassiveCapabilities === null && Boolean(window.api?.voice?.listSttModels))) &&
        Boolean(window.api?.voice?.transcribe) &&
        inputMode === 'vad' &&
        !recorder.isCapturing &&
        !followUpActive &&
        shouldCapture()

      if (shouldVerifyHit) {
        const slice = recentFrames.slice(-22)
        if (slice.length >= 2) {
          void verifyWakeSliceWithLocalStt({
            frames: slice.map((e) => e.frame),
            startSeq: slice[0].seq,
            endSeq: slice[slice.length - 1].seq,
            epoch: captureEpoch,
            getTargetWords: () => getEffectiveWakeWords(),
            fallbackScore: event.score,
            allowQuietWhisper: true,
            trustOnDetected: true
          })
          return
        }
      }

      const finishDirectWake = (): void => {
        clearFollowUp()
        resetPassiveBuffer()
        lastWakeTemporalTemplate = runner.getTemporalTemplate?.() ?? null
        try {
          window.api?.voice?.sendWakeWord?.(event)
        } catch (err) {
          console.warn('[wakeword] failed to send IPC wake-word event:', err)
        }
        if (inputMode === 'vad' && shouldCapture() && !recorder.isCapturing) {
          queryGeneration++
          speculativeStt = null
          engine.reset()
          wakeDetectSeq = frameSeq
          wakeFastRecoverPending = true
          captureHasWakePrefix = true
          captureIsFollowUp = false
          recorder.startWakeWordCapture()
          setStatus('capturing')
        }
        options.onWakeWord?.(event)
      }

      if (
        prefs.speakerVerifyEnabled &&
        (calibration?.speakerCentroid?.length || calibration?.speakerAcousticCentroid?.length)
      ) {
        const slice = recentFrames.slice(-22).map((e) => e.frame)
        if (slice.length >= 2) {
          const detectEpoch = captureEpoch
          void checkSpeakerMatch(slice).then((ok) => {
            if (detectEpoch !== captureEpoch || !shouldCapture() || assistantSpeaking || recorder.isCapturing) return
            if (!ok) {
              recentFrames.length = 0
              engine.reset(true, false)
              return
            }
            finishDirectWake()
          })
          return
        }
      }

      finishDirectWake()
    },
    onBorderline: (event) => {
      if (!prefs.antiNoiseVerify || inputMode !== 'vad' || assistantSpeaking || now() < echoTailUntil || now() < startupSuppressUntil || recorder.isCapturing || followUpActive || !shouldCapture()) {
        return
      }
      if (!window.api?.voice?.listSttModels || !window.api?.voice?.transcribe) return
      const slice = recentFrames.slice(-22)
      if (slice.length < 2) return
      void verifyWakeSliceWithLocalStt({
        frames: slice.map((e) => e.frame),
        startSeq: slice[0].seq,
        endSeq: slice[slice.length - 1].seq,
        epoch: captureEpoch,
        getTargetWords: () => getEffectiveWakeWords(),
        fallbackScore: event.score,
        allowQuietWhisper: true
      })
    }
  })

  const getLocalPassiveCapabilities = async (): Promise<{ hasAnyInstalled: boolean; hasFastOnnx: boolean }> => {
    const t = Date.now()
    if (localPassiveCapabilities !== null && t - localPassiveCheckedAt < 15_000) {
      return localPassiveCapabilities
    }
    localPassiveCheckedAt = t
    try {
      const models = await window.api?.voice?.listSttModels?.()
      const installed = Array.isArray(models) ? models.filter((m) => m.installed) : []
      localPassiveCapabilities = {
        hasAnyInstalled: installed.length > 0,
        hasFastOnnx: installed.some((m) => m.engine === 'onnx-asr' || /gigaam|parakeet/i.test(m.id))
      }
    } catch {
      localPassiveCapabilities = { hasAnyInstalled: false, hasFastOnnx: false }
    }
    return localPassiveCapabilities
  }

  const getPassiveTargetWords = (caps: { hasAnyInstalled: boolean; hasFastOnnx: boolean } | null): string[] => {
    if (!prefs.customWordsAssist || !caps?.hasAnyInstalled) return []
    return prefs.wakeWords
  }

  const isLocalPassiveEnabled = async (): Promise<boolean> => {
    const caps = await getLocalPassiveCapabilities()
    return caps.hasAnyInstalled
  }

  const recoverFastPostWakeCommand = async (frames: Float32Array[], epoch: number): Promise<void> => {
    const generation = queryGeneration
    const transcribe = window.api?.voice?.transcribe
    if (!transcribe || epoch !== captureEpoch || !shouldCapture()) return
    if (recorder.mode !== 'waiting_speech') return
    recorder.setWaitTimeoutPaused(true)
    setStatus('transcribing')
    try {
      const headPad = new Float32Array(Math.round(WAKE_WORD_SAMPLE_RATE * 0.2))
      const tailPad = new Float32Array(Math.round(WAKE_WORD_SAMPLE_RATE * 0.16))
      const wav = encodePcm16Wav([headPad, ...frames, tailPad], WAKE_WORD_SAMPLE_RATE)
      const result = await transcribe({
        audioBase64: arrayBufferToBase64(wav),
        mimeType: 'audio/wav',
        prompt: buildDictionaryPrompt(prefs) || undefined,
        ...(prefs.language !== 'auto' ? { language: prefs.language } : {})
      })
      if (epoch !== captureEpoch || generation !== queryGeneration || !shouldCapture() || recorder.mode !== 'waiting_speech') return
      if (isLikelySttNoise(result.text)) return

      const match = matchWakePhrase(result.text, getEffectiveWakeWords())
      if (!match.matched || !match.commandText || isLikelySttNoise(match.commandText)) return

      recorder.cancelSilently()
      captureHasWakePrefix = false
      captureIsFollowUp = false
      engine.reset()
      const cleanResult: VoiceTranscribeResult = {
        ...result,
        text: applyDictionaryCorrections(match.commandText, prefs)
      }
      const stopCmd = isStopCommandText(cleanResult.text)
      const farewellCmd = !stopCmd && isStandaloneFarewellCommand(cleanResult.text)
      options.onTranscript?.(cleanResult, {
        isStopCommand: stopCmd,
        isFarewell: farewellCmd,
        isFollowUp: false
      })
      if (!stopCmd && !farewellCmd && !assistantBusy) {
        openFollowUpWindow(epoch)
      } else {
        if (stopCmd || farewellCmd) clearFollowUp()
        setStatus('listening')
      }
    } catch (error) {
      if (epoch !== captureEpoch || generation !== queryGeneration || !shouldCapture() || recorder.mode !== 'waiting_speech') return
      recorder.cancelSilently()
      options.onTranscriptError?.(unwrapIpcErrorMessage(error) || 'Не удалось распознать запрос.')
      setStatus('listening')
    } finally {
      if (epoch === captureEpoch && generation === queryGeneration && shouldCapture() && recorder.mode === 'waiting_speech') {
        recorder.setWaitTimeoutPaused(false)
        setStatus('capturing')
      }
    }
  }

  const checkSpeakerMatch = async (
    frames: readonly Float32Array[],
    isWhisper = false
  ): Promise<boolean> => {
    if (!prefs.speakerVerifyEnabled) return true
    if (!calibration || (!calibration.speakerCentroid?.length && !calibration.speakerAcousticCentroid?.length)) {
      return true
    }
    if (frames.length === 0) return true
    const total = frames.reduce((acc, f) => acc + f.length, 0)
    const flat = new Float32Array(total)
    let offset = 0
    for (const f of frames) {
      flat.set(f, offset)
      offset += f.length
    }
    const acoustic = extractAcousticVoiceSignature(flat)
    const embedding = calibration.speakerCentroid?.length
      ? await speakerVerifier.computeEmbedding(flat)
      : null
    const res = verifySpeakerMatch(calibration, embedding, acoustic, {
      threshold: prefs.speakerVerifyThreshold,
      isWhisper
    })
    return res.matched
  }

  const verifyWakeSliceWithLocalStt = async (params: {
    frames: Float32Array[]
    startSeq: number
    endSeq: number
    epoch: number
    getTargetWords: (caps: { hasAnyInstalled: boolean; hasFastOnnx: boolean }) => string[]
    fallbackScore: number
    allowQuietWhisper?: boolean
    trustOnDetected?: boolean
    priority?: 'wake' | 'passive'
  }): Promise<void> => {
    const {
      frames,
      startSeq,
      endSeq,
      epoch,
      getTargetWords,
      fallbackScore,
      allowQuietWhisper,
      trustOnDetected = false,
      priority = allowQuietWhisper ? 'wake' : 'passive'
    } = params
    if (priority === 'passive' && (passiveProbeBusy || wakeVerifyBusy)) return
    if (priority === 'wake' && wakeVerifyBusy) return
    if (epoch !== captureEpoch || !shouldCapture() || assistantSpeaking || now() < echoTailUntil || now() < startupSuppressUntil) return
    const transcribe = window.api?.voice?.transcribe
    if (!transcribe) return
    if (priority === 'wake') wakeVerifyBusy = true
    else passiveProbeBusy = true
    const probePlaybackGeneration = playbackGeneration
    let matchedWake = false
    try {
      const caps = await getLocalPassiveCapabilities()
      if (!caps.hasAnyInstalled) return
      const targetWords = getTargetWords(caps)
      if (targetWords.length === 0) return
      if (epoch !== captureEpoch || !shouldCapture() || recorder.isCapturing || followUpActive || assistantSpeaking || now() < echoTailUntil || probePlaybackGeneration !== playbackGeneration) return
      const avgRms = computeAverageSliceRms(frames)
      const activeSpeechRms = computeActiveSpeechRms(frames)
      if (!allowQuietWhisper && activeSpeechRms < 0.0022) return
      if (activeSpeechRms < 0.0006) return
      const sttFrames =
        activeSpeechRms < 0.015 || avgRms < 0.012 ? normalizeAudioSliceForStt(frames) : frames
      const headPad = new Float32Array(Math.round(WAKE_WORD_SAMPLE_RATE * 0.2))
      const tailPad = new Float32Array(Math.round(WAKE_WORD_SAMPLE_RATE * 0.16))
      const wav = encodePcm16Wav([headPad, ...sttFrames, tailPad], WAKE_WORD_SAMPLE_RATE)
      const prompt = buildWakeDetectionPrompt(prefs) || undefined
      const result = await transcribe({
        audioBase64: arrayBufferToBase64(wav),
        mimeType: 'audio/wav',
        ...(prompt ? { prompt } : {}),
        ...(prefs.language !== 'auto' ? { language: prefs.language } : {}),
        preferLocal: true
      })
      if (epoch !== captureEpoch || !shouldCapture() || recorder.isCapturing || followUpActive || assistantSpeaking || now() < echoTailUntil || probePlaybackGeneration !== playbackGeneration) {
        return
      }

      const currentTargets = getTargetWords(caps)
      if (currentTargets.length === 0) return
      const isSttNoise = isLikelySttNoise(result.text)
      const match = isSttNoise
        ? { matched: false, matchedWord: '', commandText: '' }
        : matchWakePhrase(result.text, currentTargets, {
            strictZipply: priority === 'passive'
          })
      const effectiveTuning = computeEffectiveTuning()
      let accepted = false
      if (match.matched) {
        accepted = !(
          priority === 'passive' &&
          isBareZipplyInvocation(match.matchedWord) &&
          !match.commandText &&
          activeSpeechRms < 0.008
        )
      } else if (trustOnDetected) {
        accepted = isSttNoise
          ? fallbackScore >= effectiveTuning.threshold + 0.08
          : !isUnrelatedMultiWordTranscript(result.text, currentTargets)
      }
      if (!accepted) {
        engine.reset(false, false)
        return
      }
      if (prefs.speakerVerifyEnabled) {
        const speakerOk = await checkSpeakerMatch(frames, Boolean(allowQuietWhisper && activeSpeechRms < 0.008))
        if (epoch !== captureEpoch || !shouldCapture() || recorder.isCapturing || assistantSpeaking) return
        if (!speakerOk) {
          engine.reset(false, false)
          return
        }
      }

      matchedWake = true
      pendingPassiveBatch = null
      lastWakeTemporalTemplate = runner.getTemporalTemplate?.() ?? null

      const isLearnedAlias = Boolean(match.matchedWord && calibration?.learnedAliases.includes(match.matchedWord))
      const ev: WakeWordDetectionEvent = {
        phrase: (!isLearnedAlias && match.matchedWord) || prefs.wakeWords[0] || 'Zipply',
        score: fallbackScore,
        threshold: computeEffectiveTuning().threshold,
        timestamp: now()
      }
      try {
        window.api?.voice?.sendWakeWord?.(ev)
      } catch {
        /* ignore */
      }
      options.onWakeWord?.(ev)

      const laterEntries = recentFrames.filter((e) => e.seq > endSeq)
      const laterSpeechFrames = laterEntries.reduce((acc, e) => acc + (e.speechActive ? 1 : 0), 0)
      const ongoingSpeechNow = passiveUtterance.length > 0 && passiveSilenceFrames < 3

      // If the user kept talking during or after the probed slice, hand off the seamless
      // continuous frame sequence to SpeechQueryRecorder so Smart Turn / Silero captures the full query.
      if (ongoingSpeechNow || laterSpeechFrames >= 1) {
        const fullEntries = recentFrames.filter((e) => e.seq >= startSeq)
        const handoffFrames = fullEntries.length > 0 ? fullEntries.map((e) => e.frame) : frames
        let speechCount = fullEntries.reduce((acc, e) => acc + (e.speechActive ? 1 : 0), 0)
        speechCount = Math.max(1, speechCount)
        let trailingSilence = 0
        for (let i = fullEntries.length - 1; i >= 0; i--) {
          if (fullEntries[i].speechActive) break
          trailingSilence++
        }
        engine.reset()
        resetPassiveBuffer()
        setStatus('capturing')
        captureHasWakePrefix = true
        captureIsFollowUp = false
        recorder.adoptContinuousSpeech(handoffFrames, speechCount, trailingSilence)
        return
      }

      if (match.commandText && !isLikelySttNoise(match.commandText)) {
        resetPassiveBuffer()
        const cleanResult: VoiceTranscribeResult = {
          ...result,
          text: applyDictionaryCorrections(match.commandText, prefs)
        }
        const stopCmd = isStopCommandText(cleanResult.text)
        const farewellCmd = !stopCmd && isStandaloneFarewellCommand(cleanResult.text)
        options.onTranscript?.(cleanResult, {
          isStopCommand: stopCmd,
          isFarewell: farewellCmd,
          isFollowUp: false
        })
        if (!stopCmd && !farewellCmd && !assistantBusy) openFollowUpWindow(epoch)
        else {
          if (stopCmd || farewellCmd) clearFollowUp()
          setStatus('listening')
        }
        return
      }

      engine.reset()
      resetPassiveBuffer()
      captureHasWakePrefix = true
      captureIsFollowUp = false
      recorder.startWakeWordCapture()
      setStatus('capturing')
    } catch {
      /* background check ignores transient errors silently */
    } finally {
      if (priority === 'wake') wakeVerifyBusy = false
      else passiveProbeBusy = false
      if (!matchedWake && pendingPassiveBatch && !passiveProbeBusy && !wakeVerifyBusy) {
        const nextBatch = pendingPassiveBatch
        pendingPassiveBatch = null
        if (nextBatch.epoch === captureEpoch && shouldCapture() && !recorder.isCapturing && !followUpActive) {
          void probeCustomWakeWord(nextBatch.frames, nextBatch.startSeq, nextBatch.endSeq, nextBatch.epoch)
        }
      }
    }
  }

  const probeCustomWakeWord = async (
    frames: Float32Array[],
    startSeq: number,
    endSeq: number,
    epoch: number
  ): Promise<void> => {
    if (!prefs.customWordsAssist || prefs.wakeWords.length === 0) return
    if (localPassiveCapabilities !== null && getPassiveTargetWords(localPassiveCapabilities).length === 0) return
    return verifyWakeSliceWithLocalStt({
      frames,
      startSeq,
      endSeq,
      epoch,
      getTargetWords: (caps) => getPassiveTargetWords(caps),
      fallbackScore: 0.99
    })
  }

  const normalizeRecognizedText = (
    rawText: string,
    stripLeadingWake: boolean,
    dropBareWake = false
  ): string => {
    let text = rawText
    if (stripLeadingWake) {
      const leadWakeMatch = matchWakePhrase(rawText, getEffectiveWakeWords(), { leadingOnly: true })
      if (leadWakeMatch.matched) {
        if (!leadWakeMatch.commandText || isLikelySttNoise(leadWakeMatch.commandText)) {
          if (dropBareWake) return ''
        } else {
          text = leadWakeMatch.commandText
        }
      }
    }
    return applyDictionaryCorrections(text, prefs)
  }

  const emitPartialPreview = async (
    frames: Float32Array[],
    stripWakePrefix: boolean,
    epoch: number,
    generation: number
  ): Promise<void> => {
    if (partialBusy || epoch !== captureEpoch || generation !== queryGeneration || !shouldCapture() || !recorder.isCapturing) {
      return
    }
    const transcribe = window.api?.voice?.transcribe
    if (!transcribe || !options.onPartialTranscript) return
    partialBusy = true
    try {
      if (!(await isLocalPassiveEnabled())) return
      if (epoch !== captureEpoch || generation !== queryGeneration || disposed || !shouldCapture() || !recorder.isCapturing) {
        return
      }
      const headPad = new Float32Array(Math.round(WAKE_WORD_SAMPLE_RATE * 0.2))
      const tailPad = new Float32Array(Math.round(WAKE_WORD_SAMPLE_RATE * 0.16))
      const wav = encodePcm16Wav([headPad, ...frames, tailPad], WAKE_WORD_SAMPLE_RATE)
      const prompt = buildDictionaryPrompt(prefs)
      const result = await transcribe({
        audioBase64: arrayBufferToBase64(wav),
        mimeType: 'audio/wav',
        prompt: prompt || undefined,
        ...(prefs.language !== 'auto' ? { language: prefs.language } : {}),
        preferLocal: true
      })
      if (epoch !== captureEpoch || generation !== queryGeneration || disposed || !shouldCapture() || !recorder.isCapturing) {
        return
      }
      if (isLikelySttNoise(result.text)) return
      const clean = normalizeRecognizedText(result.text, stripWakePrefix, true).trim()
      if (!clean || isLikelySttNoise(clean) || clean === lastPartialText) return
      lastPartialText = clean
      options.onPartialTranscript(clean)
    } catch {
      /* partial preview is best-effort and never interrupts active recording */
    } finally {
      partialBusy = false
    }
  }

  const transcribeQuery = async (
    audioBase64: string,
    epoch: number,
    stripWakePrefix: boolean,
    isFollowUp: boolean,
    durationMs = 0
  ): Promise<void> => {
    const generation = ++queryGeneration
    const specSnapshot = speculativeStt
    speculativeStt = null
    clearFollowUp()
    resetPassiveBuffer()
    const transcribe = window.api?.voice?.transcribe
    if (!transcribe) {
      options.onTranscriptError?.('Распознавание речи доступно только в приложении Zipply.')
      if (epoch === captureEpoch && shouldCapture()) setStatus('listening')
      return
    }

    setStatus('transcribing')
    try {
      let result: VoiceTranscribeResult
      const expectedFrames = Math.round((durationMs / 1000) * (WAKE_WORD_SAMPLE_RATE / WAKE_WORD_CHUNK_SAMPLES))
      if (
        specSnapshot &&
        specSnapshot.generation === generation - 1 &&
        Math.abs(expectedFrames - specSnapshot.frameCount) <= 3
      ) {
        result = await specSnapshot.promise
      } else {
        const prompt = buildDictionaryPrompt(prefs)
        result = await transcribe({
          audioBase64,
          mimeType: 'audio/wav',
          prompt: prompt || undefined,
          ...(prefs.language !== 'auto' ? { language: prefs.language } : {})
        })
      }
      if (epoch !== captureEpoch || disposed || generation !== queryGeneration) return
      if (isLikelySttNoise(result.text)) {
        options.onQueryCancelled?.('aborted')
        if (epoch === captureEpoch && shouldCapture()) setStatus('listening')
        return
      }
      const finalResult: VoiceTranscribeResult = {
        ...result,
        text: normalizeRecognizedText(result.text, stripWakePrefix, stripWakePrefix)
      }
      if (stripWakePrefix && !finalResult.text.trim()) {
        lastWakeTemporalTemplate = null
        options.onQueryCancelled?.('aborted')
        if (epoch === captureEpoch && shouldCapture()) {
          setStatus('listening')
        }
        return
      }
      const hasContextGate = Boolean(window.api?.voice?.checkContextGate)
      const isContextAck = isContextDependentAcknowledgement(finalResult.text)
      if (
        !(hasContextGate && isContextAck) &&
        shouldIgnoreTranscriptAsSelfTalkOrNoise(finalResult.text, { isFollowUp, hasWakePrefix: stripWakePrefix })
      ) {
        options.onQueryCancelled?.('aborted')
        if (epoch === captureEpoch && shouldCapture()) {
          if (isFollowUp && !assistantBusy) openFollowUpWindow(epoch)
          else setStatus('listening')
        }
        return
      }
      const stopCmd = isStopCommandText(finalResult.text)
      const farewellCmd =
        !stopCmd &&
        (isStandaloneFarewellCommand(finalResult.text) ||
          (isFollowUp && isFollowUpFarewell(finalResult.text)))
      let conciseHint: boolean | undefined
      if (!stopCmd && !farewellCmd) {
        const mergedText = pendingIncompleteTranscript
          ? `${pendingIncompleteTranscript} ${finalResult.text}`.trim()
          : finalResult.text
        const hadPending = Boolean(pendingIncompleteTranscript)
        if (window.api?.voice?.checkContextGate) {
          try {
            const gate = await window.api.voice.checkContextGate({
              transcript: mergedText,
              history: options.getHistory?.(),
              inFollowUp: isFollowUp
            })
            if (epoch !== captureEpoch || disposed || generation !== queryGeneration) return
            if (gate.ignoreAsNoise) {
              pendingIncompleteTranscript = ''
              options.onQueryCancelled?.('aborted')
              if (epoch === captureEpoch && shouldCapture()) {
                if (isFollowUp && !assistantBusy) openFollowUpWindow(epoch)
                else setStatus('listening')
              }
              return
            }
            const isAckOnly =
              !gate.addressed &&
              (gate.reason === 'acknowledgement_only' || isContextDependentAcknowledgement(mergedText))
            if (isAckOnly || (isFollowUp && !gate.addressed && !hadPending)) {
              pendingIncompleteTranscript = ''
              options.onQueryCancelled?.(isAckOnly ? 'acknowledged' : 'not_addressed', finalResult.text)
              if (epoch === captureEpoch && shouldCapture()) {
                if (!isAckOnly && isFollowUp && !assistantBusy) openFollowUpWindow(epoch)
                else setStatus('listening')
              }
              return
            }
            if (!gate.complete && !hadPending) {
              pendingIncompleteTranscript = mergedText
              options.onPartialTranscript?.(`${mergedText}…`)
              if (epoch === captureEpoch && shouldCapture() && !assistantBusy) {
                openFollowUpWindow(epoch, 6000)
              }
              return
            }
            conciseHint = gate.concise
          } catch {
            /* fall back to direct transcript delivery if context gate fails */
          }
        }
        pendingIncompleteTranscript = ''
        finalResult.text = mergedText
      } else {
        pendingIncompleteTranscript = ''
      }
      if (
        !stopCmd &&
        !farewellCmd &&
        stripWakePrefix &&
        finalResult.text.trim() &&
        lastWakeTemporalTemplate &&
        calibration?.version === 2 &&
        !useCustomRunnerOnly
      ) {
        const updatedProfile = recordVerifiedWakeTemplate(lastWakeTemporalTemplate)
        lastWakeTemporalTemplate = null
        if (updatedProfile) {
          calibration = updatedProfile
          if (options.threshold === undefined) {
            engine.updateTuning(computeEffectiveTuning())
          }
        }
      } else {
        lastWakeTemporalTemplate = null
      }
      options.onTranscript?.(finalResult, {
        isStopCommand: stopCmd,
        isFarewell: farewellCmd,
        isFollowUp,
        ...(conciseHint !== undefined ? { concise: conciseHint } : {})
      })
      if (stopCmd || farewellCmd) {
        clearFollowUp()
        setStatus('listening')
        return
      }
      if (finalResult.text.trim() && !assistantBusy) {
        openFollowUpWindow(epoch)
        return
      }
    } catch (err) {
      if (epoch !== captureEpoch || disposed || generation !== queryGeneration) return
      const msg = unwrapIpcErrorMessage(err) || 'Не удалось распознать запрос.'
      options.onTranscriptError?.(msg)
    } finally {
      if (generation !== queryGeneration) return
      engine.reset()
      if (epoch === captureEpoch && !disposed && !recorder.isCapturing && !followUpActive) {
        setStatus(shouldCapture() ? 'listening' : 'idle')
      }
    }
  }

  const commitHardBargeIn = (epoch: number): void => {
    if (!assistantSpeaking || epoch !== captureEpoch || !shouldCapture()) return
    const onsetSeq = bargeOnsetSeq || Math.max(1, frameSeq - 6)
    const speechCount = Math.max(1, bargeSpeechFrames)
    clearBargeTimersAndState('none')
    clearFollowUp()
    assistantSpeaking = false
    echoTailUntil = 0
    startupSuppressUntil = 0
    playbackGeneration++
    options.onBargeInCommit?.()

    const preRollEntries = recentFrames.filter((e) => e.seq >= onsetSeq)
    const frames = preRollEntries.map((e) => e.frame)
    captureHasWakePrefix = false
    captureIsFollowUp = false
    resetPassiveBuffer()
    clearFollowUp()
    engine.reset(false, false)
    if (frames.length > 0) {
      setStatus('capturing')
      recorder.adoptContinuousSpeech(frames, speechCount, 0)
    } else {
      setStatus('listening')
    }
  }

  const resumeFromDuckedBarge = (epoch: number): void => {
    if (epoch !== captureEpoch || !assistantSpeaking || bargeState !== 'ducked') return
    clearBargeTimersAndState('monitoring')
    options.onBargeInResume?.()
  }

  const evaluateDuckedShortSpeech = async (epoch: number, slice: Float32Array[]): Promise<void> => {
    if (bargeSttChecking || epoch !== captureEpoch || !assistantSpeaking || bargeState !== 'ducked') return
    const transcribe = window.api?.voice?.transcribe
    if (!transcribe || !localPassiveCapabilities?.hasFastOnnx) {
      resumeFromDuckedBarge(epoch)
      return
    }
    bargeSttChecking = true
    const capturedPlaybackGen = playbackGeneration
    try {
      const headPad = new Float32Array(Math.round(WAKE_WORD_SAMPLE_RATE * 0.2))
      const tailPad = new Float32Array(Math.round(WAKE_WORD_SAMPLE_RATE * 0.16))
      const wav = encodePcm16Wav([headPad, ...slice, tailPad], WAKE_WORD_SAMPLE_RATE)
      const res = await transcribe({
        audioBase64: arrayBufferToBase64(wav),
        mimeType: 'audio/wav',
        prompt: buildDictionaryPrompt(prefs) || undefined,
        ...(prefs.language !== 'auto' ? { language: prefs.language } : {}),
        preferLocal: true
      })
      if (epoch !== captureEpoch || !assistantSpeaking || bargeState !== 'ducked' || capturedPlaybackGen !== playbackGeneration) {
        return
      }
      const clean = applyDictionaryCorrections(res.text.trim(), prefs)
      if (!clean || isLikelySttNoise(clean)) {
        resumeFromDuckedBarge(epoch)
        return
      }
      if (isLikelyBackchannel(clean)) {
        resumeFromDuckedBarge(epoch)
        return
      }
      clearBargeTimersAndState('none')
      assistantSpeaking = false
      echoTailUntil = 0
      playbackGeneration++
      options.onBargeInCommit?.()
      const stopCmd = isStopCommandText(clean)
      const farewellCmd = !stopCmd && isStandaloneFarewellCommand(clean)
      options.onTranscript?.(
        { ...res, text: clean },
        { isStopCommand: stopCmd, isFarewell: farewellCmd, isFollowUp: false }
      )
      setStatus('listening')
    } catch {
      resumeFromDuckedBarge(epoch)
    } finally {
      bargeSttChecking = false
    }
  }

  const processIncomingFrame = async (
    rawFrame: Float32Array,
    epoch: number,
    framePlaybackGeneration: number,
    enqueuedAtMs = now()
  ): Promise<void> => {
    if (epoch !== captureEpoch || framePlaybackGeneration !== playbackGeneration || !shouldCapture()) return
    if (suppressPlaybackAudio()) return

    // The browser processes the microphone before the worklet resamples audio for VAD and STT.
    let vadProb: number | undefined
    if (sileroVad?.ready && !vadFailed) {
      try {
        vadProb = await sileroVad.processAudio(rawFrame)
      } catch (error) {
        vadFailed = true
        console.warn('[wakeword] VAD failed, using audio level:', error)
      }
    }

    if (epoch !== captureEpoch || framePlaybackGeneration !== playbackGeneration || !shouldCapture() || suppressPlaybackAudio()) return

    const rms = computeFrameRms(rawFrame)
    let framePeakAbs = 0
    for (let i = 0; i < rawFrame.length; i++) {
      const abs = Math.abs(rawFrame[i])
      if (abs > framePeakAbs) framePeakAbs = abs
    }
    const isImpulseClick = isLikelyNonVoiceBurst(rawFrame, rms, framePeakAbs, vadProb)

    const tuningNow = computeEffectiveTuning()
    const minVad = tuningNow.minVadProb
    const minPassiveRms = Math.min(prefs.sensitivity === 'strict' ? 0.004 : 0.0018, tuningNow.minRms)
    const normalSpeech = !isImpulseClick && (vadProb !== undefined ? vadProb >= minVad : rms >= 0.003) && rms >= minPassiveRms
    const whisperSpeech =
      !isImpulseClick &&
      Boolean(calibration?.whisperEnabled) &&
      computeHighBandRms(rawFrame) >= (calibration?.whisperMinHighBandRms ?? 0.0008) &&
      ((vadProb !== undefined && vadProb >= 0.16) ||
        (computeZeroCrossingRate(rawFrame) >= 0.1 && computeZeroCrossingRate(rawFrame) <= 0.48))
    const isSpeech = normalSpeech || whisperSpeech
    const passiveMinRms =
      prefs.sensitivity === 'sensitive' ? Math.max(0.0015, tuningNow.minRms) : Math.max(0.0032, tuningNow.minRms)
    const passiveMinVad =
      prefs.sensitivity === 'sensitive'
        ? Math.min(tuningNow.minVadProb, 0.34)
        : Math.max(0.38, tuningNow.minVadProb)
    const isPassiveSpeech =
      !isImpulseClick &&
      normalSpeech &&
      rms >= passiveMinRms &&
      (vadProb === undefined || vadProb >= passiveMinVad)
    if (qualityCaptureActive) {
      const quiet = qualityMonitor.push(rms, isSpeech)
      if (quiet !== qualityQuiet) {
        qualityQuiet = quiet
        options.onInputQualityChange?.(quiet)
      }
    }
    options.onAudioLevel?.(rmsToLogLevel(rms), isSpeech, computeMicBands(rawFrame, 9))

    const seq = ++frameSeq
    const frameCopy = new Float32Array(rawFrame.length)
    frameCopy.set(rawFrame)
    recentFrames.push({ seq, frame: frameCopy, speechActive: isSpeech })
    if (recentFrames.length > 90) recentFrames.shift()

    // Full-duplex smart soft barge-in monitoring during assistant TTS playback
    if (assistantSpeaking && isFullDuplexBargeInActive()) {
      if (now() - speakingStartedAt < BARGE_ONSET_GRACE_MS) {
        bargeMonitorHits = 0
        return
      }
      if (bargeState === 'monitoring') {
        const gainScale = Math.max(1, prefs.micGain ?? 1.0)
        const bargeSpeech =
          !isImpulseClick &&
          (vadProb !== undefined
            ? vadProb >= 0.8 || (vadProb >= 0.66 && rms >= 0.015 * gainScale)
            : rms >= 0.018 * gainScale) &&
          rms >= 0.007 * gainScale
        if (bargeSpeech) {
          bargeMonitorHits++
          if (bargeMonitorHits >= BARGE_DUCK_FRAMES) {
            bargeState = 'ducked'
            bargeOnsetSeq = Math.max(1, seq - 6)
            bargeSpeechFrames = bargeMonitorHits
            bargeSilenceFrames = 0
            options.onBargeInDuck?.()
            bargeResumeTimer = setTimeout(() => {
              bargeResumeTimer = undefined
              if (bargeState === 'ducked' && !bargeSttChecking) {
                resumeFromDuckedBarge(epoch)
              }
            }, BARGE_RESUME_TIMEOUT_MS)
          }
        } else {
          bargeMonitorHits = 0
        }
        return
      }
      if (bargeState === 'ducked') {
        const gainScale = Math.max(1, prefs.micGain ?? 1.0)
        const continuedSpeech =
          !isImpulseClick &&
          (vadProb !== undefined ? vadProb >= 0.58 : rms >= 0.01 * gainScale) &&
          rms >= 0.005 * gainScale
        if (continuedSpeech) {
          bargeSpeechFrames++
          bargeSilenceFrames = 0
          if (bargeSpeechFrames >= BARGE_COMMIT_FRAMES) {
            commitHardBargeIn(epoch)
          }
        } else {
          bargeSilenceFrames++
          if (bargeSilenceFrames >= 3 && !bargeSttChecking) {
            const slice = recentFrames.filter((e) => e.seq >= bargeOnsetSeq).map((e) => e.frame)
            void evaluateDuckedShortSpeech(epoch, slice)
          }
        }
        return
      }
      return
    }

    if (followUpActive && inputMode === 'vad' && !recorder.isCapturing) {
      if (assistantBusy) {
        clearFollowUp()
      } else {
        recorder.pushFrame(rawFrame, vadProb)
        const gainScale = Math.max(1, prefs.micGain ?? 1.0)
        const ddsdMinRms = Math.max(0.005 * gainScale, calibration?.calibratedMinRms ?? 0.003)
        const speechDetected =
          !isImpulseClick &&
          (vadProb !== undefined ? vadProb >= 0.6 : rms >= 0.007 * gainScale) &&
          rms >= ddsdMinRms
        if (speechDetected) {
          followUpHits++
          if (followUpHits >= 4) {
            const detectedHits = followUpHits
            clearFollowUp()
            const leadEntries = recentFrames.slice(-6).map((e) => e.frame)
            captureHasWakePrefix = false
            captureIsFollowUp = true
            recorder.adoptContinuousSpeech(leadEntries, detectedHits, 0)
            setStatus('capturing')
          }
        } else {
          followUpHits = 0
        }
        return
      }
    }

    const wasCapturing = recorder.isCapturing
    recorder.pushFrame(rawFrame, vadProb)

    // If user said a very fast command right inside "Зипли, <short word>" and stopped cleanly
    // before waiting_speech opened, inspect the pre-wake window after 1.12s instead of timing out.
    if (
      wakeFastRecoverPending &&
      recorder.mode === 'waiting_speech' &&
      recorder.waitFramesElapsed >= 14
    ) {
      wakeFastRecoverPending = false
      const slice = recentFrames.filter((e) => e.seq >= wakeDetectSeq - 25)
      const speechInSlice = slice.reduce((acc, e) => acc + (e.speechActive ? 1 : 0), 0)
      if (speechInSlice >= 3) {
        void recoverFastPostWakeCommand(slice.map((e) => e.frame), epoch)
      }
    }

    if (
      isSpeech &&
      options.onPartialTranscript &&
      (recorder.mode === 'speaking' || recorder.mode === 'ptt') &&
      !partialBusy &&
      recorder.capturedFrameCount >= 18 &&
      recorder.capturedFrameCount - lastPartialFrameCount >= 12 &&
      window.api?.voice?.listSttModels &&
      window.api?.voice?.transcribe
    ) {
      lastPartialFrameCount = recorder.capturedFrameCount
      void emitPartialPreview(recorder.getSnapshotFrames(), captureHasWakePrefix, epoch, queryGeneration)
    }

    if (!wasCapturing && !recorder.isCapturing && inputMode === 'vad') {
      const backlogStale = pendingFrameCount >= 12 && now() - enqueuedAtMs > 1200
      if (!backlogStale) {
        await engine.pushAudio(rawFrame, vadProb)
      }
      if (epoch !== captureEpoch || framePlaybackGeneration !== playbackGeneration || !shouldCapture() || suppressPlaybackAudio()) return

      if (assistantBusy) {
        resetPassiveBuffer()
        return
      }

      const allowPassiveProbe =
        passiveProbeEnabled &&
        prefs.customWordsAssist &&
        prefs.wakeWords.length > 0 &&
        (prefs.wakeAgent === 'jarvis' ||
          getCustomWakeWords(prefs.wakeWords, prefs.wakeAgent).length > 0 ||
          localPassiveCapabilities === null ||
          localPassiveCapabilities.hasFastOnnx)

      if (allowPassiveProbe && !recorder.isCapturing && epoch === captureEpoch) {
        passiveRing.push({ seq, frame: frameCopy })
        if (passiveRing.length > 3) passiveRing.shift()

        if (isPassiveSpeech) {
          if (passiveUtterance.length === 0) {
            passiveStartSeq = passiveRing[0]?.seq ?? seq
            passiveUtterance.push(...passiveRing.map((e) => e.frame))
            passiveProbedFirst = false
            passiveProbedSecond = false
          } else {
            passiveUtterance.push(frameCopy)
          }
          passiveSpeechFrames++
          passiveSilenceFrames = 0

          if (passiveUtterance.length >= 16 && passiveSpeechFrames >= 5 && !passiveProbedFirst && !passiveProbeBusy) {
            passiveProbedFirst = true
            void probeCustomWakeWord(passiveUtterance.slice(), passiveStartSeq, seq, epoch)
          } else if (passiveUtterance.length >= 30 && passiveSpeechFrames >= 8 && !passiveProbedSecond && !passiveProbeBusy) {
            passiveProbedSecond = true
            void probeCustomWakeWord(passiveUtterance.slice(), passiveStartSeq, seq, epoch)
          }
          if (passiveUtterance.length >= 56) {
            const batch = passiveUtterance
            const startSeq = passiveStartSeq
            resetPassiveBuffer()
            if (passiveProbeBusy) {
              pendingPassiveBatch = { frames: batch, startSeq, endSeq: seq, epoch }
            } else {
              void probeCustomWakeWord(batch, startSeq, seq, epoch)
            }
          }
        } else if (passiveUtterance.length > 0) {
          passiveUtterance.push(frameCopy)
          passiveSilenceFrames++
          if (passiveSilenceFrames >= 3) {
            const minFramesForShortWake = 3
            const batch = passiveSpeechFrames >= minFramesForShortWake ? passiveUtterance : null
            const startSeq = passiveStartSeq
            resetPassiveBuffer()
            if (batch) {
              if (passiveProbeBusy) {
                pendingPassiveBatch = { frames: batch, startSeq, endSeq: seq, epoch }
              } else {
                void probeCustomWakeWord(batch, startSeq, seq, epoch)
              }
            }
          }
        }
      }
    } else {
      resetPassiveBuffer()
    }
  }

  const teardownAudio = (): void => {
    captureEpoch++
    queryGeneration++
    speculativeStt = null
    startingEpoch = null
    clearFollowUp()
    clearBargeTimersAndState('none')
    resetPassiveBuffer()
    pendingPassiveBatch = null
    assistantBusy = false
    assistantSpeaking = false
    pendingFrameCount = 0
    echoTailUntil = 0
    startupSuppressUntil = 0
    micGainNode = null
    playbackGeneration++
    wakeFastRecoverPending = false
    captureHasWakePrefix = false
    captureIsFollowUp = false
    resetPartialState()
    passiveRing = []
    recentFrames.length = 0
    frameSeq = 0
    options.onAudioLevel?.(0, false)
    recorder.clearAll()
    sileroVad?.reset()

    if (workletNode) {
      workletNode.port.onmessage = null
      try {
        workletNode.disconnect()
      } catch {
        /* ignore */
      }
      workletNode = null
    }
    if (sourceNode) {
      try {
        sourceNode.disconnect()
      } catch {
        /* ignore */
      }
      sourceNode = null
    }
    if (sinkGain) {
      try {
        sinkGain.disconnect()
      } catch {
        /* ignore */
      }
      sinkGain = null
    }
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.onended = null
          track.stop()
        } catch {
          /* ignore */
        }
      }
      stream = null
    }
    if (audioCtx) {
      const ctxToClose = audioCtx
      audioCtx = null
      void ctxToClose.close().catch(() => {})
    }
    engine.reset(false, true)
  }

  const startCapture = async (): Promise<void> => {
    if (!shouldCapture()) {
      setStatus('idle')
      return
    }
    if ((stream && audioCtx) || startingEpoch === captureEpoch) return

    if (passiveProbeEnabled) {
      void getLocalPassiveCapabilities().catch(() => {})
    }

    const getUserMedia =
      typeof navigator !== 'undefined' ? navigator.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices) : undefined
    const AudioCtx =
      typeof window !== 'undefined'
        ? (window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
        : undefined

    if (!getUserMedia || !AudioCtx) {
      setStatus('unsupported')
      return
    }

    const epoch = ++captureEpoch
    startingEpoch = epoch
    vadFailed = false
    echoCancellationUnavailable = false
    setStatus('starting')

    void window.api?.voice?.warmup?.().catch(() => {})
    void getLocalPassiveCapabilities()
    if (prefs.speakerVerifyEnabled && calibration?.speakerCentroid?.length) {
      void speakerVerifier.init().catch(() => false)
    }

    let nextStream: MediaStream | null = null
    let nextCtx: AudioContext | null = null

    try {
      await Promise.all([
        engine.init(),
        sileroVad?.init().catch(() => {}),
        smartTurn?.init().catch(() => false)
      ])
      if (epoch !== captureEpoch || !shouldCapture()) return
      nextStream = await getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: false,
          autoGainControl: false
        }
      })

      if (epoch !== captureEpoch || !shouldCapture()) {
        nextStream.getTracks().forEach((t) => t.stop())
        return
      }

      if (nextStream.getAudioTracks()[0]?.getSettings?.().echoCancellation === false) {
        echoCancellationUnavailable = true
        options.onEchoCancellationUnavailable?.()
      }

      nextCtx = new AudioCtx()
      if (typeof nextCtx.audioWorklet?.addModule !== 'function') {
        nextStream.getTracks().forEach((t) => t.stop())
        void nextCtx.close().catch(() => {})
        setStatus('unsupported')
        return
      }

      await nextCtx.audioWorklet.addModule(workletUrl)
      if (nextCtx.state === 'suspended') {
        await nextCtx.resume()
      }

      if (epoch !== captureEpoch || !shouldCapture()) {
        nextStream.getTracks().forEach((t) => t.stop())
        void nextCtx.close().catch(() => {})
        return
      }

      const nextSource = nextCtx.createMediaStreamSource(nextStream)
      const nextWorklet = new AudioWorkletNode(nextCtx, 'wakeword-resampler', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
        channelCountMode: 'explicit',
        processorOptions: {
          targetSampleRate: WAKE_WORD_SAMPLE_RATE,
          frameSize: WAKE_WORD_CHUNK_SAMPLES
        }
      })
      const nextSink = nextCtx.createGain()
      nextSink.gain.value = 0

      nextWorklet.port.onmessage = (event: MessageEvent) => {
        if (epoch !== captureEpoch || !shouldCapture() || suppressPlaybackAudio()) return
        const payload = event.data
        if (!(payload instanceof Float32Array)) return
        const framePlaybackGeneration = playbackGeneration
        const enqueuedAtMs = now()
        pendingFrameCount++
        frameQueue = frameQueue
          .then(() => processIncomingFrame(payload, epoch, framePlaybackGeneration, enqueuedAtMs))
          .catch((err) => {
            console.warn('[wakeword] audio pipeline error:', err)
          })
          .finally(() => {
            pendingFrameCount = Math.max(0, pendingFrameCount - 1)
          })
      }

      const nextMicGain = nextCtx.createGain()
      nextMicGain.gain.value = prefs.micGain ?? 1.0
      nextSource.connect(nextMicGain)
      nextMicGain.connect(nextWorklet)
      nextWorklet.connect(nextSink)
      nextSink.connect(nextCtx.destination)
      micGainNode = nextMicGain
      startupSuppressUntil = !useCustomRunnerOnly ? now() + 950 : 0

      stream = nextStream
      audioCtx = nextCtx
      sourceNode = nextSource
      workletNode = nextWorklet
      sinkGain = nextSink
      for (const track of nextStream.getAudioTracks()) {
        track.onended = () => {
          if (epoch !== captureEpoch || !shouldCapture()) return
          teardownAudio()
          setStatus('error', 'Микрофон отключён. Включите его снова.')
          if (recoveryTimer) clearTimeout(recoveryTimer)
          recoveryTimer = setTimeout(() => {
            recoveryTimer = undefined
            if (shouldCapture()) {
              void startCapture()
            }
          }, 800)
        }
      }
      nextWorklet.onprocessorerror = () => {
        if (epoch !== captureEpoch || !shouldCapture()) return
        teardownAudio()
        setStatus('error', 'Обработка микрофона остановилась. Включите его снова.')
      }
      setStatus('listening')
    } catch (err) {
      if (nextStream) {
        nextStream.getTracks().forEach((t) => t.stop())
      }
      if (nextCtx) {
        void nextCtx.close().catch(() => {})
      }
      if (epoch !== captureEpoch || disposed) return

      const errName = err instanceof Error ? err.name : ''
      const errMsg = err instanceof Error ? err.message : String(err)
      if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
        setStatus('denied', errMsg)
      } else if (errName === 'NotFoundError' || errName === 'NotSupportedError') {
        setStatus('unsupported', errMsg)
      } else {
        console.error('[wakeword] failed to start microphone capture:', err)
        const detail = errName ? `${errName}: ${errMsg}` : errMsg
        setStatus('error', detail)
      }
    } finally {
      if (startingEpoch === epoch) startingEpoch = null
    }
  }

  const ensureHealthy = (): void => {
    if (!shouldCapture()) return
    const trackEnded = !stream || stream.getAudioTracks().some((t) => t.readyState === 'ended')
    if (trackEnded || !audioCtx) {
      if (startingEpoch !== captureEpoch) {
        teardownAudio()
        void startCapture()
      }
      return
    }
    if (audioCtx.state === 'suspended') {
      void audioCtx.resume().catch(() => {
        if (shouldCapture()) {
          teardownAudio()
          void startCapture()
        }
      })
    }
  }

  const onDeviceChange = (): void => {
    if (!shouldCapture()) return
    if (deviceChangeTimer) clearTimeout(deviceChangeTimer)
    deviceChangeTimer = setTimeout(() => {
      deviceChangeTimer = undefined
      ensureHealthy()
    }, 500)
  }

  const attachDeviceChange = (): void => {
    if (deviceChangeAttached || useCustomRunnerOnly) return
    const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined
    if (md && typeof md.addEventListener === 'function') {
      md.addEventListener('devicechange', onDeviceChange)
      deviceChangeAttached = true
    }
  }

  const detachDeviceChange = (): void => {
    if (!deviceChangeAttached) return
    deviceChangeAttached = false
    const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined
    if (md && typeof md.removeEventListener === 'function') {
      md.removeEventListener('devicechange', onDeviceChange)
    }
  }

  const syncCaptureState = (): void => {
    if (shouldCapture()) {
      attachDeviceChange()
      void startCapture()
    } else {
      if (recoveryTimer) {
        clearTimeout(recoveryTimer)
        recoveryTimer = undefined
      }
      if (deviceChangeTimer) {
        clearTimeout(deviceChangeTimer)
        deviceChangeTimer = undefined
      }
      teardownAudio()
      setStatus('idle')
    }
  }

  return {
    start() {
      active = true
      syncCaptureState()
    },
    stop() {
      active = false
      syncCaptureState()
    },
    setMicMuted(muted: boolean) {
      micMuted = muted
      syncCaptureState()
    },
    setSpeakerMuted(_muted: boolean) {
      // Output feedback muting is handled in voice-view / agent output playback
    },
    setInputMode(mode: VoiceInputMode) {
      inputMode = mode
      clearFollowUp()
      clearBargeTimersAndState('none')
      resetPassiveBuffer()
      recorder.cancel()
      engine.reset(false, true)
      if (shouldCapture() && stream && audioCtx) setStatus('listening')
    },
    setPreferences(next: VoiceWakePreferences) {
      const prevAgent = prefs.wakeAgent
      prefs = next
      if (micGainNode) {
        micGainNode.gain.value = next.micGain ?? 1.0
      }
      if (next.wakeAgent !== prevAgent) {
        void (runner as { setClassifierUrl?: (url: string) => Promise<void> }).setClassifierUrl?.(
          getWakeAgentModelUrl(next.wakeAgent)
        )
      }
      localPassiveCapabilities = null
      pendingPassiveBatch = null
      resetPassiveBuffer()
      if (passiveProbeEnabled) {
        void getLocalPassiveCapabilities().catch(() => {})
      }
      if (options.threshold === undefined) {
        const nextTuning = computeEffectiveTuning()
        engine.updateTuning(nextTuning)
        recorder.updateSpeechGate({
          minVadProb: nextTuning.minVadProb,
          minRms: nextTuning.minRms,
          whisperEnabled: nextTuning.whisperEnabled
        })
      }
      if (!prefs.continuedConversation && followUpActive) {
        clearFollowUp()
        if (shouldCapture() && !recorder.isCapturing) setStatus('listening')
      }
    },
    setCalibrationProfile(next: VoiceCalibrationProfile | null) {
      calibration = next
      if (options.threshold === undefined) {
        const nextTuning = computeEffectiveTuning()
        engine.updateTuning(nextTuning)
        recorder.updateSpeechGate({
          minVadProb: nextTuning.minVadProb,
          minRms: nextTuning.minRms,
          whisperEnabled: nextTuning.whisperEnabled
        })
      }
    },
    setAssistantBusy(busy: boolean) {
      assistantBusy = busy
      if (busy) {
        clearFollowUp()
      }
    },
    setAssistantSpeaking(speaking: boolean, outputLatencyMs?: number) {
      if (assistantSpeaking === speaking) return
      assistantSpeaking = speaking
      playbackGeneration++
      if (speaking) {
        speakingStartedAt = now()
        echoTailUntil = 0
        clearBargeTimersAndState(isFullDuplexBargeInActive() ? 'monitoring' : 'none')
      } else {
        clearBargeTimersAndState('none')
        const tailMs = isFullDuplexBargeInActive()
          ? Math.min(350, (outputLatencyMs ?? 50) + 150)
          : PLAYBACK_ECHO_TAIL_MS
        echoTailUntil = now() + tailMs
      }
      queryGeneration++
      speculativeStt = null
      clearFollowUp()
      resetPassiveBuffer()
      pendingPassiveBatch = null
      passiveRing = []
      if (!speaking || !isFullDuplexBargeInActive()) {
        recentFrames.length = 0
      }
      recorder.clearAll()
      wakeFastRecoverPending = false
      captureHasWakePrefix = false
      captureIsFollowUp = false
      resetPartialState()
      sileroVad?.reset()
      engine.reset(false, speaking)
    },
    beginFollowUp(durationMs?: number) {
      if (assistantBusy || recorder.isCapturing) return
      openFollowUpWindow(captureEpoch, durationMs)
    },
    resetConversation() {
      queryGeneration++
      speculativeStt = null
      clearFollowUp()
      clearBargeTimersAndState('none')
      resetPassiveBuffer()
      pendingPassiveBatch = null
      wakeFastRecoverPending = false
      captureHasWakePrefix = false
      captureIsFollowUp = false
      lastWakeTemporalTemplate = null
      resetPartialState()
      recorder.cancelSilently()
      engine.reset(false, false)
      if (shouldCapture() && stream && audioCtx) {
        setStatus('listening')
      }
    },
    triggerManualCapture() {
      if (!shouldCapture()) return
      if (!assistantSpeaking) echoTailUntil = 0
      if (recorder.isCapturing) {
        recorder.finishNow()
        return
      }
      clearFollowUp()
      clearBargeTimersAndState('none')
      resetPassiveBuffer()
      wakeFastRecoverPending = false
      captureHasWakePrefix = false
      captureIsFollowUp = false
      engine.reset()
      if (inputMode === 'ptt') {
        recorder.startPttCapture()
      } else {
        recorder.startWakeWordCapture()
      }
      setStatus('capturing')
    },
    finishCapture() {
      if (recorder.isCapturing) {
        recorder.finishNow()
      }
    },
    ensureHealthy() {
      ensureHealthy()
    },
    setPttPressed(pressed: boolean) {
      if (!shouldCapture() || inputMode !== 'ptt') return
      clearFollowUp()
      if (pressed) {
        if (!assistantSpeaking) echoTailUntil = 0
        if (!recorder.isCapturing) {
          captureHasWakePrefix = false
          captureIsFollowUp = false
          recorder.startPttCapture()
          setStatus('capturing')
        }
      } else {
        recorder.stopPttCapture()
      }
    },
    dispose() {
      disposed = true
      active = false
      if (recoveryTimer) {
        clearTimeout(recoveryTimer)
        recoveryTimer = undefined
      }
      if (deviceChangeTimer) {
        clearTimeout(deviceChangeTimer)
        deviceChangeTimer = undefined
      }
      detachDeviceChange()
      teardownAudio()
      void engine.dispose()
      void sileroVad?.dispose()
      void smartTurn?.dispose()
      void speakerVerifier.dispose()
    }
  }
}
