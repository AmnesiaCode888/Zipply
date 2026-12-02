export interface VoiceEarcons {
  setEnabled(enabled: boolean): void
  playWake(): void
  playThinking(): void
  playDismiss(): void
  playStepOk(): void
  playComplete(): void
  dispose(): void
}

function getAudioContextCtor(): typeof AudioContext | undefined {
  if (typeof window === 'undefined') return undefined
  return (
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  )
}

/**
 * Synthesizes subtle, low-volume conversational earcons via Web Audio API without external WAVs.
 */
export function createVoiceEarcons(): VoiceEarcons {
  let ctx: AudioContext | null = null
  let enabled = true
  let disposed = false

  const getContext = (): AudioContext | null => {
    if (disposed || !enabled) return null
    if (ctx) {
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        void ctx.resume().catch(() => {})
      }
      return ctx
    }
    const Ctor = getAudioContextCtor()
    if (!Ctor) return null
    try {
      ctx = new Ctor()
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        void ctx.resume().catch(() => {})
      }
      return ctx
    } catch {
      return null
    }
  }

  const playTone = (freq: number, startDelaySec: number, durationSec: number, peakGain: number, type: OscillatorType = 'sine'): void => {
    const audio = getContext()
    if (!audio || typeof audio.createOscillator !== 'function' || typeof audio.createGain !== 'function') return
    try {
      const now = (typeof audio.currentTime === 'number' ? audio.currentTime : 0) + startDelaySec
      const osc = audio.createOscillator()
      const gain = audio.createGain()
      osc.type = type
      osc.frequency.setValueAtTime(freq, now)

      gain.gain.setValueAtTime(0.0001, now)
      gain.gain.linearRampToValueAtTime(peakGain, now + 0.012)
      gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec)

      osc.connect(gain)
      gain.connect(audio.destination)
      osc.start(now)
      osc.stop(now + durationSec + 0.01)
    } catch {
      /* ignore WebAudio errors in headless/restricted environments */
    }
  }

  return {
    setEnabled(next: boolean): void {
      enabled = Boolean(next)
    },
    playWake(): void {
      playTone(587.33, 0, 0.075, 0.055)
      playTone(880, 0.055, 0.095, 0.055)
    },
    playThinking(): void {
      playTone(440, 0, 0.07, 0.03, 'triangle')
    },
    playDismiss(): void {
      playTone(659.25, 0, 0.07, 0.045)
      playTone(440, 0.055, 0.1, 0.04)
    },
    playStepOk(): void {
      playTone(740, 0, 0.07, 0.045)
    },
    playComplete(): void {
      playTone(523.25, 0, 0.08, 0.05)
      playTone(659.25, 0.06, 0.08, 0.05)
      playTone(783.99, 0.12, 0.13, 0.055)
    },
    dispose(): void {
      disposed = true
      if (ctx) {
        const toClose = ctx
        ctx = null
        void toClose.close?.().catch?.(() => {})
      }
    }
  }
}
