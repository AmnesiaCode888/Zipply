import type { RouterKind, VoiceProviderKind } from '../../shared/provider'
import type { VoiceRecognitionLanguage, VoiceRecognitionProtocol, VoiceTranscribeResult } from '../../shared/wakeWord'
import type { LocalSttService } from './LocalSttService'

export interface SpeechRecognitionConfig {
  router: RouterKind
  baseUrl: string
  apiKey: string
  voiceProvider?: VoiceProviderKind
  voiceModel: string
  timeoutMs?: number
  requestTransport?: typeof fetch
}

const DEFAULT_TIMEOUT_MS = 30000
const TRANSCRIPTIONS_PATTERN = /(?:whisper|transcribe|stt|parakeet|canary|[/-]asr(?:$|[-/]))/i

export function detectSpeechRecognitionProtocol(
  modelId: string,
  router: RouterKind = 'custom',
  baseUrl = ''
): VoiceRecognitionProtocol {
  const normalized = modelId.trim().toLowerCase()
  if (!TRANSCRIPTIONS_PATTERN.test(normalized)) {
    return 'chat_input_audio'
  }
  if (router === 'openrouter' || /openrouter\.ai/i.test(baseUrl)) {
    return 'openrouter_transcriptions'
  }
  return 'transcriptions'
}

export function buildSpeechEndpoint(baseUrl: string, protocol: VoiceRecognitionProtocol): string {
  const clean = baseUrl
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/(?:chat\/completions|responses|audio\/transcriptions)$/i, '')
  const suffix =
    protocol === 'transcriptions' || protocol === 'openrouter_transcriptions'
      ? '/audio/transcriptions'
      : '/chat/completions'
  return `${clean}${suffix}`
}

function extractErrorMessage(bodyText: string, status: number): string {
  try {
    const parsed = JSON.parse(bodyText) as { error?: { message?: string } | string; message?: string }
    if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error.trim()
    if (parsed.error && typeof parsed.error === 'object' && typeof parsed.error.message === 'string') {
      return parsed.error.message.trim()
    }
    if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim()
  } catch {
    /* fallback to text */
  }
  return bodyText.trim().slice(0, 220) || `HTTP ${status}`
}

function extractChatTranscript(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return ''
  const choices = (payload as { choices?: Array<{ message?: { content?: unknown } }> }).choices
  const content = choices?.[0]?.message?.content
  if (typeof content === 'string') return content.trim()
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
        ? (part as { text: string }).text
        : ''))
      .join(' ')
      .trim()
  }
  return ''
}

/** OpenRouter's Grok STT supports bounded keyterms in addition to contextual prompts. */
function grokKeyterms(model: string, prompt?: string): string[] {
  if (model.trim().toLowerCase() !== 'x-ai/grok-stt-2.0' || !prompt?.trim()) return []
  const seen = new Set<string>()
  const terms: string[] = []
  for (const part of prompt.trim().replace(/\.$/u, '').split(',')) {
    const term = part.trim()
    const key = term.toLocaleLowerCase()
    if (!term || term.length > 50 || seen.has(key)) continue
    seen.add(key)
    terms.push(term)
    if (terms.length === 100) break
  }
  return terms
}

export class SpeechRecognitionService {
  constructor(
    private readonly getConfig: () => SpeechRecognitionConfig,
    private readonly localStt?: LocalSttService
  ) {}

  private resolveInstalledLocalModel(requestedModel: string): string | null {
    if (!this.localStt) return null
    if (this.localStt.isModelInstalled(requestedModel)) return requestedModel
    const installed = this.localStt.listModels().find((m) => m.installed)
    return installed?.id ?? null
  }

  async warmup(): Promise<{ ready: boolean; mode: VoiceProviderKind; installed: boolean }> {
    const config = this.getConfig()
    const provider: VoiceProviderKind = config.voiceProvider ?? 'router'
    if (provider === 'local' && this.localStt) {
      const localModel = this.resolveInstalledLocalModel(config.voiceModel)
      if (!localModel) {
        return { ready: false, mode: 'local', installed: false }
      }
      await this.localStt.ensureRunning(localModel)
      return { ready: true, mode: 'local', installed: true }
    }
    return { ready: true, mode: 'router', installed: true }
  }

  async transcribeWav(
    wavBuffer: Buffer,
    prompt?: string,
    opts?: { preferLocal?: boolean; language?: VoiceRecognitionLanguage }
  ): Promise<VoiceTranscribeResult> {
    if (!wavBuffer || wavBuffer.length <= 44) {
      throw new Error('Запись слишком короткая для распознавания.')
    }

    const config = this.getConfig()
    const voiceProvider: VoiceProviderKind = config.voiceProvider ?? 'router'
    if (voiceProvider === 'local' || opts?.preferLocal) {
      if (!this.localStt) {
        throw new Error('Локальный сервис распознавания речи не подключён.')
      }
      const localModel = this.resolveInstalledLocalModel(config.voiceModel)
      if (!localModel) {
        throw new Error('Нет установленной локальной модели распознавания речи.')
      }
      return this.localStt.transcribeWav(wavBuffer, localModel, prompt, opts?.language)
    }

    const voiceModel = config.voiceModel.trim()
    if (!voiceModel) {
      throw new Error('Укажите модель распознавания речи в настройках роутера.')
    }

    const protocol = detectSpeechRecognitionProtocol(voiceModel, config.router, config.baseUrl)
    const endpoint = buildSpeechEndpoint(config.baseUrl, protocol)
    const transport = config.requestTransport ?? fetch
    const headers: Record<string, string> = {
      'HTTP-Referer': 'https://zipply.my',
      'X-Title': 'Zipply',
      'X-OpenRouter-Title': 'Zipply'
    }
    if (config.apiKey.trim()) {
      headers['Authorization'] = `Bearer ${config.apiKey.trim()}`
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), config.timeoutMs ?? DEFAULT_TIMEOUT_MS)

    try {
      let response: Response
      if (protocol === 'transcriptions') {
        const form = new FormData()
        form.append('file', new Blob([new Uint8Array(wavBuffer)], { type: 'audio/wav' }), 'query.wav')
        form.append('model', voiceModel)
        form.append('response_format', 'json')
        if (prompt?.trim()) form.append('prompt', prompt.trim())
        if (opts?.language) form.append('language', opts.language)
        response = await transport(endpoint, {
          method: 'POST',
          headers,
          body: form,
          signal: controller.signal
        })
      } else if (protocol === 'openrouter_transcriptions') {
        const keyterms = grokKeyterms(voiceModel, prompt)
        response = await transport(endpoint, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: voiceModel,
            ...(prompt?.trim() ? { prompt: prompt.trim() } : {}),
            ...(keyterms.length ? { keyterms } : {}),
            ...(opts?.language ? { language: opts.language } : {}),
            input_audio: {
              data: wavBuffer.toString('base64'),
              format: 'wav'
            }
          }),
          signal: controller.signal
        })
      } else {
        response = await transport(endpoint, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: voiceModel,
            temperature: 0,
            max_tokens: 512,
            messages: [
              {
                role: 'system',
                content:
                  'You are a strict speech-to-text transcriber. Output only the exact spoken words from the audio with no commentary or quotes. If there is no intelligible speech, output an empty string.'
              },
              {
                role: 'user',
                content: [
                  {
                    type: 'text',
                    text: [
                      'Transcribe the spoken request verbatim.',
                      opts?.language ? `The primary spoken language is ${opts.language === 'ru' ? 'Russian' : 'English'}; preserve words in other languages as spoken.` : '',
                      prompt?.trim() ? `Possible spellings: ${prompt.trim()} Use these only when actually spoken; do not insert words that are not in the audio.` : ''
                    ].filter(Boolean).join(' ')
                  },
                  {
                    type: 'input_audio',
                    input_audio: {
                      data: wavBuffer.toString('base64'),
                      format: 'wav'
                    }
                  }
                ]
              }
            ]
          }),
          signal: controller.signal
        })
      }

      const rawText = await response.text()
      if (!response.ok) {
        const detail = extractErrorMessage(rawText, response.status)
        if (
          protocol === 'transcriptions' &&
          config.router === 'openrouter' &&
          (response.status === 404 || response.status === 405)
        ) {
          throw new Error(
            `OpenRouter не поддерживает /audio/transcriptions для "${voiceModel}". Выберите аудио-модель (например, google/gemini-2.5-flash) или укажите custom Base URL OpenAI/Whisper.`
          )
        }
        throw new Error(`Ошибка распознавания (${response.status}): ${detail}`)
      }

      const json = JSON.parse(rawText) as { text?: unknown }
      const text =
        protocol === 'transcriptions' || protocol === 'openrouter_transcriptions'
          ? (typeof json.text === 'string' ? json.text.trim() : '')
          : extractChatTranscript(json)

      return {
        text,
        model: voiceModel,
        protocol
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error('Превышено время ожидания ответа от модели распознавания речи.')
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }
}
