import { bindResizablePanel } from './panel-resize'
import { bindSectionSwitcher, type PanelHandle } from './section-switcher'
import {
  getActiveWorkspaceContext, subscribeWorkspaceContext, subscribeOpenWorkspaceFile, subscribeOpenWorkspaceTerminal
} from './services/workspaceContext'
import { bindWorkspaceTabs } from './workspace-tabs'

const mobileLayoutQuery = window.matchMedia('(max-width: 629px)')
// Two minimum panel widths, the chat column and their gutters need 830px.
const singlePanelQuery = window.matchMedia('(width < 830px)')

const sidebar = document.querySelector<HTMLElement>('.sidebar')
const sidebarBackdrop = sidebar?.querySelector<HTMLElement>('#sidebar-backdrop')
const sidebarToggle = sidebar?.querySelector<HTMLButtonElement>('#sidebar-workspace')
const pluginsToggle = sidebar?.querySelector<HTMLButtonElement>('#sidebar-plugins')
const settingsTrigger = sidebar?.querySelector<HTMLButtonElement>('#sidebar-profile')
const sectionsMain = sidebar?.querySelector<HTMLElement>('.sidebar-sections-main')
const sectionsSettings = sidebar?.querySelector<HTMLElement>('.sidebar-sections-settings')
const settingsSearchTrigger = sidebar?.querySelector<HTMLButtonElement>('#settings-search-trigger')
const settingsSearchInput = sidebar?.querySelector<HTMLInputElement>('#settings-search')
const chats = sidebar?.querySelector<HTMLElement>('#sidebar-chats')
const settingsNav = sidebar?.querySelector<HTMLElement>('#sidebar-settings-nav')
const sidebarBody = sidebar?.querySelector<HTMLElement>('.sidebar-body')
const sidebarHandle = sidebarBody?.querySelector<HTMLElement>('.sidebar-resizer')
const collapsedActions = sidebar?.querySelector<HTMLElement>('.sidebar-collapsed-actions')
const sidebarExpand = collapsedActions?.querySelector<HTMLButtonElement>('.sidebar-expand')

const workspace = document.querySelector<HTMLElement>('.chat-workspace')
const workspaceBackdrop = workspace?.querySelector<HTMLElement>('#workspace-backdrop')
const frame = workspace?.querySelector<HTMLElement>('.workspace-frame')
const workspaceToggle = frame?.querySelector<HTMLButtonElement>('#window-workspace')
const panel = frame?.querySelector<HTMLElement>('#workspace-panel')
const tools = frame?.querySelector<HTMLElement>('#workspace-tools')
const workspaceHandle = frame?.querySelector<HTMLElement>('.workspace-resizer')
const pluginsHost = workspace?.querySelector<HTMLElement>('#plugins-workspace')
const settingsHost = workspace?.querySelector<HTMLElement>('#settings-workspace')
const mobileSettingsNavBtn = settingsHost?.querySelector<HTMLButtonElement>('#settings-mobile-nav')

let sidebarPanelHandle: PanelHandle | undefined
let workspacePanelHandle: PanelHandle | undefined
let syncCollapsedControlsFn: ((open: boolean) => void) | undefined
let syncSidebarContentFn: ((open: boolean, section?: string) => void) | undefined

const syncBackdrops = (): void => {
  document.body.toggleAttribute('data-sidebar-open', Boolean(sidebarPanelHandle?.isOpen()))
  document.body.toggleAttribute('data-work-open', Boolean(workspacePanelHandle?.isOpen()))
  const isMobile = mobileLayoutQuery.matches
  if (sidebarBackdrop) {
    sidebarBackdrop.hidden = !(isMobile && Boolean(sidebarPanelHandle?.isOpen()))
  }
  if (workspaceBackdrop) {
    workspaceBackdrop.hidden = !(isMobile && Boolean(workspacePanelHandle?.isOpen()))
  }
}

if (sidebar && sidebarToggle && chats && sidebarBody && sidebarHandle) {
  const syncCollapsedControls = (open: boolean): void => {
    const section = document.body.dataset.section
    const hideCollapsed = open || section === 'plugins'
    if (collapsedActions) {
      collapsedActions.hidden = hideCollapsed
      collapsedActions.inert = hideCollapsed
    }
    sidebarBody.inert = mobileLayoutQuery.matches && !open
    if (hideCollapsed) sidebarExpand?.style.removeProperty('--expand-label-y')
  }
  syncCollapsedControlsFn = syncCollapsedControls

  const syncSidebarContent = (open: boolean, section = document.body.dataset.section || 'workspace'): void => {
    const isSettings = section === 'settings'
    const showChats = open && !isSettings
    const showSettings = open && isSettings
    if (!open) {
      sidebarBody.querySelectorAll<HTMLElement>(':popover-open').forEach(popover => popover.hidePopover())
    }
    if (sectionsMain) {
      sectionsMain.hidden = isSettings
      sectionsMain.inert = isSettings
    }
    if (sectionsSettings) {
      sectionsSettings.hidden = !isSettings
      sectionsSettings.inert = !isSettings
    }
    chats.hidden = !showChats
    chats.inert = !showChats
    if (settingsNav) {
      settingsNav.hidden = !showSettings
      settingsNav.inert = !showSettings
    }
  }
  syncSidebarContentFn = syncSidebarContent

  const sidebarPanel = bindResizablePanel({
    host: sidebar,
    toggle: sidebarToggle,
    content: [],
    panel: sidebarBody,
    handle: sidebarHandle,
    side: 'left',
    storageKey: 'zipply_sidebar_width_v1',
    canToggle: () => document.body.dataset.section !== 'plugins',
    onOpenChange: open => {
      if (open && singlePanelQuery.matches && workspacePanelHandle?.isOpen()) {
        workspacePanelHandle.setOpen(false)
      }
      syncSidebarContent(open)
      syncCollapsedControls(open)
      syncBackdrops()
    }
  })
  sidebarPanelHandle = sidebarPanel

  syncSidebarContent(sidebarPanel.isOpen())
  syncCollapsedControls(sidebarPanel.isOpen())
  mobileSettingsNavBtn?.addEventListener('click', () => {
    sidebarPanel.setOpen(true)
    settingsNav?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus()
  })
  settingsSearchTrigger?.addEventListener('click', () => {
    sidebarPanel.setOpen(true)
    requestAnimationFrame(() => {
      settingsSearchInput?.focus()
    })
  })
  settingsSearchInput?.addEventListener('focus', () => {
    if (!sidebarPanel.isOpen()) {
      sidebarPanel.setOpen(true)
    }
  })
  sidebarBackdrop?.addEventListener('click', () => {
    sidebarPanel.setOpen(false)
    const opener = document.body.dataset.section === 'settings' ? mobileSettingsNavBtn : sidebarToggle
    opener?.focus({ preventScroll: true })
  })
  sidebarExpand?.addEventListener('click', event => {
    sidebarPanel.setOpen(true)
    if (event.detail === 0) sidebarToggle.focus({ preventScroll: true })
  })
  sidebarExpand?.addEventListener('pointerenter', event => {
    const rect = sidebarExpand.getBoundingClientRect()
    if (rect.height <= 0) return
    const topMargin = Math.min(58, rect.height / 2)
    const bottomMargin = Math.min(28, rect.height / 2)
    const y = Math.max(topMargin, Math.min(rect.height - bottomMargin, event.clientY - rect.top))
    sidebarExpand.style.setProperty('--expand-label-y', `${Math.round(y)}px`)
  })
  sidebarExpand?.addEventListener('focus', () => {
    if (!sidebarExpand.matches(':hover')) {
      sidebarExpand.style.removeProperty('--expand-label-y')
    }
  })
}

if (workspace && frame && workspaceToggle && panel && tools && workspaceHandle) {
  const tabs = bindWorkspaceTabs(panel, tools, {
    onEmpty(fromPointer) {
      workspacePanel.setOpen(false)
      if (!fromPointer) workspaceToggle.focus({ preventScroll: true })
    }
  })
  const chatPanels = new Set<string>()
  let owner = getActiveWorkspaceContext().sessionId
  const workspacePanel = bindResizablePanel({
    host: workspace,
    toggle: workspaceToggle,
    content: [panel, tools],
    panel: frame,
    handle: workspaceHandle,
    side: 'right',
    storageKey: 'zipply_workspace_width_v1',
    onOpenChange: open => {
      if (!open) chatPanels.delete(owner)
      else {
        tabs.ensureDefaultTab()
        if (singlePanelQuery.matches && sidebarPanelHandle?.isOpen()) {
          sidebarPanelHandle.setOpen(false)
        }
      }
      syncBackdrops()
    }
  })
  workspacePanelHandle = workspacePanel
  workspaceBackdrop?.addEventListener('click', () => {
    workspacePanel.setOpen(false)
  })
  // Panels opened from a chat follow that chat. A manually opened panel stays open.
  subscribeWorkspaceContext(next => {
    if (next.sessionId === owner) return
    const leavingChatPanel = chatPanels.has(owner)
    owner = next.sessionId
    if (document.body.dataset.section !== 'workspace' || (!leavingChatPanel && !chatPanels.has(owner))) return
    workspacePanel.setOpen(chatPanels.has(owner) && !mobileLayoutQuery.matches)
  })
  window.addEventListener('zipply:chat-deleted', event => {
    chatPanels.delete((event as CustomEvent<string>).detail)
  })
  const fromChat = (event: Event, show: (row: HTMLElement) => void): void => {
    const row = (event as CustomEvent<HTMLElement>).detail
    if (!(row instanceof HTMLElement) || !row.isConnected || !row.closest('.chat-messages')) return
    if (!workspacePanel.isOpen()) chatPanels.add(owner)
    workspacePanel.setOpen(true)
    show(row)
  }
  window.addEventListener('zipply:open-agent', event => fromChat(event, tabs.openAgentsTab))
  window.addEventListener('zipply:open-activity', event => fromChat(event, tabs.openActivityTab))
  window.addEventListener('zipply:reply-changes', event => fromChat(event, tabs.openReplyChanges))
  subscribeOpenWorkspaceFile(() => {
    workspacePanel.setOpen(true)
    tabs.openFilesTab()
  })
  subscribeOpenWorkspaceTerminal(() => {
    workspacePanel.setOpen(true)
    tabs.openTerminalTab()
  })
  if (workspacePanel.isOpen()) tabs.ensureDefaultTab()
}

// At phone widths the backdrop covers the underlying controls. Keyboard
// focus must stay in the same accessible area as pointer input.
const drawerOpen = (): boolean => mobileLayoutQuery.matches && Boolean(sidebarPanelHandle?.isOpen()) &&
  document.body.dataset.section !== 'plugins' && !document.body.dataset.overlay && document.body.dataset.authGate !== 'true'
document.addEventListener('focusin', event => {
  if (drawerOpen() && event.target instanceof Element && event.target.closest('.chat-feed, .composer, .window-header, .settings-workspace') &&
      !event.target.closest('dialog[open], :popover-open, .zipply-context-menu')) {
    const target = document.body.dataset.section === 'settings' ? settingsSearchInput : sidebarToggle
    target?.focus({ preventScroll: true })
  }
})
window.addEventListener('keydown', event => {
  if (!mobileLayoutQuery.matches || event.defaultPrevented || event.isComposing || document.body.dataset.overlay ||
      document.querySelector('dialog[open], :popover-open, .zipply-context-menu')) return
  if (event.key === 'Escape' && drawerOpen() && document.body.dataset.section !== 'settings') {
    event.preventDefault()
    sidebarPanelHandle?.setOpen(false)
    sidebarToggle?.focus({ preventScroll: true })
  } else if (event.key === 'Escape' && workspacePanelHandle?.isOpen() &&
      !(event.target as Element)?.closest?.('.xterm, .ws-editor')) {
    event.preventDefault()
    workspacePanelHandle.setOpen(false)
    workspaceToggle?.focus({ preventScroll: true })
  } else if (event.key === 'Tab' && drawerOpen() && sidebar) {
    const targets = [...sidebar.querySelectorAll<HTMLElement>('button:enabled, input:enabled, [tabindex="0"]')]
      .filter(el => el.tabIndex >= 0 && !el.closest('[hidden], [inert]') && el.getClientRects().length > 0)
    if (targets.length && document.activeElement === (event.shiftKey ? targets[0] : targets.at(-1))) {
      event.preventDefault()
      ;(event.shiftKey ? targets.at(-1) : targets[0])?.focus()
    }
  }
})

window.addEventListener('zipply:chat-selected', () => {
  if (mobileLayoutQuery.matches && sidebarPanelHandle?.isOpen()) {
    sidebarPanelHandle.setOpen(false)
  }
})

singlePanelQuery.addEventListener('change', event => {
  if (event.matches && sidebarPanelHandle?.isOpen() && workspacePanelHandle?.isOpen()) {
    sidebarPanelHandle.setOpen(false)
  }
})

window.addEventListener('zipply:settings-tab-selected', () => {
  if (mobileLayoutQuery.matches && sidebarPanelHandle?.isOpen()) {
    sidebarPanelHandle.setOpen(false)
    mobileSettingsNavBtn?.focus({ preventScroll: true })
  }
})

mobileLayoutQuery.addEventListener('change', () => {
  if (document.body.dataset.section === 'settings') sidebarPanelHandle?.setOpen(!mobileLayoutQuery.matches)
  syncCollapsedControlsFn?.(sidebarPanelHandle?.isOpen() ?? false)
  syncBackdrops()
})
syncBackdrops()

if (sidebarToggle) {
  bindSectionSwitcher({
    workspaceButton: sidebarToggle,
    pluginsButton: pluginsToggle,
    pluginsHost,
    settingsButton: settingsTrigger,
    settingsHost,
    sidebarPanel: sidebarPanelHandle,
    workspacePanel: workspacePanelHandle,
    syncCollapsedActions: syncCollapsedControlsFn,
    syncSidebarContent: syncSidebarContentFn
  })
}
