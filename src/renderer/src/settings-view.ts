import { DEFAULT_ACCENT } from '../../shared/appearanceSettings'
import { rollText } from './text-reel'
import { loadSettings, saveSettings, SETTINGS_CHANGED_EVENT, type AppSettings } from './services/settingsService'
import {
  bindSecretToggles,
  hideSecrets,
  closeAllSettingsDropdowns,
  initDropdownGlobalDismiss,
  type SettingsStatusState
} from './settings/settings-controls'
import { bindSettingsSearch } from './settings/settings-search'
import { mountAccountSection } from './settings/sections/account'
import { mountAgentTerminalSection } from './settings/sections/agent-terminal'
import { mountProvidersModelsSection } from './settings/sections/providers-models'
import { mountSystemDataSection } from './settings/sections/system-data'
import { mountTelegramSection } from './settings/sections/telegram'

const PANEL_META: Record<string, { title: string }> = {
  account: { title: 'Аккаунт' },
  general: { title: 'Общие' },
  themes: { title: 'Оформление' },
  providers: { title: 'Модели' },
  voice: { title: 'Голос' },
  agent: { title: 'Агент' },
  terminal: { title: 'Терминал' },
  telegram: { title: 'Telegram' },
  data: { title: 'Система' }
}

const PANEL_ALIASES: Record<string, string> = {
  router: 'providers',
  models: 'providers',
  appearance: 'themes'
}

const workspace = document.querySelector<HTMLElement>('#settings-workspace')
const sidebar = document.querySelector<HTMLElement>('.sidebar')
const settingsNav = document.querySelector<HTMLElement>('#sidebar-settings-nav')
const trigger = document.querySelector<HTMLButtonElement>('#sidebar-profile')

if (workspace && trigger) {
  const topbar = workspace.querySelector<HTMLElement>('.settings-topbar')
  const backButton = workspace.querySelector<HTMLButtonElement>('#settings-back')
  const topbarLabel = workspace.querySelector<HTMLElement>('#settings-topbar-label')
  const sidebarBackButton = (sidebar ?? document).querySelector<HTMLButtonElement>('#settings-back-sidebar')
  const heading = workspace.querySelector<HTMLElement>('.settings-panel-heading')
  const subtitle = workspace.querySelector<HTMLElement>('#settings-panel-subtitle')
  const content = workspace.querySelector<HTMLElement>('.settings-content')
  // Only ordinary preferences opt into full-row toggling. Consent and account
  // controls still require a direct click on their own button.
  content?.addEventListener('click', event => {
    const target = event.target
    if (!(target instanceof Element) || event.defaultPrevented || target.closest('button, input, select, textarea, a, label')) return
    if (window.getSelection()?.isCollapsed === false) return
    const toggle = target.closest('.settings-row')?.querySelector<HTMLButtonElement>(
      ':scope > .settings-switch:is([data-setting], [data-style]):enabled'
    )
    if (!toggle) return
    toggle.focus({ preventScroll: true })
    toggle.click()
  })
  const status = workspace.querySelector<HTMLElement>('.settings-status')
  const tabs = [...(settingsNav ?? document).querySelectorAll<HTMLButtonElement>('.settings-tab')]
  const panels = [...workspace.querySelectorAll<HTMLElement>('.settings-panel')]
  for (const tab of tabs) {
    const label = tab.querySelector<HTMLElement>('span:last-child')
    const meta = PANEL_META[tab.dataset.panel ?? '']
    if (label && meta) label.textContent = meta.title
  }
  const routerSaveButton = workspace.querySelector<HTMLButtonElement>('#settings-router-save')
  const searchInput = document.querySelector<HTMLInputElement>('#settings-search')
  const searchClear = document.querySelector<HTMLButtonElement>('#settings-search-clear')
  const searchEmpty = workspace.querySelector<HTMLElement>('#settings-search-empty')

  let appSettings: AppSettings = loadSettings()
  let activePanel = 'account'
  let suspended = false
  let pendingPanel = 'account'

  const isOpen = (): boolean => !workspace.hidden

  let statusTimer: number | undefined
  const showStatus = (message: string, state: SettingsStatusState = 'neutral'): void => {
    if (!status) return
    window.clearTimeout(statusTimer)
    status.textContent = message
    status.dataset.state = state
    if (message && state !== 'error') {
      statusTimer = window.setTimeout(() => {
        status.textContent = ''
        status.dataset.state = 'neutral'
      }, 2400)
    }
  }

  bindSecretToggles(workspace)
  window.addEventListener('blur', () => hideSecrets(workspace))
  initDropdownGlobalDismiss(workspace)

  const measureTopbarPill = (): void => {
    if (!topbar || !topbarLabel || workspace.hidden || topbar.getClientRects().length === 0) return
    const target = topbarLabel.querySelector<HTMLElement>('.text-reel-value:last-child') ?? topbarLabel
    const range = document.createRange()
    range.selectNodeContents(target)
    const textWidth = range.getBoundingClientRect().width
    if (textWidth <= 0) return
    const style = getComputedStyle(topbar)
    const padding = parseFloat(style.paddingInlineStart) + parseFloat(style.paddingInlineEnd)
    const closeWidth = backButton ? backButton.getBoundingClientRect().width || 36 : 0
    const gap = parseFloat(style.columnGap || style.gap || '0') || 0
    const labelStyle = getComputedStyle(topbarLabel)
    const labelPad = parseFloat(labelStyle.paddingInlineEnd) || 0
    topbar.style.setProperty('--settings-topbar-width', `${Math.ceil(textWidth + labelPad + closeWidth + gap + padding)}px`)
  }

  void document.fonts.ready.then(measureTopbarPill)
  if (backButton) new ResizeObserver(measureTopbarPill).observe(backButton)

  const setTopbarLabel = (nextText: string): void => {
    if (!topbarLabel) return
    const current = topbarLabel.dataset.reelValue ?? topbarLabel.textContent?.trim() ?? ''
    if (current === nextText) {
      measureTopbarPill()
      return
    }
    rollText(topbarLabel, nextText, current)
    measureTopbarPill()
  }

  const selectTab = (rawPanelId: string, moveFocus = false): void => {
    const panelId = PANEL_ALIASES[rawPanelId] ?? rawPanelId
    const meta = PANEL_META[panelId]
    if (!meta) return
    hideSecrets(workspace)
    activePanel = panelId
    workspace.dataset.activePanel = panelId
    delete workspace.dataset.searching
    for (const tab of tabs) {
      const selected = tab.dataset.panel === panelId
      tab.setAttribute('aria-selected', String(selected))
      tab.tabIndex = selected ? 0 : -1
      if (selected && moveFocus) tab.focus()
    }
    for (const panel of panels) {
      const isActive = panel.id === `settings-panel-${panelId}`
      panel.hidden = !isActive
      panel.inert = !isActive
    }
    if (heading) heading.textContent = meta.title
    setTopbarLabel(meta.title)
    if (subtitle) subtitle.textContent = ''
    if (routerSaveButton) {
      routerSaveButton.hidden = panelId !== 'providers'
    }
    if (panelId === 'data') systemData.refreshStorageSize()
    if (content) content.scrollTop = 0
  }

  const search = bindSettingsSearch({
    input: searchInput,
    clearButton: searchClear,
    panels,
    emptyState: searchEmpty,
    heading,
    onSearchLabel: label => {
      hideSecrets(workspace)
      if (!workspace.dataset.searching) {
        systemData.refreshStorageSize()
      }
      workspace.dataset.searching = 'true'
      if (content) content.scrollTop = 0
      if (routerSaveButton) routerSaveButton.hidden = !!workspace.querySelector('#settings-panel-providers[data-search-hidden]')
      setTopbarLabel(label)
    },
    subtitle,
    onRestoreTab: () => selectTab(activePanel)
  })

  const telegramSection = mountTelegramSection({
    root: workspace,
    showStatus
  })

  const systemData = mountSystemDataSection({
    root: workspace,
    getAppSettings: () => appSettings,
    setAppSettings: next => {
      appSettings = next
    },
    showStatus,
    onResetAll: () => {
      window.dispatchEvent(new CustomEvent('zipply:reset-interface'))
      agentTerminal.resetPromptDisplay()
      const defaultSwatch = workspace.querySelector<HTMLButtonElement>(`.appearance-swatch[data-accent="${DEFAULT_ACCENT}"]`)
      if (defaultSwatch && defaultSwatch.ariaPressed !== 'true') defaultSwatch.click()
      const autoScale = workspace.querySelector<HTMLButtonElement>('.appearance-auto')
      if (autoScale && !autoScale.disabled && autoScale.ariaPressed !== 'true') autoScale.click()
      syncGeneralControls()
      agentTerminal.sync()
      systemData.refreshStorageSize()
      void systemData.refreshDebugStatus()
    }
  })

  const agentTerminal = mountAgentTerminalSection({
    root: workspace,
    getAppSettings: () => appSettings,
    setAppSettings: next => {
      appSettings = next
    },
    showStatus,
    onStorageChanged: () => {
      if (isOpen() && activePanel === 'data') systemData.refreshStorageSize()
    }
  })

  const providersModels = mountProvidersModelsSection({
    root: workspace,
    isOpen,
    showStatus,
    onStorageChanged: () => {
      if (isOpen() && activePanel === 'data') systemData.refreshStorageSize()
    }
  })

  const accountSection = mountAccountSection({
    root: workspace,
    showStatus,
    onModeChanged: () => {
      void providersModels.refresh()
      if (isOpen() && activePanel === 'data') systemData.refreshStorageSize()
    }
  })

  const GENERAL_SWITCHES: ReadonlyArray<{
    key: 'autoTitle' | 'closeToTray' | 'minimizeToTray' | 'agentTrayNotifications' | 'launchAtStartup'
    onMessage: string
    offMessage: string
  }> = [
    { key: 'autoTitle', onMessage: 'Автоназвания чатов включены', offMessage: 'Автоназвания чатов отключены' },
    { key: 'closeToTray', onMessage: 'Сворачивание в трей при закрытии включено', offMessage: 'Закрытие окна будет завершать приложение' },
    { key: 'minimizeToTray', onMessage: 'Скрытие в трей при сворачивании включено', offMessage: 'Сворачивание оставляет окно на панели задач' },
    { key: 'agentTrayNotifications', onMessage: 'Уведомления о задачах агентов включены', offMessage: 'Уведомления о задачах агентов отключены' },
    { key: 'launchAtStartup', onMessage: 'Автозапуск Zipply в трее включён', offMessage: 'Автозапуск Zipply отключён' }
  ]

  const generalSwitchEls = GENERAL_SWITCHES.map(item => ({
    ...item,
    el: workspace.querySelector<HTMLButtonElement>(`[data-setting="${item.key}"]`)
  }))

  const syncGeneralControls = (): void => {
    for (const item of generalSwitchEls) {
      item.el?.setAttribute('aria-checked', String(Boolean(appSettings[item.key])))
    }
  }

  const syncAllOnOpen = (initialPanel?: string): void => {
    appSettings = loadSettings()
    syncGeneralControls()
    agentTerminal.sync()
    void systemData.refreshDebugStatus()
    void providersModels.refresh()
    void accountSection.refresh()
    showStatus('')
    search.clear()
    selectTab(initialPanel || pendingPanel || 'account')
    pendingPanel = 'account'
  }

  const openSettings = (panel = activePanel): void => {
    pendingPanel = PANEL_ALIASES[panel] ?? panel
    if (isOpen()) {
      search.clear()
      selectTab(pendingPanel, true)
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
    else openSettings(suspended ? activePanel : 'account')
  })
  window.addEventListener('zipply:suspend-settings', () => {
    if (!isOpen()) return
    suspended = true
    closeSettings()
  })

  backButton?.addEventListener('click', closeSettings)
  sidebarBackButton?.addEventListener('click', closeSettings)

  window.addEventListener('zipply:open-settings', event => {
    const detail = (event as CustomEvent<{ panel?: string }>).detail
    openSettings(detail?.panel)
  })

  window.addEventListener('zipply:section-change', event => {
    const section = (event as CustomEvent<{ section?: string }>).detail?.section
    if (section === 'settings') {
      if (!suspended) syncAllOnOpen(pendingPanel)
      else if (activePanel !== pendingPanel) {
        search.clear()
        selectTab(pendingPanel)
      }
      suspended = false
      requestAnimationFrame(measureTopbarPill)
    } else {
      hideSecrets(workspace)
      closeAllSettingsDropdowns()
      if (!suspended) {
        providersModels.discard()
        search.clear()
      }
    }
  })

  window.addEventListener('zipply:stt-models-changed', () => {
    providersModels.refreshSttIfVisible()
  })

  window.addEventListener('keydown', event => {
    if (!isOpen() || event.isComposing || document.querySelector('dialog[open]') || event.key !== 'Escape' || event.defaultPrevented) return
    if (document.querySelector('#usage-card:popover-open')) return
    if (search.isActive()) {
      event.preventDefault()
      search.clear()
      return
    }
    const target = event.target as HTMLElement | null
    if (target && target.matches('input, textarea')) {
      event.preventDefault()
      const selected = tabs.find(tab => tab.ariaSelected === 'true')
      if (selected) selected.focus()
      else target.blur()
      return
    }
    event.preventDefault()
    closeSettings()
  })

  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      search.clear()
      if (tab.dataset.panel) selectTab(tab.dataset.panel)
      window.dispatchEvent(new CustomEvent('zipply:settings-tab-selected'))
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

  for (const item of generalSwitchEls) {
    item.el?.addEventListener('click', () => {
      const nextValue = !appSettings[item.key]
      const next = { ...appSettings, [item.key]: nextValue }
      if (!saveSettings(next)) {
        showStatus('Не удалось сохранить настройки.', 'error')
        return
      }
      appSettings = next
      syncGeneralControls()
      showStatus(nextValue ? item.onMessage : item.offMessage, 'neutral')
    })
  }

  window.addEventListener(SETTINGS_CHANGED_EVENT, () => {
    appSettings = loadSettings()
    syncGeneralControls()
    agentTerminal.sync()
  })

  syncGeneralControls()
  agentTerminal.sync()
  void systemData.refreshDebugStatus()
  void telegramSection.refresh()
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
