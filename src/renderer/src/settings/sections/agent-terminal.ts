import { expandsAccess, confirmAccess } from '../access'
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
import {
  cacheUserPromptPath,
  loadUserPromptState,
  saveSettings,
  saveUserPromptState,
  type AccessMode,
  type AppSettings
} from '../../services/settingsService'
import {
  bindCustomSelect,
  bindSegmentGroup,
  selectSegment,
  type SelectOptionItem,
  type SettingsStatusState
} from '../settings-controls'

const ACCESS_MODES = new Set<AccessMode>(['read-only', 'confirm', 'automatic', 'unrestricted'])

const ACCESS_MODE_HINTS: Record<AccessMode, string> = {
  'read-only': 'Агент может только читать файлы и анализировать проект, без изменений и команд.',
  confirm: 'Агент запрашивает разрешение перед записью файлов и запуском команд.',
  automatic: 'Агент свободно редактирует файлы в проекте, но спрашивает перед потенциально опасными командами.',
  unrestricted: 'Полная автономия без подтверждений.'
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

  const terminalShellDesc = root.querySelector<HTMLElement>('#settings-terminal-shell-desc')
  const customShellRow = root.querySelector<HTMLElement>('#settings-terminal-custom-shell-row')
  const customShellInput = root.querySelector<HTMLInputElement>('#settings-terminal-custom-shell')
  const shellArgsInput = root.querySelector<HTMLInputElement>('#settings-terminal-shell-args')
  const loadProfileSwitch = root.querySelector<HTMLButtonElement>('[data-setting="terminalLoadProfile"]')
  const cwdModeGroup = root.querySelector<HTMLElement>('[data-setting="terminalCwdMode"]')
  const cursorStyleGroup = root.querySelector<HTMLElement>('[data-setting="terminalCursorStyle"]')
  const cursorBlinkSwitch = root.querySelector<HTMLButtonElement>('[data-setting="terminalCursorBlink"]')
  const copyOnSelectSwitch = root.querySelector<HTMLButtonElement>('[data-setting="terminalCopyOnSelect"]')

  const commitSettings = (next: AppSettings): boolean => {
    if (!saveSettings(next)) {
      showStatus('Не удалось сохранить настройки. Повторите изменение.', 'error')
      return false
    }
    setAppSettings(next)
    return true
  }

  const shellSelect = bindCustomSelect(root.querySelector<HTMLElement>('#settings-terminal-shell-select'), value => {
    const next = { ...getAppSettings(), terminalShell: normalizeTerminalShell(value) }
    if (!commitSettings(next)) { sync(); return }
    updateShellDescription()
    showStatus('Оболочка терминала сохранена', 'neutral')
  })

  const fontSelect = bindCustomSelect(root.querySelector<HTMLElement>('#settings-terminal-font-select'), value => {
    const next = { ...getAppSettings(), terminalFontPreset: normalizeTerminalFontPreset(value) }
    if (!commitSettings(next)) { sync(); return }
    showStatus('Шрифт терминала обновлён', 'neutral')
  })

  const fontSizeSelect = bindCustomSelect(root.querySelector<HTMLElement>('#settings-terminal-font-size-select'), value => {
    const next = { ...getAppSettings(), terminalFontSize: normalizeTerminalFontSize(value) }
    if (!commitSettings(next)) { sync(); return }
    showStatus('Размер шрифта обновлён', 'neutral')
  })

  const lineHeightSelect = bindCustomSelect(root.querySelector<HTMLElement>('#settings-terminal-line-height-select'), value => {
    const next = { ...getAppSettings(), terminalLineHeight: normalizeTerminalLineHeight(value) }
    if (!commitSettings(next)) { sync(); return }
    showStatus('Межстрочный интервал обновлён', 'neutral')
  })

  const scrollbackSelect = bindCustomSelect(root.querySelector<HTMLElement>('#settings-terminal-scrollback-select'), value => {
    const next = { ...getAppSettings(), terminalScrollback: normalizeTerminalScrollback(value) }
    if (!commitSettings(next)) { sync(); return }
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
          const settings = getAppSettings()
          const trustedFolders = settings.trustedFolders.filter(item => item !== folder)
          if (!commitSettings({ ...settings, trustedFolders })) return
          renderTrustedFolders()
          showStatus('Папка удалена из доверенных', 'neutral')
        })
        chip.append(pathEl, removeBtn)
        return chip
      })
    )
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

  bindSegmentGroup(accessGroup, async value => {
    if (!ACCESS_MODES.has(value as AccessMode)) return
    const previous = getAppSettings().accessMode
    if (previous === value) return
    if (expandsAccess(previous, value as AccessMode)) {
      selectSegment(accessGroup, previous)
      if (!await confirmAccess(value as AccessMode) || root.hidden || getAppSettings().accessMode !== previous) return
    }
    const next = { ...getAppSettings(), accessMode: value as AccessMode }
    if (!commitSettings(next)) { sync(); return }
    sync()
    showStatus('Режим доступа сохранён', 'neutral')
  })

  let customShellSaved = true
  let shellArgsSaved = true
  customShellInput?.addEventListener('input', () => {
    const next = { ...getAppSettings(), terminalCustomShellPath: customShellInput.value.trim() }
    customShellSaved = commitSettings(next)
    updateShellDescription()
  })

  customShellInput?.addEventListener('change', () => {
    if (customShellSaved) showStatus('Путь к оболочке сохранён', 'neutral')
  })

  shellArgsInput?.addEventListener('input', () => {
    const next = { ...getAppSettings(), terminalShellArgs: shellArgsInput.value }
    shellArgsSaved = commitSettings(next)
  })

  shellArgsInput?.addEventListener('change', () => {
    if (shellArgsSaved) showStatus('Аргументы запуска сохранены', 'neutral')
  })

  loadProfileSwitch?.addEventListener('click', () => {
    const settings = getAppSettings()
    const nextFlag = !settings.terminalLoadProfile
    const next = { ...settings, terminalLoadProfile: nextFlag }
    if (!commitSettings(next)) { sync(); return }
    sync()
    showStatus(nextFlag ? 'Профиль оболочки включён' : 'Профиль оболочки отключён', 'neutral')
  })

  bindSegmentGroup(cwdModeGroup, value => {
    const next = { ...getAppSettings(), terminalCwdMode: normalizeTerminalCwdMode(value) }
    if (!commitSettings(next)) { sync(); return }
    sync()
    showStatus('Начальная папка сохранена', 'neutral')
  })

  bindSegmentGroup(cursorStyleGroup, value => {
    const next = { ...getAppSettings(), terminalCursorStyle: normalizeTerminalCursorStyle(value) }
    if (!commitSettings(next)) { sync(); return }
    sync()
    showStatus('Стиль курсора обновлён', 'neutral')
  })

  cursorBlinkSwitch?.addEventListener('click', () => {
    const settings = getAppSettings()
    const nextFlag = !settings.terminalCursorBlink
    const next = { ...settings, terminalCursorBlink: nextFlag }
    if (!commitSettings(next)) { sync(); return }
    sync()
    showStatus(nextFlag ? 'Мигание курсора включено' : 'Мигание курсора отключено', 'neutral')
  })

  copyOnSelectSwitch?.addEventListener('click', () => {
    const settings = getAppSettings()
    const nextFlag = !settings.terminalCopyOnSelect
    const next = { ...settings, terminalCopyOnSelect: nextFlag }
    if (!commitSettings(next)) { sync(); return }
    sync()
    showStatus(nextFlag ? 'Копирование при выделении включено' : 'Копирование при выделении отключено', 'neutral')
  })

  promptField?.addEventListener('input', () => {
    const value = promptField.value
    const bytes = countUtf8Bytes(value)
    applyUserPromptMeta(bytes, MAX_USER_PROMPT_BYTES, lastUserPromptPath)
    if (bytes > MAX_USER_PROMPT_BYTES) {
      showStatus('Личный промпт превышает лимит в ' + MAX_USER_PROMPT_BYTES + ' байт', 'error')
      return
    }
    if (!window.api?.userPrompt) {
      if (commitSettings({ ...getAppSettings(), systemPrompt: value })) {
        onStorageChanged()
        showStatus('Личный промпт сохранён', 'neutral')
      }
      return
    }
    pendingUserPromptSaves++
    userPromptSaveChain = userPromptSaveChain.then(async () => {
      try {
        const saved = await saveUserPromptState(value)
        lastUserPromptPath = saved.filePath
        if (pendingUserPromptSaves === 1 && promptField && promptField.value === value) {
          applyUserPromptMeta(saved.bytes, saved.maxBytes, saved.filePath)
          showStatus('Личный промпт сохранён', 'neutral')
        }
      } catch (error) {
        showStatus(error instanceof Error ? error.message : 'Не удалось сохранить личный промпт', 'error')
      } finally {
        pendingUserPromptSaves--
        onStorageChanged()
      }
    })
  })

  window.api?.userPrompt?.onChanged((state: UserPromptState) => {
    cacheUserPromptPath(state.filePath)
    lastUserPromptPath = state.filePath
    if (pendingUserPromptSaves > 0) return
    if (promptField) promptField.value = state.content
    applyUserPromptMeta(state.bytes, state.maxBytes, state.filePath)
    onStorageChanged()
  })

  return {
    sync,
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
