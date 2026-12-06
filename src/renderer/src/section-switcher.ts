import type { AppSection } from './voice/voice-types'
import type { VoiceWorkspaceHandle } from './voice/voice-view'

export interface PanelHandle {
  isOpen(): boolean
  setOpen(open: boolean): void
}

export interface SectionSwitcherOptions {
  workspaceButton: HTMLButtonElement
  voiceButton: HTMLButtonElement
  voiceHost: HTMLElement
  settingsButton?: HTMLButtonElement | null
  settingsHost?: HTMLElement | null
  sidebarPanel?: PanelHandle
  workspacePanel?: PanelHandle
  syncCollapsedActions?: (open: boolean) => void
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
    settingsButton,
    settingsHost,
    sidebarPanel,
    workspacePanel,
    syncCollapsedActions,
    onSectionChange
  } = options

  let activeSection: AppSection = 'workspace'
  let savedPanels = { sidebar: false, workspace: false }
  let voiceHandle: VoiceWorkspaceHandle | undefined
  let voiceLoadPromise: Promise<VoiceWorkspaceHandle> | undefined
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

  const syncSectionButtons = (section: AppSection): void => {
    const isVoice = section === 'voice'
    const isWorkspace = section === 'workspace'
    const isSettings = section === 'settings'
    workspaceButton.toggleAttribute('aria-current', isWorkspace)
    if (isWorkspace) workspaceButton.setAttribute('aria-current', 'page')
    voiceButton.toggleAttribute('aria-current', isVoice)
    if (isVoice) voiceButton.setAttribute('aria-current', 'page')
    voiceButton.setAttribute('aria-pressed', String(isVoice))
    settingsButton?.setAttribute('aria-pressed', String(isSettings))
    document.body.dataset.section = section
  }

  const setSection = async (next: AppSection): Promise<void> => {
    if (activeSection === next) return
    const previous = activeSection
    const sequence = ++switchSequence
    activeSection = next
    document.body.dataset.sectionAnimated = 'true'
    closeOpenPopovers()

    if (previous === 'workspace') {
      savedPanels = {
        sidebar: sidebarPanel?.isOpen() ?? false,
        workspace: workspacePanel?.isOpen() ?? false
      }
    }

    if (next === 'voice') {
      sidebarPanel?.setOpen(false)
      workspacePanel?.setOpen(false)
      setSettingsVisible(false)
      syncSectionButtons('voice')
      setWorkspaceViewsVisible(false)
      syncCollapsedActions?.(true)
      window.dispatchEvent(new CustomEvent('zipply:section-change', { detail: { section: 'voice' } }))
      onSectionChange?.('voice')

      const handle = await ensureVoiceHandle()
      if (sequence !== switchSequence || activeSection !== 'voice') return
      handle.activate()
      return
    }

    if (next === 'settings') {
      voiceHandle?.deactivate()
      workspacePanel?.setOpen(false)
      syncSectionButtons('settings')
      setWorkspaceViewsVisible(false)
      setSettingsVisible(true)
      syncCollapsedActions?.(sidebarPanel?.isOpen() ?? false)
      window.dispatchEvent(new CustomEvent('zipply:section-change', { detail: { section: 'settings' } }))
      onSectionChange?.('settings')
      return
    }

    voiceHandle?.deactivate()
    setSettingsVisible(false)
    syncSectionButtons('workspace')
    setWorkspaceViewsVisible(true)
    sidebarPanel?.setOpen(savedPanels.sidebar)
    workspacePanel?.setOpen(savedPanels.workspace)
    syncCollapsedActions?.(sidebarPanel?.isOpen() ?? false)
    window.dispatchEvent(new CustomEvent('zipply:section-change', { detail: { section: 'workspace' } }))
    onSectionChange?.('workspace')
  }

  syncSectionButtons('workspace')

  workspaceButton.addEventListener('click', () => {
    if (activeSection !== 'workspace') void setSection('workspace')
  })

  voiceButton.addEventListener('click', () => {
    void setSection(activeSection === 'voice' ? 'workspace' : 'voice')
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
