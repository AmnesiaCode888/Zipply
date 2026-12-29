import type { StagePublication } from '../../../shared/agentEvents'
import { isSafeAttachmentRelativePath } from '../../../shared/attachments'
import type { ChatResponse, ToolCallChunk } from '../services/chat/types'
import type { StageControlPayload } from '../tools/StageMessageTool'
import type { OpenAiMessage } from './ContextCompactor'
import { cleanProgress } from './PlanProgress'

/** Call IDs correlate the wire pair. Item IDs correlate previews. Neither identifies a local execution. */
export function invalidBatch(response: ChatResponse): string | undefined {
  if (response.toolProtocolError) return response.toolProtocolError
  const ids = new Set<string>()
  const items = new Set<string>()
  for (const call of response.toolCalls ?? []) {
    if (typeof call.id !== 'string' || !call.id.trim()) return 'Провайдер не передал ID вызова инструмента.'
    const item = call.streamId || call.id
    if (ids.has(call.id) || items.has(item)) return 'Провайдер повторил ID вызова или элемента потока в одном раунде.'
    ids.add(call.id)
    items.add(item)
  }
}

/** The provider sends free text in a hidden tool. Never persist its raw proposal. */
export function safeStageArgs(_raw: string, accepted?: StageControlPayload | null): string {
  if (!accepted) return '{}'
  return JSON.stringify({
    action: accepted.action, target: accepted.target,
    message: accepted.message ? cleanProgress(accepted.message) : undefined,
    previous_result: accepted.previousResult ? cleanProgress(accepted.previousResult) : undefined,
    attachments: accepted.attachments?.map(file => file.path).filter(isSafeAttachmentRelativePath)
  })
}

export function publicCall(call: ToolCallChunk) {
  return {
    id: call.id, type: 'function',
    function: { name: call.name, arguments: call.name === 'stage_message' ? safeStageArgs(call.argumentsJson) : call.argumentsJson || '{}' }
  }
}

/** A second channel for the exact same proposal is still only a proposal.
 * Keep distinct commentary, including any additional facts or qualifications. */
export function publicStageText(raw: string | null | undefined, calls?: readonly ToolCallChunk[]): string {
  if (!raw) return ''
  const text = cleanProgress(raw)
  if (!text || !calls?.length) return text
  const normalize = (value: string) => value.trim().replace(/\s+/gu, ' ')
  const proposals = new Set<string>()
  const include = (value: unknown): void => {
    if (typeof value !== 'string' || !value.trim()) return
    proposals.add(normalize(cleanProgress(value)))
  }
  for (const call of calls) {
    if (call.name !== 'stage_message') continue
    try {
      const args = JSON.parse(call.argumentsJson)
      const transition = args?.action === 'message' || args?.action === 'start' ||
        (args?.action === 'attach' && args.target === 'new_message')
      if (transition || args?.action === 'finish' || args?.action === 'attach') include(args.message)
      if (transition) include(args.previous_result)
    } catch { /* An invalid call is not a reason to discard unrelated text. */ }
  }
  if (!proposals.size) return text
  if (!/^(?: {4}|\t)/.test(text) && proposals.has(normalize(text))) return ''
  // Some models also concatenate all proposals into a single preface.
  // Remove only complete matching paragraphs, never part of a sentence.
  const parts = text.split(/(\r?\n(?:[ \t]*\r?\n)+)/)
  let retained = ''
  let fence = ''
  for (let i = 0; i < parts.length; i += 2) {
    const paragraph = parts[i]
    const inCode = fence || /^(?: {4}|\t| {0,3}(?:\x60{3}|~{3}))/m.test(paragraph)
    if (!inCode && proposals.has(normalize(paragraph))) continue
    // A blank line in a code sample is not a paragraph boundary.
    for (const [, marker, suffix] of paragraph.matchAll(/^ {0,3}(\x60{3,}|~{3,})(.*)$/gm)) {
      if (!fence) fence = marker
      else if (marker.startsWith(fence) && !suffix.trim()) fence = ''
    }
    retained += (retained ? parts[i - 1] : '') + paragraph
  }
  return retained.trim() ? retained : ''
}

/** Start with empty stage proposals, including the native blocks preferred by
 * provider adapters. Execution still uses the untouched response.toolCalls. */
export function publicBatch(response: ChatResponse, roundId?: string): OpenAiMessage {
  const calls = response.toolCalls ?? []
  const stages = new Set(calls.filter(call => call.name === 'stage_message').map(call => call.id))
  const content = publicStageText(response.content, calls) || null
  // Preserve the original order when text is safe. Redact the complete
  // string otherwise, since a secret can span multiple output blocks.
  const nativeResponseText = response.responsesOutput?.flatMap(item =>
    item.type === 'message' && Array.isArray(item.content)
      ? item.content.map(part => part?.text ?? part?.refusal ?? '') : []).join('')
  let responseText = false
  const responsesOutput = response.responsesOutput?.flatMap(item => {
    if (item.type === 'function_call' && (item.name === 'stage_message' || stages.has(String(item.call_id)))) {
      return [{ ...item, arguments: '{}' }]
    }
    if (item.type !== 'message' || nativeResponseText === content) return [item]
    if (!content || responseText) return []
    responseText = true
    return [{ ...item, content: [{ type: 'output_text', text: content }] }]
  })
  const nativeAnthropicText = response.anthropicBlocks?.filter(block => block.type === 'text').map(block => block.text).join('')
  let anthropicText = false
  const anthropicBlocks = response.anthropicBlocks?.flatMap(block => {
    if (block.type === 'tool_use' && (block.name === 'stage_message' || stages.has(String(block.id)))) {
      return [{ ...block, input: {} }]
    }
    if (block.type !== 'text' || nativeAnthropicText === content) return [block]
    if (!content || anthropicText) return []
    anthropicText = true
    return [{ ...block, text: content }]
  })
  return {
    role: 'assistant', content, tool_calls: calls.map(publicCall),
    ...(roundId && stages.size > 0 && { roundId }),
    ...(response.reasoningContent ? { reasoning_content: response.reasoningContent } : {}),
    ...(responsesOutput?.length ? { responsesOutput } : {}),
    ...(anthropicBlocks?.length ? { anthropicBlocks } : {})
  }
}

/** Every call needs a wire result, even if admission stopped the entire batch. */
export function skippedToolResult(
  batch: OpenAiMessage, call: ToolCallChunk, itemId: string, roundId: string, reason: string, cancelled = false
): OpenAiMessage {
  const result: OpenAiMessage = {
    role: 'tool', name: call.name, tool_call_id: call.id, itemId, roundId, content: reason
  }
  if (call.name === 'stage_message') {
    recordPublication(batch, result, call, {
      itemId, roundId, delivery: cancelled ? 'cancelled' : 'rejected', outcome: 'failed', relatedActionIds: []
    }, null)
    result.content = cleanProgress(reason)
  }
  return result
}

/** Project the same accepted payload into every live provider representation and the durable wire pair. */
export function recordPublication(
  batch: OpenAiMessage, result: OpenAiMessage | undefined, call: ToolCallChunk, publication: StagePublication,
  accepted: StageControlPayload | null
): void {
  const raw = safeStageArgs(call.argumentsJson, publication.delivery === 'published' ? accepted : null)
  const saved = batch.tool_calls?.find(entry => entry.id === call.id)
  if (saved) saved.function.arguments = raw
  if (batch.responsesOutput) batch.responsesOutput = batch.responsesOutput.map(item =>
    item.type === 'function_call' && item.call_id === call.id ? { ...item, arguments: raw } : item)
  if (batch.anthropicBlocks) batch.anthropicBlocks = batch.anthropicBlocks.map(item =>
    item.type === 'tool_use' && item.id === call.id ? { ...item, input: JSON.parse(raw) } : item)
  if (!result) return
  result.publication = publication
  if (publication.delivery === 'published') {
    result.content = 'ok ' + JSON.stringify({
      delivery: publication.delivery, outcome: publication.outcome, attachments: publication.attachmentRefs
    })
  } else if (publication.delivery === 'duplicate') result.content = 'Повтор сообщения пропущен.'
  else if (publication.delivery === 'cancelled') result.content = 'Сообщение отменено до публикации.'
  else if (typeof result.content === 'string') result.content = cleanProgress(result.content)
}

export function phaseMessages(response: ChatResponse, roundId: string): OpenAiMessage[] {
  const notes = (response.messageItems ?? []).flatMap(item =>
    item.complete && item.text.trim() && (item.phase === 'commentary' || item.phase === 'partial_answer')
      ? [{ role: 'assistant' as const, phase: item.phase, content: cleanProgress(item.text),
          isProgressUpdate: true, roundId, itemId: roundId + ':message:' + item.itemId }]
      : [])
  // Keep the genuine partial answer's identity and position when a router
  // also echoed it as commentary. Other distinct messages stay in order.
  const answers = new Set(notes.filter(note => note.phase === 'partial_answer').map(note => note.content.trim()))
  const seen = new Set<string>()
  return notes.filter(note => {
    const text = note.content.trim()
    if (seen.has(text) || (note.phase === 'commentary' && answers.has(text))) return false
    seen.add(text)
    return true
  })
}
