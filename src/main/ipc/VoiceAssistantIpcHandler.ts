import { ipcMain } from 'electron'
import {
  VOICE_CONTEXT_GATE_CHANNEL,
  VOICE_OVERLAY_STATE_CHANNEL,
  VOICE_TTS_CHUNK_CHANNEL,
  VOICE_TURN_CANCEL_CHANNEL,
  VOICE_TURN_EVENT_CHANNEL,
  VOICE_TURN_START_CHANNEL,
  type VoiceContextGateRequest,
  type VoiceContextGateResult,
  type VoiceHistoryTurn,
  type VoiceOverlayPhase,
  type VoiceOverlayStatePayload,
  type VoiceToolkitKind,
  type VoiceToolkitState,
  type VoiceToolkitStatus,
  type VoiceTurnStartRequest
} from '../../shared/voiceAssistant'
import type { VoiceTurnOrchestrator } from '../services/voice/VoiceTurnOrchestrator'
import { requireMainFrame } from './agentIpcTypes'

const MAX_TRANSCRIPT_CHARS = 16_384
const MAX_TURN_ID_CHARS = 128
const MAX_HISTORY_ITEMS = 20

function sanitizeHistory(raw: unknown): VoiceHistoryTurn[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw new Error('Некорректный формат истории диалога.')
  }
  const result: VoiceHistoryTurn[] = []
  for (const item of raw.slice(-MAX_HISTORY_ITEMS)) {
    if (!item || typeof item !== 'object') continue
    const turn = item as Partial<VoiceHistoryTurn>
    if ((turn.role === 'user' || turn.role === 'assistant') && typeof turn.content === 'string') {
      const content = turn.content.trim()
      if (content) {
        result.push({ role: turn.role, content: content.slice(0, MAX_TRANSCRIPT_CHARS) })
      }
    }
  }
  return result
}

export function validateVoiceTurnStartRequest(payload: unknown): VoiceTurnStartRequest {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Некорректные параметры голосового запроса.')
  }
  const candidate = payload as Partial<VoiceTurnStartRequest>
  const turnId = typeof candidate.turnId === 'string' ? candidate.turnId.trim() : ''
  if (!turnId || turnId.length > MAX_TURN_ID_CHARS) {
    throw new Error('Некорректный идентификатор голосового шага.')
  }
  const transcript = typeof candidate.transcript === 'string' ? candidate.transcript.trim() : ''
  if (!transcript || transcript.length > MAX_TRANSCRIPT_CHARS) {
    throw new Error('Пустой или слишком длинный голосовой запрос.')
  }

  return {
    turnId,
    transcript,
    history: sanitizeHistory(candidate.history),
    workspacePath: typeof candidate.workspacePath === 'string' ? candidate.workspacePath.trim() || undefined : undefined,
    sessionId: typeof candidate.sessionId === 'string' ? candidate.sessionId.trim() || undefined : undefined,
    speakResponse: typeof candidate.speakResponse === 'boolean' ? candidate.speakResponse : undefined,
    isFollowUp: typeof candidate.isFollowUp === 'boolean' ? candidate.isFollowUp : undefined,
    concise: typeof candidate.concise === 'boolean' ? candidate.concise : undefined
  }
}

function parseCancelTurnId(payload: unknown): string | undefined {
  if (typeof payload === 'string') {
    return payload.trim() || undefined
  }
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const turnId = (payload as { turnId?: unknown }).turnId
    if (typeof turnId === 'string') {
      return turnId.trim() || undefined
    }
  }
  return undefined
}

const VALID_OVERLAY_PHASES = new Set<VoiceOverlayPhase>([
  'hidden',
  'capturing',
  'transcribing',
  'thinking',
  'speaking',
  'error'
])

const VALID_TOOLKIT_KINDS = new Set<VoiceToolkitKind>([
  'web_search',
  'see_screen',
  'screenshot',
  'terminal',
  'coding_agents'
])
const VALID_TOOLKIT_STATES = new Set<VoiceToolkitState>(['running', 'done', 'error'])

function sanitizeToolkit(raw: unknown): VoiceToolkitStatus | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const t = raw as Partial<VoiceToolkitStatus>
  if (!t.kind || !VALID_TOOLKIT_KINDS.has(t.kind)) return undefined
  if (!t.state || !VALID_TOOLKIT_STATES.has(t.state)) return undefined
  if (typeof t.label !== 'string' || !t.label.trim()) return undefined
  return {
    kind: t.kind,
    state: t.state,
    label: t.label.trim().slice(0, 80),
    ...(typeof t.detail === 'string' && t.detail.trim() ? { detail: t.detail.trim().slice(0, 140) } : {})
  }
}

export function sanitizeOverlayPayload(payload: unknown): VoiceOverlayStatePayload | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const raw = payload as Partial<VoiceOverlayStatePayload>
  if (!raw.phase || !VALID_OVERLAY_PHASES.has(raw.phase)) return null
  return {
    phase: raw.phase,
    queryText: typeof raw.queryText === 'string' ? raw.queryText.slice(0, 600) : undefined,
    answerText: typeof raw.answerText === 'string' ? raw.answerText.slice(0, 4000) : undefined,
    statusText: typeof raw.statusText === 'string' ? raw.statusText.slice(0, 160) : undefined,
    audioLevel: typeof raw.audioLevel === 'number' && Number.isFinite(raw.audioLevel)
      ? Math.max(0, Math.min(1, raw.audioLevel))
      : undefined,
    toolkit: sanitizeToolkit(raw.toolkit)
  }
}

/**
 * Registers IPC handlers for starting and cancelling main-process voice turns.
 */
export class VoiceAssistantIpcHandler {
  private readonly watchedSenders = new Set<number>()

  constructor(
    private readonly orchestrator: VoiceTurnOrchestrator,
    private readonly onOverlayState?: (payload: VoiceOverlayStatePayload) => void
  ) {}

  register(): void {
    if (typeof ipcMain.handle === 'function') {
      ipcMain.handle(
        VOICE_TURN_START_CHANNEL,
        async (event, payload: unknown): Promise<{ ok: true; turnId: string }> => {
          requireMainFrame(event)
          const request = validateVoiceTurnStartRequest(payload)
          const sender = event.sender
          const senderKey = String(sender.id)

          if (!this.watchedSenders.has(sender.id)) {
            this.watchedSenders.add(sender.id)
            sender.once('destroyed', () => {
              this.watchedSenders.delete(sender.id)
              this.orchestrator.cancel(senderKey)
            })
          }

          await this.orchestrator.startTurn(senderKey, request, {
            onTurnEvent: (turnEvent) => {
              if (!sender.isDestroyed()) {
                sender.send(VOICE_TURN_EVENT_CHANNEL, turnEvent)
              }
            },
            onTtsChunk: (ttsEvent) => {
              if (!sender.isDestroyed()) {
                sender.send(VOICE_TTS_CHUNK_CHANNEL, ttsEvent)
              }
            }
          })

          return { ok: true, turnId: request.turnId }
        }
      )

      ipcMain.handle(
        VOICE_CONTEXT_GATE_CHANNEL,
        async (event, payload: unknown): Promise<VoiceContextGateResult> => {
          requireMainFrame(event)
          const raw = (payload && typeof payload === 'object' ? payload : {}) as Partial<VoiceContextGateRequest>
          const transcript = typeof raw.transcript === 'string' ? raw.transcript.slice(0, MAX_TRANSCRIPT_CHARS) : ''
          return this.orchestrator.evaluateContextGate({
            transcript,
            history: sanitizeHistory(raw.history),
            inFollowUp: typeof raw.inFollowUp === 'boolean' ? raw.inFollowUp : false
          })
        }
      )
    }

    ipcMain.on(VOICE_TURN_CANCEL_CHANNEL, (event, payload: unknown) => {
      try {
        requireMainFrame(event)
      } catch {
        return
      }
      const turnId = parseCancelTurnId(payload)
      this.orchestrator.cancel(String(event.sender.id), turnId)
    })

    if (this.onOverlayState) {
      ipcMain.on(VOICE_OVERLAY_STATE_CHANNEL, (event, payload: unknown) => {
        try {
          requireMainFrame(event)
        } catch {
          return
        }
        const sanitized = sanitizeOverlayPayload(payload)
        if (sanitized) this.onOverlayState?.(sanitized)
      })
    }
  }
}
