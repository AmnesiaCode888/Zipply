import type { VoiceAudioAdapter, VoiceInputMode, VoiceSessionStatus, VoiceState } from './voice-types'

export type VoiceStateListener = (state: VoiceState) => void

interface MutableVoiceFields {
  active: boolean
  micMuted: boolean
  speakerMuted: boolean
  captionsOpen: boolean
  inputMode: VoiceInputMode
  pttPressed: boolean
}

function deriveStatus(fields: MutableVoiceFields): {
  status: VoiceSessionStatus
  headline: string
  subline: string
} {
  if (fields.micMuted) {
    return {
      status: 'muted',
      headline: 'Привет, я zipply',
      subline: fields.speakerMuted ? 'Микрофон и звук выключены' : 'Микрофон выключен'
    }
  }

  if (fields.inputMode === 'ptt') {
    if (fields.pttPressed) {
      return {
        status: 'listening',
        headline: 'Слушаю…',
        subline: 'Отпустите пробел, чтобы завершить реплику'
      }
    }
    return {
      status: 'ptt-ready',
      headline: 'Привет, я zipply',
      subline: 'Режим рации · удерживайте пробел'
    }
  }

  return {
    status: 'listening',
    headline: 'Привет, я zipply',
    subline: fields.speakerMuted ? 'Слушаю · звук ответа выключен' : 'Слушаю · голосовой режим'
  }
}

function buildSnapshot(fields: MutableVoiceFields): VoiceState {
  return {
    ...fields,
    ...deriveStatus(fields)
  }
}

export function createVoiceStateStore(adapter: VoiceAudioAdapter) {
  const fields: MutableVoiceFields = {
    active: false,
    micMuted: false,
    speakerMuted: false,
    captionsOpen: false,
    inputMode: 'vad',
    pttPressed: false
  }

  let snapshot = buildSnapshot(fields)
  const listeners = new Set<VoiceStateListener>()

  const commit = (): void => {
    snapshot = buildSnapshot(fields)
    listeners.forEach(listener => listener(snapshot))
  }

  return {
    getState: (): VoiceState => snapshot,
    subscribe(listener: VoiceStateListener): () => void {
      listeners.add(listener)
      listener(snapshot)
      return () => listeners.delete(listener)
    },
    activate(): void {
      if (fields.active) return
      fields.active = true
      adapter.start()
      adapter.setMicMuted(fields.micMuted)
      adapter.setSpeakerMuted(fields.speakerMuted)
      adapter.setInputMode(fields.inputMode)
      commit()
    },
    deactivate(): void {
      if (!fields.active && !fields.pttPressed) return
      fields.active = false
      fields.pttPressed = false
      adapter.stop()
      commit()
    },
    toggleMic(): void {
      fields.micMuted = !fields.micMuted
      if (fields.micMuted) {
        fields.pttPressed = false
        adapter.setPttPressed?.(false)
      }
      adapter.setMicMuted(fields.micMuted)
      commit()
    },
    setMicMuted(muted: boolean): void {
      if (fields.micMuted === muted) return
      fields.micMuted = muted
      if (fields.micMuted) {
        fields.pttPressed = false
        adapter.setPttPressed?.(false)
      }
      adapter.setMicMuted(fields.micMuted)
      commit()
    },
    toggleSpeaker(): void {
      fields.speakerMuted = !fields.speakerMuted
      adapter.setSpeakerMuted(fields.speakerMuted)
      commit()
    },
    toggleCaptions(): void {
      fields.captionsOpen = !fields.captionsOpen
      commit()
    },
    setInputMode(mode: VoiceInputMode): void {
      if (fields.inputMode === mode) return
      fields.inputMode = mode
      fields.pttPressed = false
      adapter.setPttPressed?.(false)
      adapter.setInputMode(mode)
      commit()
    },
    setPttPressed(pressed: boolean): void {
      if (fields.inputMode !== 'ptt' || fields.micMuted || !fields.active) {
        if (!fields.pttPressed) return
        fields.pttPressed = false
        adapter.setPttPressed?.(false)
        commit()
        return
      }
      if (fields.pttPressed === pressed) return
      fields.pttPressed = pressed
      adapter.setPttPressed?.(pressed)
      commit()
    },
    resetSession(): void {
      fields.micMuted = false
      fields.speakerMuted = false
      fields.captionsOpen = false
      fields.inputMode = 'vad'
      fields.pttPressed = false
      adapter.setMicMuted(false)
      adapter.setSpeakerMuted(false)
      adapter.setInputMode('vad')
      commit()
    },
    dispose(): void {
      listeners.clear()
      adapter.dispose()
    }
  }
}
