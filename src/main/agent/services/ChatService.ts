import { createHash } from 'crypto'
import { ZIPPLY_CODE_API_BASE_URL } from '../../../shared/auth'
import type { OpenAiMessage } from '../core/ContextCompactor'
import { debugLogger } from '../../services/DebugLogger'
import { resolveMessageAttachments, sanitizeMessages as sanitizeChatMessages } from './chat/messageSanitizer'
import { buildResponsesBody, parseResponsesJson, parseResponsesStream } from './chat/responsesProtocol'
import { buildCompletionsBody, parseCompletionsResponse } from './chat/completionsProtocol'
import {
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
    const MAX_ATTEMPTS = 4
    let lastError: Error | null = null
    let emitted = false

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (abortSignal?.aborted) throw new Error('Cancelled by user.')

      try {
        return await this._sendRequest(
          config,
          messages,
          tools,
          (chunk) => { emitted = true; onContentChunk?.(chunk) },
          (chunk) => { emitted = true; onReasoningChunk?.(chunk) },
          (id, name, delta, full) => { emitted = true; onToolCallChunk?.(id, name, delta, full) },
          abortSignal
        )
      } catch (err: unknown) {
        const error = err instanceof Error ? err : new Error(String(err))
        if (abortSignal?.aborted || error.message === 'Cancelled by user.') {
          throw new Error('Cancelled by user.')
        }
        lastError = error
        if (emitted || error.message.startsWith('Не удалось открыть прикреплённ')) throw error
        // Non-transient client/config errors and context overflows must not waste retries.
        if (/^API error HTTP (?:400|401|402|403|404|422):/.test(error.message)) throw error
        if (/(context.{0,30}(length|window|limit|exceed|large)|too many tokens|maximum context)/i.test(error.message)) throw error
        console.warn(`[ChatService] Attempt ${attempt} failed:`, error.message)

        if (attempt < MAX_ATTEMPTS) {
          const isConcurrency =
            error.message.includes('429') ||
            error.message.includes('concurrency') ||
            error.message.includes('Дождитесь')
          const delayMs = isConcurrency
            ? attempt * 2000 + Math.random() * 500
            : attempt * 1000 + Math.random() * 300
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
      }
    }

    throw lastError || new Error('Request failed after max retries.')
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
      'HTTP-Referer': 'https://zipply.my',
      'X-Title': 'Zipply',
      'User-Agent': 'Zipply/0.1.0 (https://zipply.my)'
    }
    if (config.apiKey && config.apiKey.trim()) {
      headers['Authorization'] = `Bearer ${config.apiKey.trim()}`
    }
    const response = await (config.requestTransport ?? fetch)(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: model.replace(/^models\//, '').trim(), input }),
      signal: abortSignal
    })
    if (!response.ok) {
      const text = await response.text()
      let message = text.slice(0, 300)
      try {
        const parsed = JSON.parse(text)
        if (typeof parsed?.error?.message === 'string') message = parsed.error.message
      } catch {}
      throw new Error(`Embeddings API error HTTP ${response.status}: ${message}`)
    }
    const data = await response.json() as { data?: Array<{ embedding?: number[] }> }
    if (!Array.isArray(data?.data)) throw new Error('Некорректный ответ сервиса векторизации.')
    return data.data.map(item => Array.isArray(item?.embedding) ? item.embedding : [])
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
    const url = useResponsesApi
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

    const body = useResponsesApi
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

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://zipply.my',
      'X-Title': 'Zipply',
      'User-Agent': 'Zipply/0.1.0 (https://zipply.my)'
    }

    if (config.apiKey && config.apiKey.trim()) {
      headers['Authorization'] = `Bearer ${config.apiKey.trim()}`
    }

    const sessionId = typeof config.sessionId === 'string' ? config.sessionId : undefined
    debugLogger.log('llm', 'request', {
      url,
      useResponsesApi,
      model: cleanModel,
      authMode: config.authMode,
      isStreaming,
      messageCount: sanitizedMessages.length,
      toolCount: tools?.length ?? 0,
      reasoningEffort: config.reasoningEffort
    }, { sessionId, level: 'debug' })

    const response = await (config.requestTransport ?? fetch)(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: abortSignal
    })

    if (!response.ok) {
      const text = await response.text()
      debugLogger.log('llm', 'response_error', {
        url,
        model: cleanModel,
        status: response.status,
        body: text.slice(0, 2000)
      }, { sessionId, level: 'error' })
      let message = text.slice(0, 300)
      try {
        const parsed = JSON.parse(text)
        if (typeof parsed?.error?.message === 'string') message = parsed.error.message
        else if (typeof parsed?.message === 'string') message = parsed.message
      } catch { /* keep raw text */ }
      if (response.status === 429) throw new Error(message || 'Лимит запросов исчерпан.')
      throw new Error(`API error HTTP ${response.status}: ${message}`)
    }

    const result = useResponsesApi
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
  }
}
