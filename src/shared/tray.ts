export type AppSection = 'workspace' | 'voice' | 'plugins' | 'settings'

export const TRAY_SETTINGS_SYNC_CHANNEL = 'tray:syncSettings'
export const TRAY_GET_SETTINGS_CHANNEL = 'tray:getSettings'
export const TRAY_STATE_SYNC_CHANNEL = 'tray:syncState'
export const TRAY_GET_STATE_CHANNEL = 'tray:getState'
export const TRAY_COMMAND_CHANNEL = 'tray:command'
export const TRAY_COMMAND_RESULT_CHANNEL = 'tray:commandResult'
export const TRAY_DISPATCH_CODING_TASK_CHANNEL = 'tray:dispatchCodingTask'
export const TRAY_SHOW_WINDOW_CHANNEL = 'tray:showWindow'
export const TRAY_HIDE_WINDOW_CHANNEL = 'tray:hideWindow'
export const TRAY_QUIT_APP_CHANNEL = 'tray:quitApp'
export const POWER_RESUME_CHANNEL = 'power:resume'

export interface TrayBehaviorSettings {
  closeToTray: boolean
  minimizeToTray: boolean
  backgroundVoiceEnabled: boolean
  agentTrayNotifications: boolean
  launchAtStartup: boolean
}

export const DEFAULT_TRAY_SETTINGS: Readonly<TrayBehaviorSettings> = {
  closeToTray: true,
  minimizeToTray: false,
  backgroundVoiceEnabled: true,
  agentTrayNotifications: true,
  launchAtStartup: false
}

export function normalizeTraySettings(raw: unknown): TrayBehaviorSettings {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return {
    closeToTray: typeof obj.closeToTray === 'boolean' ? obj.closeToTray : DEFAULT_TRAY_SETTINGS.closeToTray,
    minimizeToTray: typeof obj.minimizeToTray === 'boolean' ? obj.minimizeToTray : DEFAULT_TRAY_SETTINGS.minimizeToTray,
    backgroundVoiceEnabled:
      typeof obj.backgroundVoiceEnabled === 'boolean'
        ? obj.backgroundVoiceEnabled
        : DEFAULT_TRAY_SETTINGS.backgroundVoiceEnabled,
    agentTrayNotifications:
      typeof obj.agentTrayNotifications === 'boolean'
        ? obj.agentTrayNotifications
        : DEFAULT_TRAY_SETTINGS.agentTrayNotifications,
    launchAtStartup: typeof obj.launchAtStartup === 'boolean' ? obj.launchAtStartup : DEFAULT_TRAY_SETTINGS.launchAtStartup
  }
}

export function parseTraySettingsFromJson(rawJson: string | null | undefined): TrayBehaviorSettings {
  if (!rawJson) return { ...DEFAULT_TRAY_SETTINGS }
  try {
    return normalizeTraySettings(JSON.parse(rawJson))
  } catch {
    return { ...DEFAULT_TRAY_SETTINGS }
  }
}

export type TrayVoiceRuntimeStatus =
  | 'disabled'
  | 'needs_auth'
  | 'needs_model'
  | 'listening'
  | 'paused_mic'
  | 'capturing'
  | 'transcribing'
  | 'thinking'
  | 'speaking'
  | 'error'

export interface TrayVoiceSnapshot {
  status: TrayVoiceRuntimeStatus
  micMuted: boolean
  speakerMuted: boolean
  backgroundEnabled: boolean
  wakePhrase: string
  detail?: string
}

export type TrayAgentRunStatus =
  | 'working'
  | 'waiting_approval'
  | 'waiting_question'
  | 'error'
  | 'completed'

export interface TrayAgentChatItem {
  sessionId: string
  title: string
  folderPath?: string
  status: TrayAgentRunStatus
  statusLabel?: string
  detail?: string
  updatedAt: number
}

export interface TrayProjectSummary {
  name: string
  folderPath: string
}

export interface TrayStateSnapshot {
  voice: TrayVoiceSnapshot
  agents: TrayAgentChatItem[]
  projects: TrayProjectSummary[]
  activeSessionId?: string
}

export interface TrayAgentRendererItem {
  sessionId: string
  title: string
  folderPath?: string
  active: boolean
  statusLabel?: string
  updatedAt?: number
}

export interface TrayRendererStatePayload {
  voice: TrayVoiceSnapshot
  chats: TrayAgentRendererItem[]
  projects: TrayProjectSummary[]
  activeSessionId?: string
  activeSection?: AppSection
}

export type TrayCommand =
  | { type: 'open_chat'; sessionId: string }
  | { type: 'cancel_chat'; sessionId: string }
  | { type: 'open_voice' }
  | { type: 'toggle_voice_mic'; muted?: boolean }
  | { type: 'toggle_background_voice'; enabled?: boolean }
  | {
      type: 'dispatch_coding_task'
      correlationId: string
      op: 'dispatch' | 'steer' | 'stop' | 'open_chat'
      prompt?: string
      targetQuery?: string
      sessionId?: string
      folderPath?: string
      newChat?: boolean
    }

export interface TrayCodingCommandResult {
  correlationId: string
  ok: boolean
  op: 'dispatch' | 'steer' | 'stop' | 'open_chat'
  sessionId?: string
  chatTitle?: string
  folderPath?: string
  message: string
}
