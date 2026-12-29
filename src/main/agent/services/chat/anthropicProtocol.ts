import type { AnthropicContentBlock, OpenAiMessage } from '../../core/ContextCompactor'
import { checkProviderError, parseProviderChunk } from './providerError'
import { readProviderStream } from './providerStream'
import type { RequestDeadline } from './requestDeadline'
import type {
  ChatConfig,
  ChatResponse,
  ChatResponseStatus,
  ChatResponseUsage,
  OpenAiToolDefinition,
  ToolCallChunk
} from './types'

const THINKING_BUDGETS: Record<string, number> = {
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 24576,
  max: 32000
}

function asCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function normalizeAnthropicUsage(raw: unknown): ChatResponseUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const u = raw as Record<string, unknown>
  const inputTokens = asCount(u.input_tokens)
  const cacheCreationTokens = asCount(u.cache_creation_input_tokens)
  const cacheReadTokens = asCount(u.cache_read_input_tokens)
  const outputTokens = asCount(u.output_tokens)
  const promptTokens = inputTokens + cacheCreationTokens + cacheReadTokens
  return {
    promptTokens,
    completionTokens: outputTokens,
    totalTokens: promptTokens + outputTokens,
    ...(u.input_tokens === undefined || u.output_tokens === undefined
      ? { hasPrompt: u.input_tokens !== undefined, hasCompletion: u.output_tokens !== undefined } : {}),
    ...(cacheReadTokens > 0 ? { cachedTokens: cacheReadTokens } : {}),
    ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}),
    complete: u.input_tokens !== undefined && u.output_tokens !== undefined
  }
}

function toAnthropicPart(part: { type: string; text?: string; image_url?: { url: string } }): AnthropicContentBlock | null {
  if (part.type === 'image_url' && part.image_url?.url) {
    const url = part.image_url.url
    const match = url.match(/^data:([^;]+);base64,(.+)$/i)
    if (match) {
      return {
        type: 'image',
        source: {
          type: 'base64',
          media_type: match[1],
          data: match[2]
        }
      }
    }
    if (/^https?:\/\//i.test(url)) {
      return {
        type: 'image',
        source: { type: 'url', url }
      }
    }
    return { type: 'text', text: '[Прикреплённое изображение]' }
  }
  return part.text ? { type: 'text', text: part.text } : null
}

function pushTurn(
  turns: Array<{ role: 'user' | 'assistant'; content: AnthropicContentBlock[] }>,
  role: 'user' | 'assistant',
  blocks: AnthropicContentBlock[]
): void {
  if (blocks.length === 0) return
  const last = turns[turns.length - 1]
  if (last && last.role === role) {
    last.content.push(...blocks)
  } else {
    turns.push({ role, content: [...blocks] })
  }
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || '{}')
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch { /* fallback empty object */ }
  return {}
}

export function buildAnthropicBody(
  cleanModel: string,
  messages: OpenAiMessage[],
  tools: OpenAiToolDefinition[] | undefined,
  config: ChatConfig,
  isStreaming: boolean
): Record<string, unknown> {
  const systemTexts: string[] = []
  const turns: Array<{ role: 'user' | 'assistant'; content: AnthropicContentBlock[] }> = []

  for (const msg of messages) {
    if (msg.role === 'system' || msg.role === 'developer') {
      if (typeof msg.content === 'string' && msg.content.trim()) {
        systemTexts.push(msg.content.trim())
      }
      continue
    }

    if (msg.role === 'tool') {
      const content = typeof msg.content === 'string' && msg.content ? msg.content : '(completed with no output)'
      pushTurn(turns, 'user', [{
        type: 'tool_result',
        tool_use_id: msg.tool_call_id || '',
        content
      }])
      continue
    }

    if (msg.role === 'user') {
      const blocks: AnthropicContentBlock[] = Array.isArray(msg.content)
        ? msg.content.map(toAnthropicPart).filter((b): b is AnthropicContentBlock => b !== null)
        : (typeof msg.content === 'string' && msg.content ? [{ type: 'text', text: msg.content }] : [])
      pushTurn(turns, 'user', blocks)
      continue
    }

    if (msg.role === 'assistant') {
      if (msg.anthropicBlocks && msg.anthropicBlocks.length > 0) {
        pushTurn(turns, 'assistant', [...msg.anthropicBlocks])
        continue
      }
      const blocks: AnthropicContentBlock[] = []
      const hasToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0
      if (typeof msg.content === 'string' && msg.content.trim() && !(hasToolCalls && msg.content === '(empty response)')) {
        blocks.push({ type: 'text', text: msg.content })
      }
      if (hasToolCalls) {
        for (const tc of msg.tool_calls!) {
          blocks.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.function.name,
            input: parseJsonObjectSafe(tc.function.arguments || '{}')
          })
        }
      }
      pushTurn(turns, 'assistant', blocks)
    }
  }

  if (turns.length === 0 || turns[0].role !== 'user') {
    turns.unshift({ role: 'user', content: [{ type: 'text', text: 'Continue' }] })
  }

  const effort = (config.reasoningEffort || '').trim().toLowerCase()
  const budgetTokens = THINKING_BUDGETS[effort]
  const baseMaxTokens = typeof config.maxTokens === 'number' && Number.isFinite(config.maxTokens) && config.maxTokens > 0
    ? Math.floor(config.maxTokens)
    : 16384
  const maxTokens = budgetTokens ? Math.max(baseMaxTokens, budgetTokens + 4096) : baseMaxTokens

  if (turns.length >= 2) {
    const penultimate = turns[turns.length - 2]
    for (let i = penultimate.content.length - 1; i >= 0; i--) {
      const block = penultimate.content[i]
      if (block.type !== 'thinking' && block.type !== 'redacted_thinking') {
        penultimate.content[i] = { ...block, cache_control: { type: 'ephemeral' } }
        break
      }
    }
  }

  const body: Record<string, unknown> = {
    model: cleanModel,
    max_tokens: maxTokens,
    messages: turns,
    stream: isStreaming
  }

  if (systemTexts.length > 0) {
    body.system = [{
      type: 'text',
      text: systemTexts.join('\n\n'),
      cache_control: { type: 'ephemeral' }
    }]
  }

  if (budgetTokens) {
    body.thinking = { type: 'enabled', budget_tokens: budgetTokens }
  } else if (typeof config.temperature === 'number') {
    body.temperature = Math.max(0, Math.min(1, config.temperature))
  }

  if (tools && tools.length > 0) {
    body.tools = tools.map((tool, index) => ({
      name: tool.function.name,
      description: tool.function.description,
      input_schema: tool.function.parameters,
      ...(index === tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {})
    }))
    body.tool_choice = { type: 'auto' }
  }

  return body
}

function mapStopStatus(stopReason: string | undefined): { status: ChatResponseStatus; incompleteReason?: string } {
  if (stopReason === 'max_tokens') {
    return { status: 'incomplete', incompleteReason: 'max_output_tokens' }
  }
  return { status: 'completed' }
}

export function parseAnthropicJson(
  json: any,
  onContentChunk?: (chunk: string) => void,
  onReasoningChunk?: (reasoningChunk: string) => void
): ChatResponse {
  checkProviderError(json)

  const rawBlocks = Array.isArray(json?.content) ? json.content : []
  const anthropicBlocks: AnthropicContentBlock[] = []
  const textParts: string[] = []
  const reasoningParts: string[] = []
  const toolCalls: ToolCallChunk[] = []

  for (const block of rawBlocks) {
    if (!block || typeof block !== 'object' || typeof block.type !== 'string') continue
    anthropicBlocks.push(block as AnthropicContentBlock)
    if (block.type === 'thinking' && typeof block.thinking === 'string') {
      reasoningParts.push(block.thinking)
    } else if (block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text)
    } else if (block.type === 'tool_use') {
      toolCalls.push({
        id: typeof block.id === 'string' ? block.id : '',
        name: typeof block.name === 'string' ? block.name : '',
        argumentsJson: JSON.stringify(block.input && typeof block.input === 'object' ? block.input : {})
      })
    }
  }

  const content = textParts.join('')
  const reasoningContent = reasoningParts.join('\n\n')
  if (reasoningContent && onReasoningChunk) onReasoningChunk(reasoningContent)
  if (content && onContentChunk) onContentChunk(content)

  const finishReason = typeof json?.stop_reason === 'string' ? json.stop_reason : undefined
  const { status, incompleteReason } = mapStopStatus(finishReason)

  return {
    content,
    reasoningContent,
    toolCalls,
    ...(anthropicBlocks.length > 0 ? { anthropicBlocks } : {}),
    usage: normalizeAnthropicUsage(json?.usage),
    status,
    ...(finishReason ? { finishReason } : {}),
    ...(incompleteReason ? { incompleteReason } : {})
  }
}

export async function parseAnthropicStream(
  response: Response,
  onContentChunk?: (chunk: string) => void,
  onReasoningChunk?: (reasoningChunk: string) => void,
  onToolCallChunk?: (callId: string, name: string, argsDelta: string, fullArgs: string) => void,
  deadline?: RequestDeadline,
  onInterrupted?: (partial: ChatResponse) => void
): Promise<ChatResponse> {
  let contentBuf = ''
  let reasoningBuf = ''
  let stopReason: string | undefined
  let seenMessageStop = false

  let inputTokens = 0
  let cacheCreationTokens = 0
  let cacheReadTokens = 0
  let outputTokens = 0
  let hasUsage = false
  let hasPrompt = false
  let hasCompletion = false

  type BlockSlot =
    | { type: 'text'; text: string }
    | { type: 'thinking'; thinking: string; signature: string }
    | { type: 'redacted_thinking'; data: string }
    | { type: 'tool_use'; id: string; name: string; inputJson: string; initialInput?: Record<string, unknown> }
    | { type: 'other'; raw: AnthropicContentBlock }

  const blockSlots = new Map<number, BlockSlot>()
  const orderedToolIndices: number[] = []

  const processDataLine = (trimmed: string): boolean => {
    if (!trimmed || trimmed.startsWith('event:') || trimmed.startsWith(':')) return false
    if (!trimmed.startsWith('data:')) return false
    const payload = trimmed.slice(5).trim()
    if (!payload) return false
    if (payload === '[DONE]') return true

    const event = parseProviderChunk(payload)

    if (event.type === 'message_start') {
      const u = event.message?.usage
      if (u && typeof u === 'object') {
        hasUsage = true
        hasPrompt ||= u.input_tokens !== undefined
        hasCompletion ||= u.output_tokens !== undefined
        inputTokens = asCount(u.input_tokens)
        cacheCreationTokens = asCount(u.cache_creation_input_tokens)
        cacheReadTokens = asCount(u.cache_read_input_tokens)
        if (u.output_tokens !== undefined) outputTokens = asCount(u.output_tokens)
      }
      return false
    }

    if (event.type === 'content_block_start') {
      deadline?.progress()
      const idx = typeof event.index === 'number' ? event.index : blockSlots.size
      const cb = event.content_block
      if (cb?.type === 'thinking') {
        const initial = typeof cb.thinking === 'string' ? cb.thinking : ''
        const sig = typeof cb.signature === 'string' ? cb.signature : ''
        blockSlots.set(idx, { type: 'thinking', thinking: initial, signature: sig })
        if (initial) {
          reasoningBuf += initial
          onReasoningChunk?.(initial)
        }
      } else if (cb?.type === 'redacted_thinking') {
        blockSlots.set(idx, { type: 'redacted_thinking', data: typeof cb.data === 'string' ? cb.data : '' })
      } else if (cb?.type === 'text') {
        const initial = typeof cb.text === 'string' ? cb.text : ''
        blockSlots.set(idx, { type: 'text', text: initial })
        if (initial) {
          contentBuf += initial
          onContentChunk?.(initial)
        }
      } else if (cb?.type === 'tool_use') {
        const id = typeof cb.id === 'string' ? cb.id : ''
        const previous = blockSlots.get(idx)
        if (previous?.type === 'tool_use' && id && previous.id === id && previous.name === cb.name &&
            JSON.stringify(previous.initialInput ?? {}) === JSON.stringify(cb.input ?? {})) return false
        const name = typeof cb.name === 'string' ? cb.name : ''
        const initialObj = cb.input && typeof cb.input === 'object' && !Array.isArray(cb.input) && Object.keys(cb.input).length > 0
          ? cb.input as Record<string, unknown>
          : undefined
        blockSlots.set(idx, { type: 'tool_use', id, name, inputJson: '', initialInput: initialObj })
        orderedToolIndices.push(idx)
        if (name) {
          onToolCallChunk?.(id, name, '', '')
        }
      } else if (cb && typeof cb === 'object' && typeof cb.type === 'string') {
        blockSlots.set(idx, { type: 'other', raw: cb as AnthropicContentBlock })
      }
      return false
    }

    if (event.type === 'content_block_delta') {
      const idx = typeof event.index === 'number' ? event.index : -1
      const slot = blockSlots.get(idx)
      const delta = event.delta
      if (!slot || !delta || typeof delta !== 'object') return false
      if (delta.thinking || delta.signature || delta.text || delta.partial_json) deadline?.progress()

      if (delta.type === 'thinking_delta' && slot.type === 'thinking' && typeof delta.thinking === 'string') {
        slot.thinking += delta.thinking
        reasoningBuf += delta.thinking
        onReasoningChunk?.(delta.thinking)
      } else if (delta.type === 'signature_delta' && slot.type === 'thinking' && typeof delta.signature === 'string') {
        slot.signature += delta.signature
      } else if (delta.type === 'text_delta' && slot.type === 'text' && typeof delta.text === 'string') {
        slot.text += delta.text
        contentBuf += delta.text
        onContentChunk?.(delta.text)
      } else if (delta.type === 'input_json_delta' && slot.type === 'tool_use' && typeof delta.partial_json === 'string') {
        slot.inputJson += delta.partial_json
        onToolCallChunk?.(slot.id, slot.name, delta.partial_json, slot.inputJson)
      }
      return false
    }

    if (event.type === 'message_delta') {
      if (typeof event.delta?.stop_reason === 'string') {
        stopReason = event.delta.stop_reason
      }
      if (event.usage && typeof event.usage === 'object') {
        hasUsage = true
        hasPrompt ||= event.usage.input_tokens !== undefined
        hasCompletion ||= event.usage.output_tokens !== undefined
        if (event.usage.input_tokens !== undefined) inputTokens = asCount(event.usage.input_tokens)
        if (event.usage.cache_creation_input_tokens !== undefined) cacheCreationTokens = asCount(event.usage.cache_creation_input_tokens)
        if (event.usage.cache_read_input_tokens !== undefined) cacheReadTokens = asCount(event.usage.cache_read_input_tokens)
        if (event.usage.output_tokens !== undefined) outputTokens = asCount(event.usage.output_tokens)
      }
      return false
    }

    if (event.type === 'message_stop') {
      seenMessageStop = true
      return true
    }

    return false
  }

  const usageSnapshot = (): ChatResponseUsage | undefined => {
    if (!hasUsage) return
    const promptTokens = inputTokens + cacheCreationTokens + cacheReadTokens
    return {
      promptTokens, completionTokens: outputTokens, totalTokens: promptTokens + outputTokens,
      ...(cacheReadTokens > 0 ? { cachedTokens: cacheReadTokens } : {}),
      ...(!hasPrompt || !hasCompletion ? { hasPrompt, hasCompletion } : {}),
      complete: seenMessageStop && hasPrompt && hasCompletion
    }
  }
  const toolSnapshot = (): ToolCallChunk[] => orderedToolIndices
    .map(idx => blockSlots.get(idx))
    .filter((slot): slot is Extract<BlockSlot, { type: 'tool_use' }> => slot?.type === 'tool_use')
    .map(slot => ({
      id: slot.id,
      name: slot.name,
      argumentsJson: slot.inputJson || (slot.initialInput ? JSON.stringify(slot.initialInput) : '{}')
    }))
  try {
    await readProviderStream(response, processDataLine, { deadline })
  } catch (error) {
    onInterrupted?.({ content: contentBuf, reasoningContent: reasoningBuf,
      toolCalls: toolSnapshot(), usage: usageSnapshot(), status: 'truncated_stream' })
    throw error
  }

  const sortedEntries = [...blockSlots.entries()].sort(([a], [b]) => a - b)
  const anthropicBlocks: AnthropicContentBlock[] = []
  for (const [, slot] of sortedEntries) {
    if (slot.type === 'thinking') {
      anthropicBlocks.push({
        type: 'thinking',
        thinking: slot.thinking,
        ...(slot.signature ? { signature: slot.signature } : {})
      })
    } else if (slot.type === 'redacted_thinking') {
      anthropicBlocks.push({ type: 'redacted_thinking', data: slot.data })
    } else if (slot.type === 'text') {
      anthropicBlocks.push({ type: 'text', text: slot.text })
    } else if (slot.type === 'tool_use') {
      const parsedInput = slot.inputJson ? parseJsonObjectSafe(slot.inputJson) : (slot.initialInput ?? {})
      anthropicBlocks.push({
        type: 'tool_use',
        id: slot.id,
        name: slot.name,
        input: parsedInput
      })
    } else {
      anthropicBlocks.push(slot.raw)
    }
  }

  const { status: stopStatus, incompleteReason } = mapStopStatus(stopReason)
  const status: ChatResponseStatus = seenMessageStop ? stopStatus : 'truncated_stream'

  return {
    content: contentBuf,
    reasoningContent: reasoningBuf,
    toolCalls: toolSnapshot(),
    ...(anthropicBlocks.length > 0 ? { anthropicBlocks } : {}),
    usage: usageSnapshot(),
    status,
    ...(stopReason ? { finishReason: stopReason } : {}),
    ...(incompleteReason ? { incompleteReason } : {})
  }
}
