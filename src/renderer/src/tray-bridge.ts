import type {
  TrayAgentRendererItem,
  TrayCodingCommandResult,
  TrayCommand,
  TrayProjectSummary,
  TrayRendererStatePayload,
  TrayVoiceSnapshot
} from '../../shared/tray'
import { loadSettings, SETTINGS_CHANGED_EVENT } from './services/settingsService'
import type { AppSection } from './voice/voice-types'

export interface TrayCodingBridgeHandler {
  getChatsSnapshot: () => {
    chats: TrayAgentRendererItem[]
    projects: TrayProjectSummary[]
    activeSessionId?: string
  }
  openChat: (sessionId: string) => void
  cancelChat: (sessionId: string) => void
  handleVoiceCodingCommand: (
    command: Extract<TrayCommand, { type: 'dispatch_coding_task' }>
  ) => Promise<TrayCodingCommandResult> | TrayCodingCommandResult
}

export interface TrayVoiceBridgeHandler {
  toggleMic: (muted?: boolean) => void
  setBackgroundEnabled: (enabled: boolean) => void
  ensureHealthy: () => void
}

let voiceSnapshot: TrayVoiceSnapshot = {
  status: loadSettings().backgroundVoiceEnabled ? 'listening' : 'disabled',
  micMuted: false,
  speakerMuted: false,
  backgroundEnabled: loadSettings().backgroundVoiceEnabled,
  wakePhrase: 'Jarvis'
}

let activeSection: AppSection = 'workspace'
let codingHandler: TrayCodingBridgeHandler | undefined
let voiceHandler: TrayVoiceBridgeHandler | undefined
let syncTimer: number | undefined
let initialized = false

function flushStateSync(): void {
  syncTimer = undefined
  if (typeof window === 'undefined') return
  const syncFn = window.api?.tray?.syncState
  if (!syncFn) return

  const snapshot = codingHandler?.getChatsSnapshot() ?? { chats: [], projects: [] }
  const payload: TrayRendererStatePayload = {
    voice: { ...voiceSnapshot },
    chats: snapshot.chats,
    projects: snapshot.projects,
    ...(snapshot.activeSessionId ? { activeSessionId: snapshot.activeSessionId } : {}),
    activeSection
  }
  try {
    syncFn(payload)
  } catch {
    /* ignore bridge sync errors */
  }
}

export function scheduleTrayStateSync(): void {
  if (typeof window === 'undefined') return
  initTrayBridge()
  if (syncTimer !== undefined) return
  syncTimer = window.setTimeout(flushStateSync, 40)
}

export function updateTrayVoiceSnapshot(next: TrayVoiceSnapshot): void {
  voiceSnapshot = { ...next }
  scheduleTrayStateSync()
}

export function updateTrayActiveSection(section: AppSection): void {
  if (activeSection === section) return
  activeSection = section
  scheduleTrayStateSync()
}

export function registerTrayCodingHandler(handler: TrayCodingBridgeHandler): void {
  codingHandler = handler
  initTrayBridge()
  scheduleTrayStateSync()
}

export function registerTrayVoiceHandler(handler: TrayVoiceBridgeHandler): void {
  voiceHandler = handler
  initTrayBridge()
  scheduleTrayStateSync()
}

export function initTrayBridge(): void {
  if (initialized || typeof window === 'undefined') return
  initialized = true
  const trayApi = window.api?.tray
  if (!trayApi) return

  trayApi.onCommand?.((command) => {
    switch (command.type) {
      case 'open_chat':
        window.dispatchEvent(new CustomEvent('zipply:set-section', { detail: { section: 'workspace' } }))
        codingHandler?.openChat(command.sessionId)
        break
      case 'cancel_chat':
        codingHandler?.cancelChat(command.sessionId)
        break
      case 'open_voice':
        window.dispatchEvent(new CustomEvent('zipply:set-section', { detail: { section: 'voice' } }))
        break
      case 'toggle_voice_mic':
        voiceHandler?.toggleMic(command.muted)
        break
      case 'toggle_background_voice':
        voiceHandler?.setBackgroundEnabled(Boolean(command.enabled))
        break
      case 'dispatch_coding_task': {
        if (!codingHandler) {
          trayApi.sendCommandResult({
            correlationId: command.correlationId,
            ok: false,
            op: command.op,
            message: 'Рабочая область чатов ещё загружается.'
          })
          break
        }
        void Promise.resolve(codingHandler.handleVoiceCodingCommand(command))
          .then((result) => trayApi.sendCommandResult(result))
          .catch((error) => {
            trayApi.sendCommandResult({
              correlationId: command.correlationId,
              ok: false,
              op: command.op,
              message: error instanceof Error ? error.message : 'Не удалось выполнить команду для агента.'
            })
          })
        break
      }
    }
  })

  trayApi.onSettingsChanged?.((settings) => {
    const current = loadSettings()
    const merged = { ...current, ...settings }
    voiceHandler?.setBackgroundEnabled(merged.backgroundVoiceEnabled)
    window.dispatchEvent(new CustomEvent(SETTINGS_CHANGED_EVENT, { detail: merged }))
    scheduleTrayStateSync()
  })

  trayApi.onPowerResume?.(() => {
    voiceHandler?.ensureHealthy()
  })
}
