export interface ChatLiveStatus {
  busy: boolean
  text: string
}

const DEFAULT_IDLE_TEXT = 'Зипли отдыхает'
const statuses = new Map<string, ChatLiveStatus>()
const listeners = new Set<() => void>()
export function getChatLiveStatus(sessionId: string): ChatLiveStatus {
  if (!sessionId) return { busy: false, text: DEFAULT_IDLE_TEXT }
  return statuses.get(sessionId) ?? { busy: false, text: DEFAULT_IDLE_TEXT }
}

export function setChatLiveStatus(sessionId: string, busy: boolean, text: string): void {
  if (!sessionId) return
  const cleanText = text.trim() || (busy ? 'В работе…' : DEFAULT_IDLE_TEXT)
  const prev = statuses.get(sessionId)
  if (prev?.busy === busy && prev.text === cleanText) return
  if (!busy && cleanText === DEFAULT_IDLE_TEXT) {
    statuses.delete(sessionId)
  } else {
    statuses.set(sessionId, { busy, text: cleanText })
  }
  for (const listener of listeners) {
    try {
      listener()
    } catch { /* ignore */ }
  }
}

export function subscribeChatStatus(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
