import {
  calculateAppStorageBytes,
  calculateStorageSize,
  resetAppSettings,
  saveSettings,
  type AppSettings
} from '../../services/settingsService'
import { formatByteSize } from '../../services/workspaceContext'
import { bindConfirmButton, type SettingsStatusState } from '../settings-controls'

export interface SystemDataContext {
  root: HTMLElement
  getAppSettings: () => AppSettings
  setAppSettings: (next: AppSettings) => void
  showStatus: (message: string, state?: SettingsStatusState) => void
  onResetAll: () => void
  onCodeContextCleared: () => Promise<void>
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
  const { root, getAppSettings, setAppSettings, showStatus, onResetAll, onCodeContextCleared } = ctx

  const storageSize = root.querySelector<HTMLOutputElement>('#settings-storage-size')
  const appStorageSizeEl = root.querySelector<HTMLOutputElement>('#settings-app-storage-size')
  const vectorStorageSizeEl = root.querySelector<HTMLOutputElement>('#settings-vector-storage-size')
  const vectorStorageDescEl = root.querySelector<HTMLElement>('#settings-vector-storage-desc')
  const vectorClearButton = root.querySelector<HTMLButtonElement>('#settings-vector-clear')
  const resetButton = root.querySelector<HTMLButtonElement>('#settings-reset')
  const updateButton = root.querySelector<HTMLButtonElement>('#settings-update-check')
  const updateDetailsEl = root.querySelector<HTMLElement>('#settings-update-details')
  const updateNotesEl = root.querySelector<HTMLElement>('#settings-update-notes')
  const updateDownloadBtn = root.querySelector<HTMLButtonElement>('#settings-update-download')

  const developerModeSwitch = root.querySelector<HTMLButtonElement>('[data-setting="developerMode"]')
  const debugInfo = root.querySelector<HTMLElement>('#settings-debug-info')
  const debugOpenFolderBtn = root.querySelector<HTMLButtonElement>('#settings-debug-open-folder')
  const debugClearBtn = root.querySelector<HTMLButtonElement>('#settings-debug-clear')
  const debugDevToolsBtn = root.querySelector<HTMLButtonElement>('#settings-debug-devtools')

  let storageRefreshSeq = 0

  const refreshStorageSize = (): void => {
    const seq = ++storageRefreshSeq
    const appBytes = calculateAppStorageBytes()
    if (storageSize) storageSize.textContent = calculateStorageSize()
    if (appStorageSizeEl) appStorageSizeEl.textContent = formatByteSize(appBytes)

    const getStats = window.api?.codeContext?.getStorageStats
    if (!getStats) {
      if (vectorStorageSizeEl) vectorStorageSizeEl.textContent = '0 Б'
      if (vectorStorageDescEl) vectorStorageDescEl.textContent = 'Доступно только в приложении Zipply'
      if (vectorClearButton) vectorClearButton.disabled = true
      return
    }

    void getStats()
      .then(stats => {
        if (seq !== storageRefreshSeq) return
        if (storageSize) storageSize.textContent = formatByteSize(appBytes + stats.totalBytes)
        if (vectorStorageSizeEl) vectorStorageSizeEl.textContent = formatByteSize(stats.totalBytes)
        if (vectorStorageDescEl) {
          if (stats.workspaceCount === 0) {
            vectorStorageDescEl.textContent = 'Нет сохранённых векторных индексов'
          } else {
            const preview = stats.workspaces
              .slice(0, 2)
              .map(item => `${item.projectName} (${formatByteSize(item.sizeBytes)})`)
              .join(', ')
            const more = stats.workspaceCount > 2 ? ` и ещё ${stats.workspaceCount - 2}` : ''
            vectorStorageDescEl.textContent = `Проектов: ${stats.workspaceCount} · ${preview}${more}`
          }
        }
        if (vectorClearButton) vectorClearButton.disabled = stats.workspaceCount === 0
      })
      .catch(() => {
        if (seq !== storageRefreshSeq) return
        if (vectorStorageDescEl) vectorStorageDescEl.textContent = 'Не удалось определить размер индексов'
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
    setAppSettings(next)
    saveSettings(next)
    developerModeSwitch.setAttribute('aria-checked', String(next.developerMode))
    void refreshDebugStatus()
    showStatus(next.developerMode ? 'Режим разработчика включён' : 'Режим разработчика отключён', 'neutral')
  })

  debugOpenFolderBtn?.addEventListener('click', async () => {
    const ok = await window.api?.debug?.openFolder?.()
    if (!ok) showStatus('Не удалось открыть папку логов', 'error')
  })

  debugClearBtn?.addEventListener('click', async () => {
    const res = await window.api?.debug?.clearLogs?.()
    if (res?.ok) {
      await refreshDebugStatus()
      showStatus('Логи отладки очищены', 'success')
    } else {
      showStatus(res?.error || 'Не удалось очистить логи', 'error')
    }
  })

  debugDevToolsBtn?.addEventListener('click', () => {
    void window.api?.debug?.openDevTools?.()
  })

  bindConfirmButton(vectorClearButton, async () => {
    const api = window.api?.codeContext
    if (!api) return
    if (vectorClearButton) vectorClearButton.disabled = true
    try {
      await api.clearCache()
      await onCodeContextCleared()
      refreshStorageSize()
      showStatus('Все векторные индексы проектов очищены', 'success')
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'Не удалось очистить индексы', 'error')
    } finally {
      refreshStorageSize()
    }
  })

  bindConfirmButton(resetButton, () => {
    setAppSettings(resetAppSettings())
    onResetAll()
    showStatus('Параметры интерфейса и агента сброшены по умолчанию', 'neutral')
  })

  const applyUpdateState = (state: {
    status: string
    currentVersion?: string
    latestVersion?: string | null
    releaseNotes?: string | null
    releaseUrl?: string
  }): void => {
    if (state.status === 'available') {
      const notes = state.releaseNotes?.trim() || ''
      if (updateDetailsEl) updateDetailsEl.hidden = false
      if (updateNotesEl) {
        updateNotesEl.textContent = notes || `Доступна новая сборка ${state.latestVersion || ''}`.trim()
      }
      if (updateDownloadBtn) {
        let validHttps = false
        try {
          validHttps = Boolean(state.releaseUrl && new URL(state.releaseUrl).protocol === 'https:')
        } catch {
          validHttps = false
        }
        updateDownloadBtn.hidden = !validHttps
      }
      return
    }
    if (updateDetailsEl) updateDetailsEl.hidden = true
    if (updateNotesEl) updateNotesEl.textContent = ''
    if (updateDownloadBtn) updateDownloadBtn.hidden = true
  }

  updateDownloadBtn?.addEventListener('click', () => {
    void window.api?.updates?.openDownload?.()
  })

  if (window.api?.updates?.getState) {
    void window.api.updates.getState().then(applyUpdateState).catch(() => {})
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
      if (state.status === 'available') {
        showStatus(`Доступна версия ${state.latestVersion || 'новая'}`, 'success')
      } else if (state.status === 'error') {
        showStatus(state.error || 'Не удалось проверить обновления', 'error')
      } else {
        showStatus(`Установлена актуальная версия ${state.currentVersion || '0.1.0'}`, 'success')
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
