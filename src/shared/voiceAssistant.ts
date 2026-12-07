export const VOICE_TURN_START_CHANNEL = 'voice:turnStart'
export const VOICE_TURN_CANCEL_CHANNEL = 'voice:turnCancel'
export const VOICE_TURN_EVENT_CHANNEL = 'voice:turnEvent'
export const VOICE_TTS_CHUNK_CHANNEL = 'voice:ttsChunk'
export const VOICE_OVERLAY_STATE_CHANNEL = 'voice:overlayState'
export const VOICE_CONTEXT_GATE_CHANNEL = 'voice:contextGate'

export interface VoiceContextGateRequest {
  transcript: string
  history?: VoiceHistoryTurn[]
  inFollowUp?: boolean
}

export interface VoiceContextGateResult {
  addressed: boolean
  complete: boolean
  ignoreAsNoise: boolean
  concise: boolean
  confidence: number
  reason?: string
}

export type VoiceOverlayPhase =
  | 'hidden'
  | 'capturing'
  | 'transcribing'
  | 'thinking'
  | 'speaking'
  | 'error'

export type VoiceToolkitKind = 'web_search' | 'see_screen' | 'screenshot' | 'terminal' | 'coding_agents'

export type VoiceCodingAgentOp = 'status' | 'dispatch' | 'steer' | 'stop' | 'open_chat'

export interface VoiceCodingAgentAction {
  op: VoiceCodingAgentOp
  targetQuery?: string
  prompt?: string
  newChat?: boolean
}

export type VoiceToolkitState = 'running' | 'done' | 'error'

export interface VoiceToolkitStatus {
  kind: VoiceToolkitKind
  state: VoiceToolkitState
  label: string
  detail?: string
}

export interface VoiceOverlayStatePayload {
  phase: VoiceOverlayPhase
  queryText?: string
  answerText?: string
  statusText?: string
  audioLevel?: number
  toolkit?: VoiceToolkitStatus
}

export type VoiceIntentRoute = 'stop' | 'os_action' | 'quick_qa' | 'web_qa' | 'agent_task'

export type VoiceActionKind =
  | 'open_target'
  | 'web_search_browser'
  | 'media_control'
  | 'system_action'
  | 'clipboard_write'

export type VoiceTargetKind = 'browser' | 'app' | 'url' | 'folder'

export type VoiceMediaCommand = 'play_pause' | 'next' | 'prev' | 'mute' | 'vol_up' | 'vol_down'

export type VoiceSystemCommand = 'screenshot' | 'lock' | 'minimize_all'

export interface VoiceActionCall {
  kind: VoiceActionKind
  targetKind?: VoiceTargetKind
  query?: string
  url?: string
  mediaCommand?: VoiceMediaCommand
  systemCommand?: VoiceSystemCommand
  text?: string
}

export interface VoiceIntentDecision {
  route: VoiceIntentRoute
  confidence: number
  spokenAck?: string
  action?: VoiceActionCall
  searchQuery?: string
  reasoning?: string
}

export interface VoiceHistoryTurn {
  role: 'user' | 'assistant'
  content: string
}

export interface VoiceTurnStartRequest {
  turnId: string
  transcript: string
  history?: VoiceHistoryTurn[]
  workspacePath?: string
  sessionId?: string
  speakResponse?: boolean
  isFollowUp?: boolean
  concise?: boolean
}

export type VoiceTurnPhase =
  | 'classifying'
  | 'acting'
  | 'searching'
  | 'thinking'
  | 'speaking'
  | 'done'
  | 'cancelled'
  | 'error'

export type VoiceTurnEvent =
  | {
      turnId: string
      type: 'phase'
      phase: VoiceTurnPhase
      label?: string
      route?: VoiceIntentRoute
    }
  | {
      turnId: string
      type: 'toolkit'
      toolkit: VoiceToolkitStatus
    }
  | {
      turnId: string
      type: 'action'
      title: string
      detail?: string
      ok: boolean
    }
  | {
      turnId: string
      type: 'token'
      content: string
    }
  | {
      turnId: string
      type: 'final'
      text: string
      route: VoiceIntentRoute
      spokenText?: string
    }
  | {
      turnId: string
      type: 'error'
      message: string
    }

export interface VoiceTtsChunkEvent {
  turnId: string
  seq: number
  mimeType: string
  audioBase64?: string
  final?: boolean
  error?: string
}
