import { loadSettings, saveSettings, type AppSettings } from './services/settingsService'
import {
  bindSecretToggles,
  closeAllSettingsDropdowns,
  initDropdownGlobalDismiss,
  type SettingsStatusState
} from './settings/settings-controls'
import { bindSettingsSearch } from './settings/settings-search'
import { mountAccountSection } from './settings/sections/account'
import { mountAgentTerminalSection } from './settings/sections/agent-terminal'
import { mountProvidersModelsSection } from './settings/sections/providers-models'
import { mountSystemDataSection } from './settings/sections/system-data'

const PANEL_META: Record<string, { title: string; subtitle: string }> = {
  account: { title: 'Аккаунт', subtitle: 'Профиль Zipply, лимиты использования и режим подключения' },
  general: { title: 'Основные', subtitle: 'Оформление интерфейса и поведение диалогов' },
  providers: { title: 'Провайдер и модели', subtitle: 'Подключение к API, роли моделей и веб-поиск' },
  voice: { title: 'Голос', subtitle: 'Распознавание речи с микрофона и озвучка ответов' },
  agent: { title: 'Агент', subtitle: 'Права действий, личный промпт и индекс кода' },
  terminal: { title: 'Терминал', subtitle: 'Оболочка, шрифты и поведение встроенного терминала' },
  data: { title: 'Система', subtitle: 'Локальное хранилище, отладка и обновления' }
}

const PANEL_ALIASES: Record<string, string> = {
  router: 'providers',
  models: 'providers'
}

const workspace = document.querySelector<HTMLElement>('#settings-workspace')
const trigger = document.querySelector<HTMLButtonElement>('#sidebar-profile')

if (workspace && trigger) {
  const backButton = workspace.querySelector<HTMLButtonElement>('#settings-back')
  const heading = workspace.querySelector<HTMLElement>('.settings-panel-heading')
  const subtitle = workspace.querySelector<HTMLElement>('#settings-panel-subtitle')
  const content = workspace.querySelector<HTMLElement>('.settings-content')
  const status = workspace.querySelector<HTMLElement>('.settings-status')
  const tabs = [...workspace.querySelectorAll<HTMLButtonElement>('.settings-tab')]
  const panels = [...workspace.querySelectorAll<HTMLElement>('.settings-panel')]
  const routerSaveButton = workspace.querySelector<HTMLButtonElement>('#settings-router-save')
  const autoTitleSwitch = workspace.querySelector<HTMLButtonElement>('[data-setting="autoTitle"]')
  const searchInput = workspace.querySelector<HTMLInputElement>('#settings-search')
  const searchClear = workspace.querySelector<HTMLButtonElement>('#settings-search-clear')
  const searchEmpty = workspace.querySelector<HTMLElement>('#settings-search-empty')

  let appSettings: AppSettings = loadSettings()
  let activePanel = 'general'
  let pendingPanel = 'general'

  const isOpen = (): boolean => !workspace.hidden

  const showStatus = (message: string, state: SettingsStatusState = 'neutral'): void => {
    if (!status) return
    status.textContent = message
    status.dataset.state = state
  }

  bindSecretToggles(workspace)
  initDropdownGlobalDismiss(workspace)

  const selectTab = (rawPanelId: string, moveFocus = false): void => {
    const panelId = PANEL_ALIASES[rawPanelId] ?? rawPanelId
    const meta = PANEL_META[panelId]
    if (!meta) return
    activePanel = panelId
    for (const tab of tabs) {
      const selected = tab.dataset.panel === panelId
      tab.setAttribute('aria-selected', String(selected))
      tab.tabIndex = selected ? 0 : -1
      if (selected && moveFocus) tab.focus()
    }
    for (const panel of panels) {
      panel.hidden = panel.id !== `settings-panel-${panelId}`
    }
    if (heading) heading.textContent = meta.title
    if (subtitle) subtitle.textContent = meta.subtitle
    if (routerSaveButton) {
      routerSaveButton.hidden = panelId !== 'providers' && panelId !== 'voice'
    }
    if (content) content.scrollTop = 0
  }

  const search = bindSettingsSearch({
    input: searchInput,
    clearButton: searchClear,
    panels,
    emptyState: searchEmpty,
    heading,
    subtitle,
    onRestoreTab: () => selectTab(activePanel)
  })

  const systemData = mountSystemDataSection({
    root: workspace,
    getAppSettings: () => appSettings,
    setAppSettings: next => {
      appSettings = next
    },
    showStatus,
    onResetAll: () => {
      agentTerminal.resetPromptDisplay()
      const defaultSwatch = workspace.querySelector<HTMLButtonElement>('.appearance-swatch[data-accent="#0088ff"]')
      if (defaultSwatch && defaultSwatch.ariaPressed !== 'true') defaultSwatch.click()
      const autoScale = workspace.querySelector<HTMLButtonElement>('.appearance-auto')
      if (autoScale && !autoScale.disabled && autoScale.ariaPressed !== 'true') autoScale.click()
      syncGeneralControls()
      agentTerminal.sync()
      systemData.refreshStorageSize()
      void systemData.refreshDebugStatus()
    },
    onCodeContextCleared: () => agentTerminal.syncCodeContext()
  })

  const agentTerminal = mountAgentTerminalSection({
    root: workspace,
    getAppSettings: () => appSettings,
    setAppSettings: next => {
      appSettings = next
    },
    showStatus,
    onStorageChanged: () => {
      if (isOpen()) systemData.refreshStorageSize()
    }
  })

  const providersModels = mountProvidersModelsSection({
    root: workspace,
    isOpen,
    showStatus,
    onStorageChanged: () => systemData.refreshStorageSize(),
    onCodeContextChanged: () => {
      void agentTerminal.syncCodeContext()
    }
  })

  const accountSection = mountAccountSection({
    root: workspace,
    showStatus,
    onModeChanged: () => {
      void providersModels.refresh()
      systemData.refreshStorageSize()
    }
  })

  const syncGeneralControls = (): void => {
    autoTitleSwitch?.setAttribute('aria-checked', String(appSettings.autoTitle))
  }

  const syncAllOnOpen = (initialPanel?: string): void => {
    appSettings = loadSettings()
    syncGeneralControls()
    agentTerminal.sync()
    systemData.refreshStorageSize()
    void systemData.refreshDebugStatus()
    void agentTerminal.syncCodeContext()
    void providersModels.refresh()
    void accountSection.refresh()
    showStatus('')
    search.clear()
    selectTab(initialPanel || pendingPanel || 'general')
    pendingPanel = 'general'
  }

  const openSettings = (panel = 'general'): void => {
    pendingPanel = PANEL_ALIASES[panel] ?? panel
    if (isOpen()) {
      search.clear()
      selectTab(pendingPanel)
      systemData.refreshStorageSize()
      return
    }
    window.dispatchEvent(new CustomEvent('zipply:set-section', { detail: { section: 'settings' } }))
  }

  const closeSettings = (): void => {
    if (!isOpen()) return
    closeAllSettingsDropdowns()
    window.dispatchEvent(new CustomEvent('zipply:set-section', { detail: { section: 'workspace' } }))
  }

  trigger.addEventListener('click', () => {
    if (isOpen()) closeSettings()
    else openSettings('general')
  })

  backButton?.addEventListener('click', closeSettings)

  window.addEventListener('zipply:open-settings', event => {
    const detail = (event as CustomEvent<{ panel?: string }>).detail
    openSettings(detail?.panel || 'general')
  })

  window.addEventListener('zipply:section-change', event => {
    const section = (event as CustomEvent<{ section?: string }>).detail?.section
    if (section === 'settings') {
      syncAllOnOpen(pendingPanel)
    } else {
      closeAllSettingsDropdowns()
      search.clear()
    }
  })

  window.addEventListener('zipply:stt-models-changed', () => {
    providersModels.refreshSttIfVisible()
  })

  window.addEventListener('keydown', event => {
    if (!isOpen() || event.key !== 'Escape' || event.defaultPrevented) return
    if (search.isActive()) {
      event.preventDefault()
      search.clear()
      return
    }
    const target = event.target as HTMLElement | null
    if (target && target.matches('input, textarea')) {
      target.blur()
      return
    }
    event.preventDefault()
    closeSettings()
  })

  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      search.clear()
      if (tab.dataset.panel) selectTab(tab.dataset.panel)
    })
    tab.addEventListener('keydown', event => {
      const index = tabs.indexOf(tab)
      if (index < 0) return
      let nextIndex = -1
      if (event.key === 'ArrowDown' || event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length
      else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length
      else if (event.key === 'Home') nextIndex = 0
      else if (event.key === 'End') nextIndex = tabs.length - 1
      if (nextIndex < 0) return
      event.preventDefault()
      const panelId = tabs[nextIndex]?.dataset.panel
      if (panelId) {
        search.clear()
        selectTab(panelId, true)
      }
    })
  }

  autoTitleSwitch?.addEventListener('click', () => {
    appSettings = { ...appSettings, autoTitle: !appSettings.autoTitle }
    saveSettings(appSettings)
    syncGeneralControls()
    showStatus(appSettings.autoTitle ? 'Автоназвания чатов включены' : 'Автоназвания чатов отключены', 'neutral')
  })

  syncGeneralControls()
  agentTerminal.sync()
  systemData.refreshStorageSize()
  void systemData.refreshDebugStatus()
  void agentTerminal.syncCodeContext()
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('error', event => {
    window.api?.debug?.log(
      'window_error',
      {
        message: event.message,
        filename: event.filename,
        lineno: event.lineno,
        colno: event.colno
      },
      'error'
    )
  })
  window.addEventListener('unhandledrejection', event => {
    const reason =
      event.reason instanceof Error
        ? { name: event.reason.name, message: event.reason.message, stack: event.reason.stack }
        : String(event.reason)
    window.api?.debug?.log('unhandled_rejection', { reason }, 'error')
  })
}
