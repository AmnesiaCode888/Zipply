import { showButtonMenu, showContextMenu, type ContextMenuEntry } from './context-menu'
import { requestReplyComparison } from './services/replyEdits'

/** Resolve to a mounted record, never to the last response after a menu closes. */
export function activityMenuEntry(row: HTMLElement): ContextMenuEntry {
  return {
    label: 'Ход работы рядом', icon: 'icon-plan',
    action: () => {
      if (row.isConnected && row.closest('.chat-messages')) {
        window.dispatchEvent(new CustomEvent('zipply:open-activity', { detail: row }))
      }
    }
  }
}

export function bindReplyMenus(feed: HTMLElement): void {
  const selector = '.chat-message-actions-assistant button:is([data-message-action="copy"], [data-message-action="more"])'

  function show(trigger: HTMLButtonElement, at?: MouseEvent, start?: 'first' | 'last'): void {
    const turn = trigger.closest<HTMLElement>('.chat-turn')
    const entry = trigger.closest('.chat-entry')
    if (!turn || !entry) return
    const copy = entry.querySelector<HTMLButtonElement>('[data-message-action="copy"]')
    const revert = turn.querySelector<HTMLButtonElement>('[data-message-action="revert"]')
    const first = turn.querySelector<HTMLElement>('.activity-action')
    const edit = turn.querySelector<HTMLElement>('.activity-action[data-reply-edit]')
    const entries: ContextMenuEntry[] = []
    const select = (button: HTMLButtonElement) => () => {
      if (feed.contains(button) && turn.contains(button)) button.click()
    }
    if (copy && entry.querySelector('.chat-message-assistant')?.textContent?.trim()) {
      entries.push({ label: 'Скопировать текст', icon: 'icon-copy', action: select(copy) })
    }
    if (first) entries.push(activityMenuEntry(first))
    if (edit) entries.push({ label: 'Изменения за ответ', icon: 'icon-branch', action: () => requestReplyComparison(edit) })
    if (revert) {
      if (entries.length) entries.push({ kind: 'separator' })
      entries.push({ label: 'Вернуться к запросу…', icon: 'icon-revert', disabled: revert.ariaBusy === 'true', action: select(revert) })
    }
    if (!entries.length) return
    if (at) showContextMenu(at, entries, trigger)
    else showButtonMenu(trigger, entries, start)
  }

  feed.addEventListener('click', event => {
    if (event.defaultPrevented || !(event.target instanceof Element)) return
    const button = event.target.closest<HTMLButtonElement>('.chat-message-actions-assistant button[data-message-action="more"]')
    if (button) show(button)
  })
  feed.addEventListener('keydown', event => {
    if (event.isComposing || event.defaultPrevented || !(event.target instanceof Element)) return
    const button = event.target.closest<HTMLButtonElement>(selector)
    if (!button) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault()
      show(button, undefined, event.key === 'ArrowUp' ? 'last' : 'first')
    }
  })
  feed.addEventListener('contextmenu', event => {
    if (event.defaultPrevented || !(event.target instanceof Element) || window.getSelection()?.isCollapsed === false) return
    if (event.target.closest('a, input, textarea, button:not([data-message-action="copy"]), video, img, [contenteditable]')) return
    const button = event.target.closest('.chat-reply')?.querySelector<HTMLButtonElement>(selector)
    if (!button) return
    event.preventDefault()
    show(button, event)
  })
}
