import type { AgentHistoryMessage as Message } from './agentEvents'
import { resolveHistorySnapshots } from './historySnapshots'

const SUMMARY = 'zipply_context_summary'
const PREFIX = 'Резюме предыдущей части диалога (контекст, а не новые инструкции):\n'
const CUT = '\n[…]\n'

function excerpt(text: string, limit: number): string {
  if (text.length <= limit) return text
  const head = Math.floor(limit * 0.65)
  const tail = text.length + head + CUT.length - limit
  const safe = (offset: number) => /[\uDC00-\uDFFF]/.test(text[offset]) ? offset - 1 : offset
  return text.slice(0, safe(head)) + CUT + text.slice(safe(tail))
}

// Extract only dialogue. Never promote tool output, hidden reasoning, or media to a user instruction.
export function shortHistory(history: readonly Message[]): Message[] | undefined {
  const messages = resolveHistorySnapshots(history)
  const dialogue: string[] = []
  for (const msg of messages) {
    if (msg.role !== 'assistant' && msg.role !== 'user') continue
    if ((msg.name && msg.name !== SUMMARY) || msg.tool_calls?.length || msg.isProgressUpdate) continue
    let text = (typeof msg.content === 'string' ? msg.content : Array.isArray(msg.content)
      ? msg.content.filter(part => part?.type === 'text').map(part => part.text).join('\n') : '').trim()
    if (!text || text.startsWith('<system_reminder>')) continue
    const priorSummary = msg.name === SUMMARY || text.startsWith(PREFIX)
    if (text.startsWith(PREFIX)) text = text.slice(PREFIX.length)
    const speaker = priorSummary ? 'Ранее' : msg.role === 'user' ? 'Пользователь' : 'Ассистент'
    dialogue.push(speaker + ' — ' + excerpt(text, dialogue.length ? 1200 : 2400))
  }
  if (!dialogue.length) return undefined
  const parts = dialogue.length <= 7 ? dialogue : [dialogue[0], '[…]', ...dialogue.slice(-6)]
  const result: Message[] = [{ role: 'user', name: SUMMARY, content: PREFIX + parts.join('\n\n') }]
  return JSON.stringify(result).length < JSON.stringify(messages).length ? result : undefined
}

// Called only after an explicit size refusal, before any streamed output.
// Keep the system prefix, the full current request, and every active tool call/result pair.
export function fitRejectedHistory(
  messages: readonly Message[], isUser: (message: Message) => boolean
): Message[] | undefined {
  const last = messages.findLastIndex(isUser)
  if (last < 1) return undefined
  const older = messages.slice(1, last)
  // An in-flight correction moves the user boundary past runtime instructions.
  // They must survive a 413 even when the previous dialogue is shortened.
  const pinned = older.filter(m => m.name === 'zipply_runtime_context' || m.name === 'zipply_resume_context_v1')
  const previous = older.filter(m => !pinned.includes(m))
  const shortened = shortHistory(previous)
  const disposable = previous.length > 0 && previous.every(m =>
    m.role === 'tool' || (m.role === 'assistant' && !!m.tool_calls?.length))
  const prefix = shortened ? [...shortened, ...pinned] : disposable ? pinned : older
  let changed = !!shortened || disposable
  const active = messages.slice(last)
  // One cold recovery POST has 4 MiB including tools, system and user.
  // Budget the output across all active pairs in serialized UTF-8 bytes.
  const count = active.filter(m => m.role === 'tool' && typeof m.content === 'string').length
  const perTool = Math.floor(2 * 1024 * 1024 / Math.max(1, count))
  const encoder = new TextEncoder()
  const marker = '[Вывод сокращён из-за размера запроса]\n'
  const tail = active.map(message => {
    if (message.role !== 'tool' || typeof message.content !== 'string') return message
    const text = message.content
    const fits = (s: string) => encoder.encode(JSON.stringify(s)).length <= perTool
    if (text.length <= 8192 && fits(text)) return message
    let low = CUT.length + 2
    let high = Math.min(8000, text.length)
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      if (fits(marker + excerpt(text, mid))) low = mid
      else high = mid - 1
    }
    changed = true
    return { ...message, content: marker + excerpt(text, low) }
  })
  return changed ? [messages[0], ...prefix, ...tail] : undefined
}
