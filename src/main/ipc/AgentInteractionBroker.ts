import { ipcMain } from 'electron'
import type { QuestionAnswer, QuestionRequest } from '../../shared/agentEvents'
import type { ToolApprovalRequest } from '../agent/core/ToolBase'
import { isMainFrame, isPlainObject } from './agentIpcTypes'

interface PendingApproval {
  senderId: number
  requestId: string
  command: string
  onTrustFolder?: (folder: string) => void
  rememberServerId?: string
  rememberToolName?: string
  rememberKey?: string
  resolve: (approved: boolean) => void
}

interface PendingQuestion {
  senderId: number
  requestId: string
  count: number | null
  resolve: (answer: QuestionAnswer) => void
}

export interface AgentEventSink {
  readonly id: number
  isDestroyed(): boolean
  send(channel: string, payload: unknown): void
  once(event: 'destroyed', listener: () => void): unknown
  removeListener(event: 'destroyed', listener: () => void): unknown
}

export interface InteractionContext {
  sender: AgentEventSink
  requestId: string
  sessionId?: string
  signal: AbortSignal
  isCurrent: () => boolean
  onTrustFolder?: (folder: string) => void
}

export interface InteractionObserver {
  onApprovalRequested?: (params: {
    sessionId?: string
    requestId: string
    approvalId: string
    command: string
    reason?: string
  }) => void
  onApprovalResolved?: (approvalId: string) => void
  onQuestionRequested?: (params: {
    sessionId?: string
    requestId: string
    questionId: string
    title: string
  }) => void
  onQuestionResolved?: (questionId: string) => void
}

// A tray notification may fail after the renderer has already received a prompt.
// The observer must not reject the prompt or prevent the caller from resuming.
function notify(callback: () => void): void {
  try { callback() } catch { /* Optional notification. */ }
}

/**
 * Coordinates interactive renderer prompts (approvals and clarifying questions).
 */
export class AgentInteractionBroker {
  private approvals = new Map<string, PendingApproval>()
  private questions = new Map<string, PendingQuestion>()

  constructor(
    private readonly observer?: InteractionObserver,
    private readonly onRememberMcpTrust?: (serverId: string, toolName: string, fingerprint: string) => void
  ) {}

  rejectApprovalsForRequest(senderId: number, requestId: string): void {
    for (const pending of this.approvals.values()) {
      if (pending.senderId === senderId && pending.requestId === requestId) pending.resolve(false)
    }
  }

  rejectQuestionsForRequest(senderId: number, requestId: string): void {
    for (const pending of this.questions.values()) {
      if (pending.senderId === senderId && pending.requestId === requestId) pending.resolve(null)
    }
  }

  createAskUser(ctx: InteractionContext): (question: QuestionRequest) => Promise<QuestionAnswer> {
    return (question) => new Promise((resolve) => {
      const { sender, requestId, signal, isCurrent } = ctx
      if (!isCurrent() || signal.aborted || sender.isDestroyed()) return resolve(null)
      const questionId = `question_${Date.now()}_${Math.random().toString(36).slice(2)}`
      let done = false
      const finish = (answer: QuestionAnswer): void => {
        if (done) return
        done = true
        this.questions.delete(questionId)
        signal.removeEventListener('abort', onAbort)
        sender.removeListener('destroyed', onAbort)
        resolve(signal.aborted ? null : answer)
        notify(() => this.observer?.onQuestionResolved?.(questionId))
      }
      const onAbort = (): void => finish(null)
      this.questions.set(questionId, {
        senderId: sender.id,
        requestId,
        count: 'questions' in question ? question.questions.length : null,
        resolve: finish
      })
      signal.addEventListener('abort', onAbort, { once: true })
      sender.once('destroyed', onAbort)
      try {
        sender.send('agent:event', { type: 'question_request', questionId, ...question, requestId })
        const questionTitle = 'questions' in question
          ? (question.questions[0]?.question || 'Уточняющий вопрос')
          : question.question
        if (!done) notify(() => this.observer?.onQuestionRequested?.({
          sessionId: ctx.sessionId,
          requestId,
          questionId,
          title: questionTitle
        }))
      } catch { finish(null) }
    })
  }

  createConfirmAction(ctx: InteractionContext): (action: ToolApprovalRequest, childSignal?: AbortSignal) => Promise<boolean> {
    return (action, childSignal) => new Promise((resolve) => {
      const { sender, requestId, isCurrent } = ctx
      const signal = childSignal ? AbortSignal.any([ctx.signal, childSignal]) : ctx.signal
      if (!isCurrent() || signal.aborted || sender.isDestroyed()) return resolve(false)
      const approvalId = `approval_${Date.now()}_${Math.random().toString(36).slice(2)}`
      const finish = (approved: boolean): void => {
        if (!this.approvals.delete(approvalId)) return
        signal.removeEventListener('abort', onAbort)
        sender.removeListener('destroyed', onDestroyed)
        resolve(approved && !signal.aborted)
        notify(() => this.observer?.onApprovalResolved?.(approvalId))
        if (childSignal?.aborted && !ctx.signal.aborted && isCurrent() && !sender.isDestroyed()) {
          notify(() => sender.send('agent:event', { type: 'approval_cancelled', approvalId, requestId }))
        }
      }
      const onAbort = (): void => finish(false)
      const onDestroyed = (): void => finish(false)
      this.approvals.set(approvalId, {
        senderId: sender.id,
        requestId,
        command: action.command,
        onTrustFolder: ctx.onTrustFolder,
        rememberServerId: action.serverId,
        rememberToolName: action.toolName,
        rememberKey: action.rememberKey,
        resolve: finish
      })
      signal.addEventListener('abort', onAbort, { once: true })
      sender.once('destroyed', onDestroyed)
      try {
        sender.send('agent:event', { type: 'approval_request', approvalId, ...action, requestId })
        if (this.approvals.has(approvalId)) notify(() => this.observer?.onApprovalRequested?.({
          sessionId: ctx.sessionId,
          requestId,
          approvalId,
          command: action.command,
          reason: action.details || action.target
        }))
      } catch { finish(false) }
    })
  }

  resolveApproval(
    approvalId: string,
    approved: boolean,
    options?: { senderId?: number; requestId?: string; trustFolder?: string; remember?: boolean }
  ): boolean {
    const pending = this.approvals.get(approvalId)
    if (!pending) return false
    if (options?.senderId !== undefined && pending.senderId !== options.senderId) return false
    if (options?.requestId !== undefined && pending.requestId !== options.requestId) return false
    try {
      if (approved && typeof options?.trustFolder === 'string' && options.trustFolder.trim()) {
        pending.onTrustFolder?.(options.trustFolder.trim())
      }
      if (approved && options?.remember === true && pending.rememberServerId && pending.rememberToolName && pending.rememberKey) {
        this.onRememberMcpTrust?.(pending.rememberServerId, pending.rememberToolName, pending.rememberKey)
      }
    } catch {
      // Persistence failed. Do not leave an unseen approval pending or grant extra access.
      pending.resolve(false)
      return false
    }
    pending.resolve(approved)
    return true
  }

  resolveQuestion(
    questionId: string,
    answer: unknown,
    options?: { senderId?: number; requestId?: string }
  ): boolean {
    const pending = this.questions.get(questionId)
    if (!pending) return false
    if (options?.senderId !== undefined && pending.senderId !== options.senderId) return false
    if (options?.requestId !== undefined && pending.requestId !== options.requestId) return false
    const validText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= 4000
    if (answer === null) {
      pending.resolve(null)
      return true
    }
    if (pending.count === null && validText(answer)) {
      pending.resolve(answer.trim())
      return true
    }
    if (pending.count !== null && Array.isArray(answer) && answer.length === pending.count && answer.every(validText)) {
      pending.resolve(answer.map((value: string) => value.trim()))
      return true
    }
    return false
  }

  register(): void {
    ipcMain.on('agent:approval', (event, rawPayload: unknown) => {
      if (!isMainFrame(event) || !isPlainObject(rawPayload)) return
      const { requestId, approvalId, approved, trustFolder, remember } = rawPayload
      if (typeof requestId !== 'string' || typeof approvalId !== 'string') return
      this.resolveApproval(approvalId, approved === true, {
        senderId: event.sender.id,
        requestId,
        trustFolder: typeof trustFolder === 'string' ? trustFolder : undefined,
        remember: remember === true
      })
    })

    ipcMain.on('agent:answer', (event, rawPayload: unknown) => {
      if (!isMainFrame(event) || !isPlainObject(rawPayload)) return
      const { requestId, questionId, answer } = rawPayload
      if (typeof requestId !== 'string' || typeof questionId !== 'string') return
      this.resolveQuestion(questionId, answer, { senderId: event.sender.id, requestId })
    })
  }
}
