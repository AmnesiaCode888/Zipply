import type {
  TrayAgentRendererItem,
  TrayProjectSummary,
  TrayRendererStatePayload,
} from '../../shared/tray'
import { loadSettings, SETTINGS_CHANGED_EVENT } from './services/settingsService'
import type { AppSection } from '../../shared/tray'

export interface TrayCodingBridgeHandler {
  getChatsSnapshot: () => {
    chats: TrayAgentRendererItem[]
    projects: TrayProjectSummary[]
    activeSessionId?: string
  }
  openChat: (sessionId: string) => void
  cancelChat: (sessionId: string) => void
}

let activeSection: AppSection = 'workspace'
let codingHandler: TrayCodingBridgeHandler | undefined
let syncTimer: number | undefined
let initialized = false

function flushStateSync(): void {
  syncTimer = undefined
  if (typeof window === 'undefined') return
  const syncFn = window.api?.tray?.syncState
  if (!syncFn) return

  const snapshot = codingHandler?.getChatsSnapshot() ?? { chats: [], projects: [] }
  const payload: TrayRendererStatePayload = {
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
    }
  })

  trayApi.onSettingsChanged?.((settings) => {
    const current = loadSettings()
    const merged = { ...current, ...settings }
    window.dispatchEvent(new CustomEvent(SETTINGS_CHANGED_EVENT, { detail: merged }))
    scheduleTrayStateSync()
  })
}
