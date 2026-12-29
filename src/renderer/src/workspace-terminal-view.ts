import {
  newOutput, pendingTerminal, queueOutput, reconcileTerminals, rememberTerminals, resumeTerminals,
  terminalReplay, terminalState, terminalTheme, type PendingTerminal, type SessionChange
} from './terminal-display'
import { askDecision } from './decision-dialog'
import { reducedMotion } from './motion-preference'
import { controlIcon } from './control-icon'
import { registerExitCheck } from './window-lifecycle'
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
  type TerminalSessionSnapshot,
  type TerminalShellPreference
} from '../../shared/terminal'
import { showContextMenu, type ContextMenuEntry } from './context-menu'
import { loadSettings, SETTINGS_CHANGED_EVENT, type AppSettings } from './services/settingsService'
import { dispatchAddTerminalOutputToChat } from './services/terminalSelection'
import { copyTextToClipboard, readTextFromClipboard } from './utils/clipboard'
import {
  consumePendingOpenWorkspaceTerminal,
  getActiveWorkspaceContext,
  subscribeOpenWorkspaceTerminal,
  subscribeWorkspaceContext,
  workspacePathKey,
  type ActiveWorkspaceContext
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

export interface WorkspaceTerminalHandle extends MountedViewHandle {
  reveal: (terminalId?: string) => void
}

interface TerminalOwner {
  context: ActiveWorkspaceContext
  terminalId?: string
  restored: boolean
}

export function mountWorkspaceTerminalView(container: HTMLElement, owner?: TerminalOwner): WorkspaceTerminalHandle {
  let destroyed = false
  let context = owner?.context ?? getActiveWorkspaceContext()
  let sessions: TerminalSessionSummary[] = []
  let detectedShells: DetectedShellInfo[] = []
  let activeId: string | null = null
  let cachedAiLog = ''
  let historyDismissedForKey = ''
  let autoCreateAttemptedForKey = ''
  let creating = false
  let readyId = ''
  let lastGridId = ''
  let ownerVersion = 0
  let inputVersion = 0
  let listSeq = 0
  let pendingList: SessionChange[] | undefined
  const lifetime = new AbortController()
  const busy = new Set<string>()
  const contextKey = (): string => JSON.stringify([context.sessionId, workspacePathKey(context.folderPath ?? '')])
  const matchingSession = (requested: string): TerminalSessionSummary | undefined => {
    const exact = sessions.find(s => s.id === requested)
    if (exact) return exact
    const partial = sessions.filter(s => s.id.startsWith(requested))
    return partial.length === 1 ? partial[0] : undefined
  }
  const unregisterExit = registerExitCheck({
    risks: () => creating || sessions.some(session => isTerminalLive(session.status)) ? ['terminal'] : []
  })
  let attachSeq = 0
  let rawCursor = 0
  let fitRaf: number | undefined
  let ptyResizeTimer: number | undefined
  let lastSentGrid: { cols: number; rows: number } = { cols: 100, rows: 28 }

  const root = document.createElement('div')
  root.className = 'ws-terminal'
  container.replaceChildren(root)
  const visible = (): boolean => !destroyed && root.isConnected && !root.closest('[hidden], [inert]') &&
    (!owner || getActiveWorkspaceContext().sessionId === context.sessionId)
  const notice = document.createElement('div')
  notice.className = 'ws-inline-notice ws-terminal-notice'
  notice.hidden = true
  notice.role = 'status'
  const reason = (error: unknown, fallback: string): string => error instanceof Error && error.message
    ? error.message : fallback
  const report = (message: string, retry?: () => void, label = 'Повторить', isError = true): void => {
    if (destroyed) return
    notice.hidden = !message
    notice.dataset.kind = isError ? 'error' : 'info'
    notice.replaceChildren(message)
    if (retry) {
      const action = document.createElement('button')
      action.type = 'button'
      action.className = 'ws-link-btn'
      action.textContent = label
      action.addEventListener('click', retry, { once: true })
      notice.append(action)
    }
  }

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
  scrollLeftBtn.append(controlIcon('chevron-left'))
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
  scrollRightBtn.append(controlIcon('chevron-right'))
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
  newBtn.title = 'Создать терминал · правый клик или Alt + ↓ для выбора оболочки'
  if (!owner) newBtn.ariaHasPopup = 'menu'
  newBtn.ariaLabel = 'Создать терминал'
  const newIcon = document.createElement('span')
  newIcon.className = 'ui-icon pack-icon icon-add'
  newIcon.ariaHidden = 'true'
  newBtn.append(newIcon)

  const shellsBtn = document.createElement('button')
  shellsBtn.type = 'button'
  shellsBtn.className = 'ws-icon-btn ws-term-shells-btn'
  shellsBtn.title = 'Выбрать оболочку'
  shellsBtn.ariaLabel = shellsBtn.title
  shellsBtn.ariaHasPopup = 'menu'
  shellsBtn.append(controlIcon('chevron'))

  tools.append(sigintBtn, stopBtn, clearBtn, newBtn)
  if (owner) tools.append(shellsBtn)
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
  scrollBottomBtn.append('Вниз', controlIcon('arrow-down'))
  scrollBottomBtn.hidden = true

  const emptyState = document.createElement('div')
  emptyState.className = 'ws-empty-state ws-term-empty'
  emptyState.hidden = true

  screen.append(xtermHost)
  stage.append(screen, scrollBottomBtn, emptyState)
  const meta = document.createElement('div')
  meta.className = 'ws-term-meta'
  const location = document.createElement('span')
  const state = document.createElement('span')
  meta.append(location, state)
  meta.hidden = true
  root.append(bar, notice, stage)
  if (owner) root.append(meta)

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
    smoothScrollDuration: reducedMotion.matches ? 0 : 90,
    theme: terminalTheme()
  })

  const fitAddon = new FitAddon()
  const webLinksAddon = new WebLinksAddon((_event, uri) => {
    window.open(uri, '_blank', 'noopener,noreferrer')
  })
  xterm.loadAddon(fitAddon)
  xterm.loadAddon(webLinksAddon)
  xterm.open(xtermHost)
  const onThemeChange = (): void => {
    xterm.options.theme = terminalTheme()
    xterm.options.smoothScrollDuration = reducedMotion.matches ? 0 : 90
  }
  window.addEventListener('zipply:theme-change', onThemeChange)

  const activeSession = (): TerminalSessionSummary | undefined =>
    sessions.find(s => s.id === activeId)

  const sendInput = (chars: string): void => {
    const active = activeSession()
    // Guard AI sessions from accidental keystrokes that would corrupt activeSentinel parsing.
    if (!visible() || !active || active.id !== readyId || active.origin === 'ai' || !isTerminalLive(active.status) || !context.sessionId || !chars) return
    window.api?.terminal?.write?.(context.sessionId, active.id, chars, context.folderPath)
  }

  const focusTerminal = (): void => {
    if (!screen.hidden && screen.isConnected && !screen.closest("[inert], [hidden]")) xterm.focus()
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
    if (!isScreenMeasurable() || active.id !== readyId) return
    if (active.id === lastGridId && cols === lastSentGrid.cols && rows === lastSentGrid.rows) return
    lastGridId = active.id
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
    const writable = Boolean(active && active.id === readyId && active.origin !== 'ai' && live)
    xterm.options.disableStdin = !writable

    sigintBtn.hidden = !live
    sigintBtn.disabled = !live || Boolean(activeId && busy.has(activeId))
    stopBtn.hidden = !live
    stopBtn.disabled = sigintBtn.disabled
    clearBtn.disabled = !active || readyId !== activeId
    meta.hidden = !active
    location.textContent = active?.cwd || context.folderPath || ''
    location.title = location.textContent
    state.textContent = active ? active.id === AI_HISTORY_ID ? 'Сохранённый вывод' : terminalState(active) : ''
    state.dataset.status = active?.status ?? ''
    newBtn.disabled = !hasChat || !!pendingList || creating || typeof window.api?.terminal?.create !== 'function'
    shellsBtn.disabled = newBtn.disabled

    if (!window.api?.terminal) {
      emptyState.hidden = false
      emptyState.textContent = 'Терминал доступен в десктопном режиме приложения.'
      screen.hidden = true
    } else if (!context.sessionId) {
      emptyState.hidden = false
      emptyState.textContent = 'Откройте чат, чтобы запустить терминал.'
      screen.hidden = true
    } else if (!active || activeId !== readyId) {
      emptyState.hidden = false
      emptyState.textContent = creating ? 'Открываем терминал…'
        : pendingRead ? 'Загружаем вывод…'
        : pendingList ? 'Загружаем сеансы…'
          : active ? 'Сеанс не подключён.'
            : sessions.length ? 'Выберите сеанс выше.' : 'Нет открытых терминалов. Нажмите «+».'
      screen.hidden = true
      scrollBottomBtn.hidden = true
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
      selectBtn.tabIndex = s.id === (activeId || sessions[0]?.id) ? 0 : -1
      selectBtn.addEventListener('keydown', event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
        const n = sessions.length
        const i = sessions.findIndex(item => s.id === item.id)
        const index = event.key === 'Home' ? 0 : event.key === 'End' ? n - 1
          : (i + (event.key === 'ArrowLeft' ? -1 : 1) + n) % n
        event.preventDefault()
        event.stopPropagation()
        const next = sessions[index]
        if (next) void attachSession(next.id).then(() => {
          if (!destroyed && activeId === next.id) sessionStrip.querySelector<HTMLElement>('[aria-selected="true"]')?.focus()
        })
      })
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
        if (activeId !== s.id || readyId !== s.id) {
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

  let pendingRead: PendingTerminal | undefined
  let pendingStart: PendingTerminal | undefined

  const paintSnapshot = async (id: string, snapshot: TerminalSessionSnapshot, pending: PendingTerminal): Promise<void> => {
    // Drain queued writes from the previous session before resetting xterm.
    await new Promise<void>(resolve => xterm.write('', resolve))
    if (destroyed || pendingRead !== pending || activeId !== id) return
    const { text, cursor } = terminalReplay(snapshot, pending.chunks)
    pendingRead = undefined
    readyId = id
    rawCursor = cursor
    lastGridId = ''
    xterm.reset()
    if (text) xterm.write(text)
    renderSessionStrip()
    scheduleFit(true)
  }

  const attachSession = async (terminalId: string): Promise<void> => {
    if (!context.sessionId || !window.api?.terminal || destroyed) return
    if (activeId === terminalId && (readyId === terminalId || pendingRead?.id === terminalId)) return
    const seq = ++attachSeq
    activeId = terminalId
    readyId = ''
    rawCursor = 0
    const pending = pendingTerminal(terminalId)
    pendingRead = pending
    report('')
    renderSessionStrip()
    try {
      const current = activeSession()
      const snap = terminalId === AI_HISTORY_ID && current
        ? { ...current, rawBuffer: cachedAiLog, rawCursor: cachedAiLog.length }
        : await window.api.terminal.attach(context.sessionId, terminalId, context.folderPath)
      if (destroyed || seq !== attachSeq || activeId !== terminalId) return
      if (snap.id !== terminalId) throw new Error('Сеанс уже недоступен.')
      const idx = sessions.findIndex(s => s.id === snap.id)
      if (idx !== -1) {
        const newer = sessions[idx]
        sessions[idx] = !isTerminalLive(newer.status) && isTerminalLive(snap.status) ? newer : snap
      } else sessions.push(snap)
      await paintSnapshot(terminalId, snap, pending)
    } catch (error) {
      if (destroyed || seq !== attachSeq || activeId !== terminalId) return
      pendingRead = undefined
      report(reason(error, 'Не удалось прочитать вывод.'), () => void attachSession(terminalId))
      syncControls()
    }
  }

  const createSession = async (shell?: TerminalShellPreference): Promise<void> => {
    const api = window.api?.terminal
    if (!context.sessionId || !api || pendingList || creating || !visible()) return
    const token = ownerVersion
    const selection = attachSeq
    const start = pendingTerminal()
    pendingStart = start
    creating = true
    ++listSeq
    report('')
    syncControls()
    const settings = loadSettings()
    const dims = isScreenMeasurable() ? fitAddon.proposeDimensions() : undefined
    const cols = dims?.cols && dims.cols >= 20 ? Math.min(320, dims.cols) : lastSentGrid.cols
    const rows = dims?.rows && dims.rows >= 4 ? Math.min(160, dims.rows) : lastSentGrid.rows
    lastSentGrid = { cols, rows }
    const chosenShell = shell ?? settings.terminalShell
    try {
      const snap = await api.create(context.sessionId, context.folderPath, cols, rows, chosenShell, toLaunchOptions(settings))
      if (destroyed || ownerVersion !== token) return
      if (!sessions.some(s => s.id === snap.id)) sessions.push(snap)
      if (selection !== attachSeq && activeId && activeId !== snap.id) {
        renderSessionStrip()
        return
      }
      activeId = snap.id
      readyId = ''
      attachSeq++
      pendingRead = start.id === snap.id ? start : pendingTerminal(snap.id)
      pendingStart = undefined
      await paintSnapshot(snap.id, snap, pendingRead)
      if (activeId === snap.id && readyId === snap.id) focusTerminal()
    } catch (error) {
      if (!destroyed && ownerVersion === token) {
        // The host may have launched the shell despite an interrupted reply.
        // Checking the list is safe. Retrying create automatically is not.
        report(reason(error, 'Не удалось подтвердить запуск оболочки.'), () => void refreshSessions(), 'Обновить список')
      }
    } finally {
      if (!destroyed && ownerVersion === token) {
        pendingStart = undefined
        creating = false
        syncControls()
      }
    }
  }

  const forgetSession = (terminalId: string): void => {
    sessions = sessions.filter(s => s.id !== terminalId)
    if (activeId === terminalId) {
      const next = sessions.findLast(s => isTerminalLive(s.status)) ?? sessions.at(-1)
      activeId = null
      readyId = ''
      pendingRead = undefined
      attachSeq++
      if (next) { void attachSession(next.id); return }
      xterm.reset()
      rawCursor = 0
    }
    renderSessionStrip()
  }

  const control = async (id: string, operation: 'close' | 'SIGINT' | 'SIGKILL'): Promise<void> => {
    const api = window.api?.terminal
    const session = sessions.find(s => s.id === id)
    if (!session || !api || !context.sessionId || !visible() || busy.has(id)) return
    const live = isTerminalLive(session.status)
    if (operation !== 'close' && !live) return
    const token = ownerVersion
    const stillCurrent = (): boolean => !destroyed && token === ownerVersion && sessions.some(s => s.id === id)
    busy.add(id)
    syncControls()
    try {
      if (live && owner && operation !== 'SIGINT') {
        const confirmed = await askDecision({
          title: operation === 'close' ? 'Закрыть активный сеанс?' : 'Завершить процесс?',
          detail: 'Работающая команда прервётся. Чтобы оставить её запущенной, скройте рабочую область.',
          subject: session.title || session.shell, confirm: operation === 'close' ? 'Закрыть сеанс' : 'Завершить',
          danger: true, signal: lifetime.signal, ownerDocument: root.ownerDocument
        })
        if (!confirmed || !stillCurrent() || !visible()) return
      }
      if (id === AI_HISTORY_ID) {
        historyDismissedForKey = contextKey()
        cachedAiLog = ''
        forgetSession(id)
        return
      }
      const result = operation === 'close' ? await api.close(context.sessionId, id, context.folderPath)
        : await api.signal(context.sessionId, id, operation, context.folderPath)
      if (!stillCurrent()) return
      if (result?.ok === false) throw new Error(operation === 'close'
        ? 'Не удалось закрыть сеанс.' : 'Терминал не подтвердил прерывание.')
      if (operation === 'close') forgetSession(id)
      else focusTerminal()
    } catch (error) {
      if (stillCurrent()) report(reason(error, 'Команда терминала не выполнена.'))
    } finally {
      busy.delete(id)
      if (!destroyed && ownerVersion === token) syncControls()
    }
  }
  const closeSession = (id: string): Promise<void> => control(id, 'close')

  const refreshSessions = async (preferTerminalId?: string | null, startIfEmpty = false): Promise<void> => {
    const api = window.api?.terminal
    const sessionId = context.sessionId
    const seq = ++listSeq
    const valid = (): boolean => !destroyed && seq === listSeq
    report('')
    pendingList = undefined
    if (!api || !sessionId) {
      sessions = []
      activeId = null
      readyId = ''
      xterm.reset()
      rawCursor = 0
      renderSessionStrip()
      return
    }
    const changes: SessionChange[] = []
    pendingList = changes
    syncControls()
    try {
      const list = await api.list(sessionId, context.folderPath)
      if (!valid()) return
      const autoKey = contextKey()
      const hasAi = list.some(s => s.origin === 'ai')
      const nextSessions: TerminalSessionSummary[] = [...list]
      if (!hasAi && historyDismissedForKey !== autoKey && api.getAiLog) {
        const aiLog = await api.getAiLog(sessionId, context.folderPath)
        if (!valid()) return
        cachedAiLog = aiLog ?? ''
        if (cachedAiLog.trim()) nextSessions.unshift({
          id: AI_HISTORY_ID, origin: 'ai', title: 'История', command: '', cwd: context.folderPath || '',
          shell: 'История ИИ', tty: true, status: 'stopped', exitCode: null, signal: null, startedAt: 0
        })
      }
      pendingList = undefined
      sessions = reconcileTerminals(nextSessions, changes)
      if (sessions.some(session => session.origin === 'ai' && session.id !== AI_HISTORY_ID)) {
        sessions = sessions.filter(session => session.id !== AI_HISTORY_ID)
      }
      if (!activeSession() && activeId) {
        activeId = null
        pendingRead = undefined
        readyId = ''
        attachSeq++
      }
      resumeTerminals(context)
      const matched = preferTerminalId ? matchingSession(preferTerminalId) : undefined
      const requested = matched ?? (preferTerminalId ? sessions.find(s => s.id === AI_HISTORY_ID) : undefined)
      if (preferTerminalId && !requested) {
        report('Для этой команды вывод не сохранился. Повторного запуска не было.')
        renderSessionStrip()
        return
      }
      const target = requested ?? activeSession() ?? sessions.findLast(s => isTerminalLive(s.status)) ?? sessions.at(-1)
      if (target) {
        if (target.id !== activeId || readyId !== target.id) await attachSession(target.id)
        else renderSessionStrip()
        if (valid() && preferTerminalId && !matched && target.id === AI_HISTORY_ID && activeId === target.id) {
          report('Сеанс завершён. Открыта общая история команд задачи.', undefined, '', false)
        }
        return
      }
      activeId = null
      readyId = ''
      renderSessionStrip()
      if (startIfEmpty && !changes.length && visible() && autoCreateAttemptedForKey !== autoKey) {
        autoCreateAttemptedForKey = autoKey
        await createSession()
      }
    } catch (error) {
      if (valid()) {
        pendingList = undefined
        report(reason(error, 'Не удалось получить список сеансов.'), () => void refreshSessions(preferTerminalId))
        syncControls()
      }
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
    if (!active || active.id !== readyId) return
    const version = inputVersion
    const selection = attachSeq
    const current = (): boolean => visible() && version === inputVersion && selection === attachSeq &&
      activeId === active.id && readyId === active.id
    event.preventDefault()
    const selected = xterm.getSelection()
    const live = isTerminalLive(active.status)
    const items: ContextMenuEntry[] = []
    if (selected) {
      items.push({
        label: 'Копировать',
        icon: 'icon-copy',
        action: () => { void copyTextToClipboard(selected).then(ok => { if (!ok && current()) report('Не удалось скопировать текст.') }) }
      })
      items.push({
        label: 'Добавить в чат',
        icon: 'icon-terminal',
        action: () => {
          if (!current()) return
          if (!dispatchAddTerminalOutputToChat({ sessionId: context.sessionId, text: selected, title: active.title })) {
            report('Сейчас нельзя изменить черновик. Завершите ввод и повторите попытку.', undefined, '', false)
          }
        }
      })
    }
    if (!selected && live && active.origin !== 'ai') {
      items.push({
        label: 'Вставить',
        icon: 'icon-edit',
        action: () => {
          void readTextFromClipboard().then(text => {
            if (!current() || !isTerminalLive(activeSession()?.status ?? 'exited')) return
            if (text) xterm.paste(text)
            else report('В буфере обмена нет доступного текста.', undefined, '', false)
            focusTerminal()
          })
        }
      })
    }
    if (selected) {
      showContextMenu(event, items, xterm.textarea ?? screen)
      return
    }
    items.push({
      label: 'Выделить всё',
      icon: 'icon-format',
      action: () => {
        if (!current()) return
        xterm.selectAll()
        focusTerminal()
      }
    })
    if (live) {
      items.push({
        label: 'Прервать (Ctrl+C)',
        icon: 'icon-stop',
        action: () => {
          if (current()) void control(active.id, 'SIGINT')
        }
      })
    }
    items.push({
      label: 'Очистить экран',
      icon: 'icon-format',
      action: () => {
        if (!current()) return
        xterm.clear()
        syncScrollBottomBtn()
        focusTerminal()
      }
    })
    showContextMenu(event, items, xterm.textarea ?? screen)
  })

  scrollBottomBtn.addEventListener('click', () => {
    xterm.scrollToBottom()
    syncScrollBottomBtn()
    focusTerminal()
  })

  newBtn.addEventListener('click', () => void createSession())
  const showShells = (event: MouseEvent | { x: number; y: number }, trigger = newBtn): void => {
    if (newBtn.disabled) return
    const settings = loadSettings()
    const currentPref = settings.terminalShell
    const defaultShell = detectedShells.find(s => s.isDefault)
    const autoLabel = defaultShell
      ? `${terminalShells.auto} (${defaultShell.label})`
      : terminalShells.auto

    const items: ContextMenuEntry[] = [
      {
        label: autoLabel,
        checked: currentPref === 'auto', icon: 'icon-terminal',
        action: () => void createSession('auto')
      }
    ]

    const list = detectedShells.length > 0
      ? detectedShells.filter(s => s.available)
      : FALLBACK_SHELL_OPTIONS.map(o => ({ ...o, path: '', available: true }))

    for (const opt of list) {
      if (opt.id === 'auto' || opt.id === 'custom') continue
      items.push({
        label: opt.label,
        checked: opt.id === currentPref, icon: 'icon-terminal',
        action: () => void createSession(opt.id)
      })
    }

    if (settings.terminalCustomShellPath) {
      items.push({
        label: terminalShells.custom,
        checked: currentPref === 'custom', icon: 'icon-terminal',
        action: () => void createSession('custom')
      })
    }
    showContextMenu(event, items, trigger)
  }
  shellsBtn.addEventListener('click', () => {
    const { left, bottom } = shellsBtn.getBoundingClientRect()
    showShells({ x: left, y: bottom + 4 }, shellsBtn)
  })
  newBtn.addEventListener('contextmenu', event => {
    event.preventDefault()
    showShells(event)
  })
  newBtn.addEventListener('keydown', event => {
    if ((event.key === 'ArrowDown' && event.altKey) || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault()
      const rect = newBtn.getBoundingClientRect()
      showShells({ x: rect.left, y: rect.bottom + 4 })
    }
  })

  sigintBtn.addEventListener('click', () => {
    const active = activeSession()
    if (!active || !isTerminalLive(active.status) || !context.sessionId) return
    void control(active.id, 'SIGINT')
  })

  stopBtn.addEventListener('click', () => {
    const active = activeSession()
    if (!active || !isTerminalLive(active.status) || !context.sessionId) return
    void control(active.id, 'SIGKILL')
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
    sessionStrip.scrollBy({ left: -140, behavior: reducedMotion.matches ? 'instant' : 'smooth' })
  })
  scrollRightBtn.addEventListener('click', () => {
    sessionStrip.scrollBy({ left: 140, behavior: reducedMotion.matches ? 'instant' : 'smooth' })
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

  const unsubTerminal = window.api?.terminal?.onEvent?.(({ sessionId, workspace, event }) => {
    if (destroyed || sessionId !== context.sessionId ||
      (workspace && context.folderPath && workspacePathKey(workspace) !== workspacePathKey(context.folderPath))) return

    if (event.type !== 'session_output') pendingList?.push(event)
    if (event.type === 'session_created') {
      if (!sessions.some(s => s.id === event.session.id)) sessions.push({ ...event.session })
      if (pendingStart && !pendingStart.id && event.session.origin === 'user') {
        pendingStart.id = event.session.id
        renderSessionStrip()
      } else if (!activeSession() && !creating && !pendingList) void attachSession(event.session.id)
      else renderSessionStrip()
      return
    }

    if (event.type === 'session_output') {
      const queued = pendingStart?.id === event.terminalId ? pendingStart : pendingRead
      if (queued?.id === event.terminalId) {
        queueOutput(queued, event)
        return
      }
      if (event.terminalId !== activeId || activeId !== readyId || event.cursor <= rawCursor) return
      const delta = newOutput(rawCursor, event)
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

    if (event.type === 'session_closed') forgetSession(event.terminalId)
  }) ?? (() => {})

  const unsubContext = subscribeWorkspaceContext(next => {
    if (next.sessionId !== context.sessionId || next.folderPath !== context.folderPath) inputVersion++
    if (owner && next.sessionId !== owner.context.sessionId) return
    const changed = next.sessionId !== context.sessionId || next.folderPath !== context.folderPath
    if (changed) rememberTerminals(context, sessions)
    context = next
    if (changed) {
      ownerVersion++
      attachSeq++
      listSeq++
      pendingRead = pendingStart = undefined
      creating = false
      busy.clear()
      readyId = ''
      activeId = null
      sessions = []
      cachedAiLog = ''
      xterm.reset()
      rawCursor = 0
      void refreshSessions()
    }
  })

  const reveal = (terminalId?: string): void => {
    if (!terminalId) {
      focusTerminal()
      return
    }
    const existing = matchingSession(terminalId)
    if (existing) void attachSession(existing.id)
    else void refreshSessions(terminalId)
  }
  const unsubOpenRequest = owner ? () => {} : subscribeOpenWorkspaceTerminal(reveal)

  const pendingTerminalId = owner ? owner.terminalId : consumePendingOpenWorkspaceTerminal()
  void refreshSessions(pendingTerminalId, !pendingTerminalId && !owner?.restored)

  return {
    reveal,
    isSaving: () => creating,
    destroy: () => {
      destroyed = true
      lifetime.abort()
      rememberTerminals(context, sessions)
      window.removeEventListener('zipply:theme-change', onThemeChange)
      unregisterExit()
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
      unsubTerminal()
      unsubContext()
      unsubOpenRequest()
    }
  }
}
