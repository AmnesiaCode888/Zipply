export type TelegramBotStatus = 'unconfigured' | 'stopped' | 'starting' | 'running' | 'error'

export interface TelegramPairedUser {
  userId: number
  chatId: number
  username?: string
  firstName?: string
  pairedAt: number
  activeSessionId?: string
  activeFolderPath?: string
}

export interface TelegramPairingCode {
  code: string
  expiresAt: number
}

export interface TelegramBotState {
  enabled: boolean
  hasToken: boolean
  status: TelegramBotStatus
  botUsername?: string
  botFirstName?: string
  error?: string
  pairedUsers: TelegramPairedUser[]
  pairingCode?: TelegramPairingCode
}

export interface TelegramSettingsActionResult {
  ok: boolean
  state: TelegramBotState
  error?: string
}

export const TELEGRAM_CHANNELS = {
  stateChanged: 'telegram:state',
  sessionUpdated: 'telegram:sessionUpdated',
  getState: 'telegram:getState',
  saveToken: 'telegram:saveToken',
  clearToken: 'telegram:clearToken',
  setEnabled: 'telegram:setEnabled',
  generatePairCode: 'telegram:generatePairCode',
  unlinkUser: 'telegram:unlinkUser'
} as const
