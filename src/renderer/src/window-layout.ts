import { bindResizablePanel } from './panel-resize'
import { bindSectionSwitcher, type PanelHandle } from './section-switcher'
import { subscribeOpenWorkspaceFile, subscribeOpenWorkspaceSmartSearch, subscribeOpenWorkspaceTerminal } from './services/workspaceContext'
import { bindWorkspaceTabs } from './workspace-tabs'

const mobileLayoutQuery = window.matchMedia('(max-width: 629px)')

const sidebar = document.querySelector<HTMLElement>('.sidebar')
const sidebarBackdrop = sidebar?.querySelector<HTMLElement>('#sidebar-backdrop')
const sidebarToggle = sidebar?.querySelector<HTMLButtonElement>('#sidebar-workspace')
const voiceToggle = sidebar?.querySelector<HTMLButtonElement>('#sidebar-voice')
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
const voiceHost = workspace?.querySelector<HTMLElement>('#voice-workspace')
const pluginsHost = workspace?.querySelector<HTMLElement>('#plugins-workspace')
const settingsHost = workspace?.querySelector<HTMLElement>('#settings-workspace')
const voiceSoonHost = workspace?.querySelector<HTMLElement>('#voice-soon')
const mobileSettingsNavBtn = settingsHost?.querySelector<HTMLButtonElement>('#settings-mobile-nav')

let sidebarPanelHandle: PanelHandle | undefined
let workspacePanelHandle: PanelHandle | undefined
let syncCollapsedControlsFn: ((open: boolean) => void) | undefined
let syncSidebarContentFn: ((open: boolean, section?: string) => void) | undefined

const syncBackdrops = (): void => {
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
    const hideCollapsed = open || section === 'voice' || section === 'plugins'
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
    canToggle: () => document.body.dataset.section !== 'voice' && document.body.dataset.section !== 'plugins',
    onOpenChange: open => {
      if (open && mobileLayoutQuery.matches && workspacePanelHandle?.isOpen()) {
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
  let closePanel = (_fromPointer: boolean): void => {}
  const tabs = bindWorkspaceTabs(panel, tools, {
    onEmpty: fromPointer => closePanel(fromPointer)
  })
  const workspacePanel = bindResizablePanel({
    host: workspace,
    toggle: workspaceToggle,
    content: [panel, tools],
    panel: frame,
    handle: workspaceHandle,
    side: 'right',
    storageKey: 'zipply_workspace_width_v1',
    onOpenChange: open => {
      if (open) {
        tabs.ensureDefaultTab()
        if (mobileLayoutQuery.matches && sidebarPanelHandle?.isOpen()) {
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
  closePanel = fromPointer => {
    workspacePanel.setOpen(false)
    if (!fromPointer) workspaceToggle.focus({ preventScroll: true })
  }
  subscribeOpenWorkspaceFile(() => {
    workspacePanel.setOpen(true)
    tabs.openFilesTab()
  })
  subscribeOpenWorkspaceTerminal(() => {
    workspacePanel.setOpen(true)
    tabs.openTerminalTab()
  })
  subscribeOpenWorkspaceSmartSearch(() => {
    workspacePanel.setOpen(true)
    tabs.openFilesTab()
  })
  if (workspacePanel.isOpen()) tabs.ensureDefaultTab()
}

window.addEventListener('zipply:chat-selected', () => {
  if (mobileLayoutQuery.matches && sidebarPanelHandle?.isOpen()) {
    sidebarPanelHandle.setOpen(false)
  }
})

window.addEventListener('zipply:settings-tab-selected', () => {
  if (mobileLayoutQuery.matches && sidebarPanelHandle?.isOpen()) {
    sidebarPanelHandle.setOpen(false)
  }
})

mobileLayoutQuery.addEventListener('change', event => {
  if (event.matches && sidebarPanelHandle?.isOpen() && workspacePanelHandle?.isOpen()) {
    sidebarPanelHandle.setOpen(false)
  }
  syncCollapsedControlsFn?.(sidebarPanelHandle?.isOpen() ?? false)
  syncBackdrops()
})
syncBackdrops()

if (sidebarToggle && voiceToggle && voiceHost) {
  bindSectionSwitcher({
    workspaceButton: sidebarToggle,
    voiceButton: voiceToggle,
    voiceHost,
    voiceSoonHost,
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
