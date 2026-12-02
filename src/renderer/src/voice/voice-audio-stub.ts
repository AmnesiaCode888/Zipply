import type { VoiceAudioAdapter, VoiceInputMode } from './voice-types'

/**
 * Design-phase stub adapter. Keeps microphone/audio hardware completely idle
 * until a real AudioWorklet + transport pipeline is wired.
 */
export function createVoiceAudioStub(): VoiceAudioAdapter & {
  isRunning(): boolean
  getSnapshot(): { running: boolean; micMuted: boolean; speakerMuted: boolean; inputMode: VoiceInputMode }
} {
  let running = false
  let micMuted = false
  let speakerMuted = false
  let inputMode: VoiceInputMode = 'vad'

  return {
    start() {
      running = true
    },
    stop() {
      running = false
    },
    setMicMuted(muted) {
      micMuted = muted
    },
    setSpeakerMuted(muted) {
      speakerMuted = muted
    },
    setInputMode(mode) {
      inputMode = mode
    },
    dispose() {
      running = false
    },
    isRunning() {
      return running
    },
    getSnapshot() {
      return { running, micMuted, speakerMuted, inputMode }
    }
  }
}
