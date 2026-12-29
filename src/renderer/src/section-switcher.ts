import { initTrayBridge, updateTrayActiveSection } from './tray-bridge'
import { bindSettingsNavigation } from './settings/sheet'
import type { AppSection } from '../../shared/tray'
import type { PluginsWorkspaceHandle } from './plugins/plugins-view'

export interface PanelHandle {
  isOpen(): boolean
  setOpen(open: boolean): void
}

export interface SectionSwitcherOptions {
  workspaceButton: HTMLButtonElement
  pluginsButton?: HTMLButtonElement | null
  pluginsHost?: HTMLElement | null
  settingsButton?: HTMLButtonElement | null
  settingsHost?: HTMLElement | null
  sidebarPanel?: PanelHandle
  workspacePanel?: PanelHandle
  syncCollapsedActions?: (open: boolean) => void
  syncSidebarContent?: (open: boolean, section: AppSection) => void
  onSectionChange?: (section: AppSection) => void
}

const WORKSPACE_VIEW_SELECTORS = [
  '.chat-status',
  '#window-workspace',
  '.chat-feed',
  '.composer'
] as const

function closeOpenPopovers(): void {
  document.querySelectorAll<HTMLElement>(':popover-open').forEach(popover => {
    try {
      popover.hidePopover()
    } catch {
      // Ignore elements already closing or detached.
    }
  })
}

export function bindSectionSwitcher(options: SectionSwitcherOptions) {
  const {
    workspaceButton,
    pluginsButton,
    pluginsHost,
    settingsButton,
    settingsHost,
    sidebarPanel,
    workspacePanel,
    syncCollapsedActions,
    syncSidebarContent,
    onSectionChange
  } = options

  let activeSection: AppSection = 'workspace'
  let savedPanels = { sidebar: false, workspace: false }
  let pluginsHandle: PluginsWorkspaceHandle | undefined
  let pluginsLoadPromise: Promise<PluginsWorkspaceHandle> | undefined
  let switchSequence = 0
  const settings = settingsHost && bindSettingsNavigation(settingsHost, sidebarPanel)

  const workspaceElements = WORKSPACE_VIEW_SELECTORS
    .map(selector => document.querySelector<HTMLElement>(selector))
    .filter((element): element is HTMLElement => element !== null)

  const setWorkspaceViewsVisible = (visible: boolean): void => {
    for (const element of workspaceElements) {
      element.hidden = !visible
      element.inert = !visible
    }
  }

  const ensurePluginsHandle = (): Promise<PluginsWorkspaceHandle | null> => {
    if (!pluginsHost) return Promise.resolve(null)
    if (pluginsHandle) return Promise.resolve(pluginsHandle)
    if (!pluginsLoadPromise) {
      pluginsLoadPromise = import('./plugins/plugins-view').then(module => {
        pluginsHandle = module.mountPluginsWorkspace(pluginsHost)
        return pluginsHandle
      }).catch(error => {
        pluginsLoadPromise = undefined
        throw error
      })
    }
    return pluginsLoadPromise
  }

  const syncSectionButtons = (section: AppSection): void => {
    const isPlugins = section === 'plugins'
    const isWorkspace = section === 'workspace'
    const isSettings = section === 'settings'
    workspaceButton.toggleAttribute('aria-current', isWorkspace)
    if (isWorkspace) workspaceButton.setAttribute('aria-current', 'page')
    pluginsButton?.toggleAttribute('aria-current', isPlugins)
    if (isPlugins) pluginsButton?.setAttribute('aria-current', 'page')
    pluginsButton?.setAttribute('aria-pressed', String(isPlugins))
    settingsButton?.setAttribute('aria-pressed', String(isSettings))
    document.body.dataset.section = section
    updateTrayActiveSection(section)
  }

  const setSection = async (next: AppSection): Promise<void> => {
    if (activeSection === next) return
    const previous = activeSection
    const sequence = ++switchSequence
    if (next === 'settings') settings?.rememberFocus()
    activeSection = next
    document.body.dataset.sectionAnimated = 'true'
    closeOpenPopovers()
    if (previous === 'settings') settings?.hide()
    document.body.dataset.switchingSection = ''

    const isMobile = window.matchMedia('(max-width: 629px)').matches

    if (previous === 'workspace') {
      savedPanels = {
        sidebar: isMobile ? false : (sidebarPanel?.isOpen() ?? false),
        workspace: isMobile ? false : (workspacePanel?.isOpen() ?? false)
      }
    }

    if (next === 'plugins') {
      sidebarPanel?.setOpen(false)
      workspacePanel?.setOpen(false)
      syncSectionButtons('plugins')
      syncSidebarContent?.(false, 'plugins')
      setWorkspaceViewsVisible(false)
      syncCollapsedActions?.(true)
      delete document.body.dataset.switchingSection
      window.dispatchEvent(new CustomEvent('zipply:section-change', { detail: { section: 'plugins' } }))
      onSectionChange?.('plugins')

      const handle = await ensurePluginsHandle()
      if (!handle || sequence !== switchSequence || activeSection !== 'plugins') return
      await handle.activate()
      return
    }

    pluginsHandle?.deactivate()
    if (next === 'settings') {
      workspacePanel?.setOpen(false)
      syncSectionButtons('settings')
      sidebarPanel?.setOpen(!isMobile)
      syncSidebarContent?.(!isMobile, 'settings')
      syncCollapsedActions?.(!isMobile)
      setWorkspaceViewsVisible(false)
      settings?.show()
      delete document.body.dataset.switchingSection
      window.dispatchEvent(new CustomEvent('zipply:section-change', { detail: { section: next } }))
      onSectionChange?.(next)
      settings?.focus()
      return
    }

    syncSectionButtons('workspace')
    setWorkspaceViewsVisible(true)
    sidebarPanel?.setOpen(isMobile ? false : savedPanels.sidebar)
    syncSidebarContent?.(sidebarPanel?.isOpen() ?? false, 'workspace')
    workspacePanel?.setOpen(isMobile ? false : savedPanels.workspace)
    syncCollapsedActions?.(sidebarPanel?.isOpen() ?? false)
    delete document.body.dataset.switchingSection
    window.dispatchEvent(new CustomEvent('zipply:section-change', { detail: { section: 'workspace' } }))
    onSectionChange?.('workspace')
    if (previous === 'settings') settings?.restoreFocus()
  }

  initTrayBridge()
  syncSectionButtons('workspace')
  workspaceButton.addEventListener('click', () => {
    if (activeSection !== 'workspace') void setSection('workspace')
  })

  pluginsButton?.addEventListener('click', () => {
    void setSection(activeSection === 'plugins' ? 'workspace' : 'plugins')
  })

  window.addEventListener('zipply:set-section', event => {
    const next = (event as CustomEvent<{ section?: AppSection }>).detail?.section
    if (next) void setSection(next)
  })

  return {
    getSection: (): AppSection => activeSection,
    setSection
  }
}
