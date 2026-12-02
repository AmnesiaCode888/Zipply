import { arrayBufferToBase64, encodePcm16Wav } from './wav-encoder'
import { computeFrameRms } from './speech-query-recorder'
import { SileroVadRunner } from './silero-vad-runner'
import { WakeWordOnnxRunner } from './wakeword-onnx-runner'
import { WAKE_WORD_CHUNK_SAMPLES, WAKE_WORD_SAMPLE_RATE } from './wakeword-engine'
import {
  editDistance,
  getWakeAgentModelUrl,
  loadVoiceWakePreferences,
  type VoiceWakeAgentPreset
} from './wakeword-preferences'
import { averageEmbeddings, extractAcousticVoiceSignature, SpeakerVerifier } from './speaker-verifier'

const CALIBRATION_STORAGE_KEY = 'zipply.voice.calibration.v1'
const TOTAL_CALIBRATION_TAKES = 5

const FORBIDDEN_ALIASES = new Set([
  'земля',
  'земли',
  'земле',
  'землю',
  'сиплый',
  'сиплая',
  'теплый',
  'теплая',
  'целый',
  'пипл',
  'пипли',
  'simply',
  'zipper',
  'sleepy',
  'creepy',
  'priwet',
  'привет'
])

export type CalibrationStepRegime = 'normal' | 'command' | 'whisper' | 'far' | 'natural'

export interface CalibrationStepSpec {
  id: CalibrationStepRegime
  modeLabel: string
  promptText: string
  coachingHint: string
  optional: boolean
  isWhisper: boolean
  isFar: boolean
}

export const CALIBRATION_STEPS: readonly CalibrationStepSpec[] = [
  {
    id: 'normal',
    modeLabel: 'Обычный голос',
    promptText: 'Зипли',
    coachingHint: 'Скажите спокойно на обычной громкости',
    optional: false,
    isWhisper: false,
    isFar: false
  },
  {
    id: 'command',
    modeLabel: 'Слитно с командой',
    promptText: 'Зипли, который час?',
    coachingHint: 'Произнесите слитно, без паузы после имени',
    optional: false,
    isWhisper: false,
    isFar: false
  },
  {
    id: 'whisper',
    modeLabel: 'Тихо или шёпотом',
    promptText: 'Зипли',
    coachingHint: 'Скажите тихо или полушёпотом — настроим ночной контур',
    optional: true,
    isWhisper: true,
    isFar: false
  },
  {
    id: 'far',
    modeLabel: 'Чуть издалека',
    promptText: 'Зипли',
    coachingHint: 'Слегка откиньтесь от микрофона, как при работе за столом',
    optional: true,
    isWhisper: false,
    isFar: true
  },
  {
    id: 'natural',
    modeLabel: 'В разговоре',
    promptText: 'Зипли, открой заметки',
    coachingHint: 'Скажите естественно, как в живом диалоге',
    optional: false,
    isWhisper: false,
    isFar: false
  }
]

export function getCalibrationStepPrompt(
  spec: CalibrationStepSpec,
  wakeAgent: VoiceWakeAgentPreset = 'zipply'
): string {
  const name = wakeAgent === 'jarvis' ? 'Jarvis' : 'Hey Zipply'
  if (spec.id === 'command') return `${name}, который час?`
  if (spec.id === 'natural') return `${name}, открой заметки`
  return name
}

export interface VoiceCalibrationTakeMetrics {
  regime?: CalibrationStepRegime
  skipped?: boolean
  peakScore: number
  hitsAboveBorderline: number
  speechRms: number
  speechVad?: number
  highBandRms?: number
  noiseRms: number
  highBandNoiseRms?: number
  transcript?: string
  embedding?: number[]
  temporalTemplate?: number[]
  speakerEmbedding?: number[]
  speakerAcoustic?: number[]
}

export type VoiceCalibrationQuality = 'strong' | 'moderate' | 'weak'

export interface VoiceCalibrationStepSummary {
  regime: CalibrationStepRegime
  status: 'strong' | 'moderate' | 'skipped'
  peakScore: number
}

export interface VoiceCalibrationProfile {
  version: 1 | 2
  createdAt: number
  takesCount: number
  avgPeakScore: number
  avgSpeechRms: number
  noiseFloorRms: number
  calibratedThreshold: number
  calibratedBorderline: number
  calibratedMinRms: number
  calibratedMinVad: number
  quality: VoiceCalibrationQuality
  learnedAliases: string[]
  whisperEnabled: boolean
  whisperThreshold: number
  whisperMinHighBandRms: number
  highBandNoiseFloorRms: number
  farFieldAdapted: boolean
  roomNoiseDb: number
  stepSummaries: VoiceCalibrationStepSummary[]
  prototypes: number[][]
  temporalTemplates: number[][]
  adaptiveTemplates: number[][]
  speakerEmbeddings?: number[][]
  speakerCentroid?: number[]
  speakerAcousticCentroid?: number[]
}

export interface CalibrationProgressEvent {
  takeIndex: number
  totalTakes: number
  phase: 'preparing' | 'baseline' | 'listening' | 'analyzing'
  level: number
  bars?: number[]
  noiseLevel?: number
  speechActive: boolean
  lastPeakScore?: number
}

export type CalibrationStepCaptureResult =
  | {
      accepted: true
      verdict: 'strong' | 'moderate'
      take: VoiceCalibrationTakeMetrics
      previewAudio?: Float32Array
      previewBars?: number[]
    }
  | {
      accepted: false
      reason: 'too_quiet' | 'too_loud' | 'too_short' | 'noisy' | 'noise_only' | 'wrong_phrase' | 'timeout'
      coachingHint: string
      previewAudio?: Float32Array
      previewBars?: number[]
    }

export interface CalibrateVoiceWakeOptions {
  signal?: AbortSignal
  workletUrl?: string
  onProgress?: (event: CalibrationProgressEvent) => void
}

export interface VoiceCalibrationSession {
  init(): Promise<{ roomNoiseRms: number; roomNoiseDb: number; noisyRoom: boolean }>
  resumeAudio?(): Promise<void>
  setMicGain(gain: number): void
  startMicMonitor(
    onLevel: (level: number, speechActive: boolean, bars?: number[]) => void,
    signal?: AbortSignal
  ): Promise<void>
  captureStep(
    stepIndex: number,
    signal?: AbortSignal,
    onFrame?: (event: CalibrationProgressEvent) => void
  ): Promise<CalibrationStepCaptureResult>
  playAudioPreview(samples: Float32Array, onEnded?: () => void): () => void
  finalize(takes: readonly VoiceCalibrationTakeMetrics[]): VoiceCalibrationProfile
  startLiveTest(
    profile: VoiceCalibrationProfile,
    onHit: (event: { score: number; viaWhisper: boolean; voiceSimilarity: number }) => void,
    onLevel: (level: number, speechActive: boolean) => void,
    signal?: AbortSignal
  ): Promise<void>
  dispose(): Promise<void>
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function round3(value: number): number {
  return Number(value.toFixed(3))
}

function round4(value: number): number {
  return Number(value.toFixed(4))
}

export function rmsToLogLevel(rms: number): number {
  const db = 20 * Math.log10(Math.max(1e-5, rms))
  return clamp((db + 58) / 42, 0, 1)
}

export function computeHighBandRms(frame: Float32Array): number {
  if (frame.length < 2) return 0
  let sumSq = 0
  for (let i = 1; i < frame.length; i++) {
    const diff = frame[i] - 0.97 * frame[i - 1]
    sumSq += diff * diff
  }
  return Math.sqrt(sumSq / (frame.length - 1))
}

export function computeZeroCrossingRate(frame: Float32Array): number {
  if (frame.length < 2) return 0
  let crossings = 0
  let prev = frame[0]
  for (let i = 1; i < frame.length; i++) {
    const cur = frame[i]
    if ((prev >= 0 && cur < 0) || (prev < 0 && cur >= 0)) crossings++
    prev = cur
  }
  return crossings / (frame.length - 1)
}

export function cosineSimilarity(
  a: readonly number[] | Float32Array,
  b: readonly number[] | Float32Array
): number {
  const len = Math.min(a.length, b.length)
  if (len === 0) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < len; i++) {
    const va = a[i]
    const vb = b[i]
    dot += va * vb
    normA += va * va
    normB += vb * vb
  }
  const denom = Math.sqrt(normA * normB)
  return denom > 1e-8 ? dot / denom : 0
}

export function normalizeAudioSliceForStt(
  frames: readonly Float32Array[],
  targetRms = 0.045,
  maxGain = 6.5
): Float32Array[] {
  if (frames.length === 0) return []
  let sumSq = 0
  let count = 0
  let peakAbs = 0
  for (const f of frames) {
    for (let i = 0; i < f.length; i++) {
      const s = f[i]
      const abs = Math.abs(s)
      if (abs > peakAbs) peakAbs = abs
      sumSq += s * s
      count++
    }
  }
  if (count === 0 || peakAbs < 1e-5) return frames.slice()
  const rms = Math.sqrt(sumSq / count)
  if (rms >= targetRms * 0.7) return frames.slice()
  const desiredGain = Math.min(maxGain, targetRms / Math.max(1e-4, rms))
  const clipSafeGain = Math.min(desiredGain, 0.92 / peakAbs)
  if (clipSafeGain <= 1.15) return frames.slice()
  return frames.map((f) => {
    const out = new Float32Array(f.length)
    for (let i = 0; i < f.length; i++) {
      out[i] = clamp(f[i] * clipSafeGain, -0.96, 0.96)
    }
    return out
  })
}

function computeFrameBars(frame: Float32Array, barCount = 24): number[] {
  if (frame.length === 0) return new Array(barCount).fill(0)
  const step = Math.max(1, Math.floor(frame.length / barCount))
  const bars: number[] = []
  for (let b = 0; b < barCount; b++) {
    const start = b * step
    const end = Math.min(frame.length, start + step)
    let sumSq = 0
    for (let i = start; i < end; i++) {
      sumSq += frame[i] * frame[i]
    }
    const rms = end > start ? Math.sqrt(sumSq / (end - start)) : 0
    bars.push(Number(rmsToLogLevel(rms).toFixed(2)))
  }
  return bars
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)))
  return sorted[idx]
}

const AGENT_CANONICAL_TARGETS: Record<VoiceWakeAgentPreset, readonly string[]> = {
  jarvis: ['jarvis', 'джарвис'],
  zipply: ['zipply', 'зипли']
}

function normalizeCandidateAlias(
  rawTranscript: string | undefined,
  wakeAgent: VoiceWakeAgentPreset = 'zipply'
): string | null {
  if (!rawTranscript) return null
  const tokens = rawTranscript
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9\s]/gi, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)

  if (tokens.length === 0) return null
  const token =
    tokens.length >= 2 && (tokens[0] === 'hey' || tokens[0] === 'хей' || tokens[0] === 'хэй' || tokens[0] === 'эй' || tokens[0] === 'привет')
      ? tokens[1]
      : tokens[0]
  if (token.length < 4 || token.length > 10) return null
  const targets = AGENT_CANONICAL_TARGETS[wakeAgent]
  if (targets.includes(token)) return null
  if (FORBIDDEN_ALIASES.has(token)) return null

  return targets.some((t) => editDistance(token, t) <= 2) ? token : null
}

function isCompletelyWrongPhrase(
  rawTranscript: string | undefined,
  wakeAgent: VoiceWakeAgentPreset = 'zipply'
): boolean {
  if (!rawTranscript) return false
  const tokens = rawTranscript
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9\s]/gi, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (tokens.length === 0) return false
  const targets = AGENT_CANONICAL_TARGETS[wakeAgent]
  const checkToken =
    tokens.length >= 2 && (tokens[0] === 'hey' || tokens[0] === 'хей' || tokens[0] === 'хэй' || tokens[0] === 'эй' || tokens[0] === 'привет')
      ? tokens[1]
      : tokens[0]
  if (checkToken.length < 4) {
    if (tokens[0].length >= 4 && targets.every((t) => editDistance(tokens[0], t) > 3)) {
      return true
    }
    return false
  }
  return targets.every((t) => editDistance(checkToken, t) > 3)
}

/**
 * Checks whether an STT transcript contains a plausible Zipply/Зипли or Jarvis/Джарвис wake word
 * (including common Russian phonetic splits like "зи пли").
 */
export function matchesZipplyTranscript(
  rawTranscript: string | undefined,
  wakeAgent: VoiceWakeAgentPreset = 'zipply'
): boolean {
  if (!rawTranscript) return false
  const tokens = rawTranscript
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9\s]/gi, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (tokens.length === 0) return false

  const candidates = tokens.slice(0, 3)
  if (tokens.length >= 2) {
    candidates.push(`${tokens[0]}${tokens[1]}`)
  }

  for (const token of candidates) {
    if (FORBIDDEN_ALIASES.has(token)) continue
    if (wakeAgent === 'jarvis') {
      if (token.includes('jarv') || token.includes('джарв') || token.includes('жарв')) {
        return true
      }
      if (token.length >= 4 && (editDistance(token, 'джарвис') <= 2 || editDistance(token, 'jarvis') <= 2)) {
        return true
      }
      continue
    }
    if (token.includes('зипл') || token.includes('zippl') || token.includes('zipley')) {
      return true
    }
    if (token.length >= 4 && (editDistance(token, 'зипли') <= 2 || editDistance(token, 'zipply') <= 2)) {
      return true
    }
  }
  return false
}

export interface CalibrationSpeechFrameInput {
  spec: CalibrationStepSpec
  rms: number
  peakAbs: number
  highBand: number
  zcr: number
  vad?: number
  baselineNoisePeakRms: number
  baselineHighBandPeakRms: number
}

/**
 * Frame-level calibration speech detector that rejects room hum and sharp impulse
 * clicks/taps via crest-factor and baseline-relative SNR gates.
 */
export function detectCalibrationSpeechFrame(input: CalibrationSpeechFrameInput): boolean {
  const crestFactor = input.peakAbs / Math.max(1e-5, input.rms)
  if (crestFactor >= 7.2 && (input.vad === undefined || input.vad < 0.45)) {
    return false
  }

  if (input.spec.isWhisper) {
    if (crestFactor >= 6.8) return false
    const vadBranch =
      input.vad !== undefined &&
      input.vad >= 0.24 &&
      input.rms >= Math.max(0.001, input.baselineNoisePeakRms * 1.45)
    const highBandBranch =
      input.highBand >= Math.max(0.0012, input.baselineHighBandPeakRms * 2.6) &&
      input.rms >= Math.max(0.0009, input.baselineNoisePeakRms * 1.35) &&
      input.zcr >= 0.1 &&
      input.zcr <= 0.46
    return vadBranch || highBandBranch
  }

  if (input.spec.isFar) {
    const rmsOk = input.rms >= Math.max(0.0022, input.baselineNoisePeakRms * 2.0)
    const vadOk =
      input.vad !== undefined
        ? input.vad >= 0.38
        : input.rms >= Math.max(0.0045, input.baselineNoisePeakRms * 2.6)
    return rmsOk && vadOk
  }

  const rmsOk = input.rms >= Math.max(0.0045, input.baselineNoisePeakRms * 2.5)
  const vadOk =
    input.vad !== undefined
      ? input.vad >= 0.48
      : input.rms >= Math.max(0.0075, input.baselineNoisePeakRms * 3.2)
  return rmsOk && vadOk
}

export interface EvaluateCalibrationTakeInput {
  spec: CalibrationStepSpec
  wakeAgent?: VoiceWakeAgentPreset
  started: boolean
  speechFrames: number
  clippedFrames: number
  speechPeakRms: number
  speechPeakHighBand: number
  speechPeakVad: number
  baselineNoiseRms: number
  baselineHighBandRms: number
  peakScore: number
  hitsAboveBorderline: number
  transcript?: string
  hasLocalStt: boolean
  peakEmbedding?: number[]
  peakTemporalTemplate?: number[]
  speakerEmbedding?: number[]
  speakerAcoustic?: number[]
  previewAudio?: Float32Array
  previewBars?: number[]
}

/**
 * Validates a captured calibration take against duration, SNR, ONNX wake score, and
 * STT transcript checks so background noise or unrelated speech is never silently accepted.
 */
export function evaluateCalibrationTake(input: EvaluateCalibrationTakeInput): CalibrationStepCaptureResult {
  const preview = {
    ...(input.previewAudio ? { previewAudio: input.previewAudio } : {}),
    ...(input.previewBars ? { previewBars: input.previewBars } : {})
  }

  if (input.clippedFrames >= 4) {
    return {
      accepted: false,
      reason: 'too_loud',
      coachingHint: 'Слишком близко к микрофону — отодвиньтесь чуть дальше',
      ...preview
    }
  }

  const minSpeechFrames = input.spec.isWhisper ? 3 : 4
  const minRmsRequired = input.spec.isWhisper ? 0.0008 : input.spec.isFar ? 0.0018 : 0.003

  if (!input.started) {
    return {
      accepted: false,
      reason: 'timeout',
      coachingHint: input.spec.isWhisper
        ? 'Почти не слышно — скажите чуть чётче или пропустите шаг'
        : 'Не расслышал голос — скажите чуть громче и ближе к микрофону'
    }
  }

  if (input.speechFrames < minSpeechFrames) {
    return {
      accepted: false,
      reason: 'too_short',
      coachingHint: 'Слишком короткий звук — произнесите фразу целиком',
      ...preview
    }
  }

  if (input.speechPeakRms < minRmsRequired) {
    return {
      accepted: false,
      reason: 'too_quiet',
      coachingHint: input.spec.isWhisper
        ? 'Почти не слышно — скажите чуть чётче или пропустите шаг'
        : 'Слишком тихо — скажите чуть громче и ближе к микрофону',
      ...preview
    }
  }

  const wakeAgent = input.wakeAgent ?? loadVoiceWakePreferences().wakeAgent
  const heardZipply = matchesZipplyTranscript(input.transcript, wakeAgent)
  const snr = input.speechPeakRms / Math.max(1e-4, input.baselineNoiseRms)
  const highBandSnr = input.speechPeakHighBand / Math.max(1e-4, input.baselineHighBandRms)
  const shortText = (input.transcript ?? '').trim().slice(0, 28)

  if (input.spec.isWhisper) {
    if (
      input.peakScore < 0.12 &&
      !heardZipply &&
      !(input.speechPeakVad >= 0.28 && Math.max(snr, highBandSnr) >= 2.3)
    ) {
      return {
        accepted: false,
        reason: 'noise_only',
        coachingHint: 'Похоже на фоновый шум — скажите шёпотом чуть ближе к микрофону',
        ...preview
      }
    }
  } else {
    if (input.peakScore < 0.16 && !heardZipply) {
      if (shortText.length >= 2 && isCompletelyWrongPhrase(input.transcript, wakeAgent)) {
        return {
          accepted: false,
          reason: 'wrong_phrase',
          coachingHint: `Услышал «${shortText}» вместо «${input.spec.promptText}»`,
          ...preview
        }
      }
      return {
        accepted: false,
        reason: 'noise_only',
        coachingHint: `Похоже на шум, а не на «${input.spec.promptText}» — попробуйте ещё раз`,
        ...preview
      }
    }

    if (
      input.hasLocalStt &&
      !heardZipply &&
      isCompletelyWrongPhrase(input.transcript, wakeAgent) &&
      input.peakScore < 0.35
    ) {
      return {
        accepted: false,
        reason: 'wrong_phrase',
        coachingHint: `Услышал «${shortText}» — произнесите «${input.spec.promptText}»`,
        ...preview
      }
    }

    if (!input.spec.isFar && snr < 2.0 && input.peakScore < 0.45 && !heardZipply) {
      return {
        accepted: false,
        reason: 'noisy',
        coachingHint: 'Много фонового шума — подождите секунду тишины и повторите',
        ...preview
      }
    }
  }

  const verdict: 'strong' | 'moderate' =
    input.peakScore >= (input.spec.isWhisper ? 0.42 : 0.68) ? 'strong' : 'moderate'

  return {
    accepted: true,
    verdict,
    take: {
      regime: input.spec.id,
      peakScore: input.peakScore,
      hitsAboveBorderline: input.hitsAboveBorderline,
      speechRms: input.speechPeakRms,
      speechVad: input.speechPeakVad || undefined,
      highBandRms: input.speechPeakHighBand,
      noiseRms: input.baselineNoiseRms,
      highBandNoiseRms: input.baselineHighBandRms,
      transcript: input.transcript,
      embedding: input.peakEmbedding,
      temporalTemplate: input.peakTemporalTemplate,
      speakerEmbedding: input.speakerEmbedding,
      speakerAcoustic: input.speakerAcoustic
    },
    ...preview
  }
}

/**
 * Concatenates recorded frames into a single Float32Array (boosting quiet takes for
 * comfortable speaker playback) and computes a 24-bar waveform envelope.
 */
export function buildCalibrationPreviewAudio(
  frames: readonly Float32Array[],
  boostQuiet: boolean
): { previewAudio?: Float32Array; previewBars?: number[] } {
  if (frames.length === 0) return {}
  const prepared = boostQuiet ? normalizeAudioSliceForStt(frames, 0.08, 6.0) : frames
  let totalSamples = 0
  for (const f of prepared) totalSamples += f.length
  if (totalSamples === 0) return {}
  const previewAudio = new Float32Array(totalSamples)
  let offset = 0
  for (const f of prepared) {
    previewAudio.set(f, offset)
    offset += f.length
  }
  const fadeSamples = Math.min(Math.round(WAKE_WORD_SAMPLE_RATE * 0.004), Math.floor(previewAudio.length / 4))
  if (fadeSamples > 1) {
    for (let i = 0; i < fadeSamples; i++) {
      const g = 0.5 * (1 - Math.cos((Math.PI * i) / fadeSamples))
      previewAudio[i] *= g
      previewAudio[previewAudio.length - 1 - i] *= g
    }
  }
  const previewBars = computeFrameBars(previewAudio, 24)
  return { previewAudio, previewBars }
}

/**
 * Computes safe regime-separated detector tuning parameters from real microphone takes,
 * ensuring whispered/far takes enable a protected secondary path without weakening normal speech protection.
 */
export function computeCalibrationProfile(
  takes: readonly VoiceCalibrationTakeMetrics[],
  nowMs = Date.now(),
  wakeAgent: VoiceWakeAgentPreset = loadVoiceWakePreferences().wakeAgent
): VoiceCalibrationProfile {
  const activeTakes = takes.filter((t) => !t.skipped)
  if (activeTakes.length === 0) {
    throw new Error('Нужна хотя бы одна запись фразы для настройки.')
  }

  const isMultiRegime = takes.some((t) => t.regime !== undefined) || takes.length >= 5
  const normalTakes = activeTakes.filter(
    (t) => t.regime === undefined || t.regime === 'normal' || t.regime === 'command' || t.regime === 'natural'
  )
  const anchorTakes = normalTakes.length > 0 ? normalTakes : activeTakes
  const whisperTake = activeTakes.find((t) => t.regime === 'whisper')
  const farTake = activeTakes.find((t) => t.regime === 'far')

  let peakSum = 0
  let minAnchorPeak = 1
  let speechRmsSum = 0
  let noiseRmsSum = 0
  let highBandNoiseSum = 0
  let highBandNoiseCount = 0
  const vadValues: number[] = []
  const aliases = new Set<string>()
  const prototypes: number[][] = []
  const temporalTemplates: number[][] = []
  const speakerEmbeddings: number[][] = []
  const speakerAcoustics: number[][] = []

  for (const take of anchorTakes) {
    const clampedPeak = clamp(take.peakScore, 0, 1)
    peakSum += clampedPeak
    if (clampedPeak < minAnchorPeak) minAnchorPeak = clampedPeak
    speechRmsSum += Math.max(0, take.speechRms)
    noiseRmsSum += Math.max(0, take.noiseRms)
    if (typeof take.speechVad === 'number' && Number.isFinite(take.speechVad)) {
      vadValues.push(take.speechVad)
    }
    if (typeof take.highBandNoiseRms === 'number') {
      highBandNoiseSum += Math.max(0, take.highBandNoiseRms)
      highBandNoiseCount++
    }
    const alias = normalizeCandidateAlias(take.transcript, wakeAgent)
    if (alias) aliases.add(alias)
    if (Array.isArray(take.embedding) && take.embedding.length === 96) {
      prototypes.push(take.embedding.slice())
    }
    if (Array.isArray(take.temporalTemplate) && take.temporalTemplate.length === 384) {
      temporalTemplates.push(take.temporalTemplate.slice())
    }
    if (Array.isArray(take.speakerEmbedding) && take.speakerEmbedding.length >= 64) {
      speakerEmbeddings.push(take.speakerEmbedding.slice())
    }
    if (Array.isArray(take.speakerAcoustic) && take.speakerAcoustic.length >= 16) {
      speakerAcoustics.push(take.speakerAcoustic.slice())
    }
  }
  for (const extra of [whisperTake, farTake]) {
    if (!extra) continue
    const alias = normalizeCandidateAlias(extra.transcript, wakeAgent)
    if (alias) aliases.add(alias)
    if (typeof extra.speechVad === 'number' && Number.isFinite(extra.speechVad)) {
      vadValues.push(extra.speechVad)
    }
    if (Array.isArray(extra.embedding) && extra.embedding.length === 96) {
      prototypes.push(extra.embedding.slice())
    }
    if (Array.isArray(extra.temporalTemplate) && extra.temporalTemplate.length === 384) {
      temporalTemplates.push(extra.temporalTemplate.slice())
    }
    if (extra.regime !== 'whisper') {
      if (Array.isArray(extra.speakerEmbedding) && extra.speakerEmbedding.length >= 64) {
        speakerEmbeddings.push(extra.speakerEmbedding.slice())
      }
      if (Array.isArray(extra.speakerAcoustic) && extra.speakerAcoustic.length >= 16) {
        speakerAcoustics.push(extra.speakerAcoustic.slice())
      }
    }
  }

  const avgPeakScore = peakSum / anchorTakes.length
  const effectivePeak = isMultiRegime ? 0.6 * avgPeakScore + 0.4 * minAnchorPeak : avgPeakScore
  const avgSpeechRms = speechRmsSum / anchorTakes.length
  const noiseFloorRms = noiseRmsSum / anchorTakes.length
  const highBandNoiseFloorRms =
    highBandNoiseCount > 0 ? highBandNoiseSum / highBandNoiseCount : Math.max(0.0004, noiseFloorRms * 0.65)
  const roomNoiseDb = Math.round(20 * Math.log10(Math.max(1e-5, noiseFloorRms)))
  const noisyRoom = noiseFloorRms > 0.012

  const quality: VoiceCalibrationQuality =
    avgPeakScore >= 0.78 ? 'strong' : avgPeakScore >= 0.52 ? 'moderate' : 'weak'

  const calibratedThreshold = noisyRoom
    ? 0.68
    : effectivePeak >= 0.85
      ? 0.68
      : round3(clamp(effectivePeak * 0.86, 0.48, 0.68))

  const calibratedBorderline = round3(Math.max(0.36, calibratedThreshold - 0.14))
  const minSpeechFloor = farTake ? Math.min(avgSpeechRms, farTake.speechRms) : avgSpeechRms
  const calibratedMinRms = round3(
    clamp(Math.max(noiseFloorRms * 2.2, minSpeechFloor * 0.2), 0.0012, 0.005)
  )
  const calibratedMinVad =
    vadValues.length > 0
      ? round3(clamp(Math.min(...vadValues) * 0.72, 0.24, 0.38))
      : 0.34

  const whisperSnr = whisperTake
    ? (whisperTake.highBandRms ?? whisperTake.speechRms) / Math.max(1e-4, whisperTake.highBandNoiseRms ?? whisperTake.noiseRms)
    : 0
  const whisperEnabled = Boolean(
    whisperTake && !noisyRoom && (whisperSnr >= 2.0 || whisperTake.peakScore >= 0.25)
  )
  const whisperThreshold = whisperTake
    ? round3(clamp(Math.max(0.38, whisperTake.peakScore * 0.82), 0.38, 0.54))
    : 0.44
  const whisperMinHighBandRms = whisperTake
    ? round4(clamp(Math.max(highBandNoiseFloorRms * 2.1, (whisperTake.highBandRms ?? whisperTake.speechRms) * 0.32), 0.0005, 0.003))
    : 0.0008

  const stepSummaries: VoiceCalibrationStepSummary[] = takes.map((take, idx) => ({
    regime: take.regime ?? CALIBRATION_STEPS[idx]?.id ?? 'normal',
    status: take.skipped
      ? 'skipped'
      : take.peakScore >= 0.68
        ? 'strong'
        : 'moderate',
    peakScore: round3(clamp(take.peakScore, 0, 1))
  }))

  return {
    version: isMultiRegime ? 2 : 1,
    createdAt: nowMs,
    takesCount: activeTakes.length,
    avgPeakScore: round3(avgPeakScore),
    avgSpeechRms: round3(avgSpeechRms),
    noiseFloorRms: round4(noiseFloorRms),
    calibratedThreshold,
    calibratedBorderline,
    calibratedMinRms,
    calibratedMinVad,
    quality,
    learnedAliases: Array.from(aliases),
    whisperEnabled,
    whisperThreshold,
    whisperMinHighBandRms,
    highBandNoiseFloorRms: round4(highBandNoiseFloorRms),
    farFieldAdapted: Boolean(farTake && !farTake.skipped),
    roomNoiseDb,
    stepSummaries,
    prototypes: prototypes.slice(0, 5),
    temporalTemplates: temporalTemplates.slice(0, 5),
    adaptiveTemplates: [],
    ...(speakerEmbeddings.length > 0
      ? {
          speakerEmbeddings: speakerEmbeddings.slice(0, 5),
          speakerCentroid: averageEmbeddings(speakerEmbeddings.slice(0, 5))
        }
      : {}),
    ...(speakerAcoustics.length > 0
      ? { speakerAcousticCentroid: averageEmbeddings(speakerAcoustics.slice(0, 5)) }
      : {})
  }
}

export function loadVoiceCalibrationProfile(): VoiceCalibrationProfile | null {
  if (typeof localStorage === 'undefined') return null
  try {
    const raw = localStorage.getItem(CALIBRATION_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<VoiceCalibrationProfile>
    if (
      (parsed.version !== 1 && parsed.version !== 2) ||
      typeof parsed.calibratedThreshold !== 'number' ||
      typeof parsed.calibratedBorderline !== 'number' ||
      typeof parsed.calibratedMinRms !== 'number'
    ) {
      return null
    }
    const noiseFloorRms = Math.max(0, Number(parsed.noiseFloorRms ?? 0.0015))
    return {
      version: parsed.version,
      createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : Date.now(),
      takesCount: typeof parsed.takesCount === 'number' ? parsed.takesCount : TOTAL_CALIBRATION_TAKES,
      avgPeakScore: clamp(Number(parsed.avgPeakScore ?? 0), 0, 1),
      avgSpeechRms: Math.max(0, Number(parsed.avgSpeechRms ?? 0.02)),
      noiseFloorRms,
      calibratedThreshold: round3(clamp(parsed.calibratedThreshold, 0.48, 0.74)),
      calibratedBorderline: round3(clamp(parsed.calibratedBorderline, 0.36, 0.6)),
      calibratedMinRms: round3(clamp(parsed.calibratedMinRms, 0.0012, 0.005)),
      calibratedMinVad: round3(clamp(Number(parsed.calibratedMinVad ?? 0.34), 0.24, 0.38)),
      quality:
        parsed.quality === 'strong' || parsed.quality === 'moderate' || parsed.quality === 'weak'
          ? parsed.quality
          : 'moderate',
      learnedAliases: Array.isArray(parsed.learnedAliases)
        ? parsed.learnedAliases.filter((a): a is string => typeof a === 'string' && a.length > 0)
        : [],
      whisperEnabled: Boolean(parsed.whisperEnabled),
      whisperThreshold: round3(clamp(Number(parsed.whisperThreshold ?? 0.44), 0.38, 0.56)),
      whisperMinHighBandRms: round4(clamp(Number(parsed.whisperMinHighBandRms ?? 0.0008), 0.0004, 0.004)),
      highBandNoiseFloorRms: Math.max(0.0002, Number(parsed.highBandNoiseFloorRms ?? noiseFloorRms * 0.65)),
      farFieldAdapted: Boolean(parsed.farFieldAdapted),
      roomNoiseDb:
        typeof parsed.roomNoiseDb === 'number' && Number.isFinite(parsed.roomNoiseDb)
          ? parsed.roomNoiseDb
          : Math.round(20 * Math.log10(Math.max(1e-5, noiseFloorRms))),
      stepSummaries: Array.isArray(parsed.stepSummaries) ? parsed.stepSummaries : [],
      prototypes: Array.isArray(parsed.prototypes)
        ? parsed.prototypes.filter((v): v is number[] => Array.isArray(v) && v.length === 96)
        : [],
      temporalTemplates: Array.isArray(parsed.temporalTemplates)
        ? parsed.temporalTemplates.filter((v): v is number[] => Array.isArray(v) && v.length === 384)
        : [],
      adaptiveTemplates: Array.isArray(parsed.adaptiveTemplates)
        ? parsed.adaptiveTemplates.filter((v): v is number[] => Array.isArray(v) && v.length === 384)
        : [],
      ...(Array.isArray(parsed.speakerCentroid) && parsed.speakerCentroid.length >= 64
        ? {
            speakerCentroid: parsed.speakerCentroid,
            speakerEmbeddings: Array.isArray(parsed.speakerEmbeddings) ? parsed.speakerEmbeddings : undefined
          }
        : {}),
      ...(Array.isArray(parsed.speakerAcousticCentroid) && parsed.speakerAcousticCentroid.length >= 16
        ? { speakerAcousticCentroid: parsed.speakerAcousticCentroid }
        : {})
    }
  } catch {
    return null
  }
}

/**
 * Safely appends a verified 384-dim wake template from real-world usage (Apple-style
 * implicit enrollment), capping at 8 rolling vectors and rejecting outlier templates.
 */
export function recordVerifiedWakeTemplate(
  template: readonly number[] | Float32Array
): VoiceCalibrationProfile | null {
  if (template.length !== 384) return null
  const profile = loadVoiceCalibrationProfile()
  if (!profile || profile.version < 2) return profile

  let normSq = 0
  for (let i = 0; i < 384; i++) normSq += template[i] * template[i]
  if (normSq < 0.5 || normSq > 1.5) return profile

  if (profile.temporalTemplates.length > 0) {
    let bestSim = -1
    for (const enrolled of profile.temporalTemplates) {
      const sim = cosineSimilarity(template, enrolled)
      if (sim > bestSim) bestSim = sim
    }
    if (bestSim < 0.58) return profile
  }

  const nextAdaptive = [...profile.adaptiveTemplates, Array.from(template)]
  while (nextAdaptive.length > 8) nextAdaptive.shift()
  const updated: VoiceCalibrationProfile = { ...profile, adaptiveTemplates: nextAdaptive }
  return saveVoiceCalibrationProfile(updated)
}

export function needsVoiceCalibrationOnboarding(): boolean {
  const profile = loadVoiceCalibrationProfile()
  return !profile || profile.version < 2
}

export function saveVoiceCalibrationProfile(profile: VoiceCalibrationProfile): VoiceCalibrationProfile {
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(CALIBRATION_STORAGE_KEY, JSON.stringify(profile))
    } catch {
      /* ignore storage errors */
    }
  }
  return profile
}

export function clearVoiceCalibrationProfile(): void {
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem(CALIBRATION_STORAGE_KEY)
    } catch {
      /* ignore */
    }
  }
}

function resolveWorkletUrl(url?: string): string {
  if (url) return url
  if (typeof window !== 'undefined' && window.location?.href) {
    return new URL('./audio/wakeword-processor.js', window.location.href).href
  }
  return './audio/wakeword-processor.js'
}

/**
 * Interactive 5-step microphone calibration session powering the dedicated modal.
 * Keeps mic, AudioWorklet, Silero VAD, and openWakeWord sessions warm across steps
 * with silent baseline probing, single-step quality retry, and live completion check.
 */
export function createVoiceCalibrationSession(options: { workletUrl?: string } = {}): VoiceCalibrationSession {
  const runner = new WakeWordOnnxRunner({
    classifierUrl: getWakeAgentModelUrl(loadVoiceWakePreferences().wakeAgent)
  })
  const silero = new SileroVadRunner()
  let stream: MediaStream | null = null
  let audioCtx: AudioContext | null = null
  let sourceNode: MediaStreamAudioSourceNode | null = null
  let micGainNode: GainNode | null = null
  let workletNode: AudioWorkletNode | null = null
  let sinkGain: GainNode | null = null

  const frameWaiters: Array<(frame: Float32Array | null) => void> = []
  const bufferedFrames: Float32Array[] = []
  let closed = false
  let initialized = false
  let audioGraphReady = false
  let audioGraphPromise: Promise<void> | null = null
  let modelsPromise: Promise<void> | null = null
  let hasLocalStt = false
  let baselineNoiseRms = 0.0015
  let baselineHighBandRms = 0.001
  let baselineNoisePeakRms = 0.0022
  let baselineHighBandPeakRms = 0.0014

  const nextFrame = async (timeoutMs = 1500, signal?: AbortSignal): Promise<Float32Array | null> => {
    if (closed || signal?.aborted) return null
    if (bufferedFrames.length > 0) return bufferedFrames.shift()!
    return new Promise((resolve) => {
      const onAbort = (): void => {
        clearTimeout(timer)
        const idx = frameWaiters.indexOf(onFrame)
        if (idx >= 0) frameWaiters.splice(idx, 1)
        resolve(null)
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort)
        const idx = frameWaiters.indexOf(onFrame)
        if (idx >= 0) frameWaiters.splice(idx, 1)
        resolve(null)
      }, timeoutMs)
      const onFrame = (frame: Float32Array | null): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve(frame)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      frameWaiters.push(onFrame)
    })
  }

  const ensureModelsLoaded = (): Promise<void> => {
    if (modelsPromise) return modelsPromise
    modelsPromise = Promise.all([runner.init(), silero.init().catch(() => {})])
      .then(() => undefined)
      .catch((err) => {
        modelsPromise = null
        throw err
      })
    return modelsPromise
  }

  const ensureCaptureGraph = async (): Promise<void> => {
    if (closed) throw new DOMException('Калибровка отменена', 'AbortError')
    if (audioGraphReady) {
      if (audioCtx?.state === 'suspended') {
        await audioCtx.resume().catch(() => {})
      }
      return
    }
    if (audioGraphPromise) return audioGraphPromise

    audioGraphPromise = (async () => {
      const getUserMedia =
        typeof navigator !== 'undefined' ? navigator.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices) : undefined
      const AudioCtx =
        typeof window !== 'undefined'
          ? window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
          : undefined
      if (!getUserMedia || !AudioCtx) {
        throw new Error('Запись с микрофона недоступна в этом окне.')
      }

      // Warm Silero + wake-word ONNX models in background without blocking the live mic meter.
      void silero.init().catch(() => {})
      void ensureModelsLoaded().catch(() => {})

      const nextStream = await getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: false,
          autoGainControl: false
        }
      })
      if (closed) {
        nextStream.getTracks().forEach((t) => t.stop())
        throw new DOMException('Калибровка отменена', 'AbortError')
      }

      const nextCtx = new AudioCtx()
      try {
        await nextCtx.audioWorklet.addModule(resolveWorkletUrl(options.workletUrl))
        if (closed) throw new DOMException('Калибровка отменена', 'AbortError')
        if (nextCtx.state === 'suspended') {
          await nextCtx.resume().catch(() => {})
        }
      } catch (err) {
        nextStream.getTracks().forEach((t) => t.stop())
        void nextCtx.close().catch(() => {})
        throw err
      }

      stream = nextStream
      audioCtx = nextCtx
      sourceNode = nextCtx.createMediaStreamSource(nextStream)
      micGainNode = nextCtx.createGain()
      micGainNode.gain.value = loadVoiceWakePreferences().micGain ?? 1.0
      workletNode = new AudioWorkletNode(nextCtx, 'wakeword-resampler', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
        channelCountMode: 'explicit',
        processorOptions: {
          targetSampleRate: WAKE_WORD_SAMPLE_RATE,
          frameSize: WAKE_WORD_CHUNK_SAMPLES
        }
      })
      sinkGain = nextCtx.createGain()
      sinkGain.gain.value = 0

      workletNode.port.onmessage = (event: MessageEvent) => {
        if (closed || !(event.data instanceof Float32Array)) return
        const copy = new Float32Array(event.data.length)
        copy.set(event.data)
        if (frameWaiters.length > 0) {
          frameWaiters.shift()?.(copy)
        } else {
          if (bufferedFrames.length > 50) bufferedFrames.shift()
          bufferedFrames.push(copy)
        }
      }

      sourceNode.connect(micGainNode)
      micGainNode.connect(workletNode)
      workletNode.connect(sinkGain)
      sinkGain.connect(nextCtx.destination)
      audioGraphReady = true
    })().catch((err) => {
      audioGraphPromise = null
      throw err
    })

    return audioGraphPromise
  }

  const runSilentBaseline = async (): Promise<{ roomNoiseRms: number; roomNoiseDb: number; noisyRoom: boolean }> => {
    bufferedFrames.length = 0
    for (let w = 0; w < 4; w++) {
      const warmFrame = await nextFrame(300)
      if (!warmFrame) break
      if (silero.ready) await silero.processAudio(warmFrame).catch(() => {})
      await runner.processFrame(warmFrame)
    }
    const rmsSamples: number[] = []
    const highSamples: number[] = []
    for (let i = 0; i < 10; i++) {
      const f = await nextFrame(500)
      if (!f) break
      const rms = computeFrameRms(f)
      const hb = computeHighBandRms(f)
      rmsSamples.push(rms)
      highSamples.push(hb)
      if (silero.ready) await silero.processAudio(f).catch(() => {})
      await runner.processFrame(f)
    }
    baselineNoiseRms = Math.max(0.0005, median(rmsSamples) || 0.0015)
    baselineHighBandRms = Math.max(0.0003, median(highSamples) || 0.001)
    baselineNoisePeakRms = Math.max(baselineNoiseRms * 1.2, percentile(rmsSamples, 0.9) || baselineNoiseRms * 1.35)
    baselineHighBandPeakRms = Math.max(
      baselineHighBandRms * 1.2,
      percentile(highSamples, 0.9) || baselineHighBandRms * 1.35
    )
    const roomNoiseDb = Math.round(20 * Math.log10(Math.max(1e-5, baselineNoiseRms)))
    return {
      roomNoiseRms: baselineNoiseRms,
      roomNoiseDb,
      noisyRoom: baselineNoiseRms > 0.012
    }
  }

  return {
    async init() {
      if (closed) throw new Error('Сессия калибровки закрыта.')
      if (initialized) {
        await runner.setClassifierUrl(getWakeAgentModelUrl(loadVoiceWakePreferences().wakeAgent))
        if (audioCtx?.state === 'suspended') {
          await audioCtx.resume().catch(() => {})
        }
        return {
          roomNoiseRms: baselineNoiseRms,
          roomNoiseDb: Math.round(20 * Math.log10(Math.max(1e-5, baselineNoiseRms))),
          noisyRoom: baselineNoiseRms > 0.012
        }
      }

      await Promise.all([ensureCaptureGraph(), ensureModelsLoaded()])
      if (closed) throw new DOMException('Калибровка отменена', 'AbortError')

      try {
        const models = await window.api?.voice?.listSttModels?.()
        hasLocalStt = Array.isArray(models) && models.some((m) => m.installed)
      } catch {
        hasLocalStt = false
      }

      await runner.setClassifierUrl(getWakeAgentModelUrl(loadVoiceWakePreferences().wakeAgent))
      initialized = true
      return runSilentBaseline()
    },

    async resumeAudio() {
      if (closed || !audioCtx) return
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume().catch(() => {})
      }
    },

    setMicGain(gain: number) {
      if (micGainNode) {
        micGainNode.gain.value = clamp(gain, 0.5, 2.5)
      }
    },

    async startMicMonitor(onLevel, signal) {
      if (closed || signal?.aborted) return
      await ensureCaptureGraph()
      if (closed || signal?.aborted) return
      bufferedFrames.length = 0
      let ambientFloor = 0.0018
      while (!closed && !signal?.aborted) {
        const frame = await nextFrame(400, signal)
        if (closed || signal?.aborted) break
        if (!frame) {
          if (audioCtx?.state === 'suspended') {
            await audioCtx.resume().catch(() => {})
          }
          continue
        }
        const rms = computeFrameRms(frame)
        const vad = silero.ready ? await silero.processAudio(frame).catch(() => 0) : 0
        if (vad < 0.2 && rms < ambientFloor * 2.4) {
          ambientFloor = ambientFloor * 0.92 + Math.max(0.0005, rms) * 0.08
        }
        const speechActive = vad >= 0.28 || rms >= Math.max(0.0045, ambientFloor * 2.2)
        onLevel(rmsToLogLevel(rms), speechActive, computeFrameBars(frame, 16))
      }
    },

    async captureStep(stepIndex, signal, onFrame) {
      if (closed || !initialized) throw new Error('Микрофон не инициализирован.')
      if (signal?.aborted) throw new DOMException('Калибровка отменена', 'AbortError')
      const spec = CALIBRATION_STEPS[stepIndex] ?? CALIBRATION_STEPS[0]
      bufferedFrames.length = 0

      // 320 ms inter-step settle drain so trailing speech or speaker preview never bleeds in
      for (let d = 0; d < 4; d++) {
        const settleFrame = await nextFrame(250, signal)
        if (closed || signal?.aborted) throw new DOMException('Калибровка отменена', 'AbortError')
        if (!settleFrame) break
        if (silero.ready) await silero.processAudio(settleFrame).catch(() => {})
        await runner.processFrame(settleFrame)
      }

      let speechPeakRms = 0
      let speechPeakHighBand = 0
      let speechPeakVad = 0
      let speechFrames = 0
      let clippedFrames = 0
      let trailingSilence = 0
      let peakScore = 0
      let peakEmbedding: number[] | undefined
      let peakTemporalTemplate: number[] | undefined
      let hitsAboveBorderline = 0
      const preRoll: Float32Array[] = []
      const spokenFrames: Float32Array[] = []
      let started = false
      let postPeakFrames = 0
      const maxWaitFrames = 150 // ~12 s per step
      const minStartFrames = spec.isWhisper ? 3 : 4
      const isMultiWord = spec.id === 'command' || spec.id === 'natural'
      const maxSpokenFrames = isMultiWord ? 56 : 42
      const endSilenceFrames = isMultiWord ? 8 : 6

      for (let i = 0; i < maxWaitFrames; i++) {
        const frame = await nextFrame(1000, signal)
        if (closed || signal?.aborted) throw new DOMException('Калибровка отменена', 'AbortError')
        if (!frame) continue

        let framePeakAbs = 0
        for (let s = 0; s < frame.length; s++) {
          const abs = Math.abs(frame[s])
          if (abs > framePeakAbs) framePeakAbs = abs
        }

        const rms = computeFrameRms(frame)
        const highBand = computeHighBandRms(frame)
        const zcr = computeZeroCrossingRate(frame)
        const vad = silero.ready ? await silero.processAudio(frame).catch(() => undefined) : undefined
        const score = await runner.processFrame(frame)

        if (!started && (vad === undefined || vad < 0.22) && rms < baselineNoisePeakRms * 2.2) {
          baselineNoisePeakRms = baselineNoisePeakRms * 0.92 + rms * 0.08
          baselineHighBandPeakRms = baselineHighBandPeakRms * 0.92 + highBand * 0.08
        }

        const isSpeech = detectCalibrationSpeechFrame({
          spec,
          rms,
          peakAbs: framePeakAbs,
          highBand,
          zcr,
          vad,
          baselineNoisePeakRms,
          baselineHighBandPeakRms
        })

        onFrame?.({
          takeIndex: stepIndex,
          totalTakes: CALIBRATION_STEPS.length,
          phase: 'listening',
          level: rmsToLogLevel(rms),
          bars: computeFrameBars(frame, 24),
          noiseLevel: rmsToLogLevel(baselineNoiseRms),
          speechActive: isSpeech,
          lastPeakScore: peakScore
        })

        if (isSpeech || started) {
          if (typeof vad === 'number' && vad > speechPeakVad) {
            speechPeakVad = vad
          }
          if (score >= peakScore) {
            peakScore = score
            const emb = runner.getLatestEmbedding()
            if (emb) peakEmbedding = Array.from(emb)
            const tmpl = runner.getTemporalTemplate()
            if (tmpl) peakTemporalTemplate = Array.from(tmpl)
          }
          if (score >= 0.44) hitsAboveBorderline++
        }

        if (!started) {
          preRoll.push(frame)
          if (preRoll.length > 6) preRoll.shift()
          if (isSpeech) {
            speechFrames++
            speechPeakRms = Math.max(speechPeakRms, rms)
            speechPeakHighBand = Math.max(speechPeakHighBand, highBand)
            if (framePeakAbs >= 0.98) clippedFrames++
            if (speechFrames >= minStartFrames) {
              started = true
              spokenFrames.push(...preRoll)
            }
          } else {
            speechFrames = 0
            speechPeakRms = 0
            speechPeakHighBand = 0
          }
          continue
        }

        spokenFrames.push(frame)
        if (framePeakAbs >= 0.98) clippedFrames++
        if (isSpeech) {
          speechFrames++
          speechPeakRms = Math.max(speechPeakRms, rms)
          speechPeakHighBand = Math.max(speechPeakHighBand, highBand)
          trailingSilence = 0
        } else {
          trailingSilence++
          postPeakFrames++
        }

        if ((trailingSilence >= endSilenceFrames && postPeakFrames >= 4) || spokenFrames.length >= maxSpokenFrames) {
          break
        }
      }

      if (started && speechFrames >= (spec.isWhisper ? 3 : 4) && clippedFrames < 4) {
        for (let t = 0; t < 3; t++) {
          const tail = await nextFrame(200, signal)
          if (!tail) break
          if (silero.ready) await silero.processAudio(tail).catch(() => {})
          const tailScore = await runner.processFrame(tail)
          if (tailScore >= peakScore) {
            peakScore = tailScore
            const emb = runner.getLatestEmbedding()
            if (emb) peakEmbedding = Array.from(emb)
            const tmpl = runner.getTemporalTemplate()
            if (tmpl) peakTemporalTemplate = Array.from(tmpl)
          }
          if (tailScore >= 0.44) hitsAboveBorderline++
          spokenFrames.push(tail)
        }
      }

      onFrame?.({
        takeIndex: stepIndex,
        totalTakes: CALIBRATION_STEPS.length,
        phase: 'analyzing',
        level: 0,
        speechActive: false,
        lastPeakScore: peakScore
      })

      const activePrefs = loadVoiceWakePreferences()
      let transcript: string | undefined
      if (
        started &&
        speechFrames >= (spec.isWhisper ? 3 : 4) &&
        clippedFrames < 4 &&
        hasLocalStt &&
        window.api?.voice?.transcribe
      ) {
        try {
          const sttFrames = spec.isWhisper || spec.isFar ? normalizeAudioSliceForStt(spokenFrames) : spokenFrames
          const headPad = new Float32Array(Math.round(WAKE_WORD_SAMPLE_RATE * 0.2))
          const tailPad = new Float32Array(Math.round(WAKE_WORD_SAMPLE_RATE * 0.16))
          const wav = encodePcm16Wav([headPad, ...sttFrames, tailPad], WAKE_WORD_SAMPLE_RATE)
          const sttRes = await window.api.voice.transcribe({
            audioBase64: arrayBufferToBase64(wav),
            mimeType: 'audio/wav',
            prompt: activePrefs.wakeAgent === 'jarvis' ? 'Jarvis, Джарвис.' : 'Hey Zipply, Zipply, Зипли.',
            ...(activePrefs.language !== 'auto' ? { language: activePrefs.language } : {}),
            preferLocal: true
          })
          transcript = sttRes.text
        } catch {
          /* ignore transient STT errors */
        }
      }

      const { previewAudio, previewBars } = buildCalibrationPreviewAudio(
        spokenFrames,
        spec.isWhisper || spec.isFar || speechPeakRms < 0.015
      )

      let speakerEmbedding: number[] | undefined
      let speakerAcoustic: number[] | undefined
      if (spokenFrames.length >= 4 && !spec.isWhisper) {
        const totalSamples = spokenFrames.reduce((acc, f) => acc + f.length, 0)
        const flat = new Float32Array(totalSamples)
        let offset = 0
        for (const f of spokenFrames) {
          flat.set(f, offset)
          offset += f.length
        }
        const acoustic = extractAcousticVoiceSignature(flat)
        if (acoustic.length > 0) speakerAcoustic = acoustic
        const verifier = new SpeakerVerifier()
        try {
          const emb = await verifier.computeEmbedding(flat)
          if (emb && emb.length > 0) speakerEmbedding = emb
        } finally {
          await verifier.dispose().catch(() => {})
        }
      }

      return evaluateCalibrationTake({
        spec,
        wakeAgent: activePrefs.wakeAgent,
        started,
        speechFrames,
        clippedFrames,
        speechPeakRms,
        speechPeakHighBand,
        speechPeakVad,
        baselineNoiseRms,
        baselineHighBandRms,
        peakScore,
        hitsAboveBorderline,
        transcript,
        hasLocalStt,
        peakEmbedding,
        peakTemporalTemplate,
        speakerEmbedding,
        speakerAcoustic,
        previewAudio,
        previewBars
      })
    },

    playAudioPreview(samples, onEnded) {
      if (closed || !audioCtx || samples.length === 0) {
        onEnded?.()
        return () => {}
      }
      if (audioCtx.state === 'suspended') {
        void audioCtx.resume().catch(() => {})
      }
      const buffer = audioCtx.createBuffer(1, samples.length, WAKE_WORD_SAMPLE_RATE)
      buffer.getChannelData(0).set(samples)
      const source = audioCtx.createBufferSource()
      source.buffer = buffer
      source.connect(audioCtx.destination)

      let finished = false
      const finish = (): void => {
        if (finished) return
        finished = true
        source.onended = null
        try {
          source.disconnect()
        } catch {
          /* ignore */
        }
        onEnded?.()
      }

      source.onended = finish
      try {
        source.start(0)
      } catch {
        finish()
        return () => {}
      }

      return () => {
        if (finished) return
        try {
          source.stop()
        } catch {
          /* ignore */
        }
        finish()
      }
    },

    finalize(takes) {
      const profile = computeCalibrationProfile(takes, Date.now(), loadVoiceWakePreferences().wakeAgent)
      return saveVoiceCalibrationProfile(profile)
    },

    async startLiveTest(profile, onHit, onLevel, signal) {
      if (closed || !initialized) return
      bufferedFrames.length = 0
      let cooldownUntil = 0
      let streak = 0
      while (!closed && !signal?.aborted) {
        const frame = await nextFrame(500, signal)
        if (!frame) continue
        const rms = computeFrameRms(frame)
        const highBand = computeHighBandRms(frame)
        const zcr = computeZeroCrossingRate(frame)
        const vad = silero.ready ? await silero.processAudio(frame).catch(() => undefined) : undefined
        const score = await runner.processFrame(frame)
        const normalSpeech = (vad !== undefined ? vad >= 0.34 : rms >= 0.003) && rms >= profile.calibratedMinRms
        const whisperSpeech =
          profile.whisperEnabled &&
          highBand >= profile.whisperMinHighBandRms &&
          ((vad !== undefined && vad >= 0.16) || (zcr >= 0.1 && zcr <= 0.48))
        onLevel(rmsToLogLevel(rms), normalSpeech || whisperSpeech)

        const nowMs = Date.now()
        if (nowMs < cooldownUntil) continue
        let voiceSimilarity = 0
        const currentTmpl = runner.getTemporalTemplate()
        if (currentTmpl && profile.temporalTemplates.length > 0) {
          for (const enrolled of [...profile.temporalTemplates, ...profile.adaptiveTemplates]) {
            const sim = cosineSimilarity(currentTmpl, enrolled)
            if (sim > voiceSimilarity) voiceSimilarity = sim
          }
        }
        const boostedScore =
          voiceSimilarity >= 0.8 && score >= profile.calibratedThreshold - 0.14
            ? score + Math.min(0.14, (voiceSimilarity - 0.78) * 0.65)
            : score
        if (normalSpeech && boostedScore >= profile.calibratedThreshold) {
          streak++
          if (streak >= 2) {
            streak = 0
            cooldownUntil = nowMs + 1100
            onHit({ score: Math.max(score, boostedScore), viaWhisper: false, voiceSimilarity })
          }
        } else if (whisperSpeech && score >= profile.whisperThreshold) {
          streak++
          if (streak >= 2) {
            streak = 0
            cooldownUntil = nowMs + 1100
            onHit({ score, viaWhisper: true, voiceSimilarity })
          }
        } else {
          streak = 0
        }
      }
    },

    async dispose() {
      if (closed) return
      closed = true
      while (frameWaiters.length > 0) {
        frameWaiters.shift()?.(null)
      }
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
      if (micGainNode) {
        try {
          micGainNode.disconnect()
        } catch {
          /* ignore */
        }
        micGainNode = null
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
        for (const t of stream.getTracks()) {
          try {
            t.stop()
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
      await runner.dispose()
      await silero.dispose()
    }
  }
}

/**
 * Legacy helper running the 5-step sequence non-interactively (retries once on failed step).
 */
export async function calibrateVoiceWakeProfile(
  options: CalibrateVoiceWakeOptions = {}
): Promise<VoiceCalibrationProfile> {
  const { signal, onProgress } = options
  const session = createVoiceCalibrationSession({ workletUrl: options.workletUrl })
  onProgress?.({ takeIndex: 0, totalTakes: CALIBRATION_STEPS.length, phase: 'preparing', level: 0, speechActive: false })
  try {
    await session.init()
    const takes: VoiceCalibrationTakeMetrics[] = []
    for (let i = 0; i < CALIBRATION_STEPS.length; i++) {
      let result = await session.captureStep(i, signal, onProgress)
      if (!result.accepted) {
        result = await session.captureStep(i, signal, onProgress)
      }
      if (result.accepted) {
        takes.push(result.take)
      } else if (CALIBRATION_STEPS[i].optional) {
        takes.push({
          regime: CALIBRATION_STEPS[i].id,
          skipped: true,
          peakScore: 0,
          hitsAboveBorderline: 0,
          speechRms: 0,
          noiseRms: 0.0015
        })
      } else {
        throw new Error(result.coachingHint)
      }
    }
    return session.finalize(takes)
  } finally {
    await session.dispose()
  }
}

export function verifySpeakerMatch(
  profile: VoiceCalibrationProfile | null | undefined,
  candidateEmbedding: readonly number[] | null | undefined,
  candidateAcoustic: readonly number[] | null | undefined,
  options?: { threshold?: number; isWhisper?: boolean }
): { matched: boolean; score: number; mode: 'neural' | 'acoustic' | 'none' } {
  const baseThreshold = options?.threshold ?? 0.42
  if (
    profile?.speakerCentroid &&
    profile.speakerCentroid.length >= 64 &&
    candidateEmbedding &&
    candidateEmbedding.length === profile.speakerCentroid.length
  ) {
    const score = cosineSimilarity(profile.speakerCentroid, candidateEmbedding)
    const threshold = options?.isWhisper ? Math.max(0.22, baseThreshold - 0.14) : baseThreshold
    return { matched: score >= threshold, score, mode: 'neural' }
  }
  if (
    profile?.speakerAcousticCentroid &&
    profile.speakerAcousticCentroid.length >= 16 &&
    candidateAcoustic &&
    candidateAcoustic.length === profile.speakerAcousticCentroid.length
  ) {
    const score = cosineSimilarity(profile.speakerAcousticCentroid, candidateAcoustic)
    const threshold = options?.isWhisper ? 0.66 : 0.78
    return { matched: score >= threshold, score, mode: 'acoustic' }
  }
  return { matched: true, score: 1, mode: 'none' }
}
