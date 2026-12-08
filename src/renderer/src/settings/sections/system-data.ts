import type { WorkspaceVectorStorageItem } from '../../../../shared/codeContext'
import {
  calculateAppStorageBytes,
  calculateStorageSize,
  resetAppSettings,
  saveSettings,
  type AppSettings
} from '../../services/settingsService'
import { formatByteSize } from '../../services/workspaceContext'
import { bindConfirmButton, type SettingsStatusState } from '../settings-controls'

const FALLBACK_APP_VERSION =
  typeof __APP_VERSION__ === 'string' && __APP_VERSION__.trim() ? __APP_VERSION__.trim() : '0.2.2'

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
  const vectorListEl = root.querySelector<HTMLElement>('#settings-vector-list')
  const vectorClearButton = root.querySelector<HTMLButtonElement>('#settings-vector-clear')
  const resetButton = root.querySelector<HTMLButtonElement>('#settings-reset')
  const appVersionEl = root.querySelector<HTMLElement>('#settings-app-version')
  const appVersionStatusEl = root.querySelector<HTMLElement>('#settings-app-version-status')
  const updateButton = root.querySelector<HTMLButtonElement>('#settings-update-check')
  const updateDetailsEl = root.querySelector<HTMLElement>('#settings-update-details')
  const updateNotesEl = root.querySelector<HTMLElement>('#settings-update-notes')
  const updateImagesEl = root.querySelector<HTMLElement>('#settings-update-images')
  const updateDownloadBtn = root.querySelector<HTMLButtonElement>('#settings-update-download')

  const developerModeSwitch = root.querySelector<HTMLButtonElement>('[data-setting="developerMode"]')
  const debugInfo = root.querySelector<HTMLElement>('#settings-debug-info')
  const debugOpenFolderBtn = root.querySelector<HTMLButtonElement>('#settings-debug-open-folder')
  const debugClearBtn = root.querySelector<HTMLButtonElement>('#settings-debug-clear')
  const debugDevToolsBtn = root.querySelector<HTMLButtonElement>('#settings-debug-devtools')

  let storageRefreshSeq = 0

  const renderVectorList = (items: readonly WorkspaceVectorStorageItem[]): void => {
    if (!vectorListEl) return
    if (items.length === 0) {
      vectorListEl.hidden = true
      vectorListEl.replaceChildren()
      return
    }
    vectorListEl.hidden = false
    const rows = items.map(item => {
      const row = document.createElement('div')
      row.className = 'settings-vector-item'

      const info = document.createElement('div')
      info.className = 'settings-vector-item-info'

      const name = document.createElement('span')
      name.className = 'settings-vector-item-name'
      name.textContent = item.projectName

      const meta = document.createElement('span')
      meta.className = 'settings-vector-item-meta'
      const locationText = item.workspacePath || item.dbFileName
      const parts = [locationText, `${item.chunkCount} фрагм.`]
      if (item.embeddedChunkCount > 0) parts.push(`${item.embeddedChunkCount} вект.`)
      meta.textContent = parts.join(' · ')
      meta.title = locationText

      info.append(name, meta)

      const actions = document.createElement('div')
      actions.className = 'settings-vector-item-actions'

      const sizeTag = document.createElement('output')
      sizeTag.className = 'settings-value-tag'
      sizeTag.textContent = formatByteSize(item.sizeBytes)

      const removeBtn = document.createElement('button')
      removeBtn.type = 'button'
      removeBtn.className = 'settings-action-btn settings-action-subtle settings-action-danger'
      removeBtn.textContent = 'Удалить'
      removeBtn.dataset.confirmLabel = 'Удалить?'
      removeBtn.setAttribute('aria-label', `Удалить векторный индекс ${item.projectName}`)

      bindConfirmButton(removeBtn, async () => {
        const api = window.api?.codeContext
        if (!api) return
        removeBtn.disabled = true
        try {
          await api.clearCache(item.workspacePath ?? undefined, item.dbFileName)
          await onCodeContextCleared()
          refreshStorageSize()
          showStatus(`Индекс проекта «${item.projectName}» очищен`, 'success')
        } catch (error) {
          removeBtn.disabled = false
          showStatus(error instanceof Error ? error.message : 'Не удалось удалить индекс проекта', 'error')
        }
      })

      actions.append(sizeTag, removeBtn)
      row.append(info, actions)
      return row
    })
    vectorListEl.replaceChildren(...rows)
  }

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
      renderVectorList([])
      return
    }

    void getStats()
      .then(stats => {
        if (seq !== storageRefreshSeq) return
        if (storageSize) storageSize.textContent = formatByteSize(appBytes + stats.totalBytes)
        if (vectorStorageSizeEl) vectorStorageSizeEl.textContent = formatByteSize(stats.totalBytes)
        if (vectorStorageDescEl) {
          vectorStorageDescEl.textContent =
            stats.workspaceCount === 0
              ? 'Нет сохранённых векторных индексов'
              : `Проектов в индексе: ${stats.workspaceCount}`
        }
        if (vectorClearButton) vectorClearButton.disabled = stats.workspaceCount === 0
        renderVectorList(stats.workspaces)
      })
      .catch(() => {
        if (seq !== storageRefreshSeq) return
        if (vectorStorageDescEl) vectorStorageDescEl.textContent = 'Не удалось определить размер индексов'
        renderVectorList([])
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
    releaseImages?: string[]
    releaseUrl?: string
    error?: string | null
  }): void => {
    const version = state.currentVersion?.trim() || FALLBACK_APP_VERSION
    if (appVersionEl) {
      appVersionEl.textContent = `Zipply ${version}`
    }
    if (appVersionStatusEl) {
      if (state.status === 'checking') {
        appVersionStatusEl.textContent = 'Проверка обновлений…'
      } else if (state.status === 'available') {
        appVersionStatusEl.textContent = `Доступна новая версия ${state.latestVersion || ''}`.trim()
      } else if (state.status === 'up-to-date') {
        appVersionStatusEl.textContent = `Установлена актуальная версия ${version}`
      } else if (state.status === 'error') {
        appVersionStatusEl.textContent = state.error || 'Не удалось проверить обновления'
      } else {
        appVersionStatusEl.textContent = window.api?.updates ? 'Нажмите «Проверить» для поиска обновлений' : 'Веб-предпросмотр'
      }
    }

    if (state.status === 'available') {
      const notes = state.releaseNotes?.trim() || ''
      if (updateDetailsEl) updateDetailsEl.hidden = false
      if (updateNotesEl) {
        updateNotesEl.textContent = notes || `Доступна новая сборка ${state.latestVersion || ''}`.trim()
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
        updateDownloadBtn.hidden = !validHttps
      }
      return
    }
    if (updateDetailsEl) updateDetailsEl.hidden = true
    if (updateNotesEl) updateNotesEl.textContent = ''
    if (updateImagesEl) {
      updateImagesEl.replaceChildren()
      updateImagesEl.hidden = true
    }
    if (updateDownloadBtn) updateDownloadBtn.hidden = true
  }

  applyUpdateState({ status: 'idle', currentVersion: FALLBACK_APP_VERSION })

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
        showStatus(`Установлена актуальная версия ${state.currentVersion || FALLBACK_APP_VERSION}`, 'success')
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
