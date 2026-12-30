import { bindTraining } from './training'
import { renderReleaseNotes } from '../../release-notes'
import {
  calculateAppStorageBytes,
  resetAppSettings,
  saveSettings,
  type AppSettings
} from '../../services/settingsService'
import { statusWarning, type AppStatusSnapshot } from '../../../../shared/appStatus'
import { formatByteSize } from '../../services/workspaceContext'
import type { SettingsStatusState } from '../settings-controls'
import type { UpdatePreferences } from '../../../../shared/updates'
import { askDecision } from '../../decision-dialog'
import { runUpdateAction } from '../../update-actions'

const FALLBACK_APP_VERSION =
  typeof __APP_VERSION__ === 'string' && __APP_VERSION__.trim() ? __APP_VERSION__.trim() : '0.2.9'

export interface SystemDataContext {
  root: HTMLElement
  getAppSettings: () => AppSettings
  setAppSettings: (next: AppSettings) => void
  showStatus: (message: string, state?: SettingsStatusState) => void
  onResetAll: () => void
}

export interface SystemDataHandle {
  refreshStorageSize(): void
  refreshDebugStatus(): Promise<void>
}

function formatDebugBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`
}

export function mountSystemDataSection(ctx: SystemDataContext): SystemDataHandle {
  const { root, getAppSettings, setAppSettings, showStatus, onResetAll } = ctx

  const refreshTraining = bindTraining(ctx)
  const storageSize = root.querySelector<HTMLOutputElement>('#settings-storage-size')
  const appStorageSizeEl = root.querySelector<HTMLOutputElement>('#settings-app-storage-size')
  const resetButton = root.querySelector<HTMLButtonElement>('#settings-reset')
  const appVersionEl = root.querySelector<HTMLElement>('#settings-app-version')
  const appVersionStatusEl = root.querySelector<HTMLElement>('#settings-app-version-status')
  const updateButton = root.querySelector<HTMLButtonElement>('#settings-update-check')
  const updateDetailsEl = root.querySelector<HTMLElement>('#settings-update-details')
  const updateNotesEl = root.querySelector<HTMLElement>('#settings-update-notes')
  const updateImagesEl = root.querySelector<HTMLElement>('#settings-update-images')
  const updateDownloadBtn = root.querySelector<HTMLButtonElement>('#settings-update-download')
  const updateProgressWrap = root.querySelector<HTMLElement>('#settings-update-progress')
  const updateProgressFill = root.querySelector<HTMLElement>('#settings-update-progress-fill')
  const channelStableBtn = root.querySelector<HTMLButtonElement>('#settings-update-channel-stable')
  const channelBetaBtn = root.querySelector<HTMLButtonElement>('#settings-update-channel-beta')
  const autoDownloadSwitch = root.querySelector<HTMLButtonElement>('#settings-update-auto-download')
  const autoInstallSwitch = root.querySelector<HTMLButtonElement>('#settings-update-auto-install')
  const serviceStatusDot = root.querySelector<HTMLElement>('#settings-service-status-dot')
  const serviceStatusLabel = root.querySelector<HTMLElement>('#settings-service-status-label')
  const serviceStatusBtn = root.querySelector<HTMLButtonElement>('#settings-service-status-open')

  const developerModeSwitch = root.querySelector<HTMLButtonElement>('[data-setting="developerMode"]')
  const debugInfo = root.querySelector<HTMLElement>('#settings-debug-info')
  const debugOpenFolderBtn = root.querySelector<HTMLButtonElement>('#settings-debug-open-folder')
  const debugClearBtn = root.querySelector<HTMLButtonElement>('#settings-debug-clear')
  const debugDevToolsBtn = root.querySelector<HTMLButtonElement>('#settings-debug-devtools')

  const exportButton = root.querySelector<HTMLButtonElement>('#settings-export-archive')
  const unavailable = (button: HTMLButtonElement | null, enabled: unknown): void => {
    if (!button || enabled) return
    button.disabled = true
    button.title = 'Доступно только в приложении Zipply'
  }
  unavailable(debugOpenFolderBtn, window.api?.debug?.openFolder)
  unavailable(debugClearBtn, window.api?.debug?.clearLogs)
  unavailable(debugDevToolsBtn, window.api?.debug?.openDevTools)
  unavailable(developerModeSwitch, window.api?.debug?.getStatus)
  unavailable(updateButton, window.api?.updates?.check)
  unavailable(serviceStatusBtn, window.api?.status?.getState)
  unavailable(exportButton, window.api?.workspace?.exportArchive)
  exportButton?.addEventListener('click', async () => {
    exportButton.disabled = true
    try {
      const { loadPersistedSessions } = await import('../../services/chatPersistence')
      const { sessions, errors } = await loadPersistedSessions()
      if (errors.length) throw new Error(errors.join('\n'))
      if (!sessions.length) throw new Error('Нет сохранённых чатов для экспорта.')
      const result = await window.api?.workspace?.exportArchive?.(sessions)
      if (!result?.bytes) throw new Error(result?.error || 'Экспорт недоступен.')
      const link = document.createElement('a')
      link.href = URL.createObjectURL(new Blob([new Uint8Array(result.bytes)], { type: 'application/zip' }))
      link.download = 'zipply-chats-' + new Date().toISOString().slice(0, 10) + '.zip'
      link.click()
      window.setTimeout(() => URL.revokeObjectURL(link.href), 60000)
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'Ошибка экспорта.', 'error')
    } finally {
      exportButton.disabled = false
    }
  })

  let loadingUsage = false
  const refreshStorageSize = (): void => {
    refreshTraining()
    if (loadingUsage) return
    const usage = window.api?.storage?.usage
    if (!usage) {
      if (storageSize) storageSize.textContent = '—'
      if (appStorageSizeEl) appStorageSizeEl.textContent = '≈ ' + formatByteSize(calculateAppStorageBytes())
      return
    }
    loadingUsage = true
    void usage().catch(() => null).then(result => {
      loadingUsage = false
      if (storageSize) storageSize.textContent = result ? formatByteSize(result.sessionBytes) : '—'
      if (appStorageSizeEl) appStorageSizeEl.textContent = result ? formatByteSize(result.settingsBytes) : '—'
    })
  }

  const refreshDebugStatus = async (): Promise<void> => {
    const dbg = window.api?.debug
    if (!dbg?.getStatus) {
      if (debugInfo) debugInfo.textContent = 'Доступно только в приложении Zipply'
      return
    }
    try {
      const st = await dbg.getStatus()
      if (developerModeSwitch) {
        developerModeSwitch.setAttribute('aria-checked', String(st.enabled))
        developerModeSwitch.disabled = st.forcedByFlag
      }
      if (debugInfo) {
        const stateLabel = st.forcedByFlag ? 'Включено флагом --debug' : st.enabled ? 'Включено' : 'Выключено'
        const sizeLabel = st.fileCount > 0 ? ` · ${st.fileCount} файл(ов), ${formatDebugBytes(st.totalBytes)}` : ''
        debugInfo.textContent = `${stateLabel}${sizeLabel}`
      }
    } catch {
      if (debugInfo) debugInfo.textContent = 'Не удалось получить статус отладки'
    }
  }

  developerModeSwitch?.addEventListener('click', () => {
    const settings = getAppSettings()
    const next = { ...settings, developerMode: !settings.developerMode }
    if (!saveSettings(next)) {
      showStatus('Не удалось сохранить настройки.', 'error')
      return
    }
    setAppSettings(next)
    developerModeSwitch.setAttribute('aria-checked', String(next.developerMode))
    void refreshDebugStatus()
    showStatus(next.developerMode ? 'Режим разработчика включён' : 'Режим разработчика отключён', 'neutral')
  })

  debugOpenFolderBtn?.addEventListener('click', async () => {
    const ok = await window.api?.debug?.openFolder?.().catch(() => false)
    if (!ok) showStatus('Не удалось открыть папку логов', 'error')
  })

  debugClearBtn?.addEventListener('click', async () => {
    if (!await askDecision({
      title: 'Очистить логи отладки?', detail: 'Файлы журналов будут удалены без возможности восстановления.',
      confirm: 'Очистить', danger: true
    })) return
    debugClearBtn.disabled = true
    const res = await window.api?.debug?.clearLogs?.().catch(() => undefined)
    debugClearBtn.disabled = false
    if (res?.ok) {
      await refreshDebugStatus()
      showStatus('Логи отладки очищены', 'success')
    } else {
      showStatus(res?.error || 'Не удалось очистить логи', 'error')
    }
  })

  debugDevToolsBtn?.addEventListener('click', () => {
    void window.api?.debug?.openDevTools?.().catch(() => showStatus('Не удалось открыть инструменты разработчика.', 'error'))
  })

  resetButton?.addEventListener('click', async () => {
    if (!await askDecision({
      title: 'Сбросить настройки?', confirm: 'Сбросить', danger: true,
      detail: 'Оформление и параметры агента вернутся к исходным значениям. История чатов и файлы проектов сохранятся.'
    })) return
    const defaults = resetAppSettings()
    if (!defaults) {
      showStatus('Не удалось сбросить настройки.', 'error')
      return
    }
    setAppSettings(defaults)
    onResetAll()
    showStatus('Параметры интерфейса и агента сброшены по умолчанию', 'neutral')
  })

  let activeUpdateStatus = 'idle'
  let activeHasDirectDownload = false
  let external = false
  let activeVersion: string | null | undefined
  let savingPreferences = false
  function syncPreferenceControls(): void {
    const unsupported = !window.api?.updates?.setPreferences
    for (const control of [autoDownloadSwitch, autoInstallSwitch, channelStableBtn, channelBetaBtn]) {
      if (!control) continue
      const manual = external && control === autoInstallSwitch
      control.disabled = savingPreferences || unsupported || manual
      control.title = manual ? 'Этот пакет устанавливается средствами системы'
        : unsupported ? 'Управление обновлениями доступно только в приложении Zipply' : ''
    }
  }
  const applyUpdateState = (state: {
    status: string
    channel?: 'stable' | 'beta'
    currentVersion?: string
    latestVersion?: string | null
    releaseNotes?: string | null
    releaseImages?: string[]
    releaseUrl?: string
    downloadUrl?: string | null
    progressPercent?: number | null
    autoDownload?: boolean
    autoInstallOnQuit?: boolean
    installMode?: 'restart' | 'external'
    checkedAt?: number | null
    checkError?: string | null
    error?: string | null
  }): void => {
    activeUpdateStatus = state.status
    activeHasDirectDownload = Boolean(state.downloadUrl)
    external = state.installMode === 'external'
    activeVersion = state.latestVersion
    syncPreferenceControls()
    const version = state.currentVersion?.trim() || FALLBACK_APP_VERSION
    if (appVersionEl) {
      appVersionEl.textContent = `Zipply ${version}`
    }
    if (channelStableBtn && channelBetaBtn) {
      const isBeta = state.channel === 'beta'
      channelStableBtn.setAttribute('aria-pressed', String(!isBeta))
      channelBetaBtn.setAttribute('aria-pressed', String(isBeta))
    }
    if (autoDownloadSwitch && typeof state.autoDownload === 'boolean') {
      autoDownloadSwitch.setAttribute('aria-checked', String(state.autoDownload))
    }
    if (autoInstallSwitch && typeof state.autoInstallOnQuit === 'boolean') {
      autoInstallSwitch.setAttribute('aria-checked', String(state.autoInstallOnQuit))
    }
    if (updateProgressWrap && updateProgressFill) {
      const showProg = state.status === 'downloading' || state.status === 'paused'
      updateProgressWrap.hidden = !showProg
      if (showProg) {
        updateProgressFill.style.width = `${Math.max(4, state.progressPercent ?? 0)}%`
      }
    }
    if (appVersionStatusEl) {
      if (state.status === 'checking') {
        appVersionStatusEl.textContent = 'Проверка обновлений…'
      } else if (state.status === 'downloading') {
        const pct = typeof state.progressPercent === 'number' ? `${state.progressPercent}%` : '…'
        appVersionStatusEl.textContent = `Загрузка версии ${state.latestVersion || ''} (${pct})`.trim()
      } else if (state.status === 'paused') {
        const pct = typeof state.progressPercent === 'number' ? ` (${state.progressPercent}%)` : ''
        appVersionStatusEl.textContent = 'Загрузка приостановлена' + pct
      } else if (state.status === 'ready') {
        appVersionStatusEl.textContent = state.error || `Версия ${state.latestVersion || ''} загружена и готова к установке`.trim()
      } else if (state.status === 'installing') {
        appVersionStatusEl.textContent = 'Установка обновления и перезапуск…'
      } else if (state.status === 'available') {
        appVersionStatusEl.textContent = `Доступна новая версия ${state.latestVersion || ''}`.trim()
      } else if (state.status === 'up-to-date') {
        appVersionStatusEl.textContent = `Установлена актуальная версия ${version}`
      } else if (state.status === 'error') {
        appVersionStatusEl.textContent = state.error || 'Не удалось проверить обновления'
      } else {
        appVersionStatusEl.textContent = window.api?.updates ? 'Нажмите «Проверить» для поиска обновлений' : 'Веб-предпросмотр'
      }
      if (state.checkError && state.checkError !== appVersionStatusEl.textContent) {
        appVersionStatusEl.append(' ' + state.checkError)
      }
      if (state.checkedAt && Number.isFinite(state.checkedAt)) {
        const time = new Date(state.checkedAt).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })
        appVersionStatusEl.append(' Последняя успешная проверка ' + time + '.')
      }
    }

    const retry = state.status === 'error' && activeHasDirectDownload
    if (['available', 'downloading', 'paused', 'ready', 'installing'].includes(state.status) || retry) {
      const notes = state.releaseNotes?.trim() || ''
      if (updateDetailsEl) updateDetailsEl.hidden = false
      if (updateNotesEl) {
        renderReleaseNotes(updateNotesEl, notes || `Доступна новая сборка ${state.latestVersion || ''}`.trim())
      }
      if (updateImagesEl) {
        updateImagesEl.replaceChildren()
        const validImages = (state.releaseImages ?? []).filter((src) => {
          try {
            return new URL(src).protocol === 'https:'
          } catch {
            return false
          }
        })
        for (const src of validImages) {
          const img = document.createElement('img')
          img.className = 'settings-update-image'
          img.src = src
          img.alt = ''
          img.loading = 'lazy'
          img.decoding = 'async'
          updateImagesEl.append(img)
        }
        updateImagesEl.hidden = validImages.length === 0
      }
      if (updateDownloadBtn) {
        let validHttps = false
        try {
          validHttps = Boolean(state.releaseUrl && new URL(state.releaseUrl).protocol === 'https:')
        } catch {
          validHttps = false
        }
        if (state.status === 'ready') {
          updateDownloadBtn.textContent = state.installMode === 'external' ? 'Открыть установщик' : 'Установить и перезапустить'
          updateDownloadBtn.disabled = false
          updateDownloadBtn.hidden = false
        } else if (state.status === 'downloading' || state.status === 'installing') {
          const canPause = state.status === 'downloading' && Boolean(window.api?.updates?.pause)
          updateDownloadBtn.textContent = state.status === 'installing' ? 'Установка…' : canPause ? 'Пауза' : 'Загрузка…'
          updateDownloadBtn.disabled = !canPause
          updateDownloadBtn.hidden = false
        } else {
          updateDownloadBtn.textContent = state.status === 'paused' ? 'Продолжить загрузку' :
            retry ? 'Повторить загрузку' : 'Скачать обновление'
          updateDownloadBtn.disabled = false
          updateDownloadBtn.hidden = !activeHasDirectDownload && !validHttps
        }
      }
      return
    }
    if (updateDetailsEl) updateDetailsEl.hidden = true
    if (updateNotesEl) renderReleaseNotes(updateNotesEl, '')
    if (updateImagesEl) {
      updateImagesEl.replaceChildren()
      updateImagesEl.hidden = true
    }
    if (updateDownloadBtn) updateDownloadBtn.hidden = true
  }

  applyUpdateState({ status: 'idle', currentVersion: FALLBACK_APP_VERSION })

  updateDownloadBtn?.addEventListener('click', () => {
    void runUpdateAction(
      () => ({ status: activeUpdateStatus, version: activeVersion, direct: activeHasDirectDownload, external }),
      applyUpdateState, message => showStatus(message, 'error')
    )
  })

  const changePreferences = async (patch: Partial<UpdatePreferences>): Promise<void> => {
    const save = window.api?.updates?.setPreferences
    if (!save || savingPreferences) return
    savingPreferences = true
    syncPreferenceControls()
    try {
      applyUpdateState(await save(patch))
      if (patch.channel) void window.api?.status?.refresh().catch(() => {})
    } catch {
      showStatus('Не удалось сохранить параметры обновлений. Попробуйте ещё раз.', 'error')
    } finally {
      savingPreferences = false
      syncPreferenceControls()
    }
  }
  channelStableBtn?.addEventListener('click', () => void changePreferences({ channel: 'stable' }))
  channelBetaBtn?.addEventListener('click', () => void changePreferences({ channel: 'beta' }))
  autoDownloadSwitch?.addEventListener('click', () => void changePreferences({
    autoDownload: autoDownloadSwitch.getAttribute('aria-checked') !== 'true'
  }))
  autoInstallSwitch?.addEventListener('click', () => void changePreferences({
    autoInstallOnQuit: autoInstallSwitch.getAttribute('aria-checked') !== 'true'
  }))

  const applyServiceStatus = (st: AppStatusSnapshot): void => {
    if (serviceStatusDot) {
      serviceStatusDot.dataset.level = st.reachable === false ? 'warning' : st.mode
    }
    if (serviceStatusLabel) {
      serviceStatusLabel.textContent =
        statusWarning(st) || (st.mode === 'maintenance'
          ? st.title || 'Технические работы'
          : st.mode === 'degraded'
            ? st.title || 'Возможны задержки'
            : 'Все сервисы работают')
    }
  }
  if (window.api?.status?.getState) {
    let received = false
    void window.api.status.getState().then(state => { if (!received) applyServiceStatus(state) }).catch(() => {
      if (!received && serviceStatusLabel) serviceStatusLabel.textContent = 'Нет данных'
    })
    window.api.status.onStateChanged?.(status => { received = true; applyServiceStatus(status) })
  }
  serviceStatusBtn?.addEventListener('click', () => {
    const dlg = document.getElementById('app-status-dialog') as HTMLDialogElement | null
    if (dlg && typeof dlg.showModal === 'function') dlg.showModal()
  })

  if (window.api?.updates?.getState) {
    void window.api.updates.getState().then(state => {
      if (activeUpdateStatus === 'idle' && !activeVersion) applyUpdateState(state)
    }).catch(() => {
      if (appVersionStatusEl) appVersionStatusEl.textContent = 'Не удалось получить состояние обновлений'
    })
  }
  window.api?.updates?.onStateChanged?.(applyUpdateState)

  updateButton?.addEventListener('click', async () => {
    const updater = window.api?.updates
    if (!updater?.check) {
      showStatus('Проверка обновлений доступна только в приложении Zipply', 'neutral')
      return
    }
    updateButton.disabled = true
    showStatus('Проверка обновлений...', 'neutral')
    try {
      const state = await updater.check()
      applyUpdateState(state)
      if (state.checkError || state.status === 'error') {
        showStatus(state.checkError || state.error || 'Не удалось проверить обновления', 'error')
      } else if (state.status === 'available') {
        showStatus(`Доступна версия ${state.latestVersion || 'новая'}`, 'success')
      } else if (state.status === 'ready') {
        showStatus(`Версия ${state.latestVersion || ''} готова к установке`.trim(), 'success')
      } else if (state.status === 'up-to-date') {
        showStatus(`Установлена актуальная версия ${state.currentVersion || FALLBACK_APP_VERSION}`, 'success')
      } else {
        showStatus(appVersionStatusEl?.textContent || 'Проверка обновлений завершена', 'neutral')
      }
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'Не удалось проверить обновления', 'error')
    } finally {
      updateButton.disabled = false
    }
  })

  return {
    refreshStorageSize,
    refreshDebugStatus
  }
}
