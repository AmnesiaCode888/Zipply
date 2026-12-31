import type { PersistedBlock } from '../../../shared/chatSession'
import { rememberBlock, saveBlock } from './timelineRecords'
import { controlIcon } from '../control-icon'
import { questionSummaryRow } from '../question-summary'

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
  const rows = value.type === 'question' && Array.isArray(value.answers)
    ? value.answers.slice(0, 64).filter(item => typeof item?.prompt === 'string' && typeof item.answer === 'string')
    : []
  const answered = !value.pending && rows.some(item => item.answer.trim())
  const element = document.createElement(rows.length ? 'details' : 'div')
  element.className = 'decision-history'
  const summary = document.createElement(rows.length ? 'summary' : 'div')
  summary.className = 'decision-heading'
  const title = document.createElement('span')
  title.className = 'approval-card-title'
  title.textContent = value.title.slice(0, 250)
  const status = document.createElement('span')
  status.className = 'approval-card-status'
  // Old single-answer records stored the whole answer as their status.
  status.textContent = value.pending ? 'Результат неизвестен. Проверьте ход работы.'
    : answered ? 'Отправлено' : value.status.slice(0, 250)
  if (answered) summary.append(controlIcon('complete'))
  summary.append(title, status)
  element.append(summary)
  if (rows.length) {
    summary.append(controlIcon('chevron'))
    const body = document.createElement('div')
    body.className = 'question-card-summary'
    for (const item of rows) {
      body.append(questionSummaryRow(item.prompt, item.answer,
        value.pending ? 'Нет сохранённого ответа' : answered ? 'Не указано' : status.textContent))
    }
    element.append(body)
  }
  if (value.pending) element.dataset.interrupted = ''
  history.set(element, value as Snapshot)
  rememberBlock(element, block)
  return element
}
