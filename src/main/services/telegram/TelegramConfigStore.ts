import { randomBytes } from 'crypto'
import type { AppStorage } from '../AppStorage'
import type { SecretStore } from '../SecretStore'
import type { TelegramPairedUser, TelegramPairingCode } from '../../../shared/telegram'

const TOKEN_SECRET_KEY = 'zipply_telegram_bot_token'
const CONFIG_STORAGE_KEY = 'zipply_telegram_bot_config'
const DEFAULT_PAIR_TTL_MS = 5 * 60 * 1000

interface PersistedTelegramConfig {
  enabled: boolean
  pairedUsers: TelegramPairedUser[]
}

/**
 * Persists Telegram bot token in SecretStore and non-secret settings/pairing state in AppStorage.
 */
export class TelegramConfigStore {
  private config: PersistedTelegramConfig
  private activePairingCode?: TelegramPairingCode

  constructor(
    private readonly storage: Pick<AppStorage, 'get' | 'set'>,
    private readonly secrets: Pick<SecretStore, 'get' | 'set'>
  ) {
    this.config = this.loadConfig()
  }

  private loadConfig(): PersistedTelegramConfig {
    try {
      const stored = this.storage.get(CONFIG_STORAGE_KEY)
      if (!stored.exists || !stored.value) {
        return { enabled: false, pairedUsers: [] }
      }
      const parsed = JSON.parse(stored.value) as Partial<PersistedTelegramConfig>
      const pairedUsers = Array.isArray(parsed.pairedUsers)
        ? parsed.pairedUsers.filter(
            (u): u is TelegramPairedUser =>
              Boolean(u && typeof u === 'object' && typeof u.userId === 'number' && typeof u.chatId === 'number')
          )
        : []
      return {
        enabled: parsed.enabled === true,
        pairedUsers
      }
    } catch {
      return { enabled: false, pairedUsers: [] }
    }
  }

  private saveConfig(): void {
    this.storage.set(CONFIG_STORAGE_KEY, JSON.stringify(this.config))
  }

  hasToken(): boolean {
    try {
      return this.secrets.get(TOKEN_SECRET_KEY).trim().length > 0
    } catch {
      return false
    }
  }

  getToken(): string {
    return this.secrets.get(TOKEN_SECRET_KEY).trim()
  }

  setToken(token: string): void {
    this.secrets.set(TOKEN_SECRET_KEY, token.trim())
  }

  clearToken(): void {
    this.secrets.set(TOKEN_SECRET_KEY, '')
    this.config.enabled = false
    this.saveConfig()
  }

  isEnabled(): boolean {
    return this.config.enabled
  }

  setEnabled(enabled: boolean): void {
    this.config.enabled = enabled
    this.saveConfig()
  }

  getPairedUsers(): TelegramPairedUser[] {
    return this.config.pairedUsers.map(u => ({ ...u }))
  }

  getPairedUser(userId: number): TelegramPairedUser | undefined {
    const found = this.config.pairedUsers.find(u => u.userId === userId)
    return found ? { ...found } : undefined
  }

  isPaired(userId: number): boolean {
    return this.config.pairedUsers.some(u => u.userId === userId)
  }

  setUserActiveSession(userId: number, sessionId?: string, folderPath?: string): void {
    const target = this.config.pairedUsers.find(u => u.userId === userId)
    if (!target) return
    target.activeSessionId = sessionId
    target.activeFolderPath = folderPath
    this.saveConfig()
  }

  unlinkUser(userId: number): boolean {
    const before = this.config.pairedUsers.length
    this.config.pairedUsers = this.config.pairedUsers.filter(u => u.userId !== userId)
    if (this.config.pairedUsers.length !== before) {
      this.saveConfig()
      return true
    }
    return false
  }

  generatePairingCode(ttlMs = DEFAULT_PAIR_TTL_MS): TelegramPairingCode {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
    const bytes = randomBytes(6)
    let code = ''
    for (let i = 0; i < 6; i++) {
      code += alphabet[bytes[i] % alphabet.length]
    }
    const expiresAt = Date.now() + ttlMs
    this.activePairingCode = { code, expiresAt }
    return { ...this.activePairingCode }
  }

  getActivePairingCode(): TelegramPairingCode | undefined {
    if (!this.activePairingCode) return undefined
    if (Date.now() > this.activePairingCode.expiresAt) {
      this.activePairingCode = undefined
      return undefined
    }
    return { ...this.activePairingCode }
  }

  consumePairingCode(
    code: string,
    user: { userId: number; chatId: number; username?: string; firstName?: string }
  ): boolean {
    const active = this.getActivePairingCode()
    if (!active) return false
    if (code.trim().toUpperCase() !== active.code) return false

    this.activePairingCode = undefined
    const existing = this.config.pairedUsers.find(u => u.userId === user.userId)
    if (existing) {
      existing.chatId = user.chatId
      existing.username = user.username
      existing.firstName = user.firstName
      existing.pairedAt = Date.now()
    } else {
      this.config.pairedUsers.push({
        userId: user.userId,
        chatId: user.chatId,
        username: user.username,
        firstName: user.firstName,
        pairedAt: Date.now()
      })
    }
    this.saveConfig()
    return true
  }
}
