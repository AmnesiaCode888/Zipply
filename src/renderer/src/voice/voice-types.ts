import type { AppSection } from '../../../shared/tray'
import type { VoiceCalibrationProfile } from './personal-wake-calibrator'
import type { VoiceWakePreferences } from './wakeword-preferences'

export type { AppSection }

export type VoiceSessionStatus = 'listening' | 'muted' | 'ptt-ready'

export type VoiceInputMode = 'vad' | 'ptt'

export interface VoiceState {
  active: boolean
  micMuted: boolean
  speakerMuted: boolean
  captionsOpen: boolean
  inputMode: VoiceInputMode
  pttPressed: boolean
  status: VoiceSessionStatus
  headline: string
  subline: string
}

export interface VoiceAudioAdapter {
  start(): void
  stop(): void
  setMicMuted(muted: boolean): void
  setSpeakerMuted(muted: boolean): void
  setInputMode(mode: VoiceInputMode): void
  setPttPressed?(pressed: boolean): void
  setPreferences?(prefs: VoiceWakePreferences): void
  setCalibrationProfile?(profile: VoiceCalibrationProfile | null): void
  setAssistantBusy?(busy: boolean): void
  setAssistantSpeaking?(speaking: boolean, outputLatencyMs?: number): void
  beginFollowUp?(durationMs?: number): void
  resetConversation?(): void
  triggerManualCapture?(): void
  finishCapture?(): void
  ensureHealthy?(): void
  dispose(): void
}
