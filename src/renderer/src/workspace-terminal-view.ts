import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import {
  isTerminalLive,
  resolveTerminalFontFamily,
  terminalShells,
  type DetectedShellInfo,
  type TerminalLaunchOptions,
  type TerminalSessionSummary,
  type TerminalShellPreference
} from '../../shared/terminal'
import { showContextMenu, type ContextMenuEntry } from './context-menu'
import { loadSettings, SETTINGS_CHANGED_EVENT, type AppSettings } from './services/settingsService'
import { dispatchAddTerminalOutputToChat, registerTerminalSelectionProvider } from './services/terminalSelection'
import { copyTextToClipboard, readTextFromClipboard } from './utils/clipboard'
import {
  consumePendingOpenWorkspaceTerminal,
  getActiveWorkspaceContext,
  subscribeOpenWorkspaceTerminal,
  subscribeWorkspaceContext
} from './services/workspaceContext'
import type { MountedViewHandle } from './workspace-diff-view'

const IS_WINDOWS = typeof navigator !== 'undefined' && /win/i.test(navigator.userAgent || navigator.platform || '')

const FALLBACK_SHELL_OPTIONS: Array<{ id: TerminalShellPreference; label: string }> = IS_WINDOWS
  ? [
      { id: 'pwsh', label: terminalShells.pwsh },
      { id: 'powershell', label: terminalShells.powershell },
      { id: 'cmd', label: terminalShells.cmd },
      { id: 'git-bash', label: terminalShells['git-bash'] }
    ]
  : [
      { id: 'bash', label: terminalShells.bash },
      { id: 'zsh', label: terminalShells.zsh },
      { id: 'fish', label: terminalShells.fish },
      { id: 'sh', label: terminalShells.sh }
    ]

const ZIPPLY_XTERM_THEME = {
  background: '#00000000',
  foreground: '#d8d8dc',
  cursor: '#ececf0',
  cursorAccent: '#171717',
  selectionBackground: 'rgba(255, 255, 255, 0.16)',
  selectionInactiveBackground: 'rgba(255, 255, 255, 0.10)',
  black: '#2c2c30',
  red: '#e86e68',
  green: '#7ad696',
  yellow: '#e8c468',
  blue: '#6cb0f5',
  magenta: '#d68c87',
  cyan: '#6bd4dc',
  white: '#dcdcdf',
  brightBlack: '#686870',
  brightRed: '#ff8b85',
  brightGreen: '#96eba9',
  brightYellow: '#f6d884',
  brightBlue: '#8fc8ff',
  brightMagenta: '#eba8a3',
  brightCyan: '#8ee8ef',
  brightWhite: '#f5f5f7'
} as const

function formatChipExitCode(code: number): string {
  if (code === -1073741510 || code === 3221225786) return '^C'
  if (Math.abs(code) > 999) return 'err'
  return String(code)
}

function toLaunchOptions(settings: AppSettings): TerminalLaunchOptions {
  return {
    customShellPath: settings.terminalCustomShellPath,
    shellArgs: settings.terminalShellArgs,
    loadProfile: settings.terminalLoadProfile,
    cwdMode: settings.terminalCwdMode
  }
}

const AI_HISTORY_ID = '__ai_history__'

export function mountWorkspaceTerminalView(container: HTMLElement): MountedViewHandle {
  let destroyed = false
  let context = getActiveWorkspaceContext()
  let sessions: TerminalSessionSummary[] = []
  let detectedShells: DetectedShellInfo[] = []
  let activeId: string | null = null
  let cachedAiLog = ''
  let historyDismissedForKey = ''
  let autoCreateAttemptedForKey = ''
  let creating = false
  let attachSeq = 0
  let rawCursor = 0
  let fitRaf: number | undefined
  let ptyResizeTimer: number | undefined
  let lastSentGrid: { cols: number; rows: number } = { cols: 100, rows: 28 }

  const root = document.createElement('div')
  root.className = 'ws-terminal'
  container.replaceChildren(root)

  // Minimal header bar matching Files / Changes
  const bar = document.createElement('div')
  bar.className = 'ws-subtabs-bar ws-term-bar'

  const stripWrap = document.createElement('div')
  stripWrap.className = 'ws-term-strip-wrap'

  const scrollLeftBtn = document.createElement('button')
  scrollLeftBtn.type = 'button'
  scrollLeftBtn.className = 'ws-icon-btn ws-term-scroll-tab-btn'
  scrollLeftBtn.title = 'Прокрутить вкладки влево'
  scrollLeftBtn.ariaLabel = 'Прокрутить вкладки влево'
  scrollLeftBtn.textContent = '‹'
  scrollLeftBtn.hidden = true

  const sessionStrip = document.createElement('div')
  sessionStrip.className = 'ws-segmented ws-term-sessions zipply-scroll'
  sessionStrip.role = 'tablist'
  sessionStrip.ariaLabel = 'Сессии терминала'

  const scrollRightBtn = document.createElement('button')
  scrollRightBtn.type = 'button'
  scrollRightBtn.className = 'ws-icon-btn ws-term-scroll-tab-btn'
  scrollRightBtn.title = 'Прокрутить вкладки вправо'
  scrollRightBtn.ariaLabel = 'Прокрутить вкладки вправо'
  scrollRightBtn.textContent = '›'
  scrollRightBtn.hidden = true

  stripWrap.append(scrollLeftBtn, sessionStrip, scrollRightBtn)

  const tools = document.createElement('div')
  tools.className = 'ws-subtabs-tools ws-term-tools'

  const sigintBtn = document.createElement('button')
  sigintBtn.type = 'button'
  sigintBtn.className = 'ws-term-key-btn'
  sigintBtn.title = 'Прервать команду (Ctrl+C)'
  sigintBtn.ariaLabel = 'Прервать (Ctrl+C)'
  sigintBtn.textContent = '^C'

  const stopBtn = document.createElement('button')
  stopBtn.type = 'button'
  stopBtn.className = 'ws-icon-btn ws-term-stop-btn'
  stopBtn.title = 'Остановить процесс'
  stopBtn.ariaLabel = 'Остановить терминал'
  const stopIcon = document.createElement('span')
  stopIcon.className = 'ui-icon pack-icon icon-stop'
  stopIcon.ariaHidden = 'true'
  stopBtn.append(stopIcon)

  const clearBtn = document.createElement('button')
  clearBtn.type = 'button'
  clearBtn.className = 'ws-icon-btn ws-term-action-btn'
  clearBtn.title = 'Очистить экран терминала'
  clearBtn.ariaLabel = 'Очистить экран'
  const clearIcon = document.createElement('span')
  clearIcon.className = 'ui-icon pack-icon icon-format'
  clearIcon.ariaHidden = 'true'
  clearBtn.append(clearIcon)

  const newBtn = document.createElement('button')
  newBtn.type = 'button'
  newBtn.className = 'ws-icon-btn ws-term-new-btn'
  newBtn.title = 'Создать терминал (ПКМ — выбрать оболочку)'
  newBtn.ariaLabel = 'Создать терминал'
  const newIcon = document.createElement('span')
  newIcon.className = 'ui-icon pack-icon icon-add'
  newIcon.ariaHidden = 'true'
  newBtn.append(newIcon)

  tools.append(sigintBtn, stopBtn, clearBtn, newBtn)
  bar.append(stripWrap, tools)

  const stage = document.createElement('div')
  stage.className = 'ws-term-stage'

  const screen = document.createElement('div')
  screen.className = 'ws-term-screen'
  screen.role = 'region'
  screen.ariaLabel = 'Экран терминала'

  const xtermHost = document.createElement('div')
  xtermHost.className = 'ws-term-xterm'

  const scrollBottomBtn = document.createElement('button')
  scrollBottomBtn.type = 'button'
  scrollBottomBtn.className = 'ws-term-scroll-btn'
  scrollBottomBtn.textContent = 'Вниз ↓'
  scrollBottomBtn.hidden = true

  const emptyState = document.createElement('div')
  emptyState.className = 'ws-empty-state ws-term-empty'
  emptyState.hidden = true

  screen.append(xtermHost)
  stage.append(screen, scrollBottomBtn, emptyState)
  root.append(bar, stage)

  const initialSettings = loadSettings()
  const xterm = new Terminal({
    allowTransparency: true,
    convertEol: false,
    cursorBlink: initialSettings.terminalCursorBlink,
    cursorStyle: initialSettings.terminalCursorStyle,
    fontFamily: resolveTerminalFontFamily(initialSettings.terminalFontPreset),
    fontSize: initialSettings.terminalFontSize,
    lineHeight: initialSettings.terminalLineHeight,
    scrollback: initialSettings.terminalScrollback,
    smoothScrollDuration: 90,
    theme: ZIPPLY_XTERM_THEME
  })

  const fitAddon = new FitAddon()
  const webLinksAddon = new WebLinksAddon((_event, uri) => {
    window.open(uri, '_blank', 'noopener,noreferrer')
  })
  xterm.loadAddon(fitAddon)
  xterm.loadAddon(webLinksAddon)
  xterm.open(xtermHost)

  const activeSession = (): TerminalSessionSummary | undefined =>
    sessions.find(s => s.id === activeId)

  const sendInput = (chars: string): void => {
    const active = activeSession()
    // Guard AI sessions from accidental keystrokes that would corrupt activeSentinel parsing.
    if (!active || active.origin === 'ai' || !isTerminalLive(active.status) || !context.sessionId || !chars) return
    window.api?.terminal?.write?.(context.sessionId, active.id, chars, context.folderPath)
  }

  const focusTerminal = (): void => {
    if (!screen.hidden) xterm.focus()
  }

  const syncScrollBottomBtn = (): void => {
    const active = activeSession()
    if (!active) {
      scrollBottomBtn.hidden = true
      return
    }
    const buf = xterm.buffer.active
    const atBottom = buf.viewportY >= buf.baseY
    scrollBottomBtn.hidden = atBottom
  }

  const isScreenMeasurable = (): boolean =>
    !destroyed &&
    !screen.hidden &&
    screen.offsetParent !== null &&
    screen.clientWidth >= 80 &&
    screen.clientHeight >= 48

  const flushPtyResize = (cols: number, rows: number): void => {
    const active = activeSession()
    if (!active || !isTerminalLive(active.status) || !context.sessionId) return
    if (cols === lastSentGrid.cols && rows === lastSentGrid.rows) return
    lastSentGrid = { cols, rows }
    window.api?.terminal?.resize?.(context.sessionId, active.id, cols, rows, context.folderPath)
  }

  const scheduleFit = (immediatePty = false): void => {
    if (destroyed) return
    if (fitRaf !== undefined) cancelAnimationFrame(fitRaf)
    fitRaf = requestAnimationFrame(() => {
      fitRaf = undefined
      if (!isScreenMeasurable()) return
      const dims = fitAddon.proposeDimensions()
      if (!dims || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows)) return
      const cols = Math.max(20, Math.min(320, dims.cols))
      const rows = Math.max(4, Math.min(160, dims.rows))
      if (cols !== xterm.cols || rows !== xterm.rows) {
        xterm.resize(cols, rows)
      }
      if (immediatePty) {
        if (ptyResizeTimer !== undefined) {
          window.clearTimeout(ptyResizeTimer)
          ptyResizeTimer = undefined
        }
        flushPtyResize(cols, rows)
      } else {
        if (ptyResizeTimer !== undefined) window.clearTimeout(ptyResizeTimer)
        ptyResizeTimer = window.setTimeout(() => {
          ptyResizeTimer = undefined
          flushPtyResize(xterm.cols, xterm.rows)
        }, 140)
      }
    })
  }

  const applyTerminalSettings = (settings: AppSettings): void => {
    const nextFont = resolveTerminalFontFamily(settings.terminalFontPreset)
    let layoutChanged = false
    if (xterm.options.fontFamily !== nextFont) {
      xterm.options.fontFamily = nextFont
      layoutChanged = true
    }
    if (xterm.options.fontSize !== settings.terminalFontSize) {
      xterm.options.fontSize = settings.terminalFontSize
      layoutChanged = true
    }
    if (xterm.options.lineHeight !== settings.terminalLineHeight) {
      xterm.options.lineHeight = settings.terminalLineHeight
      layoutChanged = true
    }
    xterm.options.cursorStyle = settings.terminalCursorStyle
    xterm.options.cursorBlink = settings.terminalCursorBlink
    xterm.options.scrollback = settings.terminalScrollback
    if (layoutChanged) scheduleFit(false)
  }

  const syncControls = (): void => {
    const hasChat = Boolean(context.sessionId && window.api?.terminal)
    const active = activeSession()
    const live = Boolean(active && isTerminalLive(active.status))
    const writable = Boolean(active && active.origin !== 'ai' && live)
    xterm.options.disableStdin = !writable

    newBtn.disabled = !hasChat || creating
    sigintBtn.hidden = !live
    sigintBtn.disabled = !live
    stopBtn.hidden = !live
    stopBtn.disabled = !live
    clearBtn.disabled = !active

    if (!window.api?.terminal) {
      emptyState.hidden = false
      emptyState.textContent = 'Терминал доступен в десктопном режиме приложения.'
      screen.hidden = true
    } else if (!context.sessionId) {
      emptyState.hidden = false
      emptyState.textContent = 'Откройте чат, чтобы запустить терминал.'
      screen.hidden = true
    } else if (sessions.length === 0 && !creating) {
      emptyState.hidden = false
      emptyState.textContent = 'Нет открытых терминалов. Нажмите «+».'
      screen.hidden = true
    } else {
      emptyState.hidden = true
      screen.hidden = false
      scheduleFit(false)
    }
  }

  const renderSessionStrip = (): void => {
    const frag = document.createDocumentFragment()
    for (const s of sessions) {
      const chip = document.createElement('div')
      chip.className = 'ws-term-chip'
      chip.dataset.active = String(s.id === activeId)
      chip.dataset.origin = s.origin
      chip.dataset.status = s.status

      const selectBtn = document.createElement('button')
      selectBtn.type = 'button'
      selectBtn.className = 'ws-term-chip-btn'
      selectBtn.role = 'tab'
      selectBtn.ariaSelected = String(s.id === activeId)
      const displayTitle = (s.title || s.shell).replace(/^(?:ИИ|AI)\s*·\s*/i, '')
      selectBtn.title = s.command && s.command !== s.shell ? `${s.command}\n${s.cwd}` : `${displayTitle}\n${s.cwd}`

      if (s.origin === 'ai') {
        const aiTag = document.createElement('span')
        aiTag.className = 'ws-term-origin-badge'
        aiTag.textContent = 'AI'
        selectBtn.append(aiTag)
      }

      const name = document.createElement('span')
      name.className = 'ws-term-chip-title'
      name.textContent = displayTitle
      selectBtn.append(name)

      if (!isTerminalLive(s.status) && s.exitCode !== null) {
        const codeSpan = document.createElement('span')
        codeSpan.className = 'ws-term-exit-code'
        codeSpan.textContent = formatChipExitCode(s.exitCode)
        codeSpan.title = `Код завершения: ${s.exitCode}`
        selectBtn.append(codeSpan)
      }

      selectBtn.addEventListener('click', () => {
        if (activeId !== s.id) {
          void attachSession(s.id).then(() => {
            if (!destroyed) focusTerminal()
          })
        } else {
          focusTerminal()
        }
      })
      chip.addEventListener('auxclick', event => {
        if (event.button === 1) {
          event.preventDefault()
          void closeSession(s.id)
        }
      })

      const closeBtn = document.createElement('button')
      closeBtn.type = 'button'
      closeBtn.className = 'ws-term-chip-close'
      closeBtn.title = 'Закрыть терминал'
      closeBtn.ariaLabel = `Закрыть терминал ${s.title}`
      const closeIcon = document.createElement('span')
      closeIcon.className = 'ui-icon pack-icon icon-close'
      closeIcon.ariaHidden = 'true'
      closeBtn.append(closeIcon)
      closeBtn.addEventListener('click', event => {
        event.stopPropagation()
        void closeSession(s.id)
      })

      chip.append(selectBtn, closeBtn)
      frag.append(chip)
    }
    sessionStrip.replaceChildren(frag)
    syncControls()
    requestAnimationFrame(() => {
      if (destroyed) return
      const activeChip = sessionStrip.querySelector<HTMLElement>(".ws-term-chip[data-active='true']")
      activeChip?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      syncStripArrows()
    })
  }

  const syncStripArrows = (): void => {
    const overflow = sessionStrip.scrollWidth > sessionStrip.clientWidth + 2
    scrollLeftBtn.hidden = !overflow
    scrollRightBtn.hidden = !overflow
    if (overflow) {
      scrollLeftBtn.disabled = sessionStrip.scrollLeft <= 1
      scrollRightBtn.disabled = sessionStrip.scrollLeft + sessionStrip.clientWidth >= sessionStrip.scrollWidth - 1
    }
  }

  const attachSession = async (terminalId: string): Promise<void> => {
    if (!context.sessionId || !window.api?.terminal) return
    if (terminalId === AI_HISTORY_ID) {
      activeId = AI_HISTORY_ID
      xterm.reset()
      if (cachedAiLog) xterm.write(cachedAiLog)
      rawCursor = cachedAiLog.length
      renderSessionStrip()
      scheduleFit(false)
      return
    }
    const seq = ++attachSeq
    activeId = terminalId
    xterm.reset()
    rawCursor = 0
    renderSessionStrip()

    try {
      const snap = await window.api.terminal.attach(context.sessionId, terminalId, context.folderPath)
      if (destroyed || seq !== attachSeq || activeId !== terminalId) return
      const idx = sessions.findIndex(s => s.id === snap.id)
      if (idx !== -1) sessions[idx] = snap
      else sessions.push(snap)
      xterm.reset()
      if (snap.rawBuffer) xterm.write(snap.rawBuffer)
      rawCursor = snap.rawCursor
      renderSessionStrip()
      scheduleFit(true)
    } catch {
      if (!destroyed && seq === attachSeq) syncControls()
    }
  }

  const createSession = async (shell?: TerminalShellPreference): Promise<void> => {
    if (!context.sessionId || !window.api?.terminal || creating) return
    creating = true
    syncControls()
    const settings = loadSettings()
    const dims = isScreenMeasurable() ? fitAddon.proposeDimensions() : undefined
    const cols = dims?.cols && dims.cols >= 20 ? Math.min(320, dims.cols) : lastSentGrid.cols
    const rows = dims?.rows && dims.rows >= 4 ? Math.min(160, dims.rows) : lastSentGrid.rows
    lastSentGrid = { cols, rows }
    const chosenShell = shell ?? settings.terminalShell
    try {
      const snap = await window.api.terminal.create(
        context.sessionId,
        context.folderPath,
        cols,
        rows,
        chosenShell,
        toLaunchOptions(settings)
      )
      if (destroyed) return
      if (!sessions.some(s => s.id === snap.id)) sessions.push(snap)
      activeId = snap.id
      xterm.reset()
      if (snap.rawBuffer) xterm.write(snap.rawBuffer)
      rawCursor = snap.rawCursor
      renderSessionStrip()
      scheduleFit(true)
      focusTerminal()
    } finally {
      creating = false
      syncControls()
    }
  }

  const closeSession = async (terminalId: string): Promise<void> => {
    if (!context.sessionId || !window.api?.terminal) return
    if (terminalId === AI_HISTORY_ID) {
      historyDismissedForKey = `${context.sessionId}::${context.folderPath ?? ''}`
      cachedAiLog = ''
    } else {
      await window.api.terminal.close(context.sessionId, terminalId, context.folderPath).catch(() => {})
      if (destroyed) return
    }
    sessions = sessions.filter(s => s.id !== terminalId)
    if (activeId === terminalId) {
      const next = sessions.findLast(s => isTerminalLive(s.status)) ?? sessions.at(-1)
      activeId = next?.id ?? null
      if (activeId) void attachSession(activeId)
      else {
        xterm.reset()
        rawCursor = 0
        renderSessionStrip()
      }
    } else {
      renderSessionStrip()
    }
  }

  const refreshSessions = async (preferTerminalId?: string | null): Promise<void> => {
    const api = window.api?.terminal
    const sessionId = context.sessionId
    if (!api || !sessionId) {
      sessions = []
      activeId = null
      xterm.reset()
      rawCursor = 0
      renderSessionStrip()
      return
    }
    try {
      const list = await api.list(sessionId, context.folderPath)
      if (destroyed || context.sessionId !== sessionId) return
      const autoKey = `${sessionId}::${context.folderPath ?? ''}`
      const hasLiveAi = list.some(s => s.origin === 'ai')
      let nextSessions: TerminalSessionSummary[] = [...list]
      if (!hasLiveAi && historyDismissedForKey !== autoKey && api.getAiLog) {
        const aiLog = await api.getAiLog(sessionId, context.folderPath).catch(() => '')
        if (destroyed || context.sessionId !== sessionId) return
        if (aiLog && aiLog.trim().length > 0) {
          cachedAiLog = aiLog
          nextSessions.unshift({
            id: AI_HISTORY_ID,
            origin: 'ai',
            title: 'История',
            command: '',
            cwd: context.folderPath || '',
            shell: 'История ИИ',
            tty: true,
            status: 'stopped',
            exitCode: null,
            signal: null,
            startedAt: 0
          })
        } else {
          cachedAiLog = ''
        }
      }
      sessions = nextSessions

      const requested = preferTerminalId && (
        sessions.find(s => s.id === preferTerminalId || s.id.startsWith(preferTerminalId)) ??
        sessions.find(s => s.id === AI_HISTORY_ID)
      )
      const keepCurrent = activeId && sessions.find(s => s.id === activeId)
      const fallback = sessions.findLast(s => isTerminalLive(s.status)) ?? sessions.at(-1)
      const target = requested ?? keepCurrent ?? fallback

      if (target) {
        if (target.id !== activeId || rawCursor === 0) await attachSession(target.id)
        else renderSessionStrip()
        return
      }

      activeId = null
      renderSessionStrip()
      if (autoCreateAttemptedForKey !== autoKey) {
        autoCreateAttemptedForKey = autoKey
        await createSession()
      }
    } catch {
      if (!destroyed) syncControls()
    }
  }

  xterm.attachCustomKeyEventHandler(event => {
    if (event.type !== 'keydown') return true
    const lower = event.key.toLowerCase()
    if (event.ctrlKey && !event.altKey && !event.metaKey) {
      if (lower === 'c' && !event.shiftKey) {
        if (xterm.hasSelection()) {
          void copyTextToClipboard(xterm.getSelection())
          xterm.clearSelection()
          return false
        }
        return true
      }
      if (lower === 'c' && event.shiftKey) {
        if (xterm.hasSelection()) {
          void copyTextToClipboard(xterm.getSelection())
        }
        return false
      }
    }
    return true
  })

  const dataDisp = xterm.onData(data => {
    sendInput(data)
  })
  const scrollDisp = xterm.onScroll(() => syncScrollBottomBtn())
  const writeDisp = xterm.onWriteParsed(() => syncScrollBottomBtn())
  const selectionDisp = xterm.onSelectionChange(() => {
    if (!loadSettings().terminalCopyOnSelect || !xterm.hasSelection()) return
    const text = xterm.getSelection()
    if (text) void copyTextToClipboard(text)
  })

  screen.addEventListener('mouseup', () => {
    if (!xterm.hasSelection()) focusTerminal()
  })

  screen.addEventListener('contextmenu', event => {
    const active = activeSession()
    if (!active) return
    event.preventDefault()
    const selected = xterm.getSelection()
    const live = isTerminalLive(active.status)
    const items: ContextMenuEntry[] = []
    if (selected) {
      items.push({
        label: 'Копировать',
        icon: 'icon-copy',
        action: () => { void copyTextToClipboard(selected) }
      })
      items.push({
        label: 'Добавить в чат',
        icon: 'icon-terminal',
        action: () => {
          dispatchAddTerminalOutputToChat({ text: selected, title: active.title })
        }
      })
    }
    if (live && active.origin !== 'ai') {
      items.push({
        label: 'Вставить',
        icon: 'icon-edit',
        action: () => {
          void readTextFromClipboard().then(text => {
            if (text) xterm.paste(text)
            focusTerminal()
          })
        }
      })
    }
    items.push({
      label: 'Выделить всё',
      icon: 'icon-format',
      action: () => {
        xterm.selectAll()
        focusTerminal()
      }
    })
    if (live) {
      items.push({
        label: 'Прервать (Ctrl+C)',
        icon: 'icon-stop',
        action: () => {
          if (context.sessionId) void window.api?.terminal?.signal?.(context.sessionId, active.id, 'SIGINT', context.folderPath)
        }
      })
    }
    items.push({
      label: 'Очистить экран',
      icon: 'icon-format',
      action: () => {
        xterm.clear()
        syncScrollBottomBtn()
        focusTerminal()
      }
    })
    showContextMenu(event, items)
  })

  scrollBottomBtn.addEventListener('click', () => {
    xterm.scrollToBottom()
    syncScrollBottomBtn()
    focusTerminal()
  })

  newBtn.addEventListener('click', () => void createSession())
  newBtn.addEventListener('contextmenu', event => {
    event.preventDefault()
    const settings = loadSettings()
    const currentPref = settings.terminalShell
    const defaultShell = detectedShells.find(s => s.isDefault)
    const autoLabel = defaultShell
      ? `${terminalShells.auto} (${defaultShell.label})`
      : terminalShells.auto

    const items: ContextMenuEntry[] = [
      {
        label: currentPref === 'auto' ? `${autoLabel} ✓` : autoLabel,
        icon: 'icon-terminal',
        action: () => void createSession('auto')
      }
    ]

    const list = detectedShells.length > 0
      ? detectedShells.filter(s => s.available)
      : FALLBACK_SHELL_OPTIONS.map(o => ({ ...o, path: '', available: true }))

    for (const opt of list) {
      items.push({
        label: opt.id === currentPref ? `${opt.label} ✓` : opt.label,
        icon: 'icon-terminal',
        action: () => void createSession(opt.id)
      })
    }

    if (settings.terminalCustomShellPath) {
      items.push({
        label: currentPref === 'custom' ? `${terminalShells.custom} ✓` : terminalShells.custom,
        icon: 'icon-terminal',
        action: () => void createSession('custom')
      })
    }
    showContextMenu(event, items)
  })

  sigintBtn.addEventListener('click', () => {
    const active = activeSession()
    if (!active || !isTerminalLive(active.status) || !context.sessionId) return
    void window.api?.terminal?.signal?.(context.sessionId, active.id, 'SIGINT', context.folderPath)
    focusTerminal()
  })

  stopBtn.addEventListener('click', () => {
    const active = activeSession()
    if (!active || !isTerminalLive(active.status) || !context.sessionId) return
    void window.api?.terminal?.signal?.(context.sessionId, active.id, 'SIGKILL', context.folderPath)
  })

  clearBtn.addEventListener('click', () => {
    xterm.clear()
    syncScrollBottomBtn()
    focusTerminal()
  })

  sessionStrip.addEventListener('wheel', event => {
    const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX
    if (!delta) return
    if (sessionStrip.scrollWidth > sessionStrip.clientWidth + 1) {
      event.preventDefault()
      sessionStrip.scrollLeft += delta
      syncStripArrows()
    }
  }, { passive: false })
  sessionStrip.addEventListener('scroll', syncStripArrows)
  scrollLeftBtn.addEventListener('click', () => {
    sessionStrip.scrollBy({ left: -140, behavior: 'smooth' })
  })
  scrollRightBtn.addEventListener('click', () => {
    sessionStrip.scrollBy({ left: 140, behavior: 'smooth' })
  })

  const resizeObserver = new ResizeObserver(() => {
    syncStripArrows()
    scheduleFit(false)
  })
  resizeObserver.observe(screen)
  resizeObserver.observe(bar)

  const onWindowResize = (): void => scheduleFit(false)
  window.addEventListener('resize', onWindowResize)

  const onSettingsChanged = (event: Event): void => {
    const detail = (event as CustomEvent<AppSettings>).detail
    if (detail) applyTerminalSettings(detail)
  }
  window.addEventListener(SETTINGS_CHANGED_EVENT, onSettingsChanged)

  void document.fonts?.ready.then(() => {
    if (!destroyed) scheduleFit(false)
  })

  void window.api?.terminal?.detectShells?.().then(list => {
    if (!destroyed && Array.isArray(list)) detectedShells = list
  }).catch(() => {})

  const unsubTerminal = window.api?.terminal?.onEvent?.(({ sessionId, event }) => {
    if (destroyed || sessionId !== context.sessionId) return

    if (event.type === 'session_created') {
      if (!sessions.some(s => s.id === event.session.id)) sessions.push(event.session)
      const current = activeSession()
      if (!current || (!isTerminalLive(current.status) && event.session.origin === 'ai')) {
        void attachSession(event.session.id)
      } else {
        renderSessionStrip()
      }
      return
    }

    if (event.type === 'session_output') {
      if (event.terminalId !== activeId) return
      if (event.cursor <= rawCursor) return
      const overlap = rawCursor - (event.cursor - event.chunk.length)
      const delta = overlap > 0 ? event.chunk.slice(overlap) : event.chunk
      rawCursor = event.cursor
      if (delta) xterm.write(delta)
      return
    }

    if (event.type === 'session_state') {
      const target = sessions.find(s => s.id === event.terminalId)
      if (target) {
        target.status = event.status
        target.exitCode = event.exitCode
        target.signal = event.signal
        target.endedAt = event.endedAt
        target.background = event.background
        renderSessionStrip()
      }
      return
    }

    if (event.type === 'session_closed') {
      sessions = sessions.filter(s => s.id !== event.terminalId)
      if (activeId === event.terminalId) {
        const next = sessions.findLast(s => isTerminalLive(s.status)) ?? sessions.at(-1)
        activeId = next?.id ?? null
        if (activeId) void attachSession(activeId)
        else {
          xterm.reset()
          renderSessionStrip()
        }
      } else {
        renderSessionStrip()
      }
    }
  }) ?? (() => {})

  const unsubContext = subscribeWorkspaceContext(next => {
    const changed = next.sessionId !== context.sessionId || next.folderPath !== context.folderPath
    context = next
    if (changed) {
      activeId = null
      sessions = []
      cachedAiLog = ''
      xterm.reset()
      rawCursor = 0
      void refreshSessions()
    }
  })

  const unsubOpenRequest = subscribeOpenWorkspaceTerminal(terminalId => {
    if (!terminalId) {
      focusTerminal()
      return
    }
    const existing = sessions.find(s => s.id === terminalId || s.id.startsWith(terminalId))
    if (existing) void attachSession(existing.id)
    else void refreshSessions(terminalId)
  })

  const unsubSelection = registerTerminalSelectionProvider(() => {
    if (destroyed || !xterm.hasSelection()) return null
    const text = xterm.getSelection()
    if (!text.trim()) return null
    const active = activeSession()
    return {
      text,
      title: active?.title,
      terminalId: active?.id
    }
  })

  const pendingTerminalId = consumePendingOpenWorkspaceTerminal()
  void refreshSessions(pendingTerminalId)

  return {
    destroy: () => {
      destroyed = true
      if (fitRaf !== undefined) cancelAnimationFrame(fitRaf)
      if (ptyResizeTimer !== undefined) window.clearTimeout(ptyResizeTimer)
      resizeObserver.disconnect()
      window.removeEventListener('resize', onWindowResize)
      window.removeEventListener(SETTINGS_CHANGED_EVENT, onSettingsChanged)
      dataDisp.dispose()
      scrollDisp.dispose()
      writeDisp.dispose()
      selectionDisp.dispose()
      xterm.dispose()
      unsubSelection()
      unsubTerminal()
      unsubContext()
      unsubOpenRequest()
    }
  }
}
