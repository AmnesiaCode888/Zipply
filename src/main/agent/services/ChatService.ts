import { createHash } from 'crypto'
import { formatHttpApiError } from '../../../shared/apiError'
import { ZIPPLY_CODE_API_BASE_URL } from '../../../shared/auth'
import type { OpenAiMessage } from '../core/ContextCompactor'
import { debugLogger } from '../../services/DebugLogger'
import { resolveMessageAttachments, sanitizeMessages as sanitizeChatMessages } from './chat/messageSanitizer'
import { buildResponsesBody, parseResponsesJson, parseResponsesStream } from './chat/responsesProtocol'
import { buildCompletionsBody, parseCompletionsResponse } from './chat/completionsProtocol'
import { buildAnthropicBody, parseAnthropicJson, parseAnthropicStream } from './chat/anthropicProtocol'
import {
  usesAnthropicApi,
  usesResponsesApi,
  type ChatConfig,
  type ChatResponse,
  type ChatResponseStatus,
  type ChatResponseUsage,
  type OpenAiToolDefinition,
  type ToolCallChunk
} from './chat/types'

export type {
  ChatConfig,
  ChatResponse,
  ChatResponseStatus,
  ChatResponseUsage,
  OpenAiToolDefinition,
  ToolCallChunk
}

declare const __APP_VERSION__: string | undefined
const APP_VERSION = typeof __APP_VERSION__ === 'string' && __APP_VERSION__.trim() ? __APP_VERSION__.trim() : '0.2.0-beta.1'

export const MAX_REQUEST_PAYLOAD_BYTES = 28 * 1024 * 1024
const STREAM_REQUEST_TIMEOUT_MS = 600_000
const UNARY_REQUEST_TIMEOUT_MS = 120_000
const EMBED_REQUEST_TIMEOUT_MS = 60_000

function combineAbortSignals(abortSignal: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; cleanup: () => void } {
  const timeoutController = new AbortController()
  const timer = setTimeout(() => {
    timeoutController.abort(new Error('Превышено время ожидания ответа от сервера.'))
  }, timeoutMs)
  timer.unref?.()

  if (!abortSignal) {
    return {
      signal: timeoutController.signal,
      cleanup: () => clearTimeout(timer)
    }
  }
  if (typeof AbortSignal !== 'undefined' && typeof (AbortSignal as { any?: (signals: AbortSignal[]) => AbortSignal }).any === 'function') {
    return {
      signal: (AbortSignal as { any: (signals: AbortSignal[]) => AbortSignal }).any([abortSignal, timeoutController.signal]),
      cleanup: () => clearTimeout(timer)
    }
  }
  const onAbort = (): void => timeoutController.abort(abortSignal.reason)
  if (abortSignal.aborted) onAbort()
  else abortSignal.addEventListener('abort', onAbort, { once: true })
  return {
    signal: timeoutController.signal,
    cleanup: () => {
      clearTimeout(timer)
      abortSignal.removeEventListener('abort', onAbort)
    }
  }
}

interface ApiHttpError extends Error {
  status?: number
  retryAfterMs?: number
}

function parseRetryAfterMs(response: Response): number | undefined {
  const raw = response.headers?.get('retry-after')?.trim()
  if (!raw) return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(15_000, Math.round(seconds * 1000))
  }
  const timestamp = Date.parse(raw)
  if (Number.isFinite(timestamp)) {
    return Math.min(15_000, Math.max(0, timestamp - Date.now()))
  }
  return undefined
}

function createHttpApiError(response: Response, bodyText: string, prefix = 'API error HTTP'): ApiHttpError {
  const err = new Error(formatHttpApiError(response.status, bodyText, prefix)) as ApiHttpError
  err.status = response.status
  err.retryAfterMs = parseRetryAfterMs(response)
  return err
}

function isNonTransientApiError(error: Error): boolean {
  if (error instanceof TypeError && /Invalid URL/i.test(error.message)) return true
  if (error.message.startsWith('Некорректный URL')) return true
  if (error.message.startsWith('Не удалось открыть прикреплённ')) return true
  if (error.message.startsWith('Размер запроса')) return true
  if (/^(?:API error HTTP|Embeddings API error HTTP) (?:400|401|402|403|404|413|422):/.test(error.message)) return true
  if (/(context.{0,30}(length|window|limit|exceed|large)|too many tokens|maximum context)/i.test(error.message)) return true
  return false
}

function isGatewayOrRateLimitError(error: ApiHttpError): boolean {
  if (error.status !== undefined && [408, 429, 502, 503, 504, 520, 521, 522, 523, 524].includes(error.status)) {
    return true
  }
  return (
    /\b(?:408|429|502|503|504|520|521|522|523|524)\b/.test(error.message) ||
    error.message.includes('concurrency') ||
    error.message.includes('Дождитесь')
  )
}

async function sleepWithAbort(delayMs: number, abortSignal?: AbortSignal): Promise<void> {
  if (delayMs <= 0) {
    if (abortSignal?.aborted) throw new Error('Cancelled by user.')
    return
  }
  await new Promise<void>((resolve, reject) => {
    let t: NodeJS.Timeout
    const onAbort = (): void => {
      clearTimeout(t)
      reject(new Error('Cancelled by user.'))
    }
    t = setTimeout(() => {
      if (abortSignal) abortSignal.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    if (abortSignal) {
      if (abortSignal.aborted) {
        clearTimeout(t)
        reject(new Error('Cancelled by user.'))
        return
      }
      abortSignal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

async function retryWithBackoff<T>(
  fn: () => Promise<T>,
  options: {
    maxAttempts?: number
    baseDelayMs?: number
    abortSignal?: AbortSignal
    shouldAbortRetry?: (error: Error) => boolean
    label: string
  }
): Promise<T> {
  const maxAttempts = typeof options.maxAttempts === 'number' && Number.isFinite(options.maxAttempts) && options.maxAttempts >= 1
    ? Math.floor(options.maxAttempts)
    : 5
  const baseDelayMs = typeof options.baseDelayMs === 'number' && Number.isFinite(options.baseDelayMs) && options.baseDelayMs >= 0
    ? options.baseDelayMs
    : 1500
  let lastError: Error | null = null

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (options.abortSignal?.aborted) throw new Error('Cancelled by user.')

    try {
      return await fn()
    } catch (err: unknown) {
      const error = (err instanceof Error ? err : new Error(String(err))) as ApiHttpError
      if (options.abortSignal?.aborted || error.message === 'Cancelled by user.') {
        throw new Error('Cancelled by user.')
      }
      lastError = error
      if (options.shouldAbortRetry?.(error) || isNonTransientApiError(error)) {
        throw error
      }
      console.warn(`[ChatService] ${options.label} attempt ${attempt}/${maxAttempts} failed:`, error.message)

      if (attempt < maxAttempts) {
        let delayMs = 0
        if (typeof error.retryAfterMs === 'number' && error.retryAfterMs >= 0) {
          delayMs = error.retryAfterMs + (baseDelayMs > 0 ? Math.random() * 250 : 0)
        } else if (baseDelayMs > 0) {
          delayMs = isGatewayOrRateLimitError(error)
            ? Math.min(12_000, baseDelayMs * 2 ** (attempt - 1)) + Math.random() * 400
            : Math.min(8_000, Math.round(baseDelayMs * 0.7) * attempt) + Math.random() * 300
        }
        await sleepWithAbort(delayMs, options.abortSignal)
      }
    }
  }

  throw lastError || new Error('Request failed after max retries.')
}

/**
 * ChatService — Streaming OpenAI & OpenRouter API client with reasoning & tool support.
 */
export class ChatService {
  static async chat(
    config: ChatConfig,
    messages: OpenAiMessage[],
    tools?: OpenAiToolDefinition[],
    onContentChunk?: (chunk: string) => void,
    onReasoningChunk?: (reasoningChunk: string) => void,
    onToolCallChunk?: (callId: string, name: string, argsDelta: string, fullArgs: string) => void,
    abortSignal?: AbortSignal
  ): Promise<ChatResponse> {
    let emitted = false

    return retryWithBackoff(
      () => this._sendRequest(
        config,
        messages,
        tools,
        (chunk) => { emitted = true; onContentChunk?.(chunk) },
        (chunk) => { emitted = true; onReasoningChunk?.(chunk) },
        (id, name, delta, full) => { emitted = true; onToolCallChunk?.(id, name, delta, full) },
        abortSignal
      ),
      {
        maxAttempts: config.maxAttempts,
        baseDelayMs: config.retryBaseDelayMs,
        abortSignal,
        shouldAbortRetry: () => emitted,
        label: 'Chat'
      }
    )
  }

  static async classify(
    config: ChatConfig,
    messages: OpenAiMessage[],
    options: { maxTokens?: number; abortSignal?: AbortSignal } = {}
  ): Promise<ChatResponse> {
    const model = config.classifierModel?.trim()
    if (!model) {
      throw new Error('Настройте модель-классификатор в разделе «Модель и API».')
    }

    const requestedMaxTokens = options.maxTokens
    const maxTokens = typeof requestedMaxTokens === 'number' && Number.isFinite(requestedMaxTokens) && requestedMaxTokens > 0
      ? Math.max(1, Math.floor(requestedMaxTokens))
      : 256

    return this.chat(
      { ...config, model, stream: false, maxTokens, reasoningEffort: 'default' },
      messages,
      undefined,
      undefined,
      undefined,
      undefined,
      options.abortSignal
    )
  }

  /**
   * Generate embedding vectors using the configured embeddingModel via OpenAI-compatible /embeddings.
   */
  static async embed(
    config: ChatConfig,
    input: string | string[],
    abortSignal?: AbortSignal
  ): Promise<number[][]> {
    const model = config.embeddingModel?.trim()
    if (!model) {
      throw new Error('Укажите модель векторизации в настройках роутера.')
    }
    const defaultBaseUrl = config.authMode === 'zipply' ? ZIPPLY_CODE_API_BASE_URL : 'https://openrouter.ai/api/v1'
    const baseUrl = (config.baseUrl || defaultBaseUrl).replace(/\/+$/, '')
    const url = baseUrl.endsWith('/embeddings') ? baseUrl : `${baseUrl}/embeddings`
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'Accept-Encoding': 'gzip, br',
      'HTTP-Referer': 'https://zipply.my',
      'X-Title': 'Zipply',
      'User-Agent': `Zipply/${APP_VERSION} (https://zipply.my)`
    }
    if (config.apiKey && config.apiKey.trim()) {
      headers['Authorization'] = `Bearer ${config.apiKey.trim()}`
    }
    return retryWithBackoff(
      async () => {
        const { signal, cleanup } = combineAbortSignals(abortSignal, EMBED_REQUEST_TIMEOUT_MS)
        try {
          const response = await (config.requestTransport ?? fetch)(url, {
            method: 'POST',
            headers,
            body: JSON.stringify({ model: model.replace(/^models\//, '').trim(), input }),
            signal
          })
          if (!response.ok) {
            const text = await response.text()
            throw createHttpApiError(response, text, 'Embeddings API error HTTP')
          }
          const data = await response.json() as { data?: Array<{ embedding?: number[] }> }
          if (!Array.isArray(data?.data)) throw new Error('Некорректный ответ сервиса векторизации.')
          return data.data.map(item => Array.isArray(item?.embedding) ? item.embedding : [])
        } finally {
          cleanup()
        }
      },
      {
        maxAttempts: config.maxAttempts,
        baseDelayMs: config.retryBaseDelayMs,
        abortSignal,
        label: 'Embeddings'
      }
    )
  }

  static sanitizeMessages(messages: OpenAiMessage[], config?: ChatConfig): OpenAiMessage[] {
    return sanitizeChatMessages(messages, config)
  }

  private static async _sendRequest(
    config: ChatConfig,
    messages: OpenAiMessage[],
    tools?: OpenAiToolDefinition[],
    onContentChunk?: (chunk: string) => void,
    onReasoningChunk?: (reasoningChunk: string) => void,
    onToolCallChunk?: (callId: string, name: string, argsDelta: string, fullArgs: string) => void,
    abortSignal?: AbortSignal
  ): Promise<ChatResponse> {
    const defaultBaseUrl = config.authMode === 'zipply' ? ZIPPLY_CODE_API_BASE_URL : 'https://openrouter.ai/api/v1'
    const baseUrl = (config.baseUrl || defaultBaseUrl).replace(/\/+$/, '')
    const useResponsesApi = usesResponsesApi(config)
    const useAnthropicApi = !useResponsesApi && usesAnthropicApi(config)
    const url = useAnthropicApi
      ? (baseUrl.endsWith('/messages') ? baseUrl : `${baseUrl}/messages`)
      : useResponsesApi
        ? (baseUrl.endsWith('/responses') ? baseUrl : `${baseUrl}/responses`)
        : (baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`)

    const isStreaming = config.stream !== false
    const hostname = new URL(url).hostname
    const isOpenAI = hostname === 'api.openai.com'
    const isOpenRouter = hostname === 'openrouter.ai'

    const sanitizedMessages = await resolveMessageAttachments(messages, config)
    const cleanModel = (config.model || 'deepseek/deepseek-chat').replace(/^models\//, '').trim()
    const cacheSeed = config.promptCacheKey
      || createHash('sha256').update(`${cleanModel}:${(config.workspacePath || '').trim()}:${typeof config.sessionId === 'string' ? config.sessionId : ''}`).digest('hex').slice(0, 32)

    const body = useAnthropicApi
      ? buildAnthropicBody(cleanModel, sanitizedMessages, tools, config, isStreaming)
      : useResponsesApi
        ? buildResponsesBody(cleanModel, sanitizedMessages, tools, config, isStreaming, cacheSeed)
        : buildCompletionsBody({
            cleanModel,
            messages: sanitizedMessages,
            tools,
            config,
            isStreaming,
            isOpenAI,
            isOpenRouter,
            cacheSeed
          })

    const payloadJson = JSON.stringify(body)
    const payloadBytes = Buffer.byteLength(payloadJson, 'utf8')
    if (payloadBytes > MAX_REQUEST_PAYLOAD_BYTES) {
      const sizeMb = (payloadBytes / (1024 * 1024)).toFixed(1)
      throw new Error(`Размер запроса (${sizeMb} МБ) превышает допустимый лимит (28 МБ). Уменьшите размер или количество вложений.`)
    }

    const headers: Record<string, string> = useAnthropicApi
      ? {
          'Content-Type': 'application/json',
          'Accept-Encoding': 'gzip, br',
          'anthropic-version': '2023-06-01',
          'User-Agent': `Zipply/${APP_VERSION} (https://zipply.my)`
        }
      : {
          'Content-Type': 'application/json',
          'Accept-Encoding': 'gzip, br',
          'HTTP-Referer': 'https://zipply.my',
          'X-Title': 'Zipply',
          'User-Agent': `Zipply/${APP_VERSION} (https://zipply.my)`
        }

    if (config.apiKey && config.apiKey.trim()) {
      if (useAnthropicApi) {
        headers['x-api-key'] = config.apiKey.trim()
      } else {
        headers['Authorization'] = `Bearer ${config.apiKey.trim()}`
      }
    }

    const sessionId = typeof config.sessionId === 'string' ? config.sessionId : undefined
    debugLogger.log('llm', 'request', {
      url,
      useResponsesApi,
      useAnthropicApi,
      model: cleanModel,
      authMode: config.authMode,
      isStreaming,
      messageCount: sanitizedMessages.length,
      payloadBytes,
      toolCount: tools?.length ?? 0,
      reasoningEffort: config.reasoningEffort
    }, { sessionId, level: 'debug' })

    const timeoutMs = isStreaming ? STREAM_REQUEST_TIMEOUT_MS : UNARY_REQUEST_TIMEOUT_MS
    const { signal, cleanup } = combineAbortSignals(abortSignal, timeoutMs)
    try {
      const response = await (config.requestTransport ?? fetch)(url, {
        method: 'POST',
        headers,
        body: payloadJson,
        signal
      })

      if (!response.ok) {
        const text = await response.text()
        if ((response.status === 400 || response.status === 403 || response.status === 404 || response.status === 422) &&
            /model/i.test(text)) {
          config.onModelError?.()
        }
        debugLogger.log('llm', 'response_error', {
          url,
          model: cleanModel,
          status: response.status,
          body: text.slice(0, 2000)
        }, { sessionId, level: 'error' })
        throw createHttpApiError(response, text, 'API error HTTP')
      }

      const result = useAnthropicApi
        ? (isStreaming
            ? await parseAnthropicStream(response, onContentChunk, onReasoningChunk, onToolCallChunk)
            : parseAnthropicJson(await response.json(), onContentChunk, onReasoningChunk))
        : useResponsesApi
          ? (isStreaming
              ? await parseResponsesStream(response, onContentChunk, onReasoningChunk, onToolCallChunk)
              : await parseResponsesJson(response, onContentChunk, onReasoningChunk))
          : await parseCompletionsResponse(
              response,
              isStreaming,
              onContentChunk,
              onReasoningChunk,
              onToolCallChunk
            )

      debugLogger.log('llm', 'response_done', {
        model: cleanModel,
        status: result.status,
        incompleteReason: result.incompleteReason,
        usage: result.usage,
        contentLength: result.content?.length ?? 0,
        reasoningLength: result.reasoningContent?.length ?? 0,
        toolCalls: result.toolCalls?.map(c => ({ id: c.id, name: c.name, argumentsJson: c.argumentsJson }))
      }, { sessionId, level: 'debug' })

      return result
    } finally {
      cleanup()
    }
  }
}
