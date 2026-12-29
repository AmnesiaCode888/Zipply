import * as fs from 'fs/promises'
import * as path from 'path'
import { randomUUID } from 'crypto'
import type { PersistedChatMessage, PersistedChatSession } from '../../../shared/chatSession'
import type {
  TelegramBotState,
  TelegramBotStatus,
  TelegramPairingCode
} from '../../../shared/telegram'
import type { AgentEventSink, AgentInteractionBroker } from '../../ipc/AgentInteractionBroker'
import type { AgentRunService } from '../AgentRunService'
import type { SessionStore } from '../SessionStore'
import { resolveSessionWorkspaceDir } from '../PlatformPaths'
import {
  TelegramBotClient,
  type TelegramInlineKeyboardButton,
  type TelegramInlineKeyboardMarkup,
  type TelegramMessage,
  type TelegramUpdate
} from './TelegramBotClient'
import type { TelegramConfigStore } from './TelegramConfigStore'
import { escapeTelegramHtml } from './TelegramHtmlFormatter'
import { TELEGRAM_BUTTON_ICONS } from './TelegramIcons'
import { TelegramRunBridge } from './TelegramRunBridge'

export interface TelegramProjectInfo {
  name: string
  folderPath: string
}

export interface TelegramBotServiceDeps {
  config: TelegramConfigStore
  sessions: SessionStore
  runs: Pick<AgentRunService, 'execute' | 'steer' | 'cancel' | 'hasActiveRun'>
  interactions: Pick<AgentInteractionBroker, 'resolveApproval' | 'resolveQuestion'>
  getModelLabel: () => string
  getProjects: () => TelegramProjectInfo[]
  getLiveWebContents?: () => AgentEventSink | undefined
  onSessionUpdated?: (session: PersistedChatSession) => void
  createClient?: (token: string) => TelegramBotClient
}

/**
 * Orchestrates the Telegram bot lifecycle, pairing auth, project/session routing,
 * single-message menu navigation (no chat litter), and live desktop session sync.
 */
export class TelegramBotService {
  private status: TelegramBotStatus = 'stopped'
  private botUsername?: string
  private botFirstName?: string
  private lastError?: string
  private client?: TelegramBotClient
  private pollAbort?: AbortController
  private pollPromise?: Promise<void>
  private updateOffset = 0

  private readonly stateListeners = new Set<(state: TelegramBotState) => void>()
  private readonly activeBridges = new Map<string, TelegramRunBridge>()
  private readonly menuMessageIds = new Map<number, number>()
  private readonly awaitingProjectPrompts = new Map<number, number>()

  constructor(private readonly deps: TelegramBotServiceDeps) {
    this.status = this.deps.config.hasToken() ? 'stopped' : 'unconfigured'
  }

  getState(): TelegramBotState {
    return {
      enabled: this.deps.config.isEnabled(),
      hasToken: this.deps.config.hasToken(),
      status: this.status,
      botUsername: this.botUsername,
      botFirstName: this.botFirstName,
      error: this.lastError,
      pairedUsers: this.deps.config.getPairedUsers(),
      pairingCode: this.deps.config.getActivePairingCode()
    }
  }

  onStateChange(listener: (state: TelegramBotState) => void): () => void {
    this.stateListeners.add(listener)
    return () => this.stateListeners.delete(listener)
  }

  private emitState(): void {
    const state = this.getState()
    for (const listener of this.stateListeners) {
      try { listener(state) } catch {}
    }
  }

  async initialize(): Promise<void> {
    if (this.deps.config.hasToken() && this.deps.config.isEnabled()) {
      await this.start()
    }
  }

  async saveToken(rawToken: string): Promise<TelegramBotState> {
    const token = rawToken.trim()
    if (!token) {
      throw new Error('Введите токен Telegram-бота.')
    }
    const client = this.buildClient(token)
    const me = await client.getMe()
    this.deps.config.setToken(token)
    this.deps.config.setEnabled(true)
    this.botUsername = me.username
    this.botFirstName = me.first_name
    this.lastError = undefined
    await this.restart()
    return this.getState()
  }

  async clearToken(): Promise<TelegramBotState> {
    await this.stop()
    this.deps.config.clearToken()
    this.botUsername = undefined
    this.botFirstName = undefined
    this.lastError = undefined
    this.status = 'unconfigured'
    this.emitState()
    return this.getState()
  }

  async setEnabled(enabled: boolean): Promise<TelegramBotState> {
    this.deps.config.setEnabled(enabled)
    if (enabled) {
      await this.start()
    } else {
      await this.stop()
    }
    return this.getState()
  }

  generatePairingCode(): TelegramPairingCode {
    const code = this.deps.config.generatePairingCode()
    this.emitState()
    return code
  }

  unlinkUser(userId: number): TelegramBotState {
    this.deps.config.unlinkUser(userId)
    this.emitState()
    return this.getState()
  }

  private buildClient(token: string): TelegramBotClient {
    return this.deps.createClient ? this.deps.createClient(token) : new TelegramBotClient(token)
  }

  async start(): Promise<void> {
    if (!this.deps.config.hasToken()) {
      this.status = 'unconfigured'
      this.emitState()
      return
    }
    if (this.status === 'running' || this.status === 'starting') return

    this.status = 'starting'
    this.lastError = undefined
    this.emitState()

    try {
      const token = this.deps.config.getToken()
      const client = this.buildClient(token)
      const me = await client.getMe()
      this.client = client
      this.botUsername = me.username
      this.botFirstName = me.first_name

      await client.setMyCommands([
        { command: 'menu', description: 'Главное меню Zipply' },
        { command: 'projects', description: 'Выбрать или создать проект' },
        { command: 'chats', description: 'Чаты текущего проекта' },
        { command: 'newchat', description: 'Создать новый чат' },
        { command: 'newproject', description: 'Создать новый проект' },
        { command: 'status', description: 'Статус агента и сессии' },
        { command: 'stop', description: 'Остановить генерацию' },
        { command: 'help', description: 'Список команд' }
      ]).catch(() => {})

      this.status = 'running'
      this.emitState()
      this.startPollingLoop(client)
    } catch (error) {
      this.status = 'error'
      this.lastError = error instanceof Error ? error.message : String(error)
      this.emitState()
    }
  }

  async stop(): Promise<void> {
    this.pollAbort?.abort()
    this.pollAbort = undefined
    await this.pollPromise?.catch(() => {})
    this.pollPromise = undefined
    this.client = undefined
    for (const bridge of this.activeBridges.values()) {
      bridge.requestStop(false)
      bridge.destroy()
    }
    this.activeBridges.clear()
    this.status = this.deps.config.hasToken() ? 'stopped' : 'unconfigured'
    this.emitState()
  }

  async restart(): Promise<void> {
    await this.stop()
    await this.start()
  }

  private startPollingLoop(client: TelegramBotClient): void {
    const abort = new AbortController()
    this.pollAbort = abort
    this.pollPromise = (async () => {
      while (!abort.signal.aborted) {
        try {
          const updates = await client.getUpdates(
            {
              offset: this.updateOffset,
              timeout: 25,
              allowed_updates: ['message', 'callback_query', 'stopped_message_generation']
            },
            abort.signal
          )
          for (const update of updates) {
            this.updateOffset = Math.max(this.updateOffset, update.update_id + 1)
            await this.handleUpdate(update, client)
          }
        } catch (error) {
          if (abort.signal.aborted) break
          this.lastError = error instanceof Error ? error.message : String(error)
          await new Promise(resolve => setTimeout(resolve, 2500))
        }
      }
    })()
  }

  private safeDelete(client: TelegramBotClient, chatId: number, messageId?: number): void {
    if (!messageId) return
    void client.deleteMessage(chatId, messageId).catch(() => {})
  }

  private async showOrEditMenu(
    client: TelegramBotClient,
    chatId: number,
    text: string,
    reply_markup?: TelegramInlineKeyboardMarkup,
    editMessageId?: number
  ): Promise<void> {
    const targetId = editMessageId ?? this.menuMessageIds.get(chatId)
    if (targetId) {
      try {
        await client.editMessageText({
          chat_id: chatId,
          message_id: targetId,
          text,
          parse_mode: 'HTML',
          reply_markup
        })
        this.menuMessageIds.set(chatId, targetId)
        return
      } catch {
        // Message may be too old or deleted; replace cleanly.
        this.safeDelete(client, chatId, targetId)
      }
    }
    const sent = await client.sendMessage({
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      reply_markup
    })
    this.menuMessageIds.set(chatId, sent.message_id)
  }

  async handleUpdate(update: TelegramUpdate, overrideClient?: TelegramBotClient): Promise<void> {
    const client = overrideClient || this.client || (this.deps.config.hasToken() ? this.buildClient(this.deps.config.getToken()) : undefined)
    if (!client) return

    if (update.stopped_message_generation) {
      const { from: { id: userId }, chat, draft_id, message_id } = update.stopped_message_generation
      if (this.deps.config.isPaired(userId)) {
        const target = draft_id !== undefined || message_id !== undefined
          ? this.findBridge(userId, chat.id, bridge => bridge.matchesGeneration(draft_id, message_id))
          : this.currentBridge(userId, chat.id)
        target?.requestStop()
      }
      return
    }

    if (update.callback_query) {
      await this.handleCallbackQuery(update.callback_query, client)
      return
    }

    if (update.message) {
      await this.handleMessage(update.message, client)
    }
  }

  private findBridge(userId: number, chatId: number, matches: (bridge: TelegramRunBridge) => boolean): TelegramRunBridge | undefined {
    for (const bridge of this.activeBridges.values()) {
      if (bridge.belongsTo(userId, chatId) && matches(bridge)) return bridge
    }
    return undefined
  }

  private currentBridge(userId: number, chatId: number): TelegramRunBridge | undefined {
    const sessionId = this.deps.config.getPairedUser(userId)?.activeSessionId
    return this.findBridge(userId, chatId, bridge => bridge.sessionId === sessionId)
  }

  private async handleMessage(msg: TelegramMessage, client: TelegramBotClient): Promise<void> {
    const from = msg.from
    if (!from || from.is_bot) return
    const userId = from.id
    const chatId = msg.chat.id
    const text = (msg.text || msg.caption || '').trim()

    if (text.startsWith('/start')) {
      const parts = text.split(/\s+/)
      const code = parts[1]?.trim()
      if (code) {
        const paired = this.deps.config.consumePairingCode(code, {
          userId,
          chatId,
          username: from.username,
          firstName: from.first_name
        })
        this.safeDelete(client, chatId, msg.message_id)
        if (paired) {
          this.emitState()
          await this.sendMainMenu(client, chatId, userId, '<b>Аккаунт привязан к Zipply</b>\n\n')
          return
        }
        await client.sendMessage({
          chat_id: chatId,
          text: 'Код привязки недействителен или истёк. Создайте новый код в настройках Zipply → Telegram.',
          parse_mode: 'HTML'
        })
        return
      }
    }

    if (!this.deps.config.isPaired(userId)) {
      await client.sendMessage({
        chat_id: chatId,
        text: 'Доступ ограничен.\n\nОткройте <b>Zipply → Настройки → Telegram</b>, создайте код привязки и отправьте:\n<code>/start ВАШ_КОД</code>',
        parse_mode: 'HTML'
      })
      return
    }

    if (this.awaitingProjectPrompts.has(userId) && text && !text.startsWith('/')) {
      const promptMsgId = this.awaitingProjectPrompts.get(userId)
      this.awaitingProjectPrompts.delete(userId)
      this.safeDelete(client, chatId, promptMsgId)
      this.safeDelete(client, chatId, msg.message_id)
      await this.createNewProject(client, chatId, userId, text)
      return
    }

    if (text === '/start' || text === '/menu') {
      this.safeDelete(client, chatId, msg.message_id)
      // Reset menu message so the freshly requested menu appears at the bottom.
      const prev = this.menuMessageIds.get(chatId)
      if (prev) {
        this.safeDelete(client, chatId, prev)
        this.menuMessageIds.delete(chatId)
      }
      await this.sendMainMenu(client, chatId, userId)
      return
    }
    if (text === '/projects') {
      this.safeDelete(client, chatId, msg.message_id)
      await this.sendProjectsMenu(client, chatId, userId)
      return
    }
    if (text === '/chats') {
      this.safeDelete(client, chatId, msg.message_id)
      await this.sendChatsMenu(client, chatId, userId)
      return
    }
    if (text.startsWith('/newchat')) {
      this.safeDelete(client, chatId, msg.message_id)
      const title = text.slice('/newchat'.length).trim()
      await this.createNewChat(client, chatId, userId, title || undefined)
      return
    }
    if (text.startsWith('/newproject')) {
      this.safeDelete(client, chatId, msg.message_id)
      const target = text.slice('/newproject'.length).trim()
      if (!target) {
        await this.promptNewProject(client, chatId, userId)
        return
      }
      await this.createNewProject(client, chatId, userId, target)
      return
    }
    if (text === '/status') {
      this.safeDelete(client, chatId, msg.message_id)
      await this.sendStatusMessage(client, chatId, userId)
      return
    }
    if (text === '/stop') {
      this.safeDelete(client, chatId, msg.message_id)
      this.currentBridge(userId, chatId)?.requestStop()
      return
    }
    if (text === '/help') {
      this.safeDelete(client, chatId, msg.message_id)
      await this.showOrEditMenu(
        client,
        chatId,
        [
          '<b>Команды Zipply</b>',
          '/menu — главное меню',
          '/projects — список проектов',
          '/chats — чаты текущего проекта',
          '/newchat — создать новый чат',
          '/newproject — создать новый проект',
          '/status — текущий проект, чат и модель',
          '/stop — остановить генерацию'
        ].join('\n'),
        {
          inline_keyboard: [[{
            text: 'Назад в меню',
            callback_data: 'tg:menu',
            style: 'primary',
            icon_custom_emoji_id: TELEGRAM_BUTTON_ICONS.back
          }]]
        }
      )
      return
    }

    if (!text) return

    await this.runAgentPrompt(client, chatId, userId, text)
  }

  private async promptNewProject(client: TelegramBotClient, chatId: number, userId: number): Promise<void> {
    const sent = await client.sendMessage({
      chat_id: chatId,
      text: '<b>Новый проект</b>\nОтправьте название или полный путь к папке:',
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [[{
          text: 'Отмена',
          callback_data: 'tg:cancel_input',
          style: 'danger',
          icon_custom_emoji_id: TELEGRAM_BUTTON_ICONS.reject
        }]]
      }
    })
    this.awaitingProjectPrompts.set(userId, sent.message_id)
  }

  private async handleCallbackQuery(
    query: NonNullable<TelegramUpdate['callback_query']>,
    client: TelegramBotClient
  ): Promise<void> {
    const userId = query.from.id
    const chatId = query.message?.chat.id ?? userId
    const msgId = query.message?.message_id
    const data = query.data || ''

    if (!this.deps.config.isPaired(userId)) {
      await client.answerCallbackQuery({ callback_query_id: query.id, text: 'Аккаунт не привязан', show_alert: true })
      return
    }

    if (data === 'tg:menu') {
      await client.answerCallbackQuery({ callback_query_id: query.id })
      await this.sendMainMenu(client, chatId, userId, '', msgId)
      return
    }
    if (data === 'tg:projects') {
      await client.answerCallbackQuery({ callback_query_id: query.id })
      await this.sendProjectsMenu(client, chatId, userId, msgId)
      return
    }
    if (data === 'tg:chats') {
      await client.answerCallbackQuery({ callback_query_id: query.id })
      await this.sendChatsMenu(client, chatId, userId, msgId)
      return
    }
    if (data === 'tg:newchat') {
      await client.answerCallbackQuery({ callback_query_id: query.id, text: 'Чат создан' })
      await this.createNewChat(client, chatId, userId, undefined, msgId)
      return
    }
    if (data === 'tg:newproject') {
      await client.answerCallbackQuery({ callback_query_id: query.id })
      await this.promptNewProject(client, chatId, userId)
      return
    }
    if (data === 'tg:cancel_input') {
      this.awaitingProjectPrompts.delete(userId)
      this.safeDelete(client, chatId, msgId)
      await client.answerCallbackQuery({ callback_query_id: query.id, text: 'Отменено' })
      return
    }
    if (data === 'tg:status') {
      await client.answerCallbackQuery({ callback_query_id: query.id })
      await this.sendStatusMessage(client, chatId, userId, msgId)
      return
    }

    if (data.startsWith('tg:proj:')) {
      const idx = Number(data.slice('tg:proj:'.length))
      const projects = this.listProjects()
      const project = projects[idx]
      if (!project) {
        await client.answerCallbackQuery({ callback_query_id: query.id, text: 'Проект не найден' })
        return
      }
      const session = await this.ensureSessionForFolder(userId, project.folderPath)
      this.deps.config.setUserActiveSession(userId, session.id, project.folderPath)
      await client.answerCallbackQuery({ callback_query_id: query.id, text: project.name })
      await this.sendMainMenu(client, chatId, userId, '', msgId)
      return
    }

    if (data.startsWith('tg:chat:')) {
      const sessionId = data.slice('tg:chat:'.length)
      const all = await this.deps.sessions.initialize('desktop')
      const found = all.sessions.find(s => s.id === sessionId)
      if (!found) {
        await client.answerCallbackQuery({ callback_query_id: query.id, text: 'Чат не найден' })
        return
      }
      this.deps.config.setUserActiveSession(userId, found.id, found.folderPath)
      await client.answerCallbackQuery({ callback_query_id: query.id, text: found.title })
      await this.sendMainMenu(client, chatId, userId, '', msgId)
      return
    }

    if (data.startsWith('tg:stop:')) {
      const requestId = data.slice('tg:stop:'.length)
      const target = requestId
        ? this.findBridge(userId, chatId, bridge => bridge.requestId === requestId)
        : this.currentBridge(userId, chatId)
      await client.answerCallbackQuery({ callback_query_id: query.id, text: target?.requestStop() ? 'Останавливаю…' : 'Задача уже закрыта' })
      return
    }

    if (data.startsWith('tg:kit:')) {
      const requestId = data.slice('tg:kit:'.length)
      const bridge = this.findBridge(userId, chatId, item => item.requestId === requestId)
      if (bridge) await bridge.toggleToolkit()
      await client.answerCallbackQuery({ callback_query_id: query.id })
      return
    }

    if (data.startsWith('tg:apr:')) {
      const rest = data.slice('tg:apr:'.length)
      const lastColon = rest.lastIndexOf(':')
      const approvalId = rest.slice(0, lastColon)
      const action = rest.slice(lastColon + 1)
      const target = this.findBridge(userId, chatId, bridge => bridge.ownsInteraction(approvalId))
      const ok = target && this.deps.interactions.resolveApproval(approvalId, action === '1' || action === 'trust', {
        senderId: target.id, requestId: target.requestId,
        trustFolder: action === 'trust' ? target.trustFolder(approvalId) : undefined
      })
      await client.answerCallbackQuery({
        callback_query_id: query.id,
        text: ok ? (action === '0' ? 'Отклонено' : 'Разрешено') : 'Запрос уже закрыт'
      })
      // Remove ephemeral approval prompt so the chat stays clean.
      this.safeDelete(client, chatId, msgId)
      return
    }

    if (data.startsWith('tg:ans:')) {
      const rest = data.slice('tg:ans:'.length)
      const lastColon = rest.lastIndexOf(':')
      const questionId = rest.slice(0, lastColon)
      const optIdx = Number(rest.slice(lastColon + 1))
      const target = this.findBridge(userId, chatId, bridge => bridge.ownsInteraction(questionId))
      const choice = target?.takeQuestionAnswer(questionId, optIdx)
      const ok = target && choice && (choice.answer === undefined || this.deps.interactions.resolveQuestion(choice.questionId, choice.answer, {
        senderId: target.id, requestId: target.requestId
      }))
      await client.answerCallbackQuery({
        callback_query_id: query.id,
        text: ok ? `Выбрано: ${choice.selected.slice(0, 170)}` : 'Вопрос уже закрыт'
      })
      this.safeDelete(client, chatId, msgId)
      return
    }

    await client.answerCallbackQuery({ callback_query_id: query.id })
  }

  private listProjects(): TelegramProjectInfo[] {
    const map = new Map<string, TelegramProjectInfo>()
    for (const proj of this.deps.getProjects()) {
      const resolved = path.resolve(proj.folderPath)
      map.set(resolved.toLowerCase(), { name: proj.name, folderPath: resolved })
    }
    return [...map.values()]
  }

  private async ensureActiveSession(userId: number): Promise<PersistedChatSession> {
    const user = this.deps.config.getPairedUser(userId)
    const loaded = await this.deps.sessions.initialize('desktop')
    if (user?.activeSessionId) {
      const existing = loaded.sessions.find(s => s.id === user.activeSessionId)
      if (existing) return existing
    }
    const fallback = loaded.sessions[0]
    if (fallback) {
      this.deps.config.setUserActiveSession(userId, fallback.id, fallback.folderPath)
      return fallback
    }
    const created: PersistedChatSession = {
      id: `tg_${randomUUID().slice(0, 8)}`,
      title: 'Новый чат',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      folderPath: user?.activeFolderPath,
      messages: []
    }
    await this.deps.sessions.save(created)
    this.deps.config.setUserActiveSession(userId, created.id, created.folderPath)
    this.deps.onSessionUpdated?.(created)
    return created
  }

  private async ensureSessionForFolder(userId: number, folderPath: string): Promise<PersistedChatSession> {
    const loaded = await this.deps.sessions.initialize('desktop')
    const normalized = path.resolve(folderPath).toLowerCase()
    const existing = loaded.sessions.find(s => s.folderPath && path.resolve(s.folderPath).toLowerCase() === normalized)
    if (existing) return existing

    const created: PersistedChatSession = {
      id: `tg_${randomUUID().slice(0, 8)}`,
      title: 'Новый чат',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      folderPath: path.resolve(folderPath),
      messages: []
    }
    await this.deps.sessions.save(created)
    this.deps.onSessionUpdated?.(created)
    return created
  }

  private async createNewChat(
    client: TelegramBotClient,
    chatId: number,
    userId: number,
    title?: string,
    editMessageId?: number
  ): Promise<void> {
    const user = this.deps.config.getPairedUser(userId)
    const session: PersistedChatSession = {
      id: `tg_${randomUUID().slice(0, 8)}`,
      title: title || 'Новый чат',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      folderPath: user?.activeFolderPath,
      messages: []
    }
    await this.deps.sessions.save(session)
    this.deps.config.setUserActiveSession(userId, session.id, session.folderPath)
    this.deps.onSessionUpdated?.(session)
    await this.sendMainMenu(client, chatId, userId, '', editMessageId)
  }

  private async createNewProject(
    client: TelegramBotClient,
    chatId: number,
    userId: number,
    nameOrPath: string
  ): Promise<void> {
    const isAbsolute = path.isAbsolute(nameOrPath)
    const folderPath = isAbsolute
      ? path.resolve(nameOrPath)
      : path.join(path.dirname(resolveSessionWorkspaceDir('projects')), 'Projects', nameOrPath.replace(/[<>:"/\\|?*]/g, '_'))

    await fs.mkdir(folderPath, { recursive: true })
    const session: PersistedChatSession = {
      id: `tg_${randomUUID().slice(0, 8)}`,
      title: 'Новый чат',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      folderPath,
      messages: []
    }
    await this.deps.sessions.save(session)
    this.deps.config.setUserActiveSession(userId, session.id, folderPath)
    this.deps.onSessionUpdated?.(session)
    await this.sendMainMenu(client, chatId, userId)
  }

  private async sendMainMenu(
    client: TelegramBotClient,
    chatId: number,
    userId: number,
    prefix = '',
    editMessageId?: number
  ): Promise<void> {
    const session = await this.ensureActiveSession(userId)
    const projectLabel = session.folderPath ? path.basename(session.folderPath) : 'По умолчанию'
    const text = [
      `${prefix}<b>Zipply</b>`,
      `Проект: <b>${escapeTelegramHtml(projectLabel)}</b>`,
      `Чат: <b>${escapeTelegramHtml(session.title)}</b>`,
      `Модель: <code>${escapeTelegramHtml(this.deps.getModelLabel())}</code>`
    ].join('\n')

    const reply_markup: TelegramInlineKeyboardMarkup = {
      inline_keyboard: [
        [
          {
            text: 'Проекты',
            callback_data: 'tg:projects',
            style: 'primary',
            icon_custom_emoji_id: TELEGRAM_BUTTON_ICONS.projects
          },
          {
            text: 'Чаты',
            callback_data: 'tg:chats',
            style: 'primary',
            icon_custom_emoji_id: TELEGRAM_BUTTON_ICONS.chats
          }
        ],
        [
          {
            text: 'Новый чат',
            callback_data: 'tg:newchat',
            style: 'success',
            icon_custom_emoji_id: TELEGRAM_BUTTON_ICONS.newChat
          },
          {
            text: 'Новый проект',
            callback_data: 'tg:newproject',
            style: 'primary',
            icon_custom_emoji_id: TELEGRAM_BUTTON_ICONS.newProject
          }
        ],
        [
          {
            text: 'Статус',
            callback_data: 'tg:status',
            icon_custom_emoji_id: TELEGRAM_BUTTON_ICONS.status
          }
        ]
      ]
    }
    await this.showOrEditMenu(client, chatId, text, reply_markup, editMessageId)
  }

  private async sendProjectsMenu(
    client: TelegramBotClient,
    chatId: number,
    userId: number,
    editMessageId?: number
  ): Promise<void> {
    const user = this.deps.config.getPairedUser(userId)
    const projects = this.listProjects()
    const rows: TelegramInlineKeyboardButton[][] = projects.slice(0, 8).map((p, idx) => {
      const isActive = user?.activeFolderPath && path.resolve(user.activeFolderPath).toLowerCase() === p.folderPath.toLowerCase()
      return [{
        text: p.name,
        callback_data: `tg:proj:${idx}`,
        style: isActive ? 'success' : 'primary',
        icon_custom_emoji_id: isActive ? TELEGRAM_BUTTON_ICONS.active : TELEGRAM_BUTTON_ICONS.projects
      }]
    })
    rows.push([
      {
        text: 'Новый проект',
        callback_data: 'tg:newproject',
        style: 'success',
        icon_custom_emoji_id: TELEGRAM_BUTTON_ICONS.newProject
      },
      {
        text: 'Назад',
        callback_data: 'tg:menu',
        icon_custom_emoji_id: TELEGRAM_BUTTON_ICONS.back
      }
    ])

    await this.showOrEditMenu(
      client,
      chatId,
      projects.length ? '<b>Проекты</b>' : '<b>Проектов пока нет</b>',
      { inline_keyboard: rows },
      editMessageId
    )
  }

  private async sendChatsMenu(
    client: TelegramBotClient,
    chatId: number,
    userId: number,
    editMessageId?: number
  ): Promise<void> {
    const user = this.deps.config.getPairedUser(userId)
    const loaded = await this.deps.sessions.initialize('desktop')
    const activeFolder = user?.activeFolderPath ? path.resolve(user.activeFolderPath).toLowerCase() : undefined
    const chats = activeFolder
      ? loaded.sessions.filter(s => s.folderPath && path.resolve(s.folderPath).toLowerCase() === activeFolder)
      : loaded.sessions

    const rows: TelegramInlineKeyboardButton[][] = chats.slice(0, 8).map(c => {
      const isActive = c.id === user?.activeSessionId
      return [{
        text: c.title.slice(0, 40),
        callback_data: `tg:chat:${c.id}`,
        style: isActive ? 'success' : 'primary',
        icon_custom_emoji_id: isActive ? TELEGRAM_BUTTON_ICONS.active : TELEGRAM_BUTTON_ICONS.chats
      }]
    })
    rows.push([
      {
        text: 'Новый чат',
        callback_data: 'tg:newchat',
        style: 'success',
        icon_custom_emoji_id: TELEGRAM_BUTTON_ICONS.newChat
      },
      {
        text: 'Назад',
        callback_data: 'tg:menu',
        icon_custom_emoji_id: TELEGRAM_BUTTON_ICONS.back
      }
    ])

    await this.showOrEditMenu(client, chatId, '<b>Чаты проекта</b>', { inline_keyboard: rows }, editMessageId)
  }

  private async sendStatusMessage(
    client: TelegramBotClient,
    chatId: number,
    userId: number,
    editMessageId?: number
  ): Promise<void> {
    const session = await this.ensureActiveSession(userId)
    const active = this.currentBridge(userId, chatId)
    const running = this.deps.runs.hasActiveRun(session.id)
    const row: TelegramInlineKeyboardButton[] = []
    if (running && active?.accepting) {
      row.push({
        text: 'Стоп',
        callback_data: `tg:stop:${active.requestId}`,
        style: 'danger',
        icon_custom_emoji_id: TELEGRAM_BUTTON_ICONS.stop
      })
    }
    row.push({
      text: 'Назад',
      callback_data: 'tg:menu',
      style: 'primary',
      icon_custom_emoji_id: TELEGRAM_BUTTON_ICONS.back
    })

    await this.showOrEditMenu(
      client,
      chatId,
      [
        '<b>Статус Zipply</b>',
        `Проект: <code>${escapeTelegramHtml(session.folderPath || 'По умолчанию')}</code>`,
        `Чат: <b>${escapeTelegramHtml(session.title)}</b> (${session.messages.length} сообщ.)`,
        `Модель: <code>${escapeTelegramHtml(this.deps.getModelLabel())}</code>`,
        `Состояние: <i>${running ? 'В работе' : 'Свободен'}</i>`
      ].join('\n'),
      { inline_keyboard: [row] },
      editMessageId
    )
  }

  private async runAgentPrompt(
    client: TelegramBotClient,
    chatId: number,
    userId: number,
    text: string
  ): Promise<void> {
    const session = await this.ensureActiveSession(userId)
    const active = this.currentBridge(userId, chatId)
    if (active?.accepting && active.sessionId === session.id &&
        this.deps.runs.steer(active.id, session.id, active.requestId, text)) return
    if (this.deps.runs.hasActiveRun(session.id) ||
        [...this.activeBridges.values()].some(bridge => bridge.sessionId === session.id)) {
      await client.sendMessage({ chat_id: chatId, text: 'В этом чате уже выполняется или завершается задача. Повторите сообщение чуть позже.' })
      return
    }

    const requestId = `tg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const userMessage: PersistedChatMessage = {
      id: `msg_${randomUUID().slice(0, 8)}`,
      role: 'user',
      content: text
    }
    session.messages.push(userMessage)
    session.updatedAt = Date.now()
    if (session.title === 'Новый чат' && text.length > 0) {
      session.title = text.slice(0, 48)
    }
    await this.deps.sessions.save(session)
    this.deps.onSessionUpdated?.(session)

    const history = session.messages
      .filter(m => m.role === 'user' || m.role === 'assistant')
      .map(m => ({ role: m.role, content: m.content || '' }))

    const bridge: TelegramRunBridge = new TelegramRunBridge({
      client,
      chatId,
      userId,
      requestId,
      sessionId: session.id,
      mirrorSink: this.deps.getLiveWebContents,
      onCancelRequested: manual => {
        this.deps.runs.cancel(bridge.id, requestId, manual ? 'stop' : undefined)
      },
      onPromptFailed: (kind, id) => {
        const owner = { senderId: bridge.id, requestId }
        if (kind === 'approval') this.deps.interactions.resolveApproval(id, false, owner)
        else this.deps.interactions.resolveQuestion(id, null, owner)
      },
      onConversation: async (role, content) => {
        session.messages.push({ id: `msg_${randomUUID().slice(0, 8)}`, role, content })
        session.updatedAt = Date.now()
        await this.deps.sessions.save(session)
        this.deps.onSessionUpdated?.(session)
      },
      onFinalized: async ({ replyText, thinkingText, error }) => {
        if (replyText || error) {
          const blocks: PersistedChatMessage['blocks'] = []
          if (thinkingText) {
            blocks.push({ type: 'thinking', id: `th_${randomUUID().slice(0, 6)}`, content: thinkingText })
          }
          if (replyText) {
            blocks.push({ type: 'text', id: `tx_${randomUUID().slice(0, 6)}`, content: replyText })
          }
          session.messages.push({
            id: `msg_${randomUUID().slice(0, 8)}`,
            role: 'assistant',
            content: replyText || error || '',
            ...(blocks.length > 0 ? { blocks } : {})
          })
          session.updatedAt = Date.now()
          await this.deps.sessions.save(session).catch(() => {})
          this.deps.onSessionUpdated?.(session)
        }
      }
    })

    this.activeBridges.set(`${userId}:${requestId}`, bridge)

    // Keep ordered update handling, but release polling as soon as the session is registered.
    const execute = async (): Promise<void> => {
      try {
        await this.deps.runs.execute(bridge, {
          history,
          settings: {
            ...(session.folderPath ? { workspacePath: session.folderPath } : {})
          },
          requestId,
          sessionId: session.id
        })
      } catch (error) {
        bridge.send('agent:event', {
          type: 'error',
          message: error instanceof Error ? error.message : String(error),
          requestId
        })
      } finally {
        if (!bridge.isDestroyed()) await bridge.finalize()
        this.activeBridges.delete(`${userId}:${requestId}`)
        bridge.destroy()
      }
    }
    void execute()
  }
}
