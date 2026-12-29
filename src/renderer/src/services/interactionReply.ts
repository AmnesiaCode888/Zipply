import type { PersistedBlock } from '../../../shared/chatSession'
import { rememberBlock, saveBlock } from './timelineRecords'

export type Delivery = 'accepted' | 'sent' | 'expired' | 'failed'
export interface ReplyResult { state: Delivery; message?: string }
interface Snapshot {
  type: 'approval' | 'question'
  id: string
  title: string
  status: string
  pending?: boolean
  answers?: { prompt: string; answer: string }[]
}

const history = new WeakMap<Element, Snapshot>()

/** Older preloads send a one-way IPC message. It acknowledges dispatch only.
 * A new bridge may return a boolean or {accepted, expired?, error?} asynchronously. */
export async function deliverReply(send: () => unknown): Promise<ReplyResult> {
  const failure = 'Не удалось отправить. Попробуйте ещё раз.'
  try {
    const reply = await send()
    if (reply === undefined) return { state: 'sent' }
    if (reply === true) return { state: 'accepted' }
    if (reply && typeof reply === 'object') {
      if ('accepted' in reply && reply.accepted === true) return { state: 'accepted' }
      if ('expired' in reply && reply.expired === true) return { state: 'expired', message: 'Запрос уже закрыт' }
      if ('error' in reply && typeof reply.error === 'string') {
        return { state: 'failed', message: reply.error.slice(0, 360) || failure }
      }
    }
  } catch { /* Leave the controls and draft available to retry. */ }
  return { state: 'failed', message: failure }
}

export function recordDecision(card: HTMLElement, value: Snapshot): void {
  history.set(card, value)
}

export function decisionBlock(card: Element, id: string): PersistedBlock | undefined {
  const decision = history.get(card)
  if (!decision) return
  const block: PersistedBlock & { decision: Snapshot } = {
    type: 'text', id, content: '', decision
  }
  return saveBlock(card, block)
}

// History never recreates actionable buttons. Raw commands, trust credentials,
// partial replies and capability tokens are not part of this display record.
export function readDecision(block: PersistedBlock): HTMLElement | undefined {
  if (block.type !== 'text' || block.content || !('decision' in block)) return
  const value = block.decision as Partial<Snapshot> | undefined
  if (!value || !['question', 'approval'].includes(value.type ?? '') || typeof value.id !== 'string' ||
      typeof value.title !== 'string' || typeof value.status !== 'string') return
  const entry = document.createElement('details')
  entry.className = 'decision-history'
  const summary = document.createElement('summary')
  summary.textContent = value.title.slice(0, 250)
  const status = document.createElement('span')
  status.textContent = value.pending ? 'Результат неизвестен. Проверьте ход работы.' : value.status.slice(0, 250)
  summary.append(status)
  entry.append(summary)
  if (Array.isArray(value.answers)) for (const item of value.answers.slice(0, 64)) {
    if (typeof item?.prompt !== 'string' || typeof item.answer !== 'string') continue
    const question = document.createElement('p')
    question.textContent = item.prompt
    const response = document.createElement('p')
    response.textContent = item.answer
    entry.append(question, response)
  }
  const element = entry.childElementCount > 1 ? entry : document.createElement('div')
  if (element !== entry) {
    element.className = 'decision-history'
    const title = document.createElement('span')
    title.textContent = value.title.slice(0,250)
    element.append(title, status)
  }
  if (value.pending) element.dataset.interrupted = ''
  history.set(element, value as Snapshot)
  rememberBlock(element, block)
  return element
}
