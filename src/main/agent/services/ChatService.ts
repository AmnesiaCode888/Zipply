import { parseRetryAfterMs, ReconnectTimeout, ReconnectWindow } from '../../services/operationStatus'
import { nativeChat } from './chat/nativeChat'
import { NATIVE_ACCESS_LOST, reservedNativeId } from '../../../shared/native'
import { RequestDeadline } from './chat/requestDeadline'
import { setTimeout as sleep } from 'node:timers/promises'
import { readErrorBody } from './chat/providerStream'
import { prepareManagedCache } from './chat/prepareManagedCache'
import { isNonTransientApiError, retryWithBackoff } from './chat/retry'
import { ManagedOperation, ReleasedOperationError } from './chat/managedOperation'
import { createHash } from 'crypto'
import { apiErrorCode, exhaustedLimit, extractApiErrorMessage, formatHttpApiError } from '../../../shared/apiError'
import { ZIPPLY_CODE_API_BASE_URL } from '../../../shared/auth'
import type { OpenAiMessage } from '../core/ContextCompactor'
import { invalidBatch } from '../core/RoundMessages'
import { debugLogger } from '../../services/DebugLogger'
import { withAbort } from '../../services/withAbort'
import { resolveMessageAttachments, sanitizeMessages as sanitizeChatMessages } from './chat/messageSanitizer'
import { buildResponsesBody, parseResponsesJson, parseResponsesStream } from './chat/responsesProtocol'
import { buildCompletionsBody, parseCompletionsResponse } from './chat/completionsProtocol'
import { buildAnthropicBody, parseAnthropicJson, parseAnthropicStream } from './chat/anthropicProtocol'
import {
  invalidateZipplySessionCache,
  invalidateMediaRefs,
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
const APP_VERSION = typeof __APP_VERSION__ === 'string' && __APP_VERSION__.trim() ? __APP_VERSION__.trim() : '0.2.9'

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

interface ApiHttpError extends Error {
  code?: string
  status?: number
  retryAfterMs?: number
  retrySafe?: boolean
  permanent?: boolean
}

export interface ChatRetry {
  waitingForFunds?: boolean
  rateLimited?: boolean
  attempt: number
  maxAttempts: number
  delayMs: number
}

const closedRoutes = new Set(['provider_rate_limit', 'route_busy', 'route_circuit_open', 'provider_budget', 'provider_unavailable'])

function createHttpApiError(response: Response, bodyText: string, dispatch?: ManagedOperation): ApiHttpError {
  const err = new Error(formatHttpApiError(response.status, bodyText)) as ApiHttpError
  err.status = response.status
  try {
    const data = JSON.parse(bodyText)
    const payload = data?.error ?? data
    const code = apiErrorCode(payload, data?.code)
    if (typeof payload?.retrySafe === 'boolean') err.retrySafe = payload.retrySafe
    if (typeof code === 'string') err.code = code
    // Keep the gateway's pre-admission explanation, including when a
    // text-only route remains available but images cannot be sent.
    if (dispatch && response.status === 503 && code === 'route_circuit_open' &&
        payload.reason === 'provider_paused' && !err.retrySafe && typeof payload.message === 'string') {
      err.message = extractApiErrorMessage(response.status, bodyText)
    }
  } catch { /* non-JSON upstream */ }
  err.retryAfterMs = parseRetryAfterMs(response)
  // A declined gateway operation has been closed. A replay would mask the
  // original reason with a duplicate-operation error.
  if ((response.status === 429 || response.status === 503) && closedRoutes.has(err.code ?? '') && !err.retrySafe) {
    err.permanent = true
  }
  if (response.status === 429) {
    // Short retry policies give the rolling rate window a minute to clear.
    if (!dispatch?.automaticRetries && (err.code === 'rate_limit' || err.code === 'rate_limit_exceeded' || err.code === 'rate_limited')) {
      err.retryAfterMs ??= 60_000
    }
    if (err.retrySafe === false || exhaustedLimit(err.code)) err.permanent = true
  }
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
    if (config.native) {
      return nativeChat(config, messages, tools, onContentChunk, onReasoningChunk, onToolCallChunk, abortSignal)
    }
    if (reservedNativeId(config.model)) throw new Error(NATIVE_ACCESS_LOST)
    const managed = config.authMode === 'zipply'
    const dispatch = managed ? new ManagedOperation(config, abortSignal) : undefined
    const externalReconnect = !managed && !config.backgroundRequest && config.maxAttempts === undefined &&
      config.onOperationPending ? new ReconnectWindow(() => config.onOperationPending?.(!!config.recoverSummary)) : undefined
    // A parse error can throw after text was already rendered. A recovered
    // answer must extend that exact prefix, never emit it a second time.
    let visible = ''
    let outputStarted = false
    let attempts = 0
    // A managed GET may still recover the same paid generation. Hold its
    // interrupted usage until we know whether the caller receives an answer.
    let interrupted: ChatResponse | undefined
    const requestConfig = dispatch ? {
      ...config, onDiscardedGeneration: (partial: ChatResponse) => { interrupted = partial }
    } : config
    const deliver = dispatch ? (chunk: string) => {
      visible += chunk
      onContentChunk?.(chunk)
    } : onContentChunk
    const reasoning = dispatch ? (chunk: string) => {
      outputStarted = true
      onReasoningChunk?.(chunk)
    } : onReasoningChunk
    const toolChunk: typeof onToolCallChunk = dispatch ? (...args) => {
      outputStarted = true
      onToolCallChunk?.(...args)
    } : onToolCallChunk
    const attempt = () => retryWithBackoff(
      async lastAttempt => {
        attempts++
        const result = await this._sendRequest(
          requestConfig, messages, tools, deliver, reasoning, toolChunk, abortSignal, false, dispatch
        )
        // Only a missing terminal marker is a transport failure. Keep the final
        // partial result for history, but never execute its tool calls.
        if (result.status === 'truncated_stream' && !managed && !lastAttempt) {
          requestConfig.onDiscardedGeneration?.(result)
          throw new Error('Поток ответа модели оборвался до завершения.')
        }
        if (result.status === 'completed' && !result.content.trim() && !result.toolCalls.length && !result.messageItems?.some(item => item.text.trim()) &&
            (config.requireVisibleOutput || !result.reasoningContent?.trim())) {
          requestConfig.onDiscardedGeneration?.(result)
          throw new Error('Провайдер вернул пустой ответ.')
        }
        if (result.status === 'completed' && config.turnRecovery && dispatch?.pending) {
          const invalid = invalidBatch(result)
          if (invalid) {
            requestConfig.onDiscardedGeneration?.(result)
            throw new Error(invalid)
          }
        }
        return result
      },
      {
        maxAttempts: attempts && !dispatch?.automaticRetries ? 1 : config.maxAttempts,
        baseDelayMs: config.retryBaseDelayMs,
        abortSignal,
        onRetry,
        recovery: dispatch?.admissionRecovery,
        externalReconnect,
        label: 'Chat',
        canRetry: () => !dispatch?.pending
      }
    )
    // Status polling owns its own schedule. Never nest it in generation retries
    // or emit a round_retry that would reset already displayed text.
    const execute = async (): Promise<ChatResponse> => {
      if (!dispatch) return attempt()
      let partial: ChatResponse | undefined
      let failure: ApiHttpError | undefined
      try {
        const result = await attempt()
        if (!config.billing || result.status !== 'truncated_stream') return result
        partial = result
        interrupted = result
      } catch (error) {
        if (!dispatch.pending || abortSignal?.aborted) throw error
        failure = (error instanceof Error ? error : new Error(String(error))) as ApiHttpError
        if (isNonTransientApiError(failure, true)) throw error
        debugLogger.log('llm', 'recovery_started', {
          status: failure.status, errorType: failure.name, visibleLength: visible.length
        }, { sessionId: typeof config.sessionId === 'string' ? config.sessionId : undefined, level: 'warn' })
      }
      try {
        const saved = await dispatch.recover(abortSignal, onContentChunk, partial?.content ?? visible)
        if (saved) return !saved.usage && interrupted?.usage ? { ...saved, usage: interrupted.usage } : saved
      } catch (error) {
        abortSignal?.throwIfAborted()
        // Only the gateway can authorize replacing an uncharged operation.
        // A live draft may be replaced before any tool has been dispatched.
        const hasDraft = !!visible || outputStarted || !!partial
        if (error instanceof ReleasedOperationError && error.retrySafe && config.billing &&
            !config.backgroundRequest && (!hasDraft || (dispatch.automaticRetries && onRetry && config.trackOperation)) &&
            (dispatch.automaticRetries || (attempts === 1 && (config.maxAttempts ?? 5) > 1))) {
          if (dispatch.automaticRetries && dispatch.reconnect) {
            await dispatch.reconnect.wait(abortSignal, error.retryAfterMs)
          } else if (error.retryAfterMs) {
            onRetry?.({ attempt: 2, maxAttempts: 2, delayMs: error.retryAfterMs })
            await sleep(error.retryAfterMs, undefined, { signal: abortSignal })
          }
          if (!await dispatch.restartDeclined()) throw error
          if (hasDraft) {
            onRetry?.({ attempt: attempts + 1, maxAttempts: attempts + 1, delayMs: 0 })
            visible = ''
            outputStarted = false
          }
          interrupted = undefined
          return execute()
        }
        if (!partial || config.recoverSummary || error instanceof ReconnectTimeout) {
          if (error instanceof Error && error.cause === undefined && failure) {
            Object.defineProperty(error, 'cause', { value: failure, configurable: true })
          }
          throw error
        }
      }
      if (partial) return partial
      throw failure
    }
    const run = async (): Promise<ChatResponse> => {
      const started=Date.now()
      const meta=()=>({model:config.model, effort:config.reasoningEffort, worker:config.trainingWorker,
        operation:dispatch?.operationId, durationMs:Date.now()-started})
      try {
        const result=await execute()
        config.training?.({...meta(),kind:'assistant',text:result.content,status:result.finishReason || result.status,
          usage:result.usage ? JSON.stringify(result.usage) : undefined})
        if(config.training) for(const call of result.toolCalls)
          config.training({...meta(),kind:'tool',status:'call',text:call.argumentsJson,call:call.id,tool:call.name})
        return result
      }
      catch (error) {
        config.training?.({...meta(),kind:'error',text:'',status:(error as ApiHttpError)?.code || 'interrupted'})
        if (interrupted) config.onDiscardedGeneration?.(interrupted)
        throw error
      }
    }
    if (!managed || !config.backgroundRequest) return run()
    const owner = config.cacheAccount || 'default'
    const previous = background.get(owner)
    const result = (previous ?? Promise.resolve()).then(run)
    const tail = result.then(() => {}, () => {})
    background.set(owner, tail)
    void tail.then(() => {
      if (background.get(owner) === tail) background.delete(owner)
    })
    // Let a cancelled caller leave immediately. Keep its slot chained to the
    // predecessor so the next caller cannot jump a still-running generation.
    if (previous && abortSignal) await withAbort(previous, abortSignal)
    return result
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
    dispatch?: ManagedOperation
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

    dispatch?.applyHeaders(headers, isStreaming)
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
    // A health outage can outlast the stream idle timeout. Start that
    // timeout only after the gateway is ready for an actual request.
    if (dispatch) await dispatch.ensureReady(abortSignal ?? new AbortController().signal)
    const deadline = new RequestDeadline(abortSignal, timeoutMs)
    const { signal } = deadline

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

      const target = dispatch && config.billing && !useResponsesApi && !useAnthropicApi ? baseUrl + '/task/chat/completions' : url
      const post = () => {
        signal.throwIfAborted()
        deadline.progress()
        return deadline.wait(transport(target, {
          method: 'POST',
          headers,
          body: payloadJson,
          signal
        }))
      }
      const outputLimit = wireBody.max_tokens ?? wireBody.max_output_tokens
      signal.throwIfAborted()
      config.beforeGeneration?.(dispatch ? 'admission' : 'dispatch', typeof outputLimit === 'number' ? outputLimit : undefined)
      const response = await (dispatch ? dispatch.post(post, signal) : post())
      if (!response.ok) {
        const recovery = response.status >= 500 ? dispatch?.recovery : undefined
        const startedAt = performance.now()
        const limitResponse = response.status === 402 || response.status === 429
        let text: string
        try {
          text = await readErrorBody(response, abortSignal ?? signal, Math.min(4000, recovery?.remainingMs ?? 4000))
        } catch (error) {
          if (limitResponse) await dispatch?.declined()
          throw error
        }
        const readMs = Math.floor(performance.now() - startedAt)
        if (recovery) recovery.reserveDelay(Math.min(recovery.remainingMs, readMs))
        const failure = createHttpApiError(response, text, dispatch)
        if (dispatch && limitResponse) {
          const exhausted = response.status === 402 || exhaustedLimit(failure.code)
          try { await dispatch.declined(!exhausted) }
          catch (cause) {
            if (!exhausted) throw cause
            failure.cause = cause
          }
        }
        if (dispatch && config.onFundingPause && !config.backgroundRequest && limitResponse &&
            ['insufficient_balance','context_budget_exceeded','quota_exhausted','billing_limit_exceeded','insufficient_quota'].includes(failure.code ?? '')) {
          const full = cacheEnv ? JSON.stringify(buildCompletionsBody({
            cleanModel, messages: sanitizedMessages, tools, config, isStreaming, isOpenAI,
            isOpenRouter, cacheSeed, baseUrl, omitOptionalFields: omittedFields
          })) : undefined
          failure.permanent = true
          // A failure to persist the top-up shortcut must never trigger a
          // fresh request or obscure the original quota/balance error.
          try { await config.onFundingPause(payloadJson, full) }
          catch (cause) { failure.cause = cause }
        }
        if (dispatch && failure.retrySafe && closedRoutes.has(failure.code ?? '') &&
            (response.status === 429 || response.status === 503)) {
          // A relative Retry-After starts at response headers. Include time
          // spent reading the refusal only once in the recovery budget.
          if (failure.retryAfterMs !== undefined && /^\d+$/.test(response.headers.get('retry-after')?.trim() ?? '')) {
            failure.retryAfterMs = Math.max(0, failure.retryAfterMs - readMs)
          }
          if (!await dispatch.restartDeclined()) failure.permanent = true
        }
        const cacheMiss = response.status === 409 && failure.code === 'cache_miss'
        if (cacheMiss || (response.status === 409 && failure.code === 'funds_in_use') ||
            (response.status === 503 && closedRoutes.has(failure.code ?? ''))) await dispatch?.declined()
        if (cacheMiss && cacheEnv && !forceFullCache) {
          invalidateMediaRefs(sanitizedMessages)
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
        throw failure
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
      // JSON gives us the whole batch. Let the runner decide how to display
      // text accompanying a hidden stage proposal before it reaches the UI.
      const liveContent = readStream ? onContentChunk : undefined
      const onInterrupted = (partial: ChatResponse): void => {
        if (partial.usage || partial.content || partial.reasoningContent || partial.toolCalls.length) {
          config.onDiscardedGeneration?.(partial)
        }
      }
      const result = useAnthropicApi
        ? (readStream
            ? await parseAnthropicStream(response, onContentChunk, onReasoningChunk, onToolCallChunk, deadline, onInterrupted)
            : parseAnthropicJson(await deadline.wait(response.json()), liveContent, onReasoningChunk))
        : useResponsesApi
          ? (readStream
              ? await parseResponsesStream(response, onContentChunk, onReasoningChunk, onToolCallChunk, deadline, onInterrupted)
              : await parseResponsesJson(response, liveContent, onReasoningChunk, deadline))
          : await parseCompletionsResponse(
              response,
              readStream,
              liveContent,
              onReasoningChunk,
              onToolCallChunk,
              config.authMode === 'zipply',
              deadline,
              onInterrupted
            )
      if (!readStream && result.content && !result.toolCalls.some(call => call.name === 'stage_message')) {
        onContentChunk?.(result.content)
      }

      debugLogger.log('llm', 'response_done', {
        model: cleanModel,
        status: result.status,
        incompleteReason: result.incompleteReason,
        usage: result.usage,
        contentLength: result.content?.length ?? 0,
        reasoningLength: result.reasoningContent?.length ?? 0,
        toolCalls: result.toolCalls?.map(c => ({ id: c.id, name: c.name, argumentLength: c.argumentsJson?.length }))
      }, { sessionId, level: 'debug' })

      return result
    } finally {
      deadline.clear()
    }
  }
}
