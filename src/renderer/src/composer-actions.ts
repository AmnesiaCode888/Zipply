import type { TerminalSessionSummary } from '../../shared/terminal'
import { ansiToPlainText } from './terminal-ansi'
import { dispatchAddTerminalOutputToChat, getActiveTerminalSelection } from './services/terminalSelection'
import { getActiveWorkspaceContext } from './services/workspaceContext'

type TerminalFragmentMode = 'selection' | 'tail' | 'all'

const TAIL_LINES = 50

const actions = document.querySelector<HTMLElement>('#composer-actions')
const actionList = actions?.querySelector<HTMLElement>('.composer-action-list')
const chooseFile = actions?.querySelector<HTMLButtonElement>('#composer-choose-file')
const fileInput = actions?.querySelector<HTMLInputElement>('#composer-file-input')
const addTerminalBtn = actions?.querySelector<HTMLButtonElement>('#composer-add-terminal')

const terminalPicker = actions?.querySelector<HTMLElement>('#composer-terminal-picker')
const terminalBackBtn = actions?.querySelector<HTMLButtonElement>('#composer-terminal-back')
const terminalSelect = actions?.querySelector<HTMLSelectElement>('#composer-terminal-select')
const modeSelectionBtn = actions?.querySelector<HTMLButtonElement>('#composer-terminal-mode-selection')
const modeTailBtn = actions?.querySelector<HTMLButtonElement>('#composer-terminal-mode-tail')
const modeAllBtn = actions?.querySelector<HTMLButtonElement>('#composer-terminal-mode-all')
const terminalPreview = actions?.querySelector<HTMLTextAreaElement>('#composer-terminal-preview')
const terminalMeta = actions?.querySelector<HTMLElement>('#composer-terminal-meta')
const terminalInsertBtn = actions?.querySelector<HTMLButtonElement>('#composer-terminal-insert')

function closeActionsPopover(): void {
  if (!actions) return
  try {
    if (typeof actions.hidePopover === 'function' && actions.matches(':popover-open')) {
      actions.hidePopover()
    }
  } catch {
    // Ignore environments without Popover API
  }
}

function formatLinesMeta(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return 'Нет текста'
  const lines = trimmed.split('\n').length
  return `${lines} ${lines === 1 ? 'строка' : lines < 5 ? 'строки' : 'строк'}`
}

if (actions && chooseFile && fileInput) {
  chooseFile.addEventListener('click', () => fileInput.click())
  fileInput.addEventListener('change', () => {
    if (!fileInput.files?.length) return
    const files = Array.from(fileInput.files)
    fileInput.value = ''
    document.dispatchEvent(new CustomEvent('zipply:composer-add-files', { detail: { files } }))
    closeActionsPopover()
  })
}

if (
  actions &&
  actionList &&
  addTerminalBtn &&
  terminalPicker &&
  terminalBackBtn &&
  terminalSelect &&
  modeSelectionBtn &&
  modeTailBtn &&
  modeAllBtn &&
  terminalPreview &&
  terminalMeta &&
  terminalInsertBtn
) {
  let sessions: TerminalSessionSummary[] = []
  let activeSelectionText = ''
  let activeSelectionTitle = ''
  let currentFullOutput = ''
  let currentMode: TerminalFragmentMode = 'tail'
  let loadSeq = 0

  const setView = (view: 'list' | 'terminal'): void => {
    const isTerminal = view === 'terminal'
    if (isTerminal) actions.dataset.view = 'terminal'
    else delete actions.dataset.view
    actionList.hidden = isTerminal
    terminalPicker.hidden = !isTerminal
  }

  const syncInsertButton = (): void => {
    const value = terminalPreview.value
    const hasText = Boolean(value.trim())
    terminalInsertBtn.disabled = !hasText
    terminalMeta.textContent = formatLinesMeta(value)
  }

  const applyMode = (mode: TerminalFragmentMode): void => {
    currentMode = mode
    modeSelectionBtn.setAttribute('aria-pressed', String(mode === 'selection'))
    modeTailBtn.setAttribute('aria-pressed', String(mode === 'tail'))
    modeAllBtn.setAttribute('aria-pressed', String(mode === 'all'))

    if (mode === 'selection' && activeSelectionText) {
      terminalPreview.value = activeSelectionText
    } else if (mode === 'tail') {
      const lines = currentFullOutput ? currentFullOutput.split('\n') : []
      terminalPreview.value = lines.slice(-TAIL_LINES).join('\n')
    } else {
      terminalPreview.value = currentFullOutput
    }
    terminalPreview.scrollTop = terminalPreview.scrollHeight
    syncInsertButton()
  }

  const loadSessionOutput = async (terminalId: string): Promise<void> => {
    const seq = ++loadSeq
    const ctx = getActiveWorkspaceContext()
    if (!ctx.sessionId || !window.api?.terminal?.attach) {
      currentFullOutput = ''
      applyMode(currentMode)
      return
    }
    try {
      const snap = await window.api.terminal.attach(ctx.sessionId, terminalId, ctx.folderPath)
      if (seq !== loadSeq) return
      currentFullOutput = ansiToPlainText(snap?.rawBuffer ?? '')
    } catch {
      if (seq !== loadSeq) return
      currentFullOutput = ''
    }
    applyMode(currentMode)
  }

  const openTerminalPicker = async (): Promise<void> => {
    setView('terminal')
    const selection = getActiveTerminalSelection()
    activeSelectionText = selection?.text.replace(/\r\n/g, '\n').trimEnd() ?? ''
    activeSelectionTitle = selection?.title ?? ''
    modeSelectionBtn.hidden = !activeSelectionText

    currentFullOutput = ''
    sessions = []
    terminalSelect.replaceChildren()
    terminalSelect.hidden = true

    const ctx = getActiveWorkspaceContext()
    if (ctx.sessionId && window.api?.terminal?.list) {
      try {
        sessions = await window.api.terminal.list(ctx.sessionId, ctx.folderPath)
      } catch {
        sessions = []
      }
    }

    if (sessions.length > 0) {
      for (const s of sessions) {
        const opt = document.createElement('option')
        opt.value = s.id
        opt.textContent = s.title || s.command || 'Терминал'
        terminalSelect.append(opt)
      }
      const preferredId = selection?.terminalId && sessions.some(s => s.id === selection.terminalId)
        ? selection.terminalId
        : sessions[sessions.length - 1].id
      terminalSelect.value = preferredId
      terminalSelect.hidden = sessions.length <= 1
      applyMode(activeSelectionText ? 'selection' : 'tail')
      await loadSessionOutput(preferredId)
    } else {
      applyMode(activeSelectionText ? 'selection' : 'tail')
    }
    terminalPreview.focus({ preventScroll: true })
  }

  addTerminalBtn.addEventListener('click', () => {
    void openTerminalPicker()
  })

  terminalBackBtn.addEventListener('click', () => {
    setView('list')
    addTerminalBtn.focus({ preventScroll: true })
  })

  terminalSelect.addEventListener('change', () => {
    if (terminalSelect.value) void loadSessionOutput(terminalSelect.value)
  })

  modeSelectionBtn.addEventListener('click', () => applyMode('selection'))
  modeTailBtn.addEventListener('click', () => applyMode('tail'))
  modeAllBtn.addEventListener('click', () => applyMode('all'))
  terminalPreview.addEventListener('input', syncInsertButton)

  terminalInsertBtn.addEventListener('click', () => {
    const text = terminalPreview.value
    if (!text.trim()) return
    const selectedSession = sessions.find(s => s.id === terminalSelect.value)
    const title = currentMode === 'selection' && activeSelectionTitle
      ? activeSelectionTitle
      : selectedSession?.title
    dispatchAddTerminalOutputToChat({ text, title })
    closeActionsPopover()
    setView('list')
  })

  actions.addEventListener('toggle', event => {
    const toggleEvent = event as ToggleEvent
    if (toggleEvent.newState === 'closed') {
      setView('list')
    }
  })
}
