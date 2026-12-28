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
  if (current.length === saved.length) return hasJournalPrefix(saved, current)
  // Typing the same message again appends it to the unresolved user turn.
  return current.length === saved.length + 1 && last.role === 'user' && !last.name &&
    sameMessage(last, current[saved.length]) && hasJournalPrefix(saved, current)
}
