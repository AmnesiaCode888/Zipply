import { getChatLiveStatus, subscribeChatStatus } from './services/chatStatusStore'
import {
  formatHeaderVectorizationText,
  getWorkspaceVectorStatus,
  shouldShowHeaderVectorization,
  subscribeCodeContextStatus
} from './services/codeContextStore'
import { getActiveWorkspaceContext, subscribeWorkspaceContext } from './services/workspaceContext'
import { rollText } from './text-reel'

type AuthGateView = 'choices' | 'authorizing' | 'guest' | 'expired'

interface AuthGateEventDetail {
  locked?: boolean
  view?: AuthGateView
}

function getAuthGateStatusLabel(view: AuthGateView): { busy: boolean; text: string } {
  switch (view) {
    case 'authorizing':
      return { busy: true, text: 'Подтверди в браузере' }
    case 'guest':
      return { busy: false, text: 'Своя API' }
    case 'expired':
      return { busy: false, text: 'Сессия истекла' }
    default:
      return { busy: false, text: 'Новый вход' }
  }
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
  const open = details?.querySelector<HTMLButtonElement>('#chat-status-open')
  const copy = details?.querySelector<HTMLButtonElement>('#chat-status-copy')
  const feedback = details?.querySelector<HTMLElement>('.chat-status-feedback')
  if (!pill || !root || !titleEl || !stateEl || !details || !cardTitle || !cardState ||
      !path || !open || !copy || !feedback) return

  let authGateLocked = document.body.dataset.authGate === 'true'
  let authGateView: AuthGateView =
    (document.querySelector<HTMLElement>('#auth-gate .auth-gate-card')?.dataset.view as AuthGateView | undefined) ?? 'choices'
  let pinned = false
  let closeTimer: number | undefined
  const showDetails = (shown: boolean): void => {
    window.clearTimeout(closeTimer)
    if (shown && authGateLocked) shown = false
    pill.ariaExpanded = String(shown)
    details.inert = !shown
    if (!shown) {
      pinned = false
      feedback.textContent = ''
    }
  }

  root.addEventListener('pointerenter', event => {
    if (authGateLocked) return
    if (event.pointerType !== 'touch') showDetails(true)
  })
  root.addEventListener('pointerleave', () => {
    if (pinned || pill.ariaExpanded !== 'true' || details.contains(document.activeElement)) return
    closeTimer = window.setTimeout(() => showDetails(false), 400)
  })
  pill.addEventListener('click', () => {
    if (authGateLocked) return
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
    if (root.hidden || pill.getClientRects().length === 0) return
    // Measure the active/incoming single-line node so rollText transitions do not inflate width.
    const range = document.createRange()
    range.selectNodeContents(titleEl)
    const titleWidth = range.getBoundingClientRect().width
    const stateTarget = stateEl.querySelector<HTMLElement>('.text-reel-value:last-child') ?? stateEl
    range.selectNodeContents(stateTarget)
    const textWidth = Math.max(titleWidth, range.getBoundingClientRect().width)
    if (textWidth <= 0) return
    const { paddingInlineStart, paddingInlineEnd } = getComputedStyle(pill)
    const padding = parseFloat(paddingInlineStart) + parseFloat(paddingInlineEnd)
    pill.style.setProperty('--chat-status-width', `${Math.ceil(textWidth + padding)}px`)
  }

  const render = (): void => {
    if (authGateLocked) {
      const gateStatus = getAuthGateStatusLabel(authGateView)
      const currentStatus = stateEl.dataset.reelValue ?? stateEl.textContent?.trim() ?? ''
      const titleChanged = titleEl.textContent !== 'Вход'
      const statusChanged = currentStatus !== gateStatus.text
      if (titleChanged || statusChanged) {
        titleEl.textContent = 'Вход'
        if (statusChanged) rollText(stateEl, gateStatus.text, currentStatus)
        cardTitle.textContent = 'Вход'
        cardState.textContent = gateStatus.text
        measure()
      }
      const state = gateStatus.busy ? 'working' : 'idle'
      pill.dataset.state = state
      stateEl.dataset.state = state
      root.toggleAttribute('data-working', gateStatus.busy)
      return
    }

    const ctx = getActiveWorkspaceContext()
    const title = ctx.title?.trim() || 'Новый чат'
    const status = getChatLiveStatus(ctx.sessionId)
    const vecStatus = ctx.folderPath ? getWorkspaceVectorStatus(ctx.folderPath) : undefined
    const showVectorization = !status.busy && shouldShowHeaderVectorization(vecStatus, ctx.isProject)
    const displayBusy = status.busy || showVectorization
    const displayText = showVectorization && vecStatus
      ? formatHeaderVectorizationText(vecStatus)
      : status.text

    const currentStatus = stateEl.dataset.reelValue ?? stateEl.textContent?.trim() ?? ''
    const titleChanged = titleEl.textContent !== title
    const statusChanged = currentStatus !== displayText
    if (titleChanged || statusChanged) {
      titleEl.textContent = title
      if (statusChanged) rollText(stateEl, displayText, currentStatus)
      cardTitle.textContent = title
      cardState.textContent = displayText
      measure()
    }
    const state = displayBusy ? 'working' : 'idle'
    pill.dataset.state = state
    stateEl.dataset.state = state
    root.toggleAttribute('data-working', displayBusy)
    const folderPath = ctx.folderPath || 'Папка ещё не выбрана'
    if (path.textContent !== folderPath) path.textContent = folderPath
    open.hidden = !ctx.folderPath || typeof window.api?.workspace?.openFolder !== 'function'
    copy.hidden = !ctx.folderPath
  }

  window.addEventListener('zipply:auth-gate-changed', event => {
    const detail = (event as CustomEvent<AuthGateEventDetail>).detail
    authGateLocked = Boolean(detail?.locked)
    if (detail?.view) authGateView = detail.view
    if (authGateLocked) showDetails(false)
    render()
  })

  window.addEventListener('zipply:section-change', event => {
    const section = (event as CustomEvent<{ section?: string }>).detail?.section
    if (section === 'workspace') {
      measure()
      requestAnimationFrame(() => measure())
    }
  })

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
