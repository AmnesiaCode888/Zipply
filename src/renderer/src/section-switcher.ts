import { loadSettings, SETTINGS_CHANGED_EVENT } from './services/settingsService'
import { initTrayBridge, updateTrayActiveSection, updateTrayVoiceSnapshot } from './tray-bridge'
import type { AppSection } from './voice/voice-types'
import type { VoiceWorkspaceHandle } from './voice/voice-view'
import type { PluginsWorkspaceHandle } from './plugins/plugins-view'

export interface PanelHandle {
  isOpen(): boolean
  setOpen(open: boolean): void
}

export interface SectionSwitcherOptions {
  workspaceButton: HTMLButtonElement
  voiceButton: HTMLButtonElement
  voiceHost: HTMLElement
  /** When set, the voice section shows this placeholder instead of the real voice view. */
  voiceSoonHost?: HTMLElement | null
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
    voiceButton,
    voiceHost,
    voiceSoonHost,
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
  let voiceHandle: VoiceWorkspaceHandle | undefined
  let voiceLoadPromise: Promise<VoiceWorkspaceHandle> | undefined
  let pluginsHandle: PluginsWorkspaceHandle | undefined
  let pluginsLoadPromise: Promise<PluginsWorkspaceHandle> | undefined
  let switchSequence = 0

  const workspaceElements = WORKSPACE_VIEW_SELECTORS
    .map(selector => document.querySelector<HTMLElement>(selector))
    .filter((element): element is HTMLElement => element !== null)

  const setWorkspaceViewsVisible = (visible: boolean): void => {
    for (const element of workspaceElements) {
      element.hidden = !visible
      element.inert = !visible
    }
  }

  const voiceLocked = Boolean(voiceSoonHost)

  const setVoiceSoonVisible = (visible: boolean): void => {
    if (!voiceSoonHost) return
    voiceSoonHost.hidden = !visible
    voiceSoonHost.inert = !visible
  }

  const setSettingsVisible = (visible: boolean): void => {
    if (!settingsHost) return
    settingsHost.hidden = !visible
    settingsHost.inert = !visible
  }

  const ensureVoiceHandle = (): Promise<VoiceWorkspaceHandle> => {
    if (voiceHandle) return Promise.resolve(voiceHandle)
    if (!voiceLoadPromise) {
      voiceLoadPromise = import('./voice/voice-view').then(module => {
        voiceHandle = module.mountVoiceWorkspace(voiceHost)
        return voiceHandle
      })
    }
    return voiceLoadPromise
  }

  const ensurePluginsHandle = (): Promise<PluginsWorkspaceHandle | null> => {
    if (!pluginsHost) return Promise.resolve(null)
    if (pluginsHandle) return Promise.resolve(pluginsHandle)
    if (!pluginsLoadPromise) {
      pluginsLoadPromise = import('./plugins/plugins-view').then(module => {
        pluginsHandle = module.mountPluginsWorkspace(pluginsHost)
        return pluginsHandle
      })
    }
    return pluginsLoadPromise
  }

  const syncSectionButtons = (section: AppSection): void => {
    const isVoice = section === 'voice'
    const isPlugins = section === 'plugins'
    const isWorkspace = section === 'workspace'
    const isSettings = section === 'settings'
    workspaceButton.toggleAttribute('aria-current', isWorkspace)
    if (isWorkspace) workspaceButton.setAttribute('aria-current', 'page')
    voiceButton.toggleAttribute('aria-current', isVoice)
    if (isVoice) voiceButton.setAttribute('aria-current', 'page')
    voiceButton.setAttribute('aria-pressed', String(isVoice))
    pluginsButton?.toggleAttribute('aria-current', isPlugins)
    if (isPlugins) pluginsButton?.setAttribute('aria-current', 'page')
    pluginsButton?.setAttribute('aria-pressed', String(isPlugins))
    settingsButton?.setAttribute('aria-pressed', String(isSettings))
    document.body.dataset.section = section
    updateTrayActiveSection(section)
  }

  const canRunBackgroundVoice = (): boolean => {
    if (typeof window === 'undefined' || !window.api?.voice) return false
    if (document.body.hasAttribute('data-auth-gate')) return false
    return loadSettings().backgroundVoiceEnabled
  }

  const syncBackgroundVoice = async (): Promise<void> => {
    if (voiceLocked) return
    if (typeof window === 'undefined' || !window.api?.voice) return
    if (document.body.hasAttribute('data-auth-gate')) {
      voiceHandle?.deactivate({ keepListening: false })
      updateTrayVoiceSnapshot({
        status: 'needs_auth',
        micMuted: false,
        speakerMuted: false,
        backgroundEnabled: loadSettings().backgroundVoiceEnabled,
        wakePhrase: 'Jarvis'
      })
      return
    }
    if (activeSection === 'voice') return
    if (loadSettings().backgroundVoiceEnabled) {
      const handle = await ensureVoiceHandle()
      if (document.body.dataset.section === 'voice' || !canRunBackgroundVoice()) return
      handle.activate({ background: true })
    } else {
      voiceHandle?.deactivate({ keepListening: false })
    }
  }

  const setSection = async (next: AppSection): Promise<void> => {
    if (activeSection === next) return
    const previous = activeSection
    const sequence = ++switchSequence
    activeSection = next
    document.body.dataset.sectionAnimated = 'true'
    closeOpenPopovers()

    const isMobile = window.matchMedia('(max-width: 629px)').matches

    if (previous === 'workspace') {
      savedPanels = {
        sidebar: isMobile ? false : (sidebarPanel?.isOpen() ?? false),
        workspace: isMobile ? false : (workspacePanel?.isOpen() ?? false)
      }
    }

    if (next === 'voice') {
      sidebarPanel?.setOpen(false)
      workspacePanel?.setOpen(false)
      pluginsHandle?.deactivate()
      setSettingsVisible(false)
      syncSectionButtons('voice')
      syncSidebarContent?.(false, 'voice')
      setWorkspaceViewsVisible(false)
      syncCollapsedActions?.(true)
      window.dispatchEvent(new CustomEvent('zipply:section-change', { detail: { section: 'voice' } }))
      onSectionChange?.('voice')

      if (voiceLocked) {
        setVoiceSoonVisible(true)
        return
      }

      const handle = await ensureVoiceHandle()
      if (sequence !== switchSequence || activeSection !== 'voice') return
      handle.activate({ background: false })
      return
    }

    setVoiceSoonVisible(false)

    if (next === 'plugins') {
      voiceHandle?.deactivate({ keepListening: canRunBackgroundVoice() })
      sidebarPanel?.setOpen(false)
      workspacePanel?.setOpen(false)
      setSettingsVisible(false)
      syncSectionButtons('plugins')
      syncSidebarContent?.(false, 'plugins')
      setWorkspaceViewsVisible(false)
      syncCollapsedActions?.(true)
      window.dispatchEvent(new CustomEvent('zipply:section-change', { detail: { section: 'plugins' } }))
      onSectionChange?.('plugins')

      const handle = await ensurePluginsHandle()
      if (!handle || sequence !== switchSequence || activeSection !== 'plugins') return
      await handle.activate()
      return
    }

    pluginsHandle?.deactivate()

    if (next === 'settings') {
      voiceHandle?.deactivate({ keepListening: canRunBackgroundVoice() })
      workspacePanel?.setOpen(false)
      syncSectionButtons('settings')
      sidebarPanel?.setOpen(!isMobile)
      syncSidebarContent?.(sidebarPanel?.isOpen() ?? false, 'settings')
      setWorkspaceViewsVisible(false)
      setSettingsVisible(true)
      syncCollapsedActions?.(sidebarPanel?.isOpen() ?? false)
      window.dispatchEvent(new CustomEvent('zipply:section-change', { detail: { section: 'settings' } }))
      onSectionChange?.('settings')
      return
    }

    voiceHandle?.deactivate({ keepListening: canRunBackgroundVoice() })
    setSettingsVisible(false)
    syncSectionButtons('workspace')
    setWorkspaceViewsVisible(true)
    sidebarPanel?.setOpen(isMobile ? false : savedPanels.sidebar)
    syncSidebarContent?.(sidebarPanel?.isOpen() ?? false, 'workspace')
    workspacePanel?.setOpen(isMobile ? false : savedPanels.workspace)
    syncCollapsedActions?.(sidebarPanel?.isOpen() ?? false)
    window.dispatchEvent(new CustomEvent('zipply:section-change', { detail: { section: 'workspace' } }))
    onSectionChange?.('workspace')
  }

  initTrayBridge()
  syncSectionButtons('workspace')
  window.addEventListener('zipply:auth-gate-changed', () => {
    void syncBackgroundVoice()
  })
  window.addEventListener(SETTINGS_CHANGED_EVENT, () => {
    void syncBackgroundVoice()
  })
  if (typeof window !== 'undefined' && window.api?.voice && !window.api?.auth?.getState) {
    void syncBackgroundVoice()
  }

  workspaceButton.addEventListener('click', () => {
    if (activeSection !== 'workspace') void setSection('workspace')
  })

  voiceButton.addEventListener('click', () => {
    void setSection(activeSection === 'voice' ? 'workspace' : 'voice')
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
