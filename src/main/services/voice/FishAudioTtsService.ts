import type { VoiceTtsChunkEvent } from '../../../shared/voiceAssistant'

export interface FishAudioConfig {
  apiKey: string
  voiceId?: string
  enabled?: boolean
}

export interface FishAudioTtsServiceOptions {
  baseUrl?: string
  model?: string
  fetchImpl?: typeof fetch
  minEmitBytes?: number
}

export interface FishAudioSynthesizeParams {
  turnId: string
  text: string
  config: FishAudioConfig
  onChunk: (event: VoiceTtsChunkEvent) => void
  abortSignal?: AbortSignal
  startSeq?: number
  emitFinal?: boolean
}

export interface FishAudioSynthesizeResult {
  skipped: boolean
  reason?: 'disabled' | 'missing_api_key' | 'empty_text' | 'aborted'
  emittedChunks: number
  nextSeq: number
  error?: string
}

const DEFAULT_FISH_AUDIO_URL = 'https://api.fish.audio/v1/tts'
const DEFAULT_FISH_MODEL = 's2.1-pro-free'
const FREE_FISH_MODEL = 's2.1-pro-free'
const DEFAULT_SAMPLE_RATE = 24_000
const DEFAULT_MIN_EMIT_BYTES = 8192
const FIRST_EMIT_BYTES = 2048
const MIME_TYPE = `audio/pcm;rate=${DEFAULT_SAMPLE_RATE}`

/**
 * Streams MP3 speech audio from Fish Audio `/v1/tts` into base64 `VoiceTtsChunkEvent`s.
 */
export class FishAudioTtsService {
  private readonly baseUrl: string
  private readonly model: string
  private readonly fetchImpl: typeof fetch
  private readonly minEmitBytes: number

  constructor(options: FishAudioTtsServiceOptions = {}) {
    this.baseUrl = (options.baseUrl || DEFAULT_FISH_AUDIO_URL).replace(/\/+$/, '')
    this.model = options.model || DEFAULT_FISH_MODEL
    this.fetchImpl = options.fetchImpl ?? fetch
    this.minEmitBytes = options.minEmitBytes ?? DEFAULT_MIN_EMIT_BYTES
  }

  async synthesize(params: FishAudioSynthesizeParams): Promise<FishAudioSynthesizeResult> {
    const startSeq = params.startSeq ?? 0
    const emitFinal = params.emitFinal ?? true

    if (params.abortSignal?.aborted) {
      return { skipped: true, reason: 'aborted', emittedChunks: 0, nextSeq: startSeq }
    }
    if (params.config.enabled === false) {
      return { skipped: true, reason: 'disabled', emittedChunks: 0, nextSeq: startSeq }
    }
    const apiKey = params.config.apiKey?.trim()
    if (!apiKey) {
      return { skipped: true, reason: 'missing_api_key', emittedChunks: 0, nextSeq: startSeq }
    }
    const text = params.text.trim()
    if (!text) {
      return { skipped: true, reason: 'empty_text', emittedChunks: 0, nextSeq: startSeq }
    }

    const body: Record<string, unknown> = {
      text,
      format: 'pcm',
      sample_rate: DEFAULT_SAMPLE_RATE,
      latency: 'balanced',
      chunk_length: 200
    }
    if (params.config.voiceId?.trim()) {
      body.reference_id = params.config.voiceId.trim()
    }

    let seq = startSeq
    let emittedChunks = 0

    const requestController = new AbortController()
    const abortRequest = (): void => requestController.abort()
    params.abortSignal?.addEventListener('abort', abortRequest, { once: true })
    const timer = setTimeout(abortRequest, 15_000)
    try {
      let activeModel = this.model
      const sendRequest = (modelHeader: string) =>
        this.fetchImpl(this.baseUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            model: modelHeader
          },
          body: JSON.stringify(body),
          signal: requestController.signal
        })

      let response = await sendRequest(activeModel)
      if (response.status === 402 && activeModel !== FREE_FISH_MODEL && !params.abortSignal?.aborted) {
        await response.body?.cancel?.().catch(() => {})
        activeModel = FREE_FISH_MODEL
        response = await sendRequest(activeModel)
      }

      if (!response.ok) {
        const errBody = await response.text().catch(() => '')
        let detail = errBody
        try {
          const parsed = JSON.parse(errBody) as { message?: unknown }
          if (typeof parsed?.message === 'string' && parsed.message.trim()) {
            detail = parsed.message.trim()
          }
        } catch {
          // keep raw body
        }
        const message = `Fish Audio HTTP ${response.status}${detail ? `: ${detail.slice(0, 160)}` : ''}`
        if (emitFinal && !params.abortSignal?.aborted) {
          params.onChunk({ turnId: params.turnId, seq, mimeType: MIME_TYPE, final: true, error: message })
        }
        return { skipped: false, emittedChunks: 0, nextSeq: seq, error: message }
      }

      const emitBytes = (bytes: Uint8Array): void => {
        if (bytes.byteLength === 0 || params.abortSignal?.aborted) return
        params.onChunk({
          turnId: params.turnId,
          seq,
          mimeType: MIME_TYPE,
          audioBase64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
        })
        seq++
        emittedChunks++
      }

      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader()
        let pending: Buffer[] = []
        let pendingBytes = 0

        const flushPending = (forceAll = false): void => {
          if (pendingBytes === 0) return
          const merged = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingBytes)
          // Keep 16-bit PCM samples aligned to 2-byte boundaries across chunks.
          const usableBytes = merged.length - (merged.length % 2)
          if (usableBytes === 0) {
            if (forceAll) {
              pending = []
              pendingBytes = 0
            }
            return
          }
          const remainder = forceAll ? 0 : merged.length - usableBytes
          if (remainder > 0) {
            const tail = Buffer.from(merged.subarray(usableBytes))
            pending = [tail]
            pendingBytes = tail.length
          } else {
            pending = []
            pendingBytes = 0
          }
          emitBytes(merged.subarray(0, usableBytes))
        }

        try {
          while (true) {
            if (params.abortSignal?.aborted) {
              await reader.cancel().catch(() => {})
              return { skipped: true, reason: 'aborted', emittedChunks, nextSeq: seq }
            }
            const { done, value } = await reader.read()
            if (done) break
            if (value && value.byteLength > 0) {
              pending.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
              pendingBytes += value.byteLength
              if (pendingBytes >= (emittedChunks === 0 ? Math.min(this.minEmitBytes, FIRST_EMIT_BYTES) : this.minEmitBytes)) {
                flushPending(false)
              }
            }
          }
          flushPending(true)
        } finally {
          reader.releaseLock()
        }
      } else {
        const ab = await response.arrayBuffer()
        if (params.abortSignal?.aborted) {
          return { skipped: true, reason: 'aborted', emittedChunks, nextSeq: seq }
        }
        const raw = new Uint8Array(ab)
        const alignedLen = raw.byteLength - (raw.byteLength % 2)
        if (alignedLen > 0) {
          emitBytes(raw.subarray(0, alignedLen))
        }
      }

      if (emittedChunks === 0 && !params.abortSignal?.aborted) {
        const error = 'Fish Audio не вернул звук. Попробуйте ещё раз.'
        if (emitFinal) params.onChunk({ turnId: params.turnId, seq, mimeType: MIME_TYPE, final: true, error })
        return { skipped: false, emittedChunks, nextSeq: seq, error }
      }

      if (emitFinal && !params.abortSignal?.aborted) {
        params.onChunk({
          turnId: params.turnId,
          seq,
          mimeType: MIME_TYPE,
          final: true
        })
      }

      return { skipped: false, emittedChunks, nextSeq: seq }
    } catch (error) {
      if (params.abortSignal?.aborted) {
        return { skipped: true, reason: 'aborted', emittedChunks, nextSeq: seq }
      }
      const message = requestController.signal.aborted
        ? 'Превышено время ожидания Fish Audio.'
        : error instanceof Error ? error.message : String(error)
      if (emitFinal) {
        params.onChunk({ turnId: params.turnId, seq, mimeType: MIME_TYPE, final: true, error: message })
      }
      return { skipped: false, emittedChunks, nextSeq: seq, error: message }
    } finally {
      clearTimeout(timer)
      params.abortSignal?.removeEventListener('abort', abortRequest)
    }
  }
}
