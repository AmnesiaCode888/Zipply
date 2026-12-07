import { normalizeCompressionLevel, normalizeEmbeddingMode, type CodeContextIndexStatus, type CompressionLevel, type EmbeddingMode } from '../../../../shared/codeContext'
import {
  normalizeTerminalCursorStyle,
  normalizeTerminalCwdMode,
  normalizeTerminalFontPreset,
  normalizeTerminalFontSize,
  normalizeTerminalLineHeight,
  normalizeTerminalScrollback,
  normalizeTerminalShell,
  terminalShells,
  type DetectedShellInfo
} from '../../../../shared/terminal'
import { countUtf8Bytes, MAX_USER_PROMPT_BYTES, type UserPromptState } from '../../../../shared/userPrompt'
import { activateWorkspaceVectorization, formatVectorStatusSummary } from '../../services/codeContextStore'
import {
  cacheUserPromptPath,
  loadUserPromptState,
  removeTrustedFolder,
  saveSettings,
  saveUserPromptState,
  type AccessMode,
  type AppSettings
} from '../../services/settingsService'
import { getActiveWorkspaceContext } from '../../services/workspaceContext'
import {
  bindCustomSelect,
  bindSegmentGroup,
  selectSegment,
  type SelectOptionItem,
  type SettingsStatusState
} from '../settings-controls'

const ACCESS_MODES = new Set<AccessMode>(['read-only', 'confirm', 'automatic', 'unrestricted'])

const COMPRESSION_LABELS: Record<CompressionLevel, string> = {
  off: 'Нет',
  lite: 'Лёгкое',
  standard: 'Среднее',
  max: 'Сильное'
}

const EMBEDDING_LABELS: Record<EmbeddingMode, string> = {
  auto: 'Авто',
  disabled: 'Выкл'
}

const ACCESS_MODE_HINTS: Record<AccessMode, string> = {
  'read-only': 'Агент может только читать файлы и анализировать проект, без изменений и команд.',
  confirm: 'Агент запрашивает разрешение перед записью файлов и запуском команд.',
  automatic: 'Агент свободно редактирует файлы в проекте, но спрашивает перед потенциально опасными командами.',
  unrestricted: 'Полная автономия в пределах рабочего пространства без подтверждений.'
}

export interface AgentTerminalContext {
  root: HTMLElement
  getAppSettings: () => AppSettings
  setAppSettings: (next: AppSettings) => void
  showStatus: (message: string, state?: SettingsStatusState) => void
  onStorageChanged: () => void
}

export interface AgentTerminalHandle {
  sync(): void
  syncCodeContext(): Promise<void>
  resetPromptDisplay(): void
}

export function mountAgentTerminalSection(ctx: AgentTerminalContext): AgentTerminalHandle {
  const { root, getAppSettings, setAppSettings, showStatus, onStorageChanged } = ctx

  const accessGroup = root.querySelector<HTMLElement>('[data-setting="accessMode"]')
  const accessHint = root.querySelector<HTMLElement>('#settings-access-hint')
  const trustedFoldersRow = root.querySelector<HTMLElement>('#settings-trusted-folders-row')
  const trustedFoldersList = root.querySelector<HTMLElement>('#settings-trusted-folders-list')
  const promptField = root.querySelector<HTMLTextAreaElement>('#settings-system-prompt')
  const promptCounter = root.querySelector<HTMLOutputElement>('#settings-user-prompt-counter')
  const promptPathEl = root.querySelector<HTMLElement>('#settings-user-prompt-path')

  const codeContextEnabledSwitch = root.querySelector<HTMLButtonElement>('#settings-code-context-enabled')
  const codeContextCompressionGroup = root.querySelector<HTMLElement>('#settings-code-context-compression')
  const codeContextEmbeddingGroup = root.querySelector<HTMLElement>('#settings-code-context-embedding')
  const codeContextStatusEl = root.querySelector<HTMLElement>('#settings-code-context-status')
  const codeContextReindexBtn = root.querySelector<HTMLButtonElement>('#settings-code-context-reindex')
  const codeContextClearBtn = root.querySelector<HTMLButtonElement>('#settings-code-context-clear')

  const terminalShellDesc = root.querySelector<HTMLElement>('#settings-terminal-shell-desc')
  const customShellRow = root.querySelector<HTMLElement>('#settings-terminal-custom-shell-row')
  const customShellInput = root.querySelector<HTMLInputElement>('#settings-terminal-custom-shell')
  const shellArgsInput = root.querySelector<HTMLInputElement>('#settings-terminal-shell-args')
  const loadProfileSwitch = root.querySelector<HTMLButtonElement>('[data-setting="terminalLoadProfile"]')
  const cwdModeGroup = root.querySelector<HTMLElement>('[data-setting="terminalCwdMode"]')
  const cursorStyleGroup = root.querySelector<HTMLElement>('[data-setting="terminalCursorStyle"]')
  const cursorBlinkSwitch = root.querySelector<HTMLButtonElement>('[data-setting="terminalCursorBlink"]')
  const copyOnSelectSwitch = root.querySelector<HTMLButtonElement>('[data-setting="terminalCopyOnSelect"]')

  const shellSelect = bindCustomSelect(root.querySelector<HTMLElement>('#settings-terminal-shell-select'), value => {
    const next = { ...getAppSettings(), terminalShell: normalizeTerminalShell(value) }
    setAppSettings(next)
    saveSettings(next)
    updateShellDescription()
    showStatus('Оболочка терминала сохранена', 'neutral')
  })

  const fontSelect = bindCustomSelect(root.querySelector<HTMLElement>('#settings-terminal-font-select'), value => {
    const next = { ...getAppSettings(), terminalFontPreset: normalizeTerminalFontPreset(value) }
    setAppSettings(next)
    saveSettings(next)
    showStatus('Шрифт терминала обновлён', 'neutral')
  })

  const fontSizeSelect = bindCustomSelect(root.querySelector<HTMLElement>('#settings-terminal-font-size-select'), value => {
    const next = { ...getAppSettings(), terminalFontSize: normalizeTerminalFontSize(value) }
    setAppSettings(next)
    saveSettings(next)
    showStatus('Размер шрифта обновлён', 'neutral')
  })

  const lineHeightSelect = bindCustomSelect(root.querySelector<HTMLElement>('#settings-terminal-line-height-select'), value => {
    const next = { ...getAppSettings(), terminalLineHeight: normalizeTerminalLineHeight(value) }
    setAppSettings(next)
    saveSettings(next)
    showStatus('Межстрочный интервал обновлён', 'neutral')
  })

  const scrollbackSelect = bindCustomSelect(root.querySelector<HTMLElement>('#settings-terminal-scrollback-select'), value => {
    const next = { ...getAppSettings(), terminalScrollback: normalizeTerminalScrollback(value) }
    setAppSettings(next)
    saveSettings(next)
    showStatus('Буфер прокрутки обновлён', 'neutral')
  })

  let detectedShells: DetectedShellInfo[] = []
  let userPromptLoadSeq = 0
  let pendingUserPromptSaves = 0
  let userPromptSaveChain: Promise<void> = Promise.resolve()
  let lastUserPromptPath = ''

  const applyUserPromptMeta = (bytes: number, maxBytes = MAX_USER_PROMPT_BYTES, filePath = lastUserPromptPath): void => {
    if (promptCounter) {
      promptCounter.textContent = `${bytes} / ${maxBytes} Б`
      promptCounter.dataset.overLimit = String(bytes > maxBytes)
    }
    if (promptPathEl) {
      if (filePath) {
        promptPathEl.textContent = `Файл: ${filePath}`
        promptPathEl.hidden = false
      } else {
        promptPathEl.textContent = ''
        promptPathEl.hidden = true
      }
    }
  }

  const syncUserPromptControls = async (): Promise<void> => {
    if (!window.api?.userPrompt) {
      const settings = getAppSettings()
      if (promptField) promptField.value = settings.systemPrompt
      applyUserPromptMeta(countUtf8Bytes(settings.systemPrompt), MAX_USER_PROMPT_BYTES, '')
      return
    }
    const seq = ++userPromptLoadSeq
    try {
      const state = await loadUserPromptState()
      if (seq !== userPromptLoadSeq || pendingUserPromptSaves > 0) return
      lastUserPromptPath = state.filePath
      if (promptField) promptField.value = state.content
      applyUserPromptMeta(state.bytes, state.maxBytes, state.filePath)
    } catch {
      if (seq !== userPromptLoadSeq) return
      applyUserPromptMeta(countUtf8Bytes(promptField?.value || ''), MAX_USER_PROMPT_BYTES, lastUserPromptPath)
    }
  }

  const populateShellOptions = (): void => {
    if (!shellSelect) return
    const isWin = /win/i.test(navigator.userAgent || navigator.platform || '')
    const fallbackList: DetectedShellInfo[] = isWin
      ? [
          { id: 'pwsh', label: terminalShells.pwsh, path: 'pwsh.exe', available: true },
          { id: 'powershell', label: terminalShells.powershell, path: 'powershell.exe', available: true },
          { id: 'cmd', label: terminalShells.cmd, path: 'cmd.exe', available: true },
          { id: 'git-bash', label: terminalShells['git-bash'], path: 'bash.exe', available: true }
        ]
      : [
          { id: 'zsh', label: terminalShells.zsh, path: 'zsh', available: true },
          { id: 'bash', label: terminalShells.bash, path: 'bash', available: true },
          { id: 'fish', label: terminalShells.fish, path: 'fish', available: true },
          { id: 'sh', label: terminalShells.sh, path: 'sh', available: true }
        ]
    const list = detectedShells.length > 0 ? detectedShells : fallbackList
    const defaultShell = list.find(s => s.isDefault)
    const items: SelectOptionItem[] = [
      { value: 'auto', label: defaultShell ? `Авто (${defaultShell.label})` : terminalShells.auto },
      ...list.map(item => ({
        value: item.id,
        label: item.available ? item.label : `${item.label} (не найдена)`
      })),
      { value: 'custom', label: terminalShells.custom }
    ]
    shellSelect.setOptions(items, getAppSettings().terminalShell)
  }

  const updateShellDescription = (): void => {
    const settings = getAppSettings()
    const isCustom = settings.terminalShell === 'custom'
    if (customShellRow) customShellRow.hidden = !isCustom
    if (!terminalShellDesc) return
    if (isCustom) {
      terminalShellDesc.textContent = settings.terminalCustomShellPath
        ? `Путь: ${settings.terminalCustomShellPath}`
        : 'Укажите путь к исполняемому файлу оболочки'
      return
    }
    if (settings.terminalShell === 'auto') {
      const def = detectedShells.find(s => s.isDefault)
      terminalShellDesc.textContent = def
        ? `Выбрана автоматически: ${def.path}`
        : 'Определяется автоматически по системе'
      return
    }
    const match = detectedShells.find(s => s.id === settings.terminalShell)
    if (match) {
      terminalShellDesc.textContent = match.available
        ? `Путь: ${match.path}`
        : `Не найдена в системе (${match.path})`
    } else {
      terminalShellDesc.textContent = 'Предпочитаемый интерпретатор для команд'
    }
  }

  const refreshDetectedShells = async (): Promise<void> => {
    const fn = window.api?.terminal?.detectShells
    if (!fn) {
      populateShellOptions()
      updateShellDescription()
      return
    }
    try {
      const list = await fn()
      if (Array.isArray(list)) detectedShells = list
    } catch {
      // Ignore detection failure
    }
    populateShellOptions()
    updateShellDescription()
  }

  const renderTrustedFolders = (): void => {
    if (!trustedFoldersRow || !trustedFoldersList) return
    const folders = getAppSettings().trustedFolders || []
    trustedFoldersRow.hidden = folders.length === 0
    if (folders.length === 0) {
      trustedFoldersList.replaceChildren()
      return
    }
    trustedFoldersList.replaceChildren(
      ...folders.map(folder => {
        const chip = document.createElement('div')
        chip.className = 'settings-trusted-item'
        const pathEl = document.createElement('span')
        pathEl.className = 'settings-trusted-path'
        pathEl.textContent = folder
        pathEl.title = folder
        const removeBtn = document.createElement('button')
        removeBtn.type = 'button'
        removeBtn.className = 'settings-trusted-remove'
        removeBtn.textContent = 'Удалить'
        removeBtn.addEventListener('click', () => {
          const nextFolders = removeTrustedFolder(folder)
          setAppSettings({ ...getAppSettings(), trustedFolders: nextFolders })
          renderTrustedFolders()
          showStatus('Папка удалена из доверенных', 'neutral')
        })
        chip.append(pathEl, removeBtn)
        return chip
      })
    )
  }

  const renderCodeContextStatus = (status: CodeContextIndexStatus | null, savedTokens = 0, savingsPercent = 0): void => {
    if (!codeContextStatusEl) return
    if (!status) {
      codeContextStatusEl.textContent = 'Откройте папку проекта для индексации'
      return
    }
    const summary = formatVectorStatusSummary(status)
    const savingsText = savedTokens > 0 ? ` · экономия ${savedTokens} tok (${savingsPercent}%)` : ''
    const errText = status.vectorState === 'error' && status.lastError ? ` (${status.lastError})` : ''
    codeContextStatusEl.textContent = `${summary} · ${status.fileCount} файлов, ${status.edgeCount} связей${savingsText}${errText}`
  }

  const syncCodeContext = async (): Promise<void> => {
    const api = window.api?.codeContext
    if (!api) {
      if (codeContextStatusEl) codeContextStatusEl.textContent = 'Доступно только в приложении Zipply'
      if (codeContextReindexBtn) codeContextReindexBtn.disabled = true
      return
    }
    try {
      const cfg = await api.getSettings()
      codeContextEnabledSwitch?.setAttribute('aria-checked', String(cfg.enabled))
      selectSegment(codeContextCompressionGroup, cfg.compression)
      selectSegment(codeContextEmbeddingGroup, cfg.embeddingMode)

      const folder = getActiveWorkspaceContext().folderPath
      if (!folder) {
        renderCodeContextStatus(null)
        if (codeContextReindexBtn) codeContextReindexBtn.disabled = true
        return
      }
      if (codeContextReindexBtn) codeContextReindexBtn.disabled = false
      const [status, savings] = await Promise.all([api.getStatus(folder), api.getSavings(folder)])
      renderCodeContextStatus(status, savings.savedTokens, savings.savingsPercent)
    } catch {
      renderCodeContextStatus(null)
    }
  }

  const sync = (): void => {
    const settings = getAppSettings()
    selectSegment(accessGroup, settings.accessMode)
    if (accessHint) accessHint.textContent = ACCESS_MODE_HINTS[settings.accessMode]
    renderTrustedFolders()
    populateShellOptions()
    updateShellDescription()
    if (customShellInput) customShellInput.value = settings.terminalCustomShellPath
    if (shellArgsInput) shellArgsInput.value = settings.terminalShellArgs
    loadProfileSwitch?.setAttribute('aria-checked', String(settings.terminalLoadProfile))
    selectSegment(cwdModeGroup, settings.terminalCwdMode)
    fontSelect?.setValue(settings.terminalFontPreset)
    fontSizeSelect?.setValue(String(settings.terminalFontSize))
    lineHeightSelect?.setValue(String(settings.terminalLineHeight))
    selectSegment(cursorStyleGroup, settings.terminalCursorStyle)
    cursorBlinkSwitch?.setAttribute('aria-checked', String(settings.terminalCursorBlink))
    scrollbackSelect?.setValue(String(settings.terminalScrollback))
    copyOnSelectSwitch?.setAttribute('aria-checked', String(settings.terminalCopyOnSelect))
    if (!window.api?.userPrompt && promptField) {
      promptField.value = settings.systemPrompt
    }
    void syncUserPromptControls()
    void refreshDetectedShells()
  }

  bindSegmentGroup(accessGroup, value => {
    if (!ACCESS_MODES.has(value as AccessMode)) return
    const next = { ...getAppSettings(), accessMode: value as AccessMode }
    setAppSettings(next)
    saveSettings(next)
    sync()
    showStatus('Режим доступа сохранён', 'neutral')
  })

  customShellInput?.addEventListener('input', () => {
    const next = { ...getAppSettings(), terminalCustomShellPath: customShellInput.value.trim() }
    setAppSettings(next)
    saveSettings(next)
    updateShellDescription()
  })

  customShellInput?.addEventListener('change', () => {
    showStatus('Путь к оболочке сохранён', 'neutral')
  })

  shellArgsInput?.addEventListener('input', () => {
    const next = { ...getAppSettings(), terminalShellArgs: shellArgsInput.value }
    setAppSettings(next)
    saveSettings(next)
  })

  shellArgsInput?.addEventListener('change', () => {
    showStatus('Аргументы запуска сохранены', 'neutral')
  })

  loadProfileSwitch?.addEventListener('click', () => {
    const settings = getAppSettings()
    const nextFlag = !settings.terminalLoadProfile
    const next = { ...settings, terminalLoadProfile: nextFlag }
    setAppSettings(next)
    saveSettings(next)
    sync()
    showStatus(nextFlag ? 'Профиль оболочки включён' : 'Профиль оболочки отключён', 'neutral')
  })

  bindSegmentGroup(cwdModeGroup, value => {
    const next = { ...getAppSettings(), terminalCwdMode: normalizeTerminalCwdMode(value) }
    setAppSettings(next)
    saveSettings(next)
    sync()
    showStatus('Начальная папка сохранена', 'neutral')
  })

  bindSegmentGroup(cursorStyleGroup, value => {
    const next = { ...getAppSettings(), terminalCursorStyle: normalizeTerminalCursorStyle(value) }
    setAppSettings(next)
    saveSettings(next)
    sync()
    showStatus('Стиль курсора обновлён', 'neutral')
  })

  cursorBlinkSwitch?.addEventListener('click', () => {
    const settings = getAppSettings()
    const nextFlag = !settings.terminalCursorBlink
    const next = { ...settings, terminalCursorBlink: nextFlag }
    setAppSettings(next)
    saveSettings(next)
    sync()
    showStatus(nextFlag ? 'Мигание курсора включено' : 'Мигание курсора отключено', 'neutral')
  })

  copyOnSelectSwitch?.addEventListener('click', () => {
    const settings = getAppSettings()
    const nextFlag = !settings.terminalCopyOnSelect
    const next = { ...settings, terminalCopyOnSelect: nextFlag }
    setAppSettings(next)
    saveSettings(next)
    sync()
    showStatus(nextFlag ? 'Копирование при выделении включено' : 'Копирование при выделении отключено', 'neutral')
  })

  promptField?.addEventListener('input', () => {
    const value = promptField.value
    const bytes = countUtf8Bytes(value)
    applyUserPromptMeta(bytes, MAX_USER_PROMPT_BYTES, lastUserPromptPath)
    if (!window.api?.userPrompt) {
      const next = { ...getAppSettings(), systemPrompt: value }
      setAppSettings(next)
      saveSettings(next)
      onStorageChanged()
      if (bytes > MAX_USER_PROMPT_BYTES) {
        showStatus(`Личный промпт превышает лимит (${bytes} из ${MAX_USER_PROMPT_BYTES} байт)`, 'error')
      }
      return
    }
    if (bytes > MAX_USER_PROMPT_BYTES) {
      showStatus(`Личный промпт превышает лимит (${bytes} из ${MAX_USER_PROMPT_BYTES} байт)`, 'error')
      return
    }
    pendingUserPromptSaves++
    userPromptSaveChain = userPromptSaveChain.then(async () => {
      try {
        const saved = await saveUserPromptState(value)
        lastUserPromptPath = saved.filePath
        if (pendingUserPromptSaves === 1 && promptField && promptField.value === value) {
          applyUserPromptMeta(saved.bytes, saved.maxBytes, saved.filePath)
        }
      } catch (error) {
        showStatus(error instanceof Error ? error.message : 'Не удалось сохранить личный промпт', 'error')
      } finally {
        pendingUserPromptSaves--
        onStorageChanged()
      }
    })
  })

  promptField?.addEventListener('change', () => {
    if (countUtf8Bytes(promptField.value) <= MAX_USER_PROMPT_BYTES) {
      showStatus('Личный промпт сохранён', 'neutral')
    }
  })

  codeContextEnabledSwitch?.addEventListener('click', async () => {
    const api = window.api?.codeContext
    if (!api) return
    const next = codeContextEnabledSwitch.getAttribute('aria-checked') !== 'true'
    codeContextEnabledSwitch.setAttribute('aria-checked', String(next))
    await api.updateSettings({ enabled: next })
    if (next) {
      const ctx = getActiveWorkspaceContext()
      if (ctx.folderPath && ctx.isProject !== false) {
        void activateWorkspaceVectorization(ctx.folderPath)
      }
    }
    showStatus(next ? 'Движок контекста кода включён' : 'Движок контекста кода выключен', 'success')
  })

  bindSegmentGroup(codeContextCompressionGroup, async value => {
    const api = window.api?.codeContext
    if (!api) return
    const level = normalizeCompressionLevel(value)
    selectSegment(codeContextCompressionGroup, level)
    await api.updateSettings({ compression: level })
    showStatus(`Сжатие контекста: ${COMPRESSION_LABELS[level]}`, 'success')
  })

  bindSegmentGroup(codeContextEmbeddingGroup, async value => {
    const api = window.api?.codeContext
    if (!api) return
    const mode = normalizeEmbeddingMode(value)
    selectSegment(codeContextEmbeddingGroup, mode)
    await api.updateSettings({ embeddingMode: mode })
    if (mode === 'auto') {
      const ctx = getActiveWorkspaceContext()
      if (ctx.folderPath && ctx.isProject !== false) {
        void activateWorkspaceVectorization(ctx.folderPath)
      }
    }
    showStatus(`Семантический поиск: ${EMBEDDING_LABELS[mode]}`, 'success')
  })

  codeContextReindexBtn?.addEventListener('click', async () => {
    const api = window.api?.codeContext
    const folder = getActiveWorkspaceContext().folderPath
    if (!api || !folder) return
    codeContextReindexBtn.disabled = true
    if (codeContextStatusEl) codeContextStatusEl.textContent = 'Индексация…'
    try {
      const status = await api.reindex(folder, true)
      const savings = await api.getSavings(folder)
      renderCodeContextStatus(status, savings.savedTokens, savings.savingsPercent)
      showStatus(`Индекс обновлён: ${status.chunkCount} чанков`, 'success')
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'Ошибка переиндексации', 'error')
    } finally {
      codeContextReindexBtn.disabled = false
    }
  })

  codeContextClearBtn?.addEventListener('click', async () => {
    const api = window.api?.codeContext
    const folder = getActiveWorkspaceContext().folderPath
    if (!api) return
    codeContextClearBtn.disabled = true
    try {
      await api.clearCache(folder)
      await syncCodeContext()
      onStorageChanged()
      showStatus('Кэш индекса контекста очищен', 'success')
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'Не удалось очистить кэш', 'error')
    } finally {
      codeContextClearBtn.disabled = false
    }
  })

  window.api?.userPrompt?.onChanged((state: UserPromptState) => {
    cacheUserPromptPath(state.filePath)
    lastUserPromptPath = state.filePath
    if (pendingUserPromptSaves > 0) return
    if (promptField) promptField.value = state.content
    applyUserPromptMeta(state.bytes, state.maxBytes, state.filePath)
    onStorageChanged()
  })

  window.api?.codeContext?.onStatusChanged(status => {
    const folder = getActiveWorkspaceContext().folderPath
    if (folder && status.workspacePath.toLowerCase() === folder.toLowerCase()) {
      renderCodeContextStatus(status)
    }
    onStorageChanged()
  })

  return {
    sync,
    syncCodeContext,
    resetPromptDisplay: () => {
      if (promptField) promptField.value = ''
      applyUserPromptMeta(0, MAX_USER_PROMPT_BYTES, lastUserPromptPath)
      if (window.api?.userPrompt) {
        pendingUserPromptSaves++
        userPromptSaveChain = userPromptSaveChain.then(async () => {
          try {
            const saved = await saveUserPromptState('')
            lastUserPromptPath = saved.filePath
            applyUserPromptMeta(saved.bytes, saved.maxBytes, saved.filePath)
          } finally {
            pendingUserPromptSaves--
          }
        })
      }
    }
  }
}
