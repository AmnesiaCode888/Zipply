import type { VoiceTtsChunkEvent } from '../../../shared/voiceAssistant'

export interface VoiceTtsPlayerOptions {
  onPlaybackStateChange?: (playing: boolean) => void
  onError?: (message: string, turnId?: string) => void
}

export interface VoiceTtsPlayer {
  warmUp(): void
  enqueueChunk(chunk: VoiceTtsChunkEvent): void
  setMuted(muted: boolean): void
  duck(fadeMs?: number): void
  unduck(fadeMs?: number): void
  isDucked(): boolean
  stop(turnId?: string, fadeMs?: number): void
  isPlaying(): boolean
  getPlayedDurationMs(): number
  getEstimatedLatencyMs(): number
  getOutputLevel(): number
  getOutputBands(barCount?: number): number[]
  dispose(): void
}

const MAX_CANCELLED_TURNS = 64
const AUDIO_RESUME_TIMEOUT_MS = 3000
const INITIAL_JITTER_LEAD_SEC = 0.055
const UNDERRUN_BASE_LEAD_SEC = 0.065
const UNDERRUN_MAX_LEAD_SEC = 0.11
const CONTINUOUS_EPSILON_SEC = 0.002
const FADE_IN_MS = 4

function applyEdgeFadeIn(samples: Float32Array, sampleRate: number, fadeMs = FADE_IN_MS): void {
  const fadeSamples = Math.min(Math.floor((sampleRate * fadeMs) / 1000), Math.floor(samples.length / 2))
  if (fadeSamples <= 1) return
  for (let i = 0; i < fadeSamples; i++) {
    const gain = 0.5 * (1 - Math.cos((Math.PI * i) / fadeSamples))
    samples[i] *= gain
  }
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value))
}

async function resumeAudioContext(ctx: AudioContext): Promise<void> {
  const getState = (): AudioContextState => ctx.state
  if (getState() === 'running') return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      ctx.resume(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Не удалось запустить воспроизведение звука.')), AUDIO_RESUME_TIMEOUT_MS)
      })
    ])
    if (getState() !== 'running') throw new Error('Воспроизведение звука приостановлено системой.')
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function decodeBase64ToBytes(base64: string): Uint8Array {
  const clean = base64.includes(',') ? base64.slice(base64.indexOf(',') + 1) : base64
  const binary = atob(clean)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

function parsePcmSampleRate(mimeType: string): number | null {
  if (!mimeType.toLowerCase().startsWith('audio/pcm')) return null
  const match = /rate=(\d+)/i.exec(mimeType)
  const parsed = match ? Number.parseInt(match[1], 10) : 24_000
  return Number.isFinite(parsed) && parsed >= 8000 && parsed <= 96_000 ? parsed : 24_000
}

function decodePcm16Buffer(ctx: AudioContext, bytes: Uint8Array, sampleRate: number): AudioBuffer | null {
  const sampleCount = Math.floor(bytes.byteLength / 2)
  if (sampleCount <= 0) return null
  const buffer = ctx.createBuffer(1, sampleCount, sampleRate)
  const channel = buffer.getChannelData(0)
  const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2)
  for (let i = 0; i < sampleCount; i++) {
    channel[i] = view.getInt16(i * 2, true) / 32768
  }
  return buffer
}

function getAudioContextConstructor(): typeof AudioContext | undefined {
  if (typeof window === 'undefined') return undefined
  return (
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  )
}

function setGainRamp(gainParam: AudioParam, ctx: AudioContext, target: number, fadeMs: number): void {
  const now = typeof ctx.currentTime === 'number' ? ctx.currentTime : 0
  const durationSec = Math.max(0.005, fadeMs / 1000)
  try {
    if (typeof gainParam.cancelScheduledValues === 'function') {
      gainParam.cancelScheduledValues(now)
    }
    if (typeof gainParam.setValueAtTime === 'function') {
      gainParam.setValueAtTime(gainParam.value, now)
    }
    if (typeof gainParam.linearRampToValueAtTime === 'function') {
      gainParam.linearRampToValueAtTime(target, now + durationSec)
      return
    }
    if (typeof gainParam.setTargetAtTime === 'function') {
      gainParam.setTargetAtTime(target, now, durationSec / 3)
      return
    }
  } catch {
    /* ignore */
  }
  gainParam.value = target
}

/**
 * Web Audio API sequential audio chunk player for streaming TTS responses.
 * Scopes chunks by `turnId`, decodes & schedules in `seq` order for gapless playback,
 * supports barge-in duck/unduck, click-free fade-out stop, played duration tracking,
 * and log-dB output level metering.
 */
export function createVoiceTtsPlayer(options: VoiceTtsPlayerOptions = {}): VoiceTtsPlayer {
  let audioCtx: AudioContext | null = null
  let duckGainNode: GainNode | null = null
  let muteGainNode: GainNode | null = null
  let analyserNode: AnalyserNode | null = null
  let analyserData: Float32Array<ArrayBuffer> | null = null
  let analyserFreqData: Uint8Array<ArrayBuffer> | null = null
  let muted = false
  let ducked = false
  let duckSuspendTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  let activeTurnId: string | null = null
  let epoch = 0
  let nextStartTime = 0
  let underrunCount = 0
  let decodingActive = false
  let draining = false
  let lastNotifiedPlaying = false

  let turnPlayStartedWallMs: number | null = null
  let turnAccumulatedPlayedMs = 0

  const cancelledTurns = new Set<string>()
  const queuedChunks: VoiceTtsChunkEvent[] = []
  const activeSources = new Set<AudioBufferSourceNode>()
  let decodeChain: Promise<void> = Promise.resolve()

  const rememberCancelledTurn = (turnId: string): void => {
    if (!turnId) return
    if (cancelledTurns.has(turnId)) cancelledTurns.delete(turnId)
    cancelledTurns.add(turnId)
    while (cancelledTurns.size > MAX_CANCELLED_TURNS) {
      const oldest = cancelledTurns.values().next().value
      if (oldest === undefined) break
      cancelledTurns.delete(oldest)
    }
  }

  const isCurrentlyPlaying = (): boolean =>
    !disposed && (activeSources.size > 0 || decodingActive || queuedChunks.length > 0)

  const syncPlaybackState = (): void => {
    const next = isCurrentlyPlaying()
    if (next === lastNotifiedPlaying) return
    lastNotifiedPlaying = next
    options.onPlaybackStateChange?.(next)
  }

  const clearDuckSuspendTimer = (): void => {
    if (duckSuspendTimer !== undefined) {
      clearTimeout(duckSuspendTimer)
      duckSuspendTimer = undefined
    }
  }

  const ensureAudioGraph = (): {
    ctx: AudioContext
    duckGain: GainNode
    muteGain: GainNode
  } | null => {
    if (disposed) return null
    if (audioCtx && duckGainNode && muteGainNode) {
      return { ctx: audioCtx, duckGain: duckGainNode, muteGain: muteGainNode }
    }
    const AudioCtx = getAudioContextConstructor()
    if (!AudioCtx) return null
    const ctx = new AudioCtx()
    const duckGain = ctx.createGain()
    const muteGain = ctx.createGain()
    duckGain.gain.value = ducked ? 0.03 : 1
    muteGain.gain.value = muted ? 0 : 1
    duckGain.connect(muteGain)

    if (typeof ctx.createAnalyser === 'function') {
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 256
      analyser.smoothingTimeConstant = 0.45
      muteGain.connect(analyser)
      analyser.connect(ctx.destination)
      analyserNode = analyser
      analyserData = new Float32Array(new ArrayBuffer(analyser.fftSize * Float32Array.BYTES_PER_ELEMENT))
      analyserFreqData =
        typeof analyser.frequencyBinCount === 'number'
          ? new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount))
          : null
    } else {
      muteGain.connect(ctx.destination)
      analyserNode = null
      analyserData = null
      analyserFreqData = null
    }

    audioCtx = ctx
    duckGainNode = duckGain
    muteGainNode = muteGain
    return { ctx, duckGain, muteGain }
  }

  const clearActiveSources = (fadeMs = 0): void => {
    if (activeSources.size === 0) return
    const sources = Array.from(activeSources)
    activeSources.clear()

    if (fadeMs > 0 && audioCtx && muteGainNode) {
      const ctx = audioCtx
      const fadeGain = ctx.createGain()
      fadeGain.gain.value = ducked ? 0.03 : 1
      fadeGain.connect(muteGainNode)

      for (const source of sources) {
        source.onended = null
        try {
          source.disconnect()
          source.connect(fadeGain)
        } catch {
          /* ignore */
        }
      }

      setGainRamp(fadeGain.gain, ctx, 0, fadeMs)
      setTimeout(() => {
        for (const source of sources) {
          try {
            source.stop()
          } catch {
            /* ignore */
          }
          try {
            source.disconnect()
          } catch {
            /* ignore */
          }
        }
        try {
          fadeGain.disconnect()
        } catch {
          /* ignore */
        }
      }, fadeMs + 8)
      return
    }

    for (const source of sources) {
      source.onended = null
      try {
        source.stop()
      } catch {
        /* ignore if already stopped */
      }
      try {
        source.disconnect()
      } catch {
        /* ignore */
      }
    }
  }

  const stopInternal = (turnId?: string, fadeMs = 0): void => {
    if (turnId !== undefined) {
      rememberCancelledTurn(turnId)
      if (activeTurnId !== turnId) return
    } else if (activeTurnId) {
      rememberCancelledTurn(activeTurnId)
    }

    clearDuckSuspendTimer()
    ducked = false
    if (duckGainNode && audioCtx) {
      setGainRamp(duckGainNode.gain, audioCtx, 1, 5)
    }
    if (audioCtx && audioCtx.state === 'suspended' && typeof audioCtx.resume === 'function') {
      void audioCtx.resume().catch(() => {})
    }

    activeTurnId = null
    epoch++
    queuedChunks.length = 0
    decodingActive = false
    nextStartTime = 0
    underrunCount = 0
    turnPlayStartedWallMs = null
    turnAccumulatedPlayedMs = 0
    clearActiveSources(fadeMs)
    syncPlaybackState()
  }

  const collectCoalescedPcmBytes = (
    firstChunk: VoiceTtsChunkEvent,
    pcmRate: number
  ): Uint8Array => {
    const firstBytes = decodeBase64ToBytes(firstChunk.audioBase64!.trim())
    const parts: Uint8Array[] = [firstBytes]
    let totalBytes = firstBytes.byteLength
    while (queuedChunks.length > 0) {
      const peek = queuedChunks[0]
      if (
        !peek ||
        peek.turnId !== firstChunk.turnId ||
        peek.error ||
        !peek.audioBase64?.trim() ||
        parsePcmSampleRate(peek.mimeType || '') !== pcmRate
      ) {
        break
      }
      queuedChunks.shift()
      const bytes = decodeBase64ToBytes(peek.audioBase64.trim())
      if (bytes.byteLength > 0) {
        parts.push(bytes)
        totalBytes += bytes.byteLength
      }
    }
    if (parts.length === 1) return parts[0]
    const merged = new Uint8Array(totalBytes)
    let offset = 0
    for (const part of parts) {
      merged.set(part, offset)
      offset += part.byteLength
    }
    return merged
  }

  const processChunk = async (chunk: VoiceTtsChunkEvent, chunkEpoch: number): Promise<void> => {
    if (disposed || chunkEpoch !== epoch || activeTurnId !== chunk.turnId) return

    if (chunk.error) {
      options.onError?.(chunk.error, chunk.turnId)
      return
    }

    const base64 = chunk.audioBase64?.trim()
    if (!base64) return

    decodingActive = true
    syncPlaybackState()
    try {
      const graph = ensureAudioGraph()
      if (!graph) throw new Error('Воспроизведение аудио недоступно в этом окружении.')
      const { ctx, duckGain } = graph
      if (!ducked) {
        await resumeAudioContext(ctx)
      }
      if (disposed || chunkEpoch !== epoch || activeTurnId !== chunk.turnId) return
      const pcmRate = parsePcmSampleRate(chunk.mimeType || '')
      let audioBuffer: AudioBuffer | null = null
      if (pcmRate !== null) {
        const mergedBytes = collectCoalescedPcmBytes(chunk, pcmRate)
        audioBuffer = decodePcm16Buffer(ctx, mergedBytes, pcmRate)
      } else {
        const rawBytes = decodeBase64ToBytes(base64)
        audioBuffer = await ctx.decodeAudioData(new Uint8Array(rawBytes).buffer)
      }
      if (!audioBuffer || disposed || chunkEpoch !== epoch || activeTurnId !== chunk.turnId) return

      const now = typeof ctx.currentTime === 'number' ? ctx.currentTime : 0
      const hasContinuousCursor = nextStartTime > now + CONTINUOUS_EPSILON_SEC
      let startAt: number
      if (hasContinuousCursor) {
        startAt = nextStartTime
      } else {
        const isFirstOfTurn = nextStartTime === 0
        if (!isFirstOfTurn) {
          underrunCount = Math.min(4, underrunCount + 1)
        }
        const leadSec = isFirstOfTurn
          ? INITIAL_JITTER_LEAD_SEC
          : Math.min(UNDERRUN_MAX_LEAD_SEC, UNDERRUN_BASE_LEAD_SEC + (underrunCount - 1) * 0.015)
        startAt = now + leadSec
        if (typeof audioBuffer.getChannelData === 'function') {
          applyEdgeFadeIn(audioBuffer.getChannelData(0), audioBuffer.sampleRate || pcmRate || 24_000)
        }
      }

      const source = ctx.createBufferSource()
      source.buffer = audioBuffer
      source.connect(duckGain)

      activeSources.add(source)
      if (!ducked && turnPlayStartedWallMs === null) {
        turnPlayStartedWallMs = Date.now()
      }

      source.onended = () => {
        activeSources.delete(source)
        try {
          source.disconnect()
        } catch {
          /* ignore */
        }
        syncPlaybackState()
      }

      source.start(startAt)
      nextStartTime = startAt + audioBuffer.duration
    } catch (err) {
      if (disposed || chunkEpoch !== epoch) return
      const msg = err instanceof Error ? err.message : String(err)
      stopInternal(chunk.turnId)
      options.onError?.(msg || 'Ошибка декодирования аудиопотока.', chunk.turnId)
    } finally {
      if (chunkEpoch === epoch) {
        decodingActive = false
      }
      syncPlaybackState()
    }
  }

  const scheduleDrain = (): void => {
    if (draining || disposed) return
    draining = true
    decodeChain = decodeChain
      .then(async () => {
        while (!disposed && queuedChunks.length > 0) {
          const next = queuedChunks.shift()!
          const chunkEpoch = epoch
          if (activeTurnId !== next.turnId || cancelledTurns.has(next.turnId)) continue
          await processChunk(next, chunkEpoch)
        }
      })
      .finally(() => {
        draining = false
        syncPlaybackState()
        if (!disposed && queuedChunks.length > 0) {
          scheduleDrain()
        }
      })
  }

  return {
    warmUp(): void {
      if (disposed) return
      ensureAudioGraph()
    },

    enqueueChunk(chunk: VoiceTtsChunkEvent): void {
      if (disposed || !chunk?.turnId) return
      if (cancelledTurns.has(chunk.turnId)) return

      if (activeTurnId && activeTurnId !== chunk.turnId) {
        stopInternal(activeTurnId)
      }
      if (!activeTurnId) {
        activeTurnId = chunk.turnId
        turnAccumulatedPlayedMs = 0
        turnPlayStartedWallMs = null
      }

      if (chunk.error) {
        options.onError?.(chunk.error, chunk.turnId)
        syncPlaybackState()
        return
      }

      if (!chunk.audioBase64?.trim()) {
        syncPlaybackState()
        return
      }

      queuedChunks.push(chunk)
      queuedChunks.sort((a, b) => a.seq - b.seq)
      syncPlaybackState()
      scheduleDrain()
    },

    setMuted(nextMuted: boolean): void {
      muted = Boolean(nextMuted)
      if (muteGainNode && audioCtx) {
        setGainRamp(muteGainNode.gain, audioCtx, muted ? 0 : 1, 15)
      }
    },

    duck(fadeMs = 20): void {
      if (disposed || ducked || !isCurrentlyPlaying()) return
      ducked = true
      clearDuckSuspendTimer()
      if (turnPlayStartedWallMs !== null) {
        turnAccumulatedPlayedMs += Math.max(0, Date.now() - turnPlayStartedWallMs)
        turnPlayStartedWallMs = null
      }
      if (duckGainNode && audioCtx) {
        setGainRamp(duckGainNode.gain, audioCtx, 0.03, fadeMs)
        const ctx = audioCtx
        if (typeof ctx.suspend === 'function') {
          duckSuspendTimer = setTimeout(() => {
            duckSuspendTimer = undefined
            if (!disposed && ducked && ctx.state === 'running') {
              void ctx.suspend().catch(() => {})
            }
          }, Math.max(10, fadeMs))
        }
      }
    },

    unduck(fadeMs = 35): void {
      if (disposed || !ducked) return
      ducked = false
      clearDuckSuspendTimer()
      if (activeSources.size > 0 && turnPlayStartedWallMs === null) {
        turnPlayStartedWallMs = Date.now()
      }
      const ctx = audioCtx
      const duckGain = duckGainNode
      const rampUp = (): void => {
        if (disposed || ducked || !duckGain || !ctx) return
        setGainRamp(duckGain.gain, ctx, 1, fadeMs)
      }
      if (ctx && typeof ctx.resume === 'function' && ctx.state === 'suspended') {
        if (duckGain) {
          duckGain.gain.value = 0.03
        }
        void ctx
          .resume()
          .then(rampUp)
          .catch(() => {})
        return
      }
      rampUp()
    },

    isDucked(): boolean {
      return ducked && !disposed
    },

    stop(turnId?: string, fadeMs = 0): void {
      stopInternal(turnId, fadeMs)
    },

    isPlaying(): boolean {
      return isCurrentlyPlaying()
    },

    getPlayedDurationMs(): number {
      const liveDelta = turnPlayStartedWallMs !== null ? Math.max(0, Date.now() - turnPlayStartedWallMs) : 0
      return Math.round(turnAccumulatedPlayedMs + liveDelta)
    },

    getEstimatedLatencyMs(): number {
      if (!audioCtx) return 0
      const base = typeof audioCtx.baseLatency === 'number' && Number.isFinite(audioCtx.baseLatency) ? audioCtx.baseLatency : 0
      const out = typeof audioCtx.outputLatency === 'number' && Number.isFinite(audioCtx.outputLatency) ? audioCtx.outputLatency : 0
      return Math.round((base + out) * 1000)
    },

    getOutputLevel(): number {
      if (disposed || muted || ducked || activeSources.size === 0 || !analyserNode || !analyserData) {
        return 0
      }
      try {
        analyserNode.getFloatTimeDomainData(analyserData)
        let sumSq = 0
        for (let i = 0; i < analyserData.length; i++) {
          const s = analyserData[i]
          sumSq += s * s
        }
        const rms = Math.sqrt(sumSq / analyserData.length)
        if (rms < 0.0008) return 0
        const db = 20 * Math.log10(rms + 1e-5)
        return clamp01((db + 54) / 40)
      } catch {
        return 0
      }
    },

    getOutputBands(barCount = 9): number[] {
      const count = Math.max(1, barCount)
      const zeros = new Array<number>(count).fill(0)
      if (
        disposed ||
        muted ||
        ducked ||
        activeSources.size === 0 ||
        !analyserNode ||
        !analyserFreqData ||
        typeof analyserNode.getByteFrequencyData !== 'function'
      ) {
        return zeros
      }
      try {
        analyserNode.getByteFrequencyData(analyserFreqData)
        const usableBins = Math.min(analyserFreqData.length - 1, 48)
        if (usableBins < count) return zeros
        const half = Math.floor(count / 2)
        const bands = new Array<number>(count).fill(0)
        for (let i = 0; i < count; i++) {
          // Symmetric distribution: lowest/richest vocal energy near center, harmonics outward
          const distFromCenter = Math.abs(i - half)
          const binStart = 1 + Math.floor((distFromCenter / Math.max(1, half + 1)) * (usableBins - 4))
          const binEnd = Math.min(usableBins, binStart + 4)
          let peak = 0
          for (let b = binStart; b <= binEnd; b++) {
            if (analyserFreqData[b] > peak) peak = analyserFreqData[b]
          }
          bands[i] = clamp01(peak / 210)
        }
        return bands
      } catch {
        return zeros
      }
    },

    dispose(): void {
      if (disposed) return
      stopInternal()
      disposed = true
      clearDuckSuspendTimer()
      if (analyserNode) {
        try {
          analyserNode.disconnect()
        } catch {
          /* ignore */
        }
        analyserNode = null
        analyserData = null
        analyserFreqData = null
      }
      if (duckGainNode) {
        try {
          duckGainNode.disconnect()
        } catch {
          /* ignore */
        }
        duckGainNode = null
      }
      if (muteGainNode) {
        try {
          muteGainNode.disconnect()
        } catch {
          /* ignore */
        }
        muteGainNode = null
      }
      if (audioCtx) {
        const ctxToClose = audioCtx
        audioCtx = null
        void ctxToClose.close().catch(() => {})
      }
    }
  }
}
