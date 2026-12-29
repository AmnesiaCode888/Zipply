import { showButtonMenu, showContextMenu } from './context-menu'
import { bindDesktopWorkspace } from './workspace-desktop'
import { getActiveWorkspaceContext, subscribeWorkspaceContext } from './services/workspaceContext'
import type { bindWorkspaceTabs } from './workspace-tabs'
import type { PanelHandle } from './section-switcher'

// The release's card stack stays mounted, including editors and PTYs. Only
// allocate a group view when requested by a document or a contextual action.
export function bindWorkspaceActions(
  panel: HTMLElement, tools: HTMLElement, toggle: HTMLButtonElement,
  cards: ReturnType<typeof bindWorkspaceTabs>, workspace: PanelHandle,
  close: (pointer: boolean) => void
) {
  let groups: ReturnType<typeof bindDesktopWorkspace> | undefined
  const host = document.createElement('section')
  host.className = 'workspace-groups'
  host.hidden = true
  const back = document.createElement('button')
  back.type = 'button'
  back.className = 'workspace-tab workspace-return'
  back.textContent = 'К вкладкам'
  back.hidden = true
  const add = tools.querySelector<HTMLButtonElement>('.workspace-add-tab')
  const original = [...panel.querySelectorAll<HTMLElement>('.workspace-blank, .workspace-card-stack'),
    ...tools.querySelectorAll<HTMLElement>('.workspace-tabs, .workspace-add-tab')]

  const shown = new Set<string>()
  let origin: HTMLElement | null = null
  let owner = getActiveWorkspaceContext().sessionId
  function visible(open: boolean): void {
    if (panel.hasAttribute('data-grouped')) {
      if (open) shown.add(owner)
      else shown.delete(owner)
    }
    if (!open && matchMedia('(max-width: 629px)').matches && origin?.isConnected && panel.hasAttribute('data-grouped')) {
      origin.focus({ preventScroll: true })
      origin = null
    }
    host.hidden = !open || !panel.hasAttribute('data-grouped')
    if (host.hidden) {
      delete document.body.dataset.workDock
      document.body.removeAttribute('data-work-tray')
      document.body.removeAttribute('data-work-wide')
      document.body.style.removeProperty('--work-extent')
    }
    if (open) active().ensureDefaultTab()
  }
  function active() {
    return groups && !host.hidden ? groups : cards
  }
  function display(grouped: boolean): void {
    panel.toggleAttribute('data-grouped', grouped)
    tools.toggleAttribute('data-grouped', grouped)
    for (const element of original) element.inert = grouped
    back.hidden = !grouped
    if (workspace.isOpen()) visible(true)
    else workspace.setOpen(true)
  }
  function open() {
    if (!groups) {
      panel.append(host)
      tools.prepend(back)
      groups = bindDesktopWorkspace(host, close)
      owner = getActiveWorkspaceContext().sessionId
      subscribeWorkspaceContext(next => {
        if (next.sessionId === owner) return
        origin = null
        owner = next.sessionId
        if (!panel.hasAttribute('data-grouped') || document.body.dataset.section !== 'workspace') return
        workspace.setOpen(shown.has(owner) && !matchMedia('(max-width: 629px)').matches)
      })
      window.addEventListener('zipply:chat-deleted', event => shown.delete((event as CustomEvent<string>).detail))
      document.addEventListener('focusin', event => {
        if (event.target instanceof HTMLElement && event.target.closest('.composer, .chat-feed')) origin = event.target
      })
    }
    display(true)
    return groups
  }
  function returnToCards(): void {
    display(false)
    add?.focus({ preventScroll: true })
  }
  back.addEventListener('click', returnToCards)
  for (const button of [toggle, add]) {
    if (!button) continue
    const entries = () => panel.hasAttribute('data-grouped')
      ? [{ label: 'К вкладкам', icon: 'icon-panel', action: returnToCards }]
      : [{ label: 'Группы вкладок', icon: 'icon-layout', action: () => { open(); back.focus({ preventScroll: true }) } }]
    button.addEventListener('contextmenu', event => {
      event.preventDefault()
      showContextMenu(event, entries(), button)
    })
    button.addEventListener('keydown', event => {
      if (!(event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey)) return
      event.preventDefault()
      showButtonMenu(button, entries(), 'first')
    })
  }
  window.addEventListener('zipply:open-agent', event => {
    const card = (event as CustomEvent<HTMLElement>).detail
    if (card?.isConnected && card.closest('.chat-messages')) open().openAgentsTab(card)
  })
  window.addEventListener('zipply:open-activity', event => {
    const row = (event as CustomEvent<HTMLElement>).detail
    if (row?.isConnected && row.closest('.chat-messages')) open().openActivityTab(row)
  })
  window.addEventListener('zipply:reply-changes', event => {
    const row = (event as CustomEvent<HTMLElement>).detail
    if (row?.isConnected && row.closest('.chat-messages')) open().openReplyChanges(row)
  })
  return { visible, active }
}
