import { addToDraft } from './draftInsert'

export function dispatchAddTerminalOutputToChat(payload: { sessionId: string; text: string; title?: string }): boolean {
  const clean = payload.text.replace(/\r\n/g, '\n').trimEnd()
  if (!clean.trim()) return false
  const header = payload.title?.trim() ? '# ' + payload.title.trim() + '\n' : ''
  const body = header + clean
  let size = 3
  for (const match of body.matchAll(/`{3,}/g)) size = Math.max(size, match[0].length + 1)
  const fence = '`'.repeat(size)
  return addToDraft(payload.sessionId, [fence, body, fence].join('\n'))
}
