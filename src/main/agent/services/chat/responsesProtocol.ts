import type { OpenAiMessage, ResponsesOutputItem } from '../../core/ContextCompactor'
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

function isResponsesOutputItem(item: unknown): item is ResponsesOutputItem {
  return typeof item === 'object' && item !== null && 'type' in item && typeof item.type === 'string'
}

function responsesOutputItems(value: unknown): ResponsesOutputItem[] {
  return Array.isArray(value) ? value.filter(isResponsesOutputItem) : []
}

function responsesCallId(item: ResponsesOutputItem): string {
  return typeof item.call_id === 'string' ? item.call_id : ''
}

function responsesOutputText(output: readonly ResponsesOutputItem[]) {
  const messageItems: NonNullable<ChatResponse['messageItems']> = []
  const summary: string[] = []
  for (const [index, item] of output.entries()) {
    if (item.type === 'reasoning' && Array.isArray(item.summary)) {
      for (const part of item.summary) {
        if (typeof part?.text === 'string' && part.text) summary.push(part.text)
      }
    } else if (item.type === 'message' && Array.isArray(item.content)) {
      const content: string[] = []
      for (const part of item.content) {
        if ((part?.type === 'output_text' || part?.type === 'text') && typeof part.text === 'string') content.push(part.text)
        if (part?.type === 'refusal' && typeof part.refusal === 'string') content.push(part.refusal)
      }
      const phase = item.phase
      messageItems.push({
        type: 'message', index, text: content.join(''),
        complete: item.status == null || item.status === 'completed',
        itemId: typeof item.id === 'string' ? item.id : 'message_' + index,
        ...(phase === 'commentary' || phase === 'partial_answer' || phase === 'final_answer' ? { phase } : {})
      })
    }
  }
  const content = messageItems.filter(item => !item.phase || item.phase === 'final_answer').map(item => item.text).join('')
  return { content, reasoningContent: summary.join('\n'), messageItems }
}

export function buildResponsesBody(
  cleanModel: string,
  messages: OpenAiMessage[],
  tools: OpenAiToolDefinition[] | undefined,
  config: ChatConfig,
  isStreaming: boolean,
  cacheSeed: string
): Record<string, unknown> {
  const instructionsParts: string[] = []
  const input: Array<Record<string, unknown>> = []

  for (const msg of messages) {
    if (msg.role === 'system' || msg.role === 'developer') {
      if (typeof msg.content === 'string' && msg.content.trim()) {
        instructionsParts.push(msg.content.trim())
      }
      continue
    }

    if (msg.role === 'user') {
      if (Array.isArray(msg.content)) {
        const parts = msg.content.map((part) => {
          if (part.type === 'image_url' && part.image_url?.url) {
            return { type: 'input_image', image_url: part.image_url.url }
          }
          return { type: 'input_text', text: part.text || '' }
        })
        input.push({ type: 'message', role: 'user', content: parts })
      } else {
        input.push({ type: 'message', role: 'user', content: msg.content || '' })
      }
      continue
    }

    if (msg.role === 'assistant') {
      const nativeOutput = msg.responsesOutput || []
      const nativeCalls = new Set<string>()
      for (const item of nativeOutput) {
        if (item.type === 'function_call') {
          const callId = responsesCallId(item)
          if (!callId) continue
          nativeCalls.add(callId)
        }
        input.push(item)
      }
      const hasCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0
      if (!nativeOutput.some(item => item.type === 'message') && typeof msg.content === 'string' && msg.content.trim()
        && (!hasCalls || msg.content !== '(empty response)')) {
        input.push({ type: 'message', role: 'assistant', content: msg.content, ...(msg.phase && { phase: msg.phase }) })
      }
      if (hasCalls) {
        for (const tc of msg.tool_calls!) {
          if (nativeCalls.has(tc.id)) continue
          input.push({
            type: 'function_call',
            call_id: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments || '{}'
          })
        }
      }
      continue
    }

    if (msg.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: msg.tool_call_id || '',
        output: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '')
      })
    }
  }

  const body: Record<string, unknown> = {
    model: cleanModel,
    input,
    store: false,
    include: ['reasoning.encrypted_content'],
    stream: isStreaming,
    prompt_cache_key: cacheSeed
  }

  if (instructionsParts.length > 0) {
    body.instructions = instructionsParts.join('\n\n')
  }
  if (typeof config.temperature === 'number') {
    body.temperature = Math.max(0, Math.min(2.0, config.temperature))
  }
  if (typeof config.maxTokens === 'number' && config.maxTokens > 0) {
    body.max_output_tokens = config.maxTokens
  }
  if (tools && tools.length > 0) {
    body.tools = tools.map((tool) => ({
      type: 'function',
      name: tool.function.name,
      description: tool.function.description,
      parameters: tool.function.parameters
    }))
    body.tool_choice = 'auto'
  }
  if (config.reasoningEffort && config.reasoningEffort !== 'default') {
    body.reasoning = config.reasoningEffort === 'none'
      ? { effort: 'none' }
      : {
          effort: config.reasoningEffort,
          summary: 'auto'
        }
  }

  return body
}

export async function parseResponsesJson(
  response: Response,
  onContentChunk?: (chunk: string) => void,
  onReasoningChunk?: (reasoningChunk: string) => void,
  deadline?: RequestDeadline
): Promise<ChatResponse> {
  const json = await (deadline ? deadline.wait(response.json()) : response.json())
  checkProviderError(json)
  const toolCalls: ToolCallChunk[] = []
  const responsesOutput = responsesOutputItems(json?.output)
  for (const item of responsesOutput) {
    if (item.type === 'function_call') {
      toolCalls.push({
        id: responsesCallId(item),
        ...(typeof item.id === 'string' && item.id !== item.call_id && { streamId: item.id }),
        name: typeof item.name === 'string' ? item.name : '',
        argumentsJson: typeof item.arguments === 'string' ? item.arguments : item.arguments !== undefined ? JSON.stringify(item.arguments) : ''
      })
    }
  }

  const { content, reasoningContent, messageItems } = responsesOutputText(responsesOutput)
  if (content && onContentChunk) onContentChunk(content)
  if (reasoningContent && onReasoningChunk) onReasoningChunk(reasoningContent)

  const isIncomplete = (json?.status && json.status !== 'completed') ||
    responsesOutput.some(item => item.status && item.status !== 'completed' && (item.type === 'message' || item.type === 'function_call'))
  const incompleteReason = typeof json?.incomplete_details?.reason === 'string' ? json.incomplete_details.reason : undefined
  return {
    content,
    reasoningContent,
    messageItems,
    toolCalls,
    ...(responsesOutput.length ? { responsesOutput } : {}),
    usage: normalizeUsage(json?.usage),
    status: isIncomplete ? 'incomplete' : 'completed',
    ...(incompleteReason ? { incompleteReason } : {})
  }
}

export async function parseResponsesStream(
  response: Response,
  onContentChunk?: (chunk: string) => void,
  onReasoningChunk?: (reasoningChunk: string) => void,
  onToolCallChunk?: (callId: string, name: string, argsDelta: string, fullArgs: string) => void,
  deadline?: RequestDeadline,
  onInterrupted?: (partial: ChatResponse) => void
): Promise<ChatResponse> {
  let contentBuf = ''
  let reasoningBuf = ''
  let usage: ChatResponseUsage | undefined
  const completion: { status: ChatResponseStatus; incompleteReason?: string } = { status: 'truncated_stream' }
  let terminalOutput: ResponsesOutputItem[] | undefined
  const completedItems = new Map<number, ResponsesOutputItem>()
  const startedMessages = new Map<number, ResponsesOutputItem>()
  const received = new Set<number>()
  let toolProtocolError: string | undefined
  type StreamCall = ToolCallChunk & { streamId: string }
  const orderedCalls: StreamCall[] = []
  const callsByIndex = new Map<number, StreamCall>()
  const callsByItemId = new Map<string, StreamCall>()

  const registerCall = (outputIndex: number | undefined, item: Record<string, unknown>, finished = false): StreamCall => {
    const itemId = typeof item?.id === 'string' ? item.id : ''
    const callId = typeof item.call_id === 'string' ? item.call_id : ''
    let entry = (itemId ? callsByItemId.get(itemId) : undefined)
      || (typeof outputIndex === 'number' ? callsByIndex.get(outputIndex) : undefined)
    if (!entry) {
      entry = {
        id: callId,
        streamId: itemId || callId || 'stream_' + orderedCalls.length,
        name: typeof item?.name === 'string' ? item.name : '',
        argumentsJson: typeof item?.arguments === 'string' ? item.arguments : ''
      }
      orderedCalls.push(entry)
    } else {
      if (callId && entry.id && callId !== entry.id) toolProtocolError = 'Один элемент потока содержит несколько ID вызова.'
      if (callId) entry.id = callId
      if (typeof item?.name === 'string' && item.name) entry.name = item.name
      if ((finished || !entry.argumentsJson) && typeof item.arguments === 'string') {
        entry.argumentsJson = item.arguments
      }
    }
    if (itemId) callsByItemId.set(itemId, entry)
    if (typeof outputIndex === 'number') callsByIndex.set(outputIndex, entry)
    return entry
  }

  const processLine = (trimmed: string): boolean => {
    if (!trimmed) return false
    if (!trimmed.startsWith('data:')) return false
    const payload = trimmed.slice(5).trim()
    if (!payload) return false
    if (payload === '[DONE]') return true
    const event = parseProviderChunk(payload, value => { usage = normalizeUsage(value) ?? usage })
    if (typeof event.sequence_number === 'number') {
      if (received.has(event.sequence_number)) return false
      received.add(event.sequence_number)
    }

    if (event.type === 'response.reasoning_summary_text.delta' || event.type === 'response.reasoning_text.delta') {
      const delta = typeof event.delta === 'string' ? event.delta : ''
      if (delta) {
        deadline?.progress()
        reasoningBuf += delta
        onReasoningChunk?.(delta)
      }
    } else if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') {
      const delta = typeof event.delta === 'string' ? event.delta : ''
      if (delta) {
        deadline?.progress()
        const message = startedMessages.get(event.output_index) ??
          (event.item_id && [...startedMessages.values()].find(m => m.id === event.item_id))
        if (message) {
          message.text = String(message.text ?? '') + delta
          if (message.phase === 'commentary' || message.phase === 'partial_answer') return false
        }
        contentBuf += delta
        onContentChunk?.(delta)
      }
    } else if (event.type === 'response.output_item.added') {
      if (event.item?.type === 'message') {
        startedMessages.set(event.output_index ?? startedMessages.size, { ...event.item, text: '' })
      }
      if (event.item?.type === 'function_call') {
        deadline?.progress()
        const entry = registerCall(typeof event.output_index === 'number' ? event.output_index : undefined, event.item)
        if (entry.name) {
          onToolCallChunk?.(entry.streamId, entry.name, '', entry.argumentsJson)
        }
      }
    } else if (event.type === 'response.function_call_arguments.delta') {
      const delta = typeof event.delta === 'string' ? event.delta : ''
      let entry = (typeof event.item_id === 'string' ? callsByItemId.get(event.item_id) : undefined)
        || (typeof event.output_index === 'number' ? callsByIndex.get(event.output_index) : undefined)
      if (!entry) {
        entry = registerCall(typeof event.output_index === 'number' ? event.output_index : undefined, { id: event.item_id })
      }
      if (delta) {
        deadline?.progress()
        entry.argumentsJson += delta
        onToolCallChunk?.(entry.streamId, entry.name, delta, entry.argumentsJson)
      }
    } else if (event.type === 'response.function_call_arguments.done') {
      const entry = (typeof event.item_id === 'string' ? callsByItemId.get(event.item_id) : undefined)
        || (typeof event.output_index === 'number' ? callsByIndex.get(event.output_index) : undefined)
      if (entry && typeof event.arguments === 'string') {
        entry.argumentsJson = event.arguments
      }
    } else if (event.type === 'response.output_item.done') {
      const index = typeof event.output_index === 'number' ? event.output_index : undefined
      if (isResponsesOutputItem(event.item)) {
        if (index !== undefined) completedItems.set(index, event.item)
        if (event.item.type === 'function_call') registerCall(index, event.item, true)
      }
    } else if (event.type === 'response.incomplete' || event.type === 'response.completed' || event.type === 'response.done') {
      if (Array.isArray(event.response?.output)) terminalOutput = responsesOutputItems(event.response.output)
      if (event.type === 'response.incomplete' || event.response?.status === 'incomplete') {
        completion.status = 'incomplete'
        completion.incompleteReason = typeof event.response?.incomplete_details?.reason === 'string'
          ? event.response.incomplete_details.reason
          : 'incomplete'
      } else {
        completion.status = 'completed'
      }
      return true
    }
    return false
  }

  try {
    await readProviderStream(response, processLine, { deadline })
  } catch (error) {
    const notes = [...startedMessages.values()].filter(item => item.phase === 'commentary' || item.phase === 'partial_answer')
    onInterrupted?.({ content: contentBuf + notes.map(n => n.text || '').join(''), reasoningContent: reasoningBuf,
      toolCalls: orderedCalls, usage, status: 'truncated_stream' })
    throw error
  }

  const byOutputIndex = <T>(entries: Map<number, T>): T[] =>
    [...entries].sort(([a], [b]) => a - b).map(([, value]) => value)
  // An explicit empty output supersedes tentative tool previews. Only fall
  // back to streamed calls when a compatible router omitted output altogether.
  const hasCompletedMessage = [...completedItems.values()].some(item => item.type === 'message')
  for (const [index, message] of startedMessages) {
    if (!completedItems.has(index) && message.text) completedItems.set(index, {
      type: 'message', id: message.id, phase: message.phase,
      ...(completion.status !== 'completed' && { status: 'in_progress' }),
      content: [{ type: 'output_text', text: message.text }]
    })
  }
  const responsesOutput = terminalOutput ?? byOutputIndex(completedItems)
  const calls = terminalOutput?.flatMap((item, index) =>
    item.type === 'function_call' ? [registerCall(index, item, true)] : [])
    ?? [...new Set([...byOutputIndex(callsByIndex), ...orderedCalls])]
  const toolCalls: ToolCallChunk[] = calls.map((tc) => ({
    id: tc.id,
    name: tc.name,
    argumentsJson: tc.argumentsJson,
    ...(tc.streamId !== tc.id ? { streamId: tc.streamId } : {})
  }))

  const terminalText = responsesOutputText(responsesOutput)
  if (completion.status === 'completed' && responsesOutput.some(item => item.status && item.status !== 'completed' &&
      (item.type === 'message' || item.type === 'function_call'))) completion.status = 'incomplete'
  // A complete message can correct or shorten the deltas even when the router
  // does not support phases. Empty unphased placeholders do not erase text.
  const authoritative = terminalText.messageItems.some(item => item.phase) ||
    (!!terminalText.content && (!!terminalOutput || hasCompletedMessage))
  // Some routers send only a prefix as deltas and the complete text at the end.
  // Extend only an exact prefix so the displayed reply and stored history agree.
  if (terminalText.content.length > contentBuf.length && terminalText.content.startsWith(contentBuf)) {
    onContentChunk?.(terminalText.content.slice(contentBuf.length))
    contentBuf = terminalText.content
  }
  if (terminalText.reasoningContent.length > reasoningBuf.length && terminalText.reasoningContent.startsWith(reasoningBuf)) {
    onReasoningChunk?.(terminalText.reasoningContent.slice(reasoningBuf.length))
    reasoningBuf = terminalText.reasoningContent
  }

  return {
    content: authoritative ? terminalText.content : contentBuf,
    messageItems: terminalText.messageItems,
    ...(toolProtocolError && { toolProtocolError }),
    reasoningContent: reasoningBuf,
    toolCalls,
    ...(responsesOutput.length ? { responsesOutput } : {}),
    usage,
    ...completion
  }
}
