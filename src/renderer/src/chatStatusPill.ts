import { getChatLiveStatus, subscribeChatStatus } from './services/chatStatusStore'
import {
  cancelWorkspaceVectorization,
  formatVectorStatusSummary,
  getWorkspaceVectorStatus,
  pauseWorkspaceVectorization,
  shouldSurfaceVectorStatus,
  skipWorkspaceVectorization,
  startWorkspaceVectorization,
  subscribeCodeContextStatus
} from './services/codeContextStore'
import { getActiveWorkspaceContext, subscribeWorkspaceContext } from './services/workspaceContext'
import { rollText } from './text-reel'

function createVectorActionButton(label: string, primary: boolean, onClick: () => void): HTMLButtonElement {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = primary ? 'chat-status-vector-btn is-primary' : 'chat-status-vector-btn'
  btn.textContent = label
  btn.addEventListener('click', event => {
    event.stopPropagation()
    onClick()
  })
  return btn
}

export function initChatStatusPill(): void {
  const pill = document.querySelector<HTMLButtonElement>('#chat-status-pill')
  const root = pill?.parentElement
  const titleEl = pill?.querySelector<HTMLElement>('.chat-status-title')
  const stateEl = pill?.querySelector<HTMLElement>('.chat-status-state')
  const details = root?.querySelector<HTMLElement>('#chat-status-details')
  const cardTitle = details?.querySelector<HTMLElement>('.chat-status-card-title')
  const cardState = details?.querySelector<HTMLElement>('.chat-status-card-state')
  const path = details?.querySelector<HTMLElement>('.chat-status-path')
  const vectorRow = details?.querySelector<HTMLElement>('#chat-status-vector')
  const vectorValue = details?.querySelector<HTMLElement>('#chat-status-vector-value')
  const vectorProgress = details?.querySelector<HTMLElement>('#chat-status-vector-progress')
  const vectorProgressFill = details?.querySelector<HTMLElement>('#chat-status-vector-progress-fill')
  const vectorNote = details?.querySelector<HTMLElement>('#chat-status-vector-note')
  const vectorActions = details?.querySelector<HTMLElement>('#chat-status-vector-actions')
  const open = details?.querySelector<HTMLButtonElement>('#chat-status-open')
  const copy = details?.querySelector<HTMLButtonElement>('#chat-status-copy')
  const feedback = details?.querySelector<HTMLElement>('.chat-status-feedback')
  if (!pill || !root || !titleEl || !stateEl || !details || !cardTitle || !cardState ||
      !path || !open || !copy || !feedback) return

  let pinned = false
  let closeTimer: number | undefined
  const showDetails = (shown: boolean): void => {
    window.clearTimeout(closeTimer)
    pill.ariaExpanded = String(shown)
    details.inert = !shown
    if (!shown) {
      pinned = false
      feedback.textContent = ''
    }
  }

  root.addEventListener('pointerenter', event => {
    if (event.pointerType !== 'touch') showDetails(true)
  })
  root.addEventListener('pointerleave', () => {
    if (pinned || pill.ariaExpanded !== 'true' || details.contains(document.activeElement)) return
    closeTimer = window.setTimeout(() => showDetails(false), 400)
  })
  pill.addEventListener('click', () => {
    pinned = !pinned
    showDetails(pinned)
  })
  root.addEventListener('focusout', event => {
    const focusStaysInside = event.relatedTarget instanceof Node && root.contains(event.relatedTarget)
    if (!focusStaysInside && !root.matches(':hover')) showDetails(false)
  })
  document.addEventListener('pointerdown', event => {
    if (pill.ariaExpanded === 'true' && event.target instanceof Node && !root.contains(event.target)) {
      showDetails(false)
    }
  })
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || pill.ariaExpanded !== 'true') return
    if (details.contains(document.activeElement)) pill.focus({ preventScroll: true })
    showDetails(false)
    event.preventDefault()
    event.stopPropagation()
  }, { capture: true })

  const runFolderAction = async (
    action: (folder: string) => Promise<string>,
    errorMessage: string
  ): Promise<void> => {
    const context = getActiveWorkspaceContext()
    if (!context.folderPath) return
    let message: string
    try {
      message = await action(context.folderPath)
    } catch {
      message = errorMessage
    }
    if (getActiveWorkspaceContext() === context && pill.ariaExpanded === 'true') {
      feedback.textContent = message
    }
  }
  open.addEventListener('click', () => {
    void runFolderAction(async folder => {
      const result = await window.api?.workspace?.openFolder?.(folder)
      return result?.success ? '' : 'Не удалось открыть папку'
    }, 'Не удалось открыть папку')
  })
  copy.addEventListener('click', () => {
    void runFolderAction(async folder => {
      await navigator.clipboard.writeText(folder)
      return 'Путь скопирован'
    }, 'Не удалось скопировать путь')
  })

  const measure = (): void => {
    // Measure the active/incoming single-line node so rollText transitions do not inflate width.
    const range = document.createRange()
    range.selectNodeContents(titleEl)
    const titleWidth = range.getBoundingClientRect().width
    const stateTarget = stateEl.querySelector<HTMLElement>('.text-reel-value:last-child') ?? stateEl
    range.selectNodeContents(stateTarget)
    const textWidth = Math.max(titleWidth, range.getBoundingClientRect().width)
    const { paddingInlineStart, paddingInlineEnd } = getComputedStyle(pill)
    const padding = parseFloat(paddingInlineStart) + parseFloat(paddingInlineEnd)
    pill.style.setProperty('--chat-status-width', `${Math.ceil(textWidth + padding)}px`)
  }

  const render = (): void => {
    const ctx = getActiveWorkspaceContext()
    const title = ctx.title?.trim() || 'Новый чат'
    const status = getChatLiveStatus(ctx.sessionId)
    const currentStatus = stateEl.dataset.reelValue ?? stateEl.textContent?.trim() ?? ''
    const titleChanged = titleEl.textContent !== title
    const statusChanged = currentStatus !== status.text
    if (titleChanged || statusChanged) {
      titleEl.textContent = title
      if (statusChanged) rollText(stateEl, status.text, currentStatus)
      cardTitle.textContent = title
      cardState.textContent = status.text
      measure()
    }
    const state = status.busy ? 'working' : 'idle'
    pill.dataset.state = state
    stateEl.dataset.state = state
    root.toggleAttribute('data-working', status.busy)
    const folderPath = ctx.folderPath || 'Папка ещё не выбрана'
    if (path.textContent !== folderPath) path.textContent = folderPath
    if (vectorRow && vectorValue) {
      const folder = ctx.folderPath
      const vecStatus = folder ? getWorkspaceVectorStatus(folder) : undefined
      const needsAttention = shouldSurfaceVectorStatus(vecStatus)
      pill.dataset.vectorAttention = needsAttention ? 'true' : 'false'
      if (folder && vecStatus) {
        vectorValue.textContent = formatVectorStatusSummary(vecStatus)
        vectorRow.hidden = false

        let showProgress = false
        let progressPct = 0
        let noteText = ''
        const buttons: HTMLButtonElement[] = []

        switch (vecStatus.vectorState) {
          case 'scanning':
          case 'chunking': {
            if (needsAttention) {
              const totalFiles = vecStatus.totalFiles ?? 0
              const doneFiles = vecStatus.processedFiles ?? 0
              progressPct = totalFiles > 0 ? Math.min(100, Math.round((doneFiles / totalFiles) * 100)) : 8
              showProgress = true
              buttons.push(createVectorActionButton('Отмена', false, () => {
                void cancelWorkspaceVectorization(folder)
              }))
            }
            break
          }
          case 'vectorizing': {
            const total = vecStatus.chunkCount
            const done = vecStatus.embeddedChunkCount
            progressPct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0
            showProgress = needsAttention
            if (needsAttention) {
              buttons.push(
                createVectorActionButton('Пауза', false, () => {
                  void pauseWorkspaceVectorization(folder)
                }),
                createVectorActionButton('Отмена', false, () => {
                  void cancelWorkspaceVectorization(folder)
                })
              )
            }
            break
          }
          case 'awaiting_confirmation': {
            buttons.push(
              createVectorActionButton('Векторизовать', true, () => {
                void startWorkspaceVectorization(folder)
              }),
              createVectorActionButton('Только BM25', false, () => {
                void skipWorkspaceVectorization(folder)
              })
            )
            break
          }
          case 'paused': {
            const total = vecStatus.chunkCount
            const done = vecStatus.embeddedChunkCount
            progressPct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0
            showProgress = true
            buttons.push(
              createVectorActionButton('Продолжить', true, () => {
                void startWorkspaceVectorization(folder)
              }),
              createVectorActionButton('Только BM25', false, () => {
                void skipWorkspaceVectorization(folder)
              })
            )
            break
          }
          case 'error': {
            noteText = vecStatus.lastError || 'Проверьте настройки модели векторизации и API-ключ.'
            buttons.push(
              createVectorActionButton('Повторить', true, () => {
                void startWorkspaceVectorization(folder)
              }),
              createVectorActionButton('Настройки', false, () => {
                window.dispatchEvent(new CustomEvent('zipply:open-settings', { detail: { panel: 'router' } }))
              }),
              createVectorActionButton('Только BM25', false, () => {
                void skipWorkspaceVectorization(folder)
              })
            )
            break
          }
        }

        if (vectorProgress && vectorProgressFill) {
          vectorProgress.hidden = !showProgress
          vectorProgressFill.style.inlineSize = `${progressPct}%`
        }
        if (vectorNote) {
          vectorNote.hidden = !noteText
          vectorNote.textContent = noteText
        }
        if (vectorActions) {
          vectorActions.hidden = buttons.length === 0
          vectorActions.replaceChildren(...buttons)
        }
      } else {
        vectorRow.hidden = true
        if (vectorProgress) vectorProgress.hidden = true
        if (vectorNote) vectorNote.hidden = true
        if (vectorActions) {
          vectorActions.hidden = true
          vectorActions.replaceChildren()
        }
      }
    }
    open.hidden = !ctx.folderPath || typeof window.api?.workspace?.openFolder !== 'function'
    copy.hidden = !ctx.folderPath
  }

  subscribeWorkspaceContext(() => {
    feedback.textContent = ''
    render()
  })
  subscribeCodeContextStatus(render)
  subscribeChatStatus(render)
  cardTitle.textContent = titleEl.textContent
  cardState.textContent = stateEl.textContent
  render()
  measure()
  void document.fonts.ready.then(measure)
}
