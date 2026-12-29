import type { AgentEvent, QuestionItem } from '../../../shared/agentEvents'
import type { AgentEventSink } from '../../ipc/AgentInteractionBroker'
import { TurnMessages } from '../../agent/core/TurnMessages'
import type {
  TelegramBotClient,
  TelegramInlineKeyboardButton,
  TelegramInlineKeyboardMarkup
} from './TelegramBotClient'
import {
  buildExpandableBlockquote,
  escapeTelegramHtml,
  markdownToTelegramHtml,
  splitTelegramMessage
} from './TelegramHtmlFormatter'
import { TELEGRAM_BUTTON_ICONS } from './TelegramIcons'

interface ToolLogEntry {
  id: string
  label: string
  status: 'running' | 'completed' | 'error'
}

interface QuestionProgress {
  id: string
  items: QuestionItem[]
  grouped: boolean
  answers: string[]
}

export interface TelegramRunBridgeOptions {
  client: TelegramBotClient
  chatId: number
  userId: number
  requestId: string
  sessionId: string
  mirrorSink?: () => AgentEventSink | undefined
  onCancelRequested: (manual: boolean) => void
  onPromptFailed?: (kind: 'approval' | 'question', id: string) => void
  onConversation?: (role: 'user' | 'assistant', content: string) => Promise<void>
  onFinalized: (result: { replyText: string; thinkingText: string; error?: string }) => void | Promise<void>
}

/**
 * Bridges a single AgentRunService execution to a Telegram chat using Bot API 9.x draft streaming,
 * expandable thinking/toolkit cards, colored interactive buttons, and zero chat clutter.
 */
export class TelegramRunBridge implements AgentEventSink {
  // Destroying a sender closes its processes. Each concurrent session needs its own sender.
  private static nextSenderId = -1
  readonly id = TelegramRunBridge.nextSenderId--
  private readonly interactions = new Map<string, { question?: QuestionProgress; trustFolder?: string; messageId?: number }>()
  private cancelled = false
  private destroyed = false
  private readonly destroyListeners = new Set<() => void>()

  private readonly draftId: number
  private draftSupported = true
  private draftText = ''
  // Persistence and network delivery can succeed independently. Check their
  // receipts inside the ordered queue, not when the commit event arrives.
  private readonly savedReports = new TurnMessages()
  private readonly deliveredReports = new TurnMessages()
  private readonly receivedEvents = new Set<string>()
  private thinkingText = ''
  private committedTextLength = 0
  private currentStage = 'Обработка запроса…'
  private tools: ToolLogEntry[] = []
  private toolkitExpanded = false
  private statusMessageId?: number
  private fallbackPreviewMessageId?: number
  private finished = false
  private finalization?: Promise<void>
  private errorMessage?: string

  private draftTimer?: ReturnType<typeof setTimeout>
  private lastDraftSent = ''
  private statusTimer?: ReturnType<typeof setTimeout>
  private lastStatusHtml = ''
  private typingInterval?: ReturnType<typeof setInterval>
  private pendingOps: Promise<void> = Promise.resolve()

  constructor(private readonly opts: TelegramRunBridgeOptions) {
    this.draftId = Math.max(1, (Date.now() ^ Math.floor(Math.random() * 1_000_000)) & 0x7fffffff)
    this.startTypingPulse()
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  get requestId(): string { return this.opts.requestId }
  get sessionId(): string { return this.opts.sessionId }
  ownsInteraction(id: string): boolean { return this.accepting && this.interactions.has(id) }
  trustFolder(id: string): string | undefined { return this.interactions.get(id)?.trustFolder }
  takeQuestionAnswer(id: string, index: number): { questionId: string; selected: string; answer?: string | string[] } | undefined {
    const progress = this.interactions.get(id)?.question
    if (!this.accepting || !progress || !Number.isInteger(index)) return
    const selected = progress.items[progress.answers.length]?.options[index]
    if (!selected) return
    this.interactions.delete(id)
    progress.answers.push(selected)
    if (progress.answers.length < progress.items.length) {
      this.queueQuestion(progress)
      return { questionId: progress.id, selected }
    }
    return { questionId: progress.id, selected, answer: progress.grouped ? progress.answers : selected }
  }
  get accepting(): boolean { return !this.finished && !this.cancelled && !this.destroyed }

  belongsTo(userId: number, chatId: number): boolean {
    return this.opts.userId === userId && this.opts.chatId === chatId
  }

  matchesGeneration(draftId?: number, messageId?: number): boolean {
    return draftId !== undefined ? this.draftId === draftId :
      messageId !== undefined && messageId === this.fallbackPreviewMessageId
  }

  requestStop(manual = true): boolean {
    if (!this.accepting) return false
    this.cancelled = true
    this.opts.onCancelRequested(manual)
    return true
  }

  once(event: 'destroyed', listener: () => void): void {
    if (event === 'destroyed') this.destroyListeners.add(listener)
  }

  removeListener(event: 'destroyed', listener: () => void): void {
    if (event === 'destroyed') this.destroyListeners.delete(listener)
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.stopTimers()
    for (const cb of this.destroyListeners) {
      try { cb() } catch {}
    }
    this.destroyListeners.clear()
  }

  private stopTimers(): void {
    if (this.draftTimer) clearTimeout(this.draftTimer)
    if (this.statusTimer) clearTimeout(this.statusTimer)
    if (this.typingInterval) clearInterval(this.typingInterval)
    this.draftTimer = undefined
    this.statusTimer = undefined
    this.typingInterval = undefined
  }

  private startTypingPulse(): void {
    void this.opts.client.sendChatAction(this.opts.chatId, 'typing').catch(() => {})
    this.typingInterval = setInterval(() => {
      if (this.finished || this.destroyed) return
      void this.opts.client.sendChatAction(this.opts.chatId, 'typing').catch(() => {})
    }, 4500)
  }

  private enqueue(fn: () => void | Promise<void>): Promise<void> {
    const next = this.pendingOps.then(fn).catch(() => {
      // Events are dispatched without awaiting the Telegram API. Keep the queue
      // usable after a failed delivery, including the final session cleanup.
      console.warn('[Telegram] Не удалось обработать событие агента.')
    })
    this.pendingOps = next
    return next
  }

  send(_channel: string, payload: unknown): void {
    if (this.destroyed || this.finished || !payload || typeof payload !== 'object') return
    const event = payload as AgentEvent
    if ('eventId' in event && event.eventId) {
      if (this.receivedEvents.has(event.eventId)) return
      this.receivedEvents.add(event.eventId)
    }
    const mirror = this.opts.mirrorSink?.()
    if (mirror && !mirror.isDestroyed()) {
      try { mirror.send('agent:event', payload) } catch {}
    }

    switch (event.type) {
      case 'steer_applied':
        void this.enqueue(() => {
          this.savedReports.restore()
          this.deliveredReports.restore()
          return this.opts.onConversation?.('user', event.content)
        })
        break
      case 'assistant_message': {
        const text = event.message?.trim()
        if (!text) break
        void this.enqueue(async () => {
          if (!this.opts.onConversation) return
          await this.opts.onConversation('assistant', text)
          this.savedReports.remember(text)
        })
        void this.enqueue(async () => {
          for (const chunk of splitTelegramMessage(markdownToTelegramHtml(text), 4096)) {
            await this.opts.client.sendMessage({
              chat_id: this.opts.chatId, text: chunk, parse_mode: 'HTML', disable_web_page_preview: true
            }).catch(() => this.opts.client.sendMessage({
              chat_id: this.opts.chatId, text: chunk, disable_web_page_preview: true
            }))
          }
          this.deliveredReports.remember(text)
        })
        break
      }
      case 'round_end':
        if (event.hasToolCalls || event.discardDraft) {
          this.draftText = this.draftText.slice(0, this.committedTextLength)
          this.lastDraftSent = ''
          break
        }
        this.committedTextLength = this.draftText.length
        break
      case 'answer_committed':
        this.draftText = event.content
        break
      case 'round_retry': {
        this.draftText = this.draftText.slice(0, this.committedTextLength)
        this.lastDraftSent = ''
        this.scheduleStatusUpdate()
        this.scheduleDraftFlush()
        break
      }
      case 'assistant_commentary': {
        // Only published commentary may enter the public toolkit and session.
        if (event.itemId && this.receivedEvents.has(event.itemId)) break
        if (event.itemId) this.receivedEvents.add(event.itemId)
        if (event.content?.trim()) {
          this.thinkingText += (this.thinkingText ? '\n' : '') + event.content.trim()
          this.scheduleStatusUpdate()
        }
        break
      }
      case 'stage_start':
      case 'stage_rewrite': {
        if (event.message?.trim()) {
          this.currentStage = event.message.trim()
          this.scheduleStatusUpdate()
        }
        break
      }
      case 'tool_start': {
        const label = [event.displayLabel || event.toolName, event.displayTarget].filter(Boolean).join(': ') || 'Инструмент'
        this.tools.push({ id: event.callId, label, status: 'running' })
        this.scheduleStatusUpdate()
        break
      }
      case 'tool_result': {
        const found = this.tools.find(t => t.id === event.callId)
        if (found) {
          found.status = event.error ? 'error' : 'completed'
        }
        this.scheduleStatusUpdate()
        break
      }
      case 'token': {
        if (event.content) {
          this.draftText += event.content
          this.scheduleDraftFlush()
        }
        break
      }
      case 'approval_request': {
        this.interactions.set(event.approvalId, { trustFolder: event.trustFolder })
        void this.enqueue(async () => {
          if (!this.ownsInteraction(event.approvalId)) return
          try {
            const messageId = await this.sendApprovalPrompt(event)
            const pending = this.interactions.get(event.approvalId)
            if (pending) pending.messageId = messageId
            else await this.opts.client.deleteMessage(this.opts.chatId, messageId)
          } catch {
            if (this.interactions.delete(event.approvalId)) this.opts.onPromptFailed?.('approval', event.approvalId)
          }
        })
        break
      }
      case 'approval_cancelled': {
        const messageId = this.interactions.get(event.approvalId)?.messageId
        this.interactions.delete(event.approvalId)
        if (messageId) void this.opts.client.deleteMessage(this.opts.chatId, messageId).catch(() => {})
        break
      }
      case 'question_request': {
        this.queueQuestion({
          id: event.questionId, grouped: 'questions' in event,
          items: 'questions' in event ? event.questions : [event], answers: []
        })
        break
      }
      case 'error': {
        this.errorMessage = event.message || 'Ошибка выполнения агента.'
        void this.finalize()
        break
      }
      case 'done': {
        void this.finalize()
        break
      }
      default:
        break
    }
  }

  private buildStatusHtml(): string {
    const stateLabel = this.finished
      ? (this.cancelled ? 'Остановлено' : this.errorMessage ? 'Ошибка' : 'Выполнено')
      : 'В работе'
    const header = `<b>${escapeTelegramHtml(this.currentStage)}</b> · <i>${stateLabel}</i>`
    const parts: string[] = [header]

    if (this.toolkitExpanded) {
      const logLines: string[] = []
      if (this.thinkingText.trim()) {
        logLines.push(`Ход работы:\n${this.thinkingText.trim().slice(-1200)}`)
      }
      for (const tool of this.tools.slice(-20)) {
        const mark = tool.status === 'running' ? '[…]' : tool.status === 'error' ? '[!]' : '[ok]'
        logLines.push(`${mark} ${tool.label}`)
      }
      if (logLines.length > 0) {
        parts.push(buildExpandableBlockquote('Ход работы и тулкит', logLines.join('\n')))
      }
    } else if (this.tools.length > 0) {
      const active = this.tools.filter(t => t.status === 'running').length
      const done = this.tools.length - active
      parts.push(`<i>Инструментов: ${done} из ${this.tools.length}</i>`)
    }

    if (this.errorMessage) {
      parts.push(`<blockquote>${escapeTelegramHtml(this.errorMessage)}</blockquote>`)
    }
    return parts.join('\n')
  }

  private buildStatusMarkup(): TelegramInlineKeyboardMarkup | undefined {
    const row: TelegramInlineKeyboardButton[] = []
    if (this.tools.length > 0 || this.thinkingText.trim().length > 0) {
      row.push({
        text: this.toolkitExpanded
          ? `Скрыть тулкит (${this.tools.length})`
          : `Инструменты (${this.tools.length})`,
        callback_data: `tg:kit:${this.opts.requestId}`,
        style: 'primary',
        icon_custom_emoji_id: TELEGRAM_BUTTON_ICONS.toolkit
      })
    }
    if (!this.finished) {
      row.push({
        text: 'Стоп',
        callback_data: `tg:stop:${this.opts.requestId}`,
        style: 'danger',
        icon_custom_emoji_id: TELEGRAM_BUTTON_ICONS.stop
      })
    }
    return row.length > 0 ? { inline_keyboard: [row] } : undefined
  }

  private scheduleStatusUpdate(): void {
    if (this.statusTimer || this.finished) return
    this.statusTimer = setTimeout(() => {
      this.statusTimer = undefined
      void this.enqueue(() => this.flushStatusMessage())
    }, 450)
  }

  private async flushStatusMessage(): Promise<void> {
    const html = this.buildStatusHtml()
    if (html === this.lastStatusHtml && this.statusMessageId) return
    this.lastStatusHtml = html
    const reply_markup = this.buildStatusMarkup()

    try {
      if (!this.statusMessageId) {
        const msg = await this.opts.client.sendMessage({
          chat_id: this.opts.chatId,
          text: html,
          parse_mode: 'HTML',
          reply_markup
        })
        this.statusMessageId = msg.message_id
      } else {
        await this.opts.client.editMessageText({
          chat_id: this.opts.chatId,
          message_id: this.statusMessageId,
          text: html,
          parse_mode: 'HTML',
          reply_markup
        })
      }
    } catch {}
  }

  async toggleToolkit(): Promise<void> {
    this.toolkitExpanded = !this.toolkitExpanded
    this.lastStatusHtml = ''
    await this.enqueue(() => this.flushStatusMessage())
  }

  private scheduleDraftFlush(): void {
    if (this.finished) return
    if (!this.lastDraftSent && !this.draftTimer) {
      void this.enqueue(() => this.flushDraft())
      return
    }
    if (this.draftTimer) return
    this.draftTimer = setTimeout(() => {
      this.draftTimer = undefined
      void this.enqueue(() => this.flushDraft())
    }, 120)
  }

  private async flushDraft(): Promise<void> {
    if (this.finished || !this.draftText.trim()) return
    const preview = this.draftText.length > 3800
      ? `…${this.draftText.slice(-3800)}`
      : this.draftText
    if (preview === this.lastDraftSent) return
    this.lastDraftSent = preview

    const html = markdownToTelegramHtml(preview) || escapeTelegramHtml(preview)
    if (this.draftSupported) {
      try {
        await this.opts.client.sendMessageDraft({
          chat_id: this.opts.chatId,
          draft_id: this.draftId,
          text: html.slice(0, 4096),
          parse_mode: 'HTML',
          can_stop: true,
          keep_on_stop: true
        })
        return
      } catch {
        this.draftSupported = false
      }
    }

    try {
      if (!this.fallbackPreviewMessageId) {
        const msg = await this.opts.client.sendMessage({
          chat_id: this.opts.chatId,
          text: html.slice(0, 4096),
          parse_mode: 'HTML'
        })
        this.fallbackPreviewMessageId = msg.message_id
      } else {
        await this.opts.client.editMessageText({
          chat_id: this.opts.chatId,
          message_id: this.fallbackPreviewMessageId,
          text: html.slice(0, 4096),
          parse_mode: 'HTML'
        })
      }
    } catch {}
  }

  private async sendApprovalPrompt(event: {
    approvalId: string
    command?: string
    details?: string
    target?: string
    trustFolder?: string
  }): Promise<number> {
    const command = event.command || event.target || 'Действие агента'
    const details = event.details ? `\n<blockquote>${escapeTelegramHtml(event.details.slice(0, 600))}</blockquote>` : ''
    const text = `<b>Требуется подтверждение</b>\n<code>${escapeTelegramHtml(command)}</code>${details}`

    const row1: TelegramInlineKeyboardButton[] = [
      {
        text: 'Разрешить',
        callback_data: `tg:apr:${event.approvalId}:1`,
        style: 'success',
        icon_custom_emoji_id: TELEGRAM_BUTTON_ICONS.approve
      },
      {
        text: 'Отклонить',
        callback_data: `tg:apr:${event.approvalId}:0`,
        style: 'danger',
        icon_custom_emoji_id: TELEGRAM_BUTTON_ICONS.reject
      }
    ]
    const inline_keyboard: TelegramInlineKeyboardButton[][] = [row1]
    if (event.trustFolder) {
      inline_keyboard.push([{
        text: 'Доверять папке',
        callback_data: `tg:apr:${event.approvalId}:trust`,
        style: 'primary',
        icon_custom_emoji_id: TELEGRAM_BUTTON_ICONS.trust
      }])
    }

    const message = await this.opts.client.sendMessage({
      chat_id: this.opts.chatId,
      text,
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard }
    })
    return message.message_id
  }

  private queueQuestion(progress: QuestionProgress): void {
    const step = progress.answers.length
    // Separate button IDs prevent a repeated click from answering the next item.
    const id = progress.grouped ? `${progress.id}.${step}` : progress.id
    this.interactions.set(id, { question: progress })
    void this.enqueue(async () => {
      if (!this.ownsInteraction(id)) return
      try {
        await this.sendQuestionPrompt(id, progress.items[step])
      } catch {
        if (this.interactions.delete(id)) this.opts.onPromptFailed?.('question', progress.id)
      }
    })
  }

  private async sendQuestionPrompt(id: string, item: QuestionItem): Promise<void> {
    if (!item.options.length || item.options.some(text => !text.trim() || text.length > 4000)) {
      throw new Error('Вариант ответа не поддерживается.')
    }
    const text = `<b>Вопрос от агента</b>\n${escapeTelegramHtml(item.question)}`
    const inline_keyboard: TelegramInlineKeyboardButton[][] = item.options.slice(0, 6).map((opt, idx) => [{
      text: opt.slice(0, 60),
      callback_data: `tg:ans:${id}:${idx}`,
      style: 'primary'
    }])

    await this.opts.client.sendMessage({
      chat_id: this.opts.chatId,
      text,
      parse_mode: 'HTML',
      ...(inline_keyboard.length > 0 ? { reply_markup: { inline_keyboard } } : {})
    })
  }

  finalize(): Promise<void> {
    if (this.finalization) return this.finalization
    this.finished = true
    this.stopTimers()

    const committed = this.draftText.trim()
    void this.enqueue(async () => {
      const finalRaw = this.deliveredReports.visibleReply(committed).trim()
      const hasToolkitOrError = this.tools.length > 0 || this.thinkingText.trim().length > 0 || Boolean(this.errorMessage)
      if (this.statusMessageId && !hasToolkitOrError) {
        // Delete ephemeral status message when no tools/thinking were used so chat stays clean.
        await this.opts.client.deleteMessage(this.opts.chatId, this.statusMessageId).catch(() => {})
        this.statusMessageId = undefined
      } else if (this.statusMessageId || hasToolkitOrError) {
        if (this.cancelled) {
          this.currentStage = 'Задача'
        } else if (!this.errorMessage && this.currentStage === 'Обработка запроса…') {
          this.currentStage = 'Готово'
        }
        this.lastStatusHtml = ''
        await this.flushStatusMessage()
      }

      if (!finalRaw && this.fallbackPreviewMessageId) {
        await this.opts.client.deleteMessage(this.opts.chatId, this.fallbackPreviewMessageId).catch(() => {})
        this.fallbackPreviewMessageId = undefined
      }
      if (finalRaw) {
        const html = markdownToTelegramHtml(finalRaw) || escapeTelegramHtml(finalRaw)
        const chunks = splitTelegramMessage(html, 4096)
        if (this.fallbackPreviewMessageId && chunks.length === 1) {
          await this.opts.client.editMessageText({
            chat_id: this.opts.chatId,
            message_id: this.fallbackPreviewMessageId,
            text: chunks[0],
            parse_mode: 'HTML'
          }).catch(async () => {
            await this.opts.client.sendMessage({ chat_id: this.opts.chatId, text: chunks[0], parse_mode: 'HTML' })
          })
        } else {
          if (this.fallbackPreviewMessageId) {
            await this.opts.client.deleteMessage(this.opts.chatId, this.fallbackPreviewMessageId).catch(() => {})
            this.fallbackPreviewMessageId = undefined
          }
          for (const chunk of chunks) {
            await this.opts.client.sendMessage({
              chat_id: this.opts.chatId,
              text: chunk,
              parse_mode: 'HTML',
              disable_web_page_preview: true
            }).catch(async () => {
              await this.opts.client.sendMessage({ chat_id: this.opts.chatId, text: finalRaw.slice(0, 4096) })
            })
          }
        }
      } else if (this.errorMessage && !this.statusMessageId) {
        await this.opts.client.sendMessage({
          chat_id: this.opts.chatId,
          text: `<b>Ошибка</b>\n<blockquote>${escapeTelegramHtml(this.errorMessage)}</blockquote>`,
          parse_mode: 'HTML'
        }).catch(() => {})
      }
    })
    this.finalization = this.enqueue(() => this.opts.onFinalized({
      replyText: this.savedReports.visibleReply(committed).trim(),
      thinkingText: this.thinkingText.trim(),
      error: this.errorMessage
    }))
    return this.finalization
  }
}
