import type { AgentApprovalKind } from '../../shared/agentEvents'
import { askDecision } from './decision-dialog'
import { recordDecision, type ReplyResult } from './services/interactionReply'
import { createFileBadgeNode } from './file-badge'
import { focusAfterAnswer } from './interaction-focus'

export interface ApprovalCardInput {
  approvalId: string
  kind?: AgentApprovalKind
  command: string
  target?: string
  cwd?: string
  details?: string
  trustFolder?: string
  serverId?: string
  toolId?: string
  toolName?: string
  rememberKey?: string
  rememberLabel?: string
}

export interface ApprovalCardController {
  element: HTMLDivElement
  resolve: (state: 'approved' | 'rejected' | 'cancelled') => void
}

export function createApprovalCard(
  request: ApprovalCardInput,
  onDecision: (approved: boolean, trustFolder?: string, remember?: boolean) => Promise<ReplyResult>,
  onChange?: () => void
): ApprovalCardController {
  const card = document.createElement('div')
  card.className = 'approval-card'
  card.dataset.status = 'pending'
  card.dataset.approvalId = request.approvalId
  card.dataset.kind = request.kind ?? 'file'

  const header = document.createElement('span')
  header.className = 'approval-card-header'

  const icon = document.createElement('span')
  const iconClass = request.kind === 'command' ? 'icon-terminal'
    : request.kind === 'network' ? 'icon-preview'
    : request.kind === 'mcp' ? 'icon-plugins'
    : request.kind === 'mcp_connection' ? 'icon-link'
    : 'icon-document'
  icon.className = `ui-icon pack-icon ${iconClass} approval-card-icon`
  icon.ariaHidden = 'true'

  const title = document.createElement('span')
  title.className = 'approval-card-title'
  title.textContent = request.kind === 'command'
    ? 'Подтвердите запуск команды'
    : request.kind === 'network'
      ? 'Подтвердите сетевой запрос'
      : request.kind === 'mcp'
        ? 'Подтвердите действие MCP'
        : request.kind === 'mcp_connection'
          ? 'Подтвердите подключение MCP'
          : request.kind === 'scheduled_task'
            ? 'Подтвердите действие с отложенной задачей'
            : 'Подтвердите доступ к файлу'
  const statusBadge = document.createElement('span')
  statusBadge.className = 'approval-card-status'
  statusBadge.textContent = 'Ожидает решения'

  header.append(icon, title, statusBadge)

  const body = document.createElement('div')
  body.className = 'approval-card-body'
  statusBadge.setAttribute('role', 'status')
  const snapshot = (status: string, pending = false): void => recordDecision(card, {
    type: 'approval', id: request.approvalId, title: title.textContent ?? 'Подтверждение', status, pending
  })
  snapshot(statusBadge.textContent!, true)
  if (request.cwd?.trim() && request.kind === 'command') {
    const location = document.createElement('div')
    location.className = 'approval-card-cwd'
    location.textContent = request.cwd
    body.append(location)
  }
  const commandText = request.command?.trim() || ''
  const targetText = request.target?.trim() || ''
  const showTarget = Boolean(targetText && targetText !== commandText)

  if (commandText || !showTarget) {
    const summary = document.createElement('div')
    summary.className = 'approval-card-command'
    summary.textContent = commandText ? request.command : 'Операция'
    body.append(summary)
  }

  if (showTarget) {
    const targetEl = document.createElement('div')
    targetEl.className = 'approval-card-target'
    const fileBadge = createFileBadgeNode(targetText, request.kind === 'file' ? 'icon-document' : undefined)
    if (fileBadge) targetEl.append(fileBadge)
    const targetLabel = document.createElement('span')
    targetLabel.className = 'approval-card-target-text'
    targetLabel.textContent = targetText
    targetEl.append(targetLabel)
    body.append(targetEl)
  }

  if (request.details) {
    const detailsEl = document.createElement('div')
    detailsEl.className = 'approval-card-details zipply-scroll'
    detailsEl.textContent = request.details
    body.append(detailsEl)
  }

  const actions = document.createElement('div')
  actions.className = 'approval-card-actions'

  const rejectBtn = document.createElement('button')
  rejectBtn.type = 'button'
  rejectBtn.className = 'approval-btn approval-btn-reject'
  rejectBtn.textContent = 'Отклонить'

  const trustFolder = typeof request.trustFolder === 'string' && request.trustFolder.trim()
    ? request.trustFolder.trim()
    : undefined
  const canRememberMcp = Boolean(
    !trustFolder &&
    (request.kind === 'mcp' || request.kind === 'mcp_connection') &&
    typeof request.rememberKey === 'string' && request.rememberKey.trim() &&
    typeof request.serverId === 'string' && request.serverId.trim() &&
    typeof request.toolName === 'string' && request.toolName.trim()
  )
  let trustBtn: HTMLButtonElement | undefined
  if (trustFolder) {
    trustBtn = document.createElement('button')
    trustBtn.type = 'button'
    trustBtn.className = 'approval-btn approval-btn-trust'
    trustBtn.textContent = 'Доверять папке'
    trustBtn.title = `Не спрашивать подтверждение для папки ${trustFolder}`
  } else if (canRememberMcp) {
    trustBtn = document.createElement('button')
    trustBtn.type = 'button'
    trustBtn.className = 'approval-btn approval-btn-trust'
    trustBtn.textContent = request.rememberLabel?.trim() || 'Запомнить инструмент'
    trustBtn.title = 'Не спрашивать повторно, пока схема и описание инструмента не изменились'
  }

  const approveBtn = document.createElement('button')
  approveBtn.type = 'button'
  approveBtn.className = 'approval-btn approval-btn-approve'
  approveBtn.textContent = 'Разрешить'
  const warning = document.createElement('div')
  warning.className = 'decision-error'
  warning.role = 'alert'
  let resolved = false
  let sending = false
  const lifetime = new AbortController()

  function busy(value: boolean): void {
    sending = value
    card.ariaBusy = String(value)
    approveBtn.disabled = rejectBtn.disabled = value || resolved
    if (trustBtn) trustBtn.disabled = value || resolved
  }

  function resolve(
    state: 'approved' | 'rejected' | 'cancelled' | 'sent',
    trusted = false,
    remembered = false,
    message?: string
  ): void {
    if (resolved) return
    resolved = true
    lifetime.abort()
    card.dataset.status = state
    busy(false)
    warning.textContent = ''
    actions.hidden = true
    statusBadge.textContent = message || (state === 'approved'
      ? trusted ? 'Разрешено для папки' : remembered ? 'Запомнено для инструмента' : 'Разрешено'
      : state === 'rejected' ? 'Отклонено' : state === 'sent' ? 'Решение отправлено' : 'Отменено')
    snapshot(statusBadge.textContent)
    window.setTimeout(() => card.remove(), 350)
    onChange?.()
  }

  async function send(approved: boolean, folder?: string, remember?: boolean): Promise<void> {
    if (resolved || sending || !card.isConnected) return
    const focus = focusAfterAnswer(card)
    busy(true)
    warning.textContent = ''
    statusBadge.textContent = 'Отправляем…'
    const result = await onDecision(approved, folder, remember)
    if (resolved) return
    card.dataset.delivery = result.state
    if (result.state === 'failed') {
      busy(false)
      statusBadge.textContent = 'Ожидает решения'
      warning.textContent = result.message || 'Решение не принято. Попробуйте ещё раз.'
      focus(approved ? approveBtn : rejectBtn)
      return
    }
    const state = result.state === 'expired' ? 'cancelled' :
      result.state === 'sent' ? 'sent' : approved ? 'approved' : 'rejected'
    resolve(state, Boolean(folder), Boolean(remember), result.message)
    focus()
  }

  async function trust(): Promise<void> {
    if (resolved || sending || !card.isConnected) return
    const accepted = await askDecision({
      title: trustFolder ? 'Доверять папке?' : 'Запомнить разрешение?',
      subject: trustFolder || [request.serverId, request.toolName].filter(Boolean).join(' · '),
      detail: trustFolder
        ? 'Последующие действия в этой папке могут выполняться без повторного подтверждения. Для разового доступа вернитесь к сообщению.'
        : 'Zipply сможет выполнять этот инструмент без повторного подтверждения, пока его описание и схема остаются прежними.',
      confirm: trustFolder ? 'Доверять' : 'Запомнить',
      signal: lifetime.signal
    })
    if (!accepted || resolved || sending || !card.isConnected) return
    await send(true, trustFolder, canRememberMcp || undefined)
  }

  approveBtn.addEventListener('click', () => { void send(true) })
  rejectBtn.addEventListener('click', () => { void send(false) })
  trustBtn?.addEventListener('click', () => { void trust() })
  actions.append(rejectBtn)
  if (trustBtn) actions.append(trustBtn)
  actions.append(approveBtn)
  card.append(header, body, warning, actions)
  return { element: card, resolve }
}
