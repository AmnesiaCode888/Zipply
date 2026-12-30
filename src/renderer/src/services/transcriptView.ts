import { actionFor, type ActivityRecord } from './timelineRecords'
import { getActiveWorkspaceContext, subscribeWorkspaceContext } from './workspaceContext'
import { revealChat } from './draftInsert'
import { reducedMotion } from '../motion-preference'

export interface TranscriptItem {
  row: HTMLElement
  turn: HTMLElement
  stage: HTMLElement
  phase: string
  item: ActivityRecord
}

export function transcriptItems(feed: HTMLElement, editsOnly = false): TranscriptItem[] {
  const entries: TranscriptItem[] = []
  const query = editsOnly ? '.activity-action[data-reply-edit]' : '.activity-action'
  for (const row of feed.querySelectorAll<HTMLElement>(query)) {
    const item = actionFor(row)
    const stage = row.closest<HTMLElement>('.activity-stage')
    const turn = stage?.closest<HTMLElement>('.chat-turn')
    if (!item || !turn || !stage || (editsOnly && !item.change)) continue
    entries.push({ row, turn, stage, phase: stage.dataset.stageTitle ?? '', item })
  }
  return entries
}

/** A parked tab never follows the next chat's feed. Streaming Markdown, text
 * reels and the rest of the window do not invalidate the action index. */
export function observeTranscript(owner: string, render: (feed: HTMLElement) => void): () => void {
  const feed = document.querySelector<HTMLElement>('.chat-messages')
  // Project changes are also usable without a chat transcript.
  if (!feed) return () => {}
  const current = (): boolean => getActiveWorkspaceContext().sessionId === owner
  let frame = 0
  const queue = (): void => {
    if (frame || !current()) return
    frame = requestAnimationFrame(() => { frame = 0; if (current()) render(feed) })
  }
  const observer = new MutationObserver(changes => {
    if (frame) return
    if (changes.some(change => change.type === 'attributes' ||
      [...change.addedNodes, ...change.removedNodes].some(node => node instanceof Element &&
        (node.matches('.activity-action') || node.querySelector('.activity-action'))))) queue()
  })
  const connect = (): void => {
    observer.disconnect()
    if (current()) observer.observe(feed, {
      childList: true, subtree: true, attributes: true,
      attributeFilter: ['data-tool-status', 'data-stage-title', 'data-reply-edit', 'data-interrupted']
    })
  }
  const unsubscribe = subscribeWorkspaceContext(() => { connect(); queue() })
  connect()
  feed.addEventListener('zipply:action-update', queue)
  if (current()) render(feed)
  return () => {
    unsubscribe()
    observer.disconnect()
    feed.removeEventListener('zipply:action-update', queue)
    cancelAnimationFrame(frame)
  }
}

export function revealAction(row: HTMLElement): void {
  if (!row.isConnected || !row.closest('.chat-messages')) return
  revealChat()
  const agent = row.closest('.subagent-card')?.querySelector<HTMLButtonElement>('.subagent-toggle')
  if (agent?.ariaExpanded === 'false') agent.click()
  const disclosure = row.closest('.activity-card')?.querySelector<HTMLButtonElement>('.activity-toggle')
  if (disclosure?.ariaExpanded === 'false') disclosure.click()
  const target = row.querySelector<HTMLElement>('button, a[href]') ?? row
  if (target === row) target.tabIndex = -1
  requestAnimationFrame(() => {
    if (!target.isConnected || !target.closest('.chat-messages')) return
    target.focus({ preventScroll: true })
    target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: reducedMotion.matches ? 'auto' : 'smooth' })
  })
}
