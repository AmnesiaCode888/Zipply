export type TelegramButtonStyle = 'primary' | 'success' | 'danger'

export interface TelegramInlineKeyboardButton {
  text: string
  callback_data?: string
  url?: string
  style?: TelegramButtonStyle
  icon_custom_emoji_id?: string
}

export interface TelegramInlineKeyboardMarkup {
  inline_keyboard: TelegramInlineKeyboardButton[][]
}

export interface TelegramUser {
  id: number
  is_bot: boolean
  first_name: string
  username?: string
}

export interface TelegramDocument {
  file_id: string
  file_name?: string
  mime_type?: string
  file_size?: number
}

export interface TelegramPhotoSize {
  file_id: string
  width: number
  height: number
  file_size?: number
}

export interface TelegramMessage {
  message_id: number
  from?: TelegramUser
  chat: { id: number; type: string }
  text?: string
  caption?: string
  document?: TelegramDocument
  photo?: TelegramPhotoSize[]
}

export interface TelegramCallbackQuery {
  id: string
  from: TelegramUser
  message?: TelegramMessage
  data?: string
}

export interface TelegramStoppedMessageGeneration {
  from: TelegramUser
  chat: { id: number; type: string }
  draft_id?: number
  message_id?: number
}

export interface TelegramUpdate {
  update_id: number
  message?: TelegramMessage
  callback_query?: TelegramCallbackQuery
  stopped_message_generation?: TelegramStoppedMessageGeneration
}

export interface TelegramBotCommand {
  command: string
  description: string
}

export class TelegramApiError extends Error {
  constructor(
    public readonly method: string,
    public readonly statusCode: number,
    public readonly description: string
  ) {
    super(`Telegram API ${method} failed (${statusCode}): ${description}`)
  }
}

export type TelegramFetch = (url: string, init?: RequestInit) => Promise<{
  ok: boolean
  status: number
  json: () => Promise<unknown>
}>

function stripCustomEmojiIcons(markup: TelegramInlineKeyboardMarkup): TelegramInlineKeyboardMarkup {
  return {
    inline_keyboard: markup.inline_keyboard.map(row =>
      row.map(({ icon_custom_emoji_id: _ignored, ...rest }) => rest)
    )
  }
}

function stripButtonStyles(markup: TelegramInlineKeyboardMarkup): TelegramInlineKeyboardMarkup {
  return {
    inline_keyboard: markup.inline_keyboard.map(row =>
      row.map(({ style: _ignoredStyle, icon_custom_emoji_id: _ignoredEmoji, ...rest }) => rest)
    )
  }
}

/**
 * Lightweight zero-dependency Telegram Bot API client supporting Bot API 9.x streaming and styled buttons.
 */
export class TelegramBotClient {
  private readonly baseUrl: string

  constructor(
    private readonly token: string,
    private readonly fetchImpl: TelegramFetch = fetch as unknown as TelegramFetch
  ) {
    this.baseUrl = `https://api.telegram.org/bot${token.trim()}`
  }

  private async call<T>(
    method: string,
    payload?: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<T> {
    // A stalled delivery blocks the bridge's ordered queue, including interactive
    // prompts and final cleanup. Allow the requested long-poll interval first.
    const pollMs = method === 'getUpdates' && typeof payload?.timeout === 'number' ? payload.timeout * 1000 : 0
    const deadline = AbortSignal.timeout(30_000 + Math.max(0, pollMs))
    const res = await this.fetchImpl(`${this.baseUrl}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload ?? {}),
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline
    })
    const json = (await res.json()) as { ok?: boolean; result?: T; error_code?: number; description?: string }
    if (!res.ok || !json.ok) {
      throw new TelegramApiError(method, json.error_code ?? res.status, json.description || `HTTP ${res.status}`)
    }
    return json.result as T
  }

  private async callWithMarkupFallback<T>(
    method: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<T> {
    try {
      return await this.call<T>(method, payload, signal)
    } catch (error) {
      const markup = payload.reply_markup as TelegramInlineKeyboardMarkup | undefined
      if (!(error instanceof TelegramApiError) || !markup?.inline_keyboard) throw error
      const desc = error.description.toLowerCase()
      if (desc.includes('emoji') || desc.includes('icon_custom_emoji_id')) {
        try {
          return await this.call<T>(method, { ...payload, reply_markup: stripCustomEmojiIcons(markup) }, signal)
        } catch (retryErr) {
          if (retryErr instanceof TelegramApiError && retryErr.description.toLowerCase().includes('style')) {
            return await this.call<T>(method, { ...payload, reply_markup: stripButtonStyles(markup) }, signal)
          }
          throw retryErr
        }
      }
      if (desc.includes('style')) {
        return await this.call<T>(method, { ...payload, reply_markup: stripButtonStyles(markup) }, signal)
      }
      throw error
    }
  }

  getMe(signal?: AbortSignal): Promise<TelegramUser> {
    return this.call<TelegramUser>('getMe', {}, signal)
  }

  getUpdates(
    params: { offset?: number; timeout?: number; allowed_updates?: string[] },
    signal?: AbortSignal
  ): Promise<TelegramUpdate[]> {
    return this.call<TelegramUpdate[]>('getUpdates', params, signal)
  }

  setMyCommands(commands: TelegramBotCommand[], signal?: AbortSignal): Promise<boolean> {
    return this.call<boolean>('setMyCommands', { commands }, signal)
  }

  sendChatAction(chatId: number, action: 'typing' | 'upload_document' | 'upload_photo'): Promise<boolean> {
    return this.call<boolean>('sendChatAction', { chat_id: chatId, action })
  }

  sendMessage(params: {
    chat_id: number
    text: string
    parse_mode?: 'HTML' | 'MarkdownV2'
    reply_markup?: TelegramInlineKeyboardMarkup
    disable_web_page_preview?: boolean
  }): Promise<TelegramMessage> {
    return this.callWithMarkupFallback<TelegramMessage>('sendMessage', params)
  }

  editMessageText(params: {
    chat_id: number
    message_id: number
    text: string
    parse_mode?: 'HTML' | 'MarkdownV2'
    reply_markup?: TelegramInlineKeyboardMarkup
    disable_web_page_preview?: boolean
  }): Promise<TelegramMessage | boolean> {
    return this.callWithMarkupFallback<TelegramMessage | boolean>('editMessageText', params)
  }

  deleteMessage(chatId: number, messageId: number): Promise<boolean> {
    return this.call<boolean>('deleteMessage', { chat_id: chatId, message_id: messageId })
  }

  sendMessageDraft(params: {
    chat_id: number
    draft_id: number
    text: string
    parse_mode?: 'HTML' | 'MarkdownV2'
    can_stop?: boolean
    keep_on_stop?: boolean
  }): Promise<boolean> {
    return this.call<boolean>('sendMessageDraft', params)
  }

  answerCallbackQuery(params: {
    callback_query_id: string
    text?: string
    show_alert?: boolean
  }): Promise<boolean> {
    return this.call<boolean>('answerCallbackQuery', params)
  }

  async getFileUrl(fileId: string): Promise<string> {
    const file = await this.call<{ file_path?: string }>('getFile', { file_id: fileId })
    if (!file.file_path) throw new Error('Telegram getFile did not return file_path')
    return `https://api.telegram.org/file/bot${this.token.trim()}/${file.file_path}`
  }

  async sendDocumentBytes(params: {
    chat_id: number
    filename: string
    content: Uint8Array
    caption?: string
    parse_mode?: 'HTML'
  }): Promise<TelegramMessage> {
    const form = new FormData()
    form.append('chat_id', String(params.chat_id))
    if (params.caption) form.append('caption', params.caption)
    if (params.parse_mode) form.append('parse_mode', params.parse_mode)
    form.append('document', new Blob([Buffer.from(params.content)]), params.filename)

    const res = await this.fetchImpl(`${this.baseUrl}/sendDocument`, {
      method: 'POST',
      body: form
    })
    const json = (await res.json()) as { ok?: boolean; result?: TelegramMessage; error_code?: number; description?: string }
    if (!res.ok || !json.ok) {
      throw new TelegramApiError('sendDocument', json.error_code ?? res.status, json.description || `HTTP ${res.status}`)
    }
    return json.result as TelegramMessage
  }
}
