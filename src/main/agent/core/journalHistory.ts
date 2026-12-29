import { isDeepStrictEqual } from 'node:util'
import type { AgentHistoryMessage } from '../../../shared/agentEvents'

// IPC can reorder object keys, and writing the journal omits undefined
// optional fields. Compare complete messages, including image and tool data.
function sameMessage(saved: AgentHistoryMessage, current: AgentHistoryMessage): boolean {
  if (!current) return false
  return isDeepStrictEqual(saved, current) || isDeepStrictEqual(saved, JSON.parse(JSON.stringify(current)))
}

export function hasJournalPrefix(saved: AgentHistoryMessage[], current: AgentHistoryMessage[]): boolean {
  return current.length >= saved.length && saved.every((item, index) => sameMessage(item, current[index]))
}

export function repeatsPendingTurn(saved: AgentHistoryMessage[], current: AgentHistoryMessage[]): boolean {
  const last = saved.at(-1)
  if (!last) return false
  // 0.2.8.7 stored the interrupted answer in history instead of partialText.
  // A resubmission can include that fragment or just the original transcript.
  const legacy = last.role === 'assistant' && !last.name && !last.tool_calls?.length
  if (legacy && current.length < saved.length) {
    return current.length === saved.length - 1 && saved.at(-2)?.role === 'user' && hasJournalPrefix(current, saved)
  }
  if (!hasJournalPrefix(saved, current)) return false
  if (current.length === saved.length) return true
  const prompt = legacy ? saved.at(-2) : last
  return current.length === saved.length + 1 && prompt?.role === 'user' && !prompt.name &&
    sameMessage(prompt, current[saved.length])
}
