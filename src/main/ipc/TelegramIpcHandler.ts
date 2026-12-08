import { BrowserWindow, ipcMain } from 'electron'
import type { PersistedChatSession } from '../../shared/chatSession'
import {
  TELEGRAM_CHANNELS,
  type TelegramBotState,
  type TelegramSettingsActionResult
} from '../../shared/telegram'
import type { TelegramBotService } from '../services/telegram/TelegramBotService'
import { isPlainObject, requireMainFrame } from './agentIpcTypes'

/**
 * Registers IPC handlers for Telegram bot configuration, pairing, and live state updates.
 */
export class TelegramIpcHandler {
  private unsubscribe?: () => void

  constructor(
    private readonly service: TelegramBotService,
    private readonly getMainWindow: () => BrowserWindow | null
  ) {}

  broadcastSessionUpdated(session: PersistedChatSession): void {
    const win = this.getMainWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(TELEGRAM_CHANNELS.sessionUpdated, session)
    }
  }

  register(): void {
    this.unsubscribe?.()
    this.unsubscribe = this.service.onStateChange((state: TelegramBotState) => {
      const win = this.getMainWindow()
      if (win && !win.isDestroyed()) {
        win.webContents.send(TELEGRAM_CHANNELS.stateChanged, state)
      }
    })

    ipcMain.handle(TELEGRAM_CHANNELS.getState, (event): TelegramBotState => {
      requireMainFrame(event)
      return this.service.getState()
    })

    ipcMain.handle(TELEGRAM_CHANNELS.saveToken, async (event, payload: unknown): Promise<TelegramSettingsActionResult> => {
      requireMainFrame(event)
      const token = isPlainObject(payload) && typeof payload.token === 'string' ? payload.token : ''
      try {
        const state = await this.service.saveToken(token)
        return { ok: true, state }
      } catch (error) {
        return {
          ok: false,
          state: this.service.getState(),
          error: error instanceof Error ? error.message : String(error)
        }
      }
    })

    ipcMain.handle(TELEGRAM_CHANNELS.clearToken, async (event): Promise<TelegramSettingsActionResult> => {
      requireMainFrame(event)
      try {
        const state = await this.service.clearToken()
        return { ok: true, state }
      } catch (error) {
        return {
          ok: false,
          state: this.service.getState(),
          error: error instanceof Error ? error.message : String(error)
        }
      }
    })

    ipcMain.handle(TELEGRAM_CHANNELS.setEnabled, async (event, payload: unknown): Promise<TelegramSettingsActionResult> => {
      requireMainFrame(event)
      const enabled = isPlainObject(payload) && payload.enabled === true
      try {
        const state = await this.service.setEnabled(enabled)
        return { ok: true, state }
      } catch (error) {
        return {
          ok: false,
          state: this.service.getState(),
          error: error instanceof Error ? error.message : String(error)
        }
      }
    })

    ipcMain.handle(TELEGRAM_CHANNELS.generatePairCode, (event): TelegramSettingsActionResult => {
      requireMainFrame(event)
      this.service.generatePairingCode()
      return { ok: true, state: this.service.getState() }
    })

    ipcMain.handle(TELEGRAM_CHANNELS.unlinkUser, (event, payload: unknown): TelegramSettingsActionResult => {
      requireMainFrame(event)
      const userId = isPlainObject(payload) && typeof payload.userId === 'number' ? payload.userId : NaN
      if (!Number.isFinite(userId)) {
        return { ok: false, state: this.service.getState(), error: 'Некорректный ID пользователя.' }
      }
      const state = this.service.unlinkUser(userId)
      return { ok: true, state }
    })
  }

  dispose(): void {
    this.unsubscribe?.()
    this.unsubscribe = undefined
  }
}
