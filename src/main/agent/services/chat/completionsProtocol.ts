import type { OpenAiMessage } from '../../core/ContextCompactor'
import { applyAnthropicCacheControl } from './messageSanitizer'
import { nativeQueue } from '../../../../shared/native'
import { checkProviderError, parseProviderChunk } from './providerError'
import { readProviderStream } from './providerStream'
import type { RequestDeadline } from './requestDeadline'
import {
  normalizeUsage,
  type ChatConfig,
  type ChatResponse,
  type ChatResponseStatus,
  type ChatResponseUsage,
  type OpenAiToolDefinition,
  type ToolCallChunk
} from './types'

export interface CompletionsBodyOptions {
  cleanModel: string
  messages: OpenAiMessage[]
  tools: OpenAiToolDefinition[] | undefined
  config: ChatConfig
  isStreaming: boolean
  isOpenAI: boolean
  isOpenRouter: boolean
  cacheSeed: string
  baseUrl?: string
  omitOptionalFields?: ReadonlySet<string>
}

function resolveReasoningAdapter(options: CompletionsBodyOptions): 'openai' | 'openrouter' | 'deepseek' | 'zai' | 'vllm' | 'none' {
  const { config, isOpenAI, isOpenRouter, cleanModel, baseUrl } = options
  if (config.reasoningAdapter) return config.reasoningAdapter
  if (isOpenRouter) return 'openrouter'
  if (isOpenAI || config.authMode === 'zipply') return 'openai'
  const url = (baseUrl || config.baseUrl || '').toLowerCase()
  const model = cleanModel.toLowerCase()
  if (url.includes('api.z.ai') || url.includes('bigmodel.cn')) return 'zai'
  if (url.includes('api.deepseek.com') || /deepseek/.test(model)) return 'deepseek'
  if (url.includes('api.moonshot.') || /kimi/.test(model)) return 'openai'
  if (/(?:qwen|minimax)/i.test(model) && /(?:localhost|127\.0\.0\.1|:\d{4,5}\/)/.test(url)) return 'vllm'
  return 'openai'
}

export function buildCompletionsBody(options: CompletionsBodyOptions): Record<string, unknown> {
  const { cleanModel, messages, tools, config, isStreaming, isOpenAI, isOpenRouter, cacheSeed, omitOptionalFields } = options
  const supportsPromptCacheKey = isOpenAI || (!isOpenRouter && /^(?:(?:openai[-/])?(?:gpt-|o[134])|codex)/i.test(cleanModel))
  const supportsExplicitCacheControl = (isOpenRouter || config.authMode === 'zipply')
    && /^(?:anthropic[-/]|claude[-/]|google\/gemini|gemini-)/i.test(cleanModel)
  const wireMessages = supportsExplicitCacheControl
    ? applyAnthropicCacheControl(messages)
    : messages

  const body: Record<string, unknown> = {
    model: cleanModel,
    messages: wireMessages,
    stream: isStreaming
  }

  if (isStreaming && !config.disableStreamUsage && !omitOptionalFields?.has('stream_options')) {
    body.stream_options = { include_usage: true }
  }
  if (isOpenRouter && typeof config.sessionId === 'string' && config.sessionId.trim()) {
    body.session_id = config.sessionId.trim()
  }
  if ((supportsPromptCacheKey || config.promptCacheKey) && !omitOptionalFields?.has('prompt_cache_key')) {
    body.prompt_cache_key = cacheSeed
  }
  if (typeof config.temperature === 'number') {
    body.temperature = Math.max(0, Math.min(2.0, config.temperature))
  }
  if (typeof config.maxTokens === 'number' && config.maxTokens > 0) {
    body.max_tokens = config.maxTokens
  }
  if (tools && tools.length > 0) {
    body.tools = tools
    body.tool_choice = 'auto'
  }
  if (config.reasoningEffort && config.reasoningEffort !== 'default') {
    const effort = config.reasoningEffort.trim().toLowerCase()
    const disabled = effort === 'none' || effort === 'off'
    const adapter = resolveReasoningAdapter(options)
    if (adapter === 'openrouter' && !omitOptionalFields?.has('reasoning')) {
      body.reasoning = disabled ? { enabled: false } : { effort: config.reasoningEffort }
    } else if (adapter === 'zai' && !omitOptionalFields?.has('thinking')) {
      body.thinking = { type: disabled ? 'disabled' : 'enabled' }
    } else if (adapter === 'vllm' && !omitOptionalFields?.has('chat_template_kwargs')) {
      body.chat_template_kwargs = { enable_thinking: !disabled }
    } else if (adapter === 'deepseek') {
      if (!omitOptionalFields?.has('reasoning_effort')) {
        body.reasoning_effort = config.reasoningEffort
      }
    } else if (adapter === 'openai' && !omitOptionalFields?.has('reasoning_effort')) {
      body.reasoning_effort = config.reasoningEffort
    }
  }

  return body
}

export async function parseCompletionsResponse(
  response: Response,
  isStreaming: boolean,
  onContentChunk?: (chunk: string) => void,
  onReasoningChunk?: (reasoningChunk: string) => void,
  onToolCallChunk?: (callId: string, name: string, argsDelta: string, fullArgs: string) => void,
  paidStream = false,
  deadline?: RequestDeadline,
  onInterrupted?: (partial: ChatResponse) => void
): Promise<ChatResponse> {
  if (!isStreaming) {
    const json = await (deadline ? deadline.wait(response.json()) : response.json())
    checkProviderError(json)
    const choice = json?.choices?.[0]
    const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : undefined
    const rawContent = choice?.message?.content ?? choice?.message?.refusal
    let content = typeof rawContent === 'string'
      ? rawContent
      : Array.isArray(rawContent)
        ? rawContent
            .map((part: any) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
            .join('')
        : ''
    let reasoning =
      choice?.message?.reasoning_content ||
      choice?.message?.reasoning ||
      choice?.message?.thought ||
      ''
    if (content.includes('<think>')) {
      const thinkBlocks = [...content.matchAll(/<think>([\s\S]*?)(?:<\/think>|$)/g)]
        .map(match => match[1].trim())
        .filter(Boolean)
      if (thinkBlocks.length > 0) {
        if (!reasoning) reasoning = thinkBlocks.join('\n\n')
        content = content.replace(/<think>[\s\S]*?(?:<\/think>|$)/g, '').trim()
      }
    }
    const toolCallsRaw = choice?.message?.tool_calls
    const toolCalls = Array.isArray(toolCallsRaw)
      ? toolCallsRaw.map((tc: any) => ({
          id: typeof tc.id === 'string' ? tc.id : '',
          name: tc.function?.name || '',
          argumentsJson: typeof tc.function?.arguments === 'string' ? tc.function.arguments : ''
        }))
      : []

    if (content && onContentChunk) onContentChunk(content)
    if (reasoning && onReasoningChunk) onReasoningChunk(reasoning)

    const status: ChatResponseStatus =
      finishReason === 'length' || finishReason === 'content_filter' ? 'incomplete' : 'completed'

    return {
      content,
      reasoningContent: reasoning,
      toolCalls,
      usage: normalizeUsage(json.usage),
      status,
      ...(finishReason ? { finishReason } : {}),
      ...(status === 'incomplete' && finishReason ? { incompleteReason: finishReason } : {})
    }
  }

  return parseCompletionsStream(response, onContentChunk, onReasoningChunk, onToolCallChunk, paidStream, deadline, onInterrupted)
}

export async function parseCompletionsStream(
  response: Response,
  onContentChunk?: (chunk: string) => void,
  onReasoningChunk?: (reasoningChunk: string) => void,
  onToolCallChunk?: (callId: string, name: string, argsDelta: string, fullArgs: string) => void,
  paidStream = false,
  deadline?: RequestDeadline,
  onInterrupted?: (partial: ChatResponse) => void,
  native?: { queue: NonNullable<ChatConfig['onNativeQueue']> }
): Promise<ChatResponse> {
  let contentBuf = ''
  let reasoningBuf = ''
  let inThinkTag = false
  let pendingThink = ''
  let seenDone = false
  let finishReason: string | undefined
  const hasTerminalChoice = (): boolean => finishReason === 'stop' || finishReason === 'tool_calls' ||
    finishReason === 'function_call' || finishReason === 'length' || finishReason === 'content_filter'
  const toolCallsBuf: Record<number, { id: string; streamId: string; name: string; argumentsJson: string }> = {}
  let toolProtocolError: string | undefined
  let usage: ChatResponseUsage | undefined = undefined

  const emitThinkText = (text: string): void => {
    if (!text) return
    if (inThinkTag) {
      reasoningBuf += text
      onReasoningChunk?.(text)
    } else {
      contentBuf += text
      onContentChunk?.(text)
    }
  }

  const processLine = (trimmed: string): boolean => {
    if (!trimmed) return false
    if (native && trimmed === ': alive') deadline?.progress()
    if (!trimmed.startsWith('data:')) return false
    const payload = trimmed.slice(5).trim()
    if (!payload) return false
    if (payload === '[DONE]') {
      seenDone = true
      return true
    }
    const chunk = parseProviderChunk(payload, value => { usage = normalizeUsage(value) ?? usage })

    if (native && chunk.zipply_queue) {
      const waiting = nativeQueue(chunk.zipply_queue)
      if (waiting) {
        deadline?.progress()
        native.queue(waiting.position > 0 ? waiting : null)
      }
      return false
    }
    const choice = chunk.choices?.[0]
    if (native && choice) native.queue(null)
    // After finish_reason only usage is allowed to update this response.
    if (!choice || hasTerminalChoice()) return false

    if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
      finishReason = choice.finish_reason
      if (hasTerminalChoice()) deadline?.progress()
    }

    const delta = choice.delta
    if (!delta) return false

    // Explicit reasoning fields (DeepSeek R1/V3, OpenRouter)
    const explicitReasoning = delta.reasoning_content || delta.reasoning || delta.thought
    if (explicitReasoning) {
      deadline?.progress()
      reasoningBuf += explicitReasoning
      onReasoningChunk?.(explicitReasoning)
    }

    // Content chunks (also parsing inline <think>...</think> tags if emitted)
    if (delta.content || delta.refusal) {
      deadline?.progress()
      pendingThink += delta.content || delta.refusal
      while (pendingThink) {
        const tag = inThinkTag ? '</think>' : '<think>'
        const tagIndex = pendingThink.indexOf(tag)
        if (tagIndex !== -1) {
          emitThinkText(pendingThink.slice(0, tagIndex))
          pendingThink = pendingThink.slice(tagIndex + tag.length)
          inThinkTag = !inThinkTag
          continue
        }

        // Keep only a suffix that could complete the current tag in a later chunk.
        let prefixLength = Math.min(tag.length - 1, pendingThink.length)
        while (prefixLength > 0 && !pendingThink.endsWith(tag.slice(0, prefixLength))) prefixLength--
        const completeLength = pendingThink.length - prefixLength
        emitThinkText(pendingThink.slice(0, completeLength))
        pendingThink = pendingThink.slice(completeLength)
        break
      }
    }

    // Streaming tool calls
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = typeof tc.index === 'number' ? tc.index : 0
        let argsDelta = ''
        if (!toolCallsBuf[idx]) {
          const id = typeof tc.id === 'string' ? tc.id : ''
          argsDelta = tc.function?.arguments || ''
          toolCallsBuf[idx] = {
            id,
            streamId: id || 'stream_' + idx,
            name: tc.function?.name || '',
            argumentsJson: argsDelta
          }
        } else {
          if (typeof tc.id === 'string' && tc.id) {
            const prior = toolCallsBuf[idx]
            if (prior.id && prior.id !== tc.id && prior.argumentsJson.trim()) {
              toolProtocolError = 'Вызов инструмента изменил ID во время передачи аргументов.'
            }
            prior.id = tc.id
          }
          if (tc.function?.name) {
            const namePart = tc.function.name as string
            const currentName = toolCallsBuf[idx].name
            if (!currentName) toolCallsBuf[idx].name = namePart
            else if (namePart.startsWith(currentName)) toolCallsBuf[idx].name = namePart
            else if (namePart !== currentName && !currentName.endsWith(namePart)) toolCallsBuf[idx].name += namePart
          }
          if (tc.function?.arguments) {
            const argPart = tc.function.arguments as string
            const currentArgs = toolCallsBuf[idx].argumentsJson
            if (!currentArgs) {
              argsDelta = argPart
              toolCallsBuf[idx].argumentsJson = argPart
            } else if ((currentArgs === '{' || currentArgs.length >= 2) && argPart.startsWith(currentArgs)) {
              // Some OpenAI-compatible providers send cumulative tool arguments instead of deltas.
              argsDelta = argPart.slice(currentArgs.length)
              toolCallsBuf[idx].argumentsJson = argPart
            } else {
              argsDelta = argPart
              toolCallsBuf[idx].argumentsJson += argPart
            }
          }
        }

        if (argsDelta || tc.function?.name) {
          deadline?.progress()
          onToolCallChunk?.(
            toolCallsBuf[idx].streamId,
            toolCallsBuf[idx].name,
            argsDelta,
            toolCallsBuf[idx].argumentsJson
          )
        }
      }
    }
    return false
  }

  try {
    await readProviderStream(response, processLine, {
      deadline, hasTerminalChoice,
      acceptDisconnect: error => hasTerminalChoice()
        ? error instanceof TypeError && error.message === 'terminated'
        : paidStream
    })
  } catch (error) {
    onInterrupted?.({ content: contentBuf + pendingThink, reasoningContent: reasoningBuf,
      toolCalls: Object.values(toolCallsBuf), usage, status: 'truncated_stream' })
    throw error
  } finally {
    if (!deadline?.signal.aborted) emitThinkText(pendingThink)
  }

  const toolCalls: ToolCallChunk[] = Object.values(toolCallsBuf).map((tc) => ({
    id: tc.id,
    name: tc.name,
    argumentsJson: tc.argumentsJson,
    ...(tc.streamId !== tc.id ? { streamId: tc.streamId } : {})
  }))

  if (native && (!seenDone || !hasTerminalChoice() || !usage || toolProtocolError)) {
    throw new Error('Поток Native прерван. Повторный запуск и выполнение незавершённых инструментов отключены.')
  }
  let status: ChatResponseStatus
  if (finishReason === 'length' || finishReason === 'content_filter') {
    status = 'incomplete'
  } else if (seenDone || finishReason === 'stop' || finishReason === 'tool_calls' || finishReason === 'function_call') {
    status = 'completed'
  } else {
    status = 'truncated_stream'
  }

  return {
    content: contentBuf,
    reasoningContent: reasoningBuf,
    toolCalls: paidStream && status !== 'completed' ? [] : toolCalls,
    ...(toolProtocolError && { toolProtocolError }),
    usage,
    status,
    ...(finishReason ? { finishReason } : {}),
    ...(status === 'incomplete' && finishReason ? { incompleteReason: finishReason } : {})
  }
}
