import { getChatLiveStatus, subscribeChatStatus } from './services/chatStatusStore'
import { getActiveWorkspaceContext, subscribeWorkspaceContext } from './services/workspaceContext'
import { rollText } from './text-reel'

export function initChatStatusPill(): void {
  const pill = document.querySelector<HTMLButtonElement>('#chat-status-pill')
  const root = pill?.parentElement
  const titleEl = pill?.querySelector<HTMLElement>('.chat-status-title')
  const stateEl = pill?.querySelector<HTMLElement>('.chat-status-state')
  const details = root?.querySelector<HTMLElement>('#chat-status-details')
  const cardTitle = details?.querySelector<HTMLElement>('.chat-status-card-title')
  const cardState = details?.querySelector<HTMLElement>('.chat-status-card-state')
  const path = details?.querySelector<HTMLElement>('.chat-status-path')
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
    open.hidden = !ctx.folderPath || typeof window.api?.workspace?.openFolder !== 'function'
    copy.hidden = !ctx.folderPath
  }

  subscribeWorkspaceContext(() => {
    feedback.textContent = ''
    render()
  })
  subscribeChatStatus(render)
  cardTitle.textContent = titleEl.textContent
  cardState.textContent = stateEl.textContent
  render()
  measure()
  void document.fonts.ready.then(measure)
}
