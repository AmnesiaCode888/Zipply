import { bindResizablePanel } from './panel-resize'
import { bindSectionSwitcher, type PanelHandle } from './section-switcher'
import { subscribeOpenWorkspaceFile, subscribeOpenWorkspaceSmartSearch, subscribeOpenWorkspaceTerminal } from './services/workspaceContext'
import { bindWorkspaceTabs } from './workspace-tabs'

const sidebar = document.querySelector<HTMLElement>('.sidebar')
const sidebarToggle = sidebar?.querySelector<HTMLButtonElement>('#sidebar-workspace')
const voiceToggle = sidebar?.querySelector<HTMLButtonElement>('#sidebar-voice')
const settingsTrigger = sidebar?.querySelector<HTMLButtonElement>('#sidebar-profile')
const chats = sidebar?.querySelector<HTMLElement>('#sidebar-chats')
const sidebarBody = sidebar?.querySelector<HTMLElement>('.sidebar-body')
const sidebarHandle = sidebarBody?.querySelector<HTMLElement>('.sidebar-resizer')
const collapsedActions = sidebar?.querySelector<HTMLElement>('.sidebar-collapsed-actions')
const sidebarExpand = collapsedActions?.querySelector<HTMLButtonElement>('.sidebar-expand')

let sidebarPanelHandle: PanelHandle | undefined
let syncCollapsedControlsFn: ((open: boolean) => void) | undefined

if (sidebar && sidebarToggle && chats && sidebarBody && sidebarHandle) {
  const syncCollapsedControls = (open: boolean): void => {
    const hideCollapsed = open || document.body.dataset.section === 'voice'
    if (collapsedActions) {
      collapsedActions.hidden = hideCollapsed
      collapsedActions.inert = hideCollapsed
    }
    if (hideCollapsed) sidebarExpand?.style.removeProperty('--expand-label-y')
  }
  syncCollapsedControlsFn = syncCollapsedControls

  const sidebarPanel = bindResizablePanel({
    host: sidebar,
    toggle: sidebarToggle,
    content: [chats],
    panel: sidebarBody,
    handle: sidebarHandle,
    side: 'left',
    storageKey: 'zipply_sidebar_width_v1',
    canToggle: () => document.body.dataset.section !== 'voice',
    onOpenChange: syncCollapsedControls
  })
  sidebarPanelHandle = sidebarPanel

  syncCollapsedControls(sidebarPanel.isOpen())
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

const workspace = document.querySelector<HTMLElement>('.chat-workspace')
const frame = workspace?.querySelector<HTMLElement>('.workspace-frame')
const workspaceToggle = frame?.querySelector<HTMLButtonElement>('#window-workspace')
const panel = frame?.querySelector<HTMLElement>('#workspace-panel')
const tools = frame?.querySelector<HTMLElement>('#workspace-tools')
const workspaceHandle = frame?.querySelector<HTMLElement>('.workspace-resizer')
const voiceHost = workspace?.querySelector<HTMLElement>('#voice-workspace')
const settingsHost = workspace?.querySelector<HTMLElement>('#settings-workspace')

let workspacePanelHandle: PanelHandle | undefined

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
      if (open) tabs.ensureDefaultTab()
    }
  })
  workspacePanelHandle = workspacePanel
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

if (sidebarToggle && voiceToggle && voiceHost) {
  bindSectionSwitcher({
    workspaceButton: sidebarToggle,
    voiceButton: voiceToggle,
    voiceHost,
    settingsButton: settingsTrigger,
    settingsHost,
    sidebarPanel: sidebarPanelHandle,
    workspacePanel: workspacePanelHandle,
    syncCollapsedActions: syncCollapsedControlsFn
  })
}
