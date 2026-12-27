import { prepareManagedCache } from './chat/prepareManagedCache'
import { retryWithBackoff } from './chat/retry'
import { recoverManagedOperation, requestWalletApproval } from './chat/managedOperation'
import { createHash, randomUUID } from 'crypto'
import { formatHttpApiError } from '../../../shared/apiError'
import { ZIPPLY_CODE_API_BASE_URL } from '../../../shared/auth'
import type { OpenAiMessage } from '../core/ContextCompactor'
import { debugLogger } from '../../services/DebugLogger'
import { resolveMessageAttachments, sanitizeMessages as sanitizeChatMessages } from './chat/messageSanitizer'
import { buildResponsesBody, parseResponsesJson, parseResponsesStream } from './chat/responsesProtocol'
import { buildCompletionsBody, parseCompletionsResponse } from './chat/completionsProtocol'
import { buildAnthropicBody, parseAnthropicJson, parseAnthropicStream } from './chat/anthropicProtocol'
import {
  invalidateZipplySessionCache,
  invalidateMediaRef,
  recordZipplyCacheResponse
} from './chat/zipplyContextCache'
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
const APP_VERSION = typeof __APP_VERSION__ === 'string' && __APP_VERSION__.trim() ? __APP_VERSION__.trim() : '0.2.6.7'

export const MAX_REQUEST_PAYLOAD_BYTES = 28 * 1024 * 1024
const STREAM_REQUEST_TIMEOUT_MS = 600_000
const UNARY_REQUEST_TIMEOUT_MS = 120_000
const OPTIONAL_COMPLETION_FIELDS = ['stream_options', 'reasoning_effort', 'reasoning', 'thinking', 'chat_template_kwargs', 'prompt_cache_key'] as const
const unsupportedFieldsByEndpoint = new Map<string, Set<string>>()

function detectRejectedOptionalField(body: Record<string, unknown>, errorText: string): string | null {
  const isValueOnlyError = /\b(?:invalid|unsupported|bad|unexpected)\s+(?:value|enum|option|type)\b|\bmust be\b|\bone of\b/i.test(errorText)
  if (isValueOnlyError) return null
  for (const field of OPTIONAL_COMPLETION_FIELDS) {
    if (!(field in body)) continue
    const explicitPrefix = new RegExp(`(?:unknown|unsupported|unrecognized|unexpected|disallowed|extra|forbidden|invalid)\\s+(?:parameter|field|property|argument|keyword|key)[^.\\n]{0,40}\\b${field}\\b`, 'i')
    const explicitSuffix = new RegExp(`\\b${field}\\b[^.\\n]{0,40}(?:is not supported|not supported|unsupported|unknown|unrecognized|not allowed|not permitted|unexpected|does not exist|cannot be used|is not a valid parameter)`, 'i')
    const extraInputs = new RegExp(`extra inputs are not permitted[^.\\n]{0,60}\\b${field}\\b`, 'i')
    if (explicitPrefix.test(errorText) || explicitSuffix.test(errorText) || extraInputs.test(errorText)) {
      return field
    }
  }
  return null
}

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
  permanent?: boolean
}

export interface ChatRetry {
  rateLimited?: boolean
  attempt: number
  maxAttempts: number
  delayMs: number
}

function parseRetryAfterMs(response: Response): number | undefined {
  const raw = response.headers?.get('retry-after')?.trim()
  if (!raw) return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds * 1000)
  }
  const timestamp = Date.parse(raw)
  if (Number.isFinite(timestamp)) {
    return Math.max(0, timestamp - Date.now())
  }
  return undefined
}

function createHttpApiError(response: Response, bodyText: string, prefix = 'API error HTTP'): ApiHttpError {
  const err = new Error(formatHttpApiError(response.status, bodyText, prefix)) as ApiHttpError
  err.status = response.status
  err.retryAfterMs = parseRetryAfterMs(response)
  // A declined gateway operation has been closed. A replay would mask the
  // original reason with a duplicate-operation error.
  if (response.status === 429 || response.status === 503) {
    try {
      const code = JSON.parse(bodyText)?.error?.code
      if (['provider_rate_limit', 'route_busy', 'route_circuit_open', 'provider_budget', 'provider_unavailable'].includes(code)) {
        err.permanent = true
      }
    } catch { /* non-JSON upstream */ }
  }
  if (response.status === 429) {
    try {
      const code = JSON.parse(bodyText)?.error?.code
      // Gateway RPM and TPM use a rolling minute. Wait for it to clear once.
      if (code === 'rate_limit' || code === 'rate_limit_exceeded' || code === 'rate_limited') {
        err.retryAfterMs ??= 60_000
      }
      if (code === 'quota_exhausted' || code === 'billing_limit_exceeded') err.permanent = true
    } catch { /* plain-text rate limit */ }
  }
  // Never retry earlier than requested, or keep a chat waiting indefinitely.
  if ((err.retryAfterMs ?? 0) > 120_000) err.permanent = true
  return err
}

/**
 * ChatService — Streaming OpenAI & OpenRouter API client with reasoning & tool support.
 */
// Serialize automatic work. Never make an interactive round wait behind it.
const background = new Map<string,Promise<void>>()

export class ChatService {
  static async chat(
    config: ChatConfig,
    messages: OpenAiMessage[],
    tools?: OpenAiToolDefinition[],
    onContentChunk?: (chunk: string) => void,
    onReasoningChunk?: (reasoningChunk: string) => void,
    onToolCallChunk?: (callId: string, name: string, argsDelta: string, fullArgs: string) => void,
    abortSignal?: AbortSignal,
    onRetry?: (retry: ChatRetry) => void
  ): Promise<ChatResponse> {
    const managed = config.authMode === 'zipply'
    if (managed) config = { ...config, operationId: randomUUID() }
    let needsRecovery = false
    const dispatch = { sent: false }
    const recover = (prefix = "") => recoverManagedOperation(config, abortSignal, onContentChunk, prefix)
    const execute = () => retryWithBackoff(
      async lastAttempt => {
        if (needsRecovery) {
          const saved = await recover()
          if (saved) return saved
        }
        dispatch.sent = false
        let result: ChatResponse
        try {
          result = await this._sendRequest(
            config, messages, tools, onContentChunk, onReasoningChunk, onToolCallChunk, abortSignal, false, dispatch
          )
        } catch (e) {
          // Media upload and preparation occur before the generation POST.
          // An explicit HTTP 429 from the gateway rejects admission.
          needsRecovery = dispatch.sent && (e as ApiHttpError)?.status !== 429
          if (managed && config.taskBudget && (e as ApiHttpError)?.status === 409 &&
              /request[ _](confirmed|pending|reserved)/i.test((e as Error).message)) {
            const saved = await recover()
            if (saved) return saved
          }
          throw e
        }
        if (managed && config.taskBudget && result.status === 'truncated_stream') {
          // A partial stream is never an instruction to submit a second generation.
          const saved = await recover(result.content).catch(() => undefined)
          if (saved) return saved
        }
        // Only a missing terminal marker is a transport failure. Keep the final
        // partial result for history, but never execute its tool calls.
        if (result.status === 'truncated_stream' && !managed && !lastAttempt) {
          throw new Error('Поток ответа модели оборвался до завершения.')
        }
        if (result.status === 'completed' && !result.content.trim() && !result.toolCalls.length &&
            (config.requireVisibleOutput || !result.reasoningContent?.trim())) {
          throw Object.assign(new Error('Провайдер вернул пустой ответ.'), { permanent: managed })
        }
        return result
      },
      {
        maxAttempts: config.maxAttempts,
        baseDelayMs: config.retryBaseDelayMs,
        abortSignal,
        onRetry,
        label: 'Chat'
      }
    )
    if (!managed) return execute()
    if (!config.backgroundRequest) {
      await config.trackOperation?.(config.operationId!)
      // AgentRunner clears the key in the same journal write as the response.
      return execute()
    }
    const owner = config.cacheAccount || 'default'
    const result = (background.get(owner) ?? Promise.resolve()).then(execute)
    const tail = result.then(() => {}, () => {})
    background.set(owner, tail)
    try { return await result } finally {
      if (background.get(owner) === tail) background.delete(owner)
    }
  }

  static async classify(
    config: ChatConfig,
    messages: OpenAiMessage[],
    options: { maxTokens?: number; abortSignal?: AbortSignal } = {}
  ): Promise<ChatResponse> {
    const model = config.fastModel?.trim() || config.model?.trim()
    if (!model) {
      throw new Error('Настройте модель в разделе «Модель и API».')
    }

    const requestedMaxTokens = options.maxTokens
    const maxTokens = typeof requestedMaxTokens === 'number' && Number.isFinite(requestedMaxTokens) && requestedMaxTokens > 0
      ? Math.max(1, Math.floor(requestedMaxTokens))
      : 256

    return this.chat(
      { ...config, model, stream: false, backgroundRequest: true, sessionId: undefined, maxTokens, reasoningEffort: 'default' },
      messages,
      undefined,
      undefined,
      undefined,
      undefined,
      options.abortSignal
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
    abortSignal?: AbortSignal,
    forceFullCache = false,
    dispatch?: { sent: boolean }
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

    let sanitizedMessages = await resolveMessageAttachments(messages, config)
    const cleanModel = (config.model || 'deepseek/deepseek-chat').replace(/^models\//, '').trim()
    const cacheSeed = config.promptCacheKey
      || createHash('sha256').update(`${cleanModel}:${(config.workspacePath || '').trim()}:${typeof config.sessionId === 'string' ? config.sessionId : ''}`).digest('hex').slice(0, 32)
    const sessionId = typeof config.sessionId === 'string' && config.sessionId.trim() ? config.sessionId.trim() : undefined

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

    if (config.authMode === 'zipply' && config.operationId) {
      headers['Idempotency-Key'] = config.operationId
      const task = config.taskBudget
      if (task) {
        headers['X-Zipply-Task'] = task.id
        headers['X-Zipply-Budget'] = String(task.cap)
        if (task.walletApproved) headers['X-Zipply-Wallet'] = String(task.cap)
        if (!config.backgroundRequest && isStreaming) headers['X-Zipply-Recover'] = 'text'
      }
    }
    if (config.apiKey && config.apiKey.trim()) {
      if (useAnthropicApi) {
        headers['x-api-key'] = config.apiKey.trim()
      } else {
        headers['Authorization'] = `Bearer ${config.apiKey.trim()}`
      }
    }

    const transport = config.requestTransport ?? fetch
    const useZipplyCache = config.authMode === 'zipply' && !useAnthropicApi && !useResponsesApi && Boolean(sessionId)
    const timeoutMs = isStreaming ? STREAM_REQUEST_TIMEOUT_MS : UNARY_REQUEST_TIMEOUT_MS
    const { signal, cleanup } = combineAbortSignals(abortSignal, timeoutMs)

    try {
      const prepared = useZipplyCache && sessionId
        ? await prepareManagedCache({messages:sanitizedMessages,baseUrl,transport,headers,signal,account:config.cacheAccount,
          sessionId,model:cleanModel,tools,forceFull:forceFullCache})
        : null
      if (prepared) sanitizedMessages = prepared.messages
      const cacheEnv = prepared?.envelope ?? null
      const cacheSessionKey = prepared?.sessionKey ?? ''

      const endpointKey = `${baseUrl}::${cleanModel}::${config.authMode || 'api'}`
      const omittedFields = !useAnthropicApi && !useResponsesApi
        ? unsupportedFieldsByEndpoint.get(endpointKey)
        : undefined
      const wireBody = useAnthropicApi
        ? buildAnthropicBody(cleanModel, sanitizedMessages, tools, config, isStreaming)
        : useResponsesApi
          ? buildResponsesBody(cleanModel, sanitizedMessages, tools, config, isStreaming, cacheSeed)
          : buildCompletionsBody({
              cleanModel,
              messages: cacheEnv ? cacheEnv.messages : sanitizedMessages,
              tools: cacheEnv && !cacheEnv.includeTools ? undefined : tools,
              config,
              isStreaming,
              isOpenAI,
              isOpenRouter,
              cacheSeed,
              baseUrl,
              omitOptionalFields: omittedFields
            })

      const body = cacheEnv
        ? { ...wireBody, zipply_cache: cacheEnv.zipply_cache }
        : wireBody

      const payloadJson = JSON.stringify(body)
      const payloadBytes = Buffer.byteLength(payloadJson, 'utf8')
      if (config.authMode === 'zipply' && payloadBytes > 4 * 1024 * 1024) {
        throw new Error('API error HTTP 413: body_too_large')
      }
      if (payloadBytes > MAX_REQUEST_PAYLOAD_BYTES) {
        const sizeMb = (payloadBytes / (1024 * 1024)).toFixed(1)
        throw new Error(`Размер запроса (${sizeMb} МБ) превышает допустимый лимит (28 МБ). Уменьшите размер или количество вложений.`)
      }

      debugLogger.log('llm', 'request', {
        url,
        useResponsesApi,
        useAnthropicApi,
        model: cleanModel,
        authMode: config.authMode,
        isStreaming,
        messageCount: sanitizedMessages.length,
        cacheMode: cacheEnv?.mode,
        payloadBytes,
        toolCount: tools?.length ?? 0,
        reasoningEffort: config.reasoningEffort
      }, { sessionId, level: 'debug' })

      const task = config.authMode === 'zipply' ? config.taskBudget : undefined
      const target = task && !useResponsesApi && !useAnthropicApi ? baseUrl + '/task/chat/completions' : url
      const send = () => { if (dispatch) dispatch.sent = true; return transport(target, {
        method: 'POST',
        headers,
        body: payloadJson,
        signal
      }) }

      const response = await requestWalletApproval({ config, task, model: cleanModel, headers, signal, send })
      if (!response.ok) {
        const text = await response.text()
        if (response.status === 409 && cacheEnv && !forceFullCache && /cache_miss/i.test(text)) {
          try {
            const id = JSON.parse(text)?.error?.blobId
            if (typeof id==='string') invalidateMediaRef(id)
          } catch { /* Older servers omit missing media details. */ }
          invalidateZipplySessionCache(cacheSessionKey)
          return await this._sendRequest(
            config,
            messages,
            tools,
            onContentChunk,
            onReasoningChunk,
            onToolCallChunk,
            abortSignal,
            true,
            dispatch
          )
        }
        if ((response.status === 400 || response.status === 422) && !useAnthropicApi && !useResponsesApi) {
          const rejectedField = detectRejectedOptionalField(wireBody, text)
          if (rejectedField && !omittedFields?.has(rejectedField)) {
            const nextOmitted = new Set(omittedFields)
            nextOmitted.add(rejectedField)
            unsupportedFieldsByEndpoint.set(endpointKey, nextOmitted)
            return await this._sendRequest(
              config,
              messages,
              tools,
              onContentChunk,
              onReasoningChunk,
              onToolCallChunk,
              abortSignal,
              forceFullCache,
              dispatch
            )
          }
        }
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

      if (cacheEnv && sessionId) {
        recordZipplyCacheResponse(
          cacheSessionKey,
          sessionId,
          response.headers,
          cacheEnv.nextLocalPrefixHash,
          cacheEnv.nextToolsHash
        )
      }

      // Some routers return a regular JSON response (including errors) for stream:true.
      const readStream = isStreaming && !response.headers?.get('content-type')?.toLowerCase().includes('application/json')
      const result = useAnthropicApi
        ? (readStream
            ? await parseAnthropicStream(response, onContentChunk, onReasoningChunk, onToolCallChunk)
            : parseAnthropicJson(await response.json(), onContentChunk, onReasoningChunk))
        : useResponsesApi
          ? (readStream
              ? await parseResponsesStream(response, onContentChunk, onReasoningChunk, onToolCallChunk)
              : await parseResponsesJson(response, onContentChunk, onReasoningChunk))
          : await parseCompletionsResponse(
              response,
              readStream,
              onContentChunk,
              onReasoningChunk,
              onToolCallChunk,
              config.authMode === 'zipply'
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
