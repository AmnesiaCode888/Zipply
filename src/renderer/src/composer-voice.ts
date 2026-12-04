import type { UserMessageSegment } from '../../shared/attachments'
import { LOCAL_STT_MODEL_CATALOG, type LocalSttModelStatus } from '../../shared/localSttModels'
import { createComposerDune } from './composer-dune'
import { arrayBufferToBase64, encodePcm16Wav } from './voice/wav-encoder'

const DISMISSED_STORAGE_KEY = 'zipply:stt-onboarding-dismissed'
const RECOMMENDED_MODEL_ID = 'gigaam-v4'
const TARGET_SAMPLE_RATE = 16000
const STREAM_INTERVAL_MS = 1200
const MINI_BARS = 3

export interface ComposerVoiceAdapter {
  getDisplayText: () => string
  captureSelection: () => { prefix: UserMessageSegment[]; suffix: UserMessageSegment[] }
  applyDictation: (prefix: readonly UserMessageSegment[], suffix: readonly UserMessageSegment[], text: string) => void
  restoreCaptured: (prefix: readonly UserMessageSegment[], suffix: readonly UserMessageSegment[]) => void
  focus: () => void
}

export interface ComposerVoiceOptions {
  composer: HTMLElement
  field: HTMLElement
  input: HTMLElement
  micButton: HTMLButtonElement
  adapter?: ComposerVoiceAdapter
}

function resampleTo16k(samples: Float32Array, sourceRate: number): Float32Array {
  if (sourceRate === TARGET_SAMPLE_RATE || samples.length === 0) return samples
  const ratio = sourceRate / TARGET_SAMPLE_RATE
  const outLength = Math.max(1, Math.round(samples.length / ratio))
  const out = new Float32Array(outLength)
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio
    const idx = Math.floor(pos)
    const frac = pos - idx
    const s0 = samples[idx] ?? 0
    const s1 = samples[Math.min(idx + 1, samples.length - 1)] ?? s0
    out[i] = s0 + (s1 - s0) * frac
  }
  return out
}

function mergeChunks(chunks: readonly Float32Array[]): Float32Array {
  let totalLen = 0
  for (const c of chunks) totalLen += c.length
  const merged = new Float32Array(totalLen)
  let offset = 0
  for (const c of chunks) {
    merged.set(c, offset)
    offset += c.length
  }
  return merged
}

export function initComposerVoice(options: ComposerVoiceOptions): void {
  const { composer, field, input, micButton, adapter } = options
  const voiceApi = typeof window !== 'undefined' ? window.api?.voice : undefined
  const providerApi = typeof window !== 'undefined' ? window.api?.provider : undefined
  const agentApi = typeof window !== 'undefined' ? window.api?.agent : undefined
  const dune = createComposerDune({ field })
  const readInputValue = (): string => adapter
    ? adapter.getDisplayText()
    : ((input as unknown as { value?: string }).value ?? input.textContent ?? '')
  const writeInputValue = (val: string, caretPos?: number): void => {
    const target = input as unknown as { value?: string; setSelectionRange?: (a: number, b: number) => void }
    if ('value' in target) target.value = val
    else input.textContent = val
    if (caretPos !== undefined && typeof target.setSelectionRange === 'function') {
      target.setSelectionRange(caretPos, caretPos)
    }
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }

  const addButton = field.querySelector<HTMLButtonElement>('.composer-add')
  const addButtonPopoverTarget = addButton?.getAttribute('popovertarget') ?? null
  const addButtonDefaultLabel = addButton?.getAttribute('aria-label') ?? 'Действия'
  const micIcon = micButton.querySelector<HTMLElement>('.ui-icon')
  const miniEq = document.createElement('span')
  miniEq.className = 'composer-mic-eq'
  miniEq.setAttribute('aria-hidden', 'true')
  miniEq.hidden = true
  const miniBars: HTMLElement[] = []
  for (let i = 0; i < MINI_BARS; i++) {
    const bar = document.createElement('span')
    bar.className = 'composer-mic-eq-bar'
    miniEq.append(bar)
    miniBars.push(bar)
  }
  micButton.append(miniEq)

  let recording = false
  let finalizing = false
  let downloading = false
  let activeStream: MediaStream | null = null
  let activeCtx: AudioContext | null = null
  let activeSampleRate = TARGET_SAMPLE_RATE
  let disconnectCaptureNode: (() => void) | null = null
  let activeAnalyser: AnalyserNode | null = null
  let recordedChunks: Float32Array[] = []
  let totalRecordedSamples = 0
  let lastStreamedSamples = 0
  let streamInFlight = false
  let streamTimer: number | undefined
  let meterRaf: number | undefined

  let prefixText = ''
  let suffixText = ''
  let prefixSegments: UserMessageSegment[] = []
  let suffixSegments: UserMessageSegment[] = []
  let lastAppliedValue = ''

  let bannerEl: HTMLElement | null = null
  let bannerTextEl: HTMLElement | null = null
  let bannerDownloadBtn: HTMLButtonElement | null = null
  let errorTimer: number | undefined

  const recommendedModel =
    LOCAL_STT_MODEL_CATALOG.find(m => m.id === RECOMMENDED_MODEL_ID) ?? LOCAL_STT_MODEL_CATALOG[0]

  const isLocalVoiceProvider = async (): Promise<boolean> => {
    if (!providerApi?.getStatus) return true
    try {
      const settings = await providerApi.getStatus()
      return settings.voiceProvider !== 'router'
    } catch {
      return true
    }
  }

  const getInstalledLocalModels = async (): Promise<{ supported: boolean; models: LocalSttModelStatus[] }> => {
    if (!voiceApi?.listSttModels) return { supported: false, models: [] }
    try {
      const models = await voiceApi.listSttModels()
      return { supported: true, models }
    } catch {
      return { supported: false, models: [] }
    }
  }

  const showTransientError = (message: string): void => {
    window.clearTimeout(errorTimer)
    micButton.dataset.error = 'true'
    micButton.title = message
    errorTimer = window.setTimeout(() => {
      delete micButton.dataset.error
      if (!recording && !finalizing) {
        micButton.title = 'Голосовой ввод'
      }
    }, 3500)
  }

  const updateDictatedSegment = (rawText: string): void => {
    const text = rawText.trim()
    if (!text) return
    if (adapter) {
      adapter.applyDictation(prefixSegments, suffixSegments, text)
      const nextDisplay = adapter.getDisplayText()
      lastAppliedValue = nextDisplay
      if (recording || finalizing) {
        dune.setText(nextDisplay)
      }
      return
    }
    const needSpaceBefore = prefixText.length > 0 && !/[\s(\[{«"']$/.test(prefixText)
    const needSpaceAfter = suffixText.length > 0 && !/^[\s.,!?;:)\]}»"']/.test(suffixText)
    const inserted = `${needSpaceBefore ? ' ' : ''}${text}${needSpaceAfter ? ' ' : ''}`
    const nextValue = `${prefixText}${inserted}${suffixText}`
    if (nextValue === readInputValue()) return
    const caret = prefixText.length + inserted.length
    writeInputValue(nextValue, caret)
    lastAppliedValue = nextValue
    if (recording || finalizing) {
      dune.setText(nextValue)
    }
  }

  const restoreOriginalInput = (): void => {
    if (adapter) {
      adapter.restoreCaptured(prefixSegments, suffixSegments)
      lastAppliedValue = adapter.getDisplayText()
      return
    }
    const restored = `${prefixText}${suffixText}`
    writeInputValue(restored, prefixText.length)
    lastAppliedValue = restored
  }

  const removeBanner = (): void => {
    bannerEl?.remove()
    bannerEl = null
    bannerTextEl = null
    bannerDownloadBtn = null
  }

  const startRecommendedDownload = async (): Promise<void> => {
    if (!voiceApi?.downloadSttModel || downloading) return
    downloading = true
    if (bannerDownloadBtn) {
      bannerDownloadBtn.disabled = true
      bannerDownloadBtn.textContent = '1%'
    }

    const unsubscribe = voiceApi.onSttDownloadProgress?.(progress => {
      if (progress.modelId !== recommendedModel.id) return
      if (progress.status === 'downloading') {
        const pct = Math.max(1, Math.min(99, progress.percent || 1))
        if (bannerDownloadBtn) bannerDownloadBtn.textContent = `${pct}%`
      }
    })

    try {
      await voiceApi.downloadSttModel(recommendedModel.id)
      localStorage.removeItem(DISMISSED_STORAGE_KEY)
      window.dispatchEvent(new CustomEvent('zipply:stt-models-changed'))
      removeBanner()
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Не удалось скачать модель'
      if (bannerTextEl) {
        bannerTextEl.textContent = msg.replace(/^Error invoking remote method ['"][^'"]+['"]:\s*/i, '')
      }
      if (bannerDownloadBtn) {
        bannerDownloadBtn.disabled = false
        bannerDownloadBtn.textContent = `Скачать · ${recommendedModel.sizeMb} МБ`
      }
    } finally {
      downloading = false
      unsubscribe?.()
    }
  }

  const showMissingModelBanner = (reasonText?: string): void => {
    if (bannerEl) {
      if (reasonText && bannerTextEl) bannerTextEl.textContent = reasonText
      bannerDownloadBtn?.focus()
      return
    }

    const banner = document.createElement('div')
    banner.className = 'composer-voice-banner'
    banner.setAttribute('role', 'status')

    const text = document.createElement('span')
    text.className = 'composer-voice-banner-text'
    text.textContent =
      reasonText || `Для голосового ввода нужна модель ${recommendedModel.label}`

    const actions = document.createElement('div')
    actions.className = 'composer-voice-banner-actions'

    const dlBtn = document.createElement('button')
    dlBtn.type = 'button'
    dlBtn.className = 'composer-voice-banner-btn is-primary'
    dlBtn.textContent = `Скачать · ${recommendedModel.sizeMb} МБ`
    dlBtn.addEventListener('click', () => {
      void startRecommendedDownload()
    })

    const settingsBtn = document.createElement('button')
    settingsBtn.type = 'button'
    settingsBtn.className = 'composer-voice-banner-btn'
    settingsBtn.textContent = 'Настройки'
    settingsBtn.addEventListener('click', () => {
      window.dispatchEvent(new CustomEvent('zipply:open-settings', { detail: { panel: 'router' } }))
    })

    const laterBtn = document.createElement('button')
    laterBtn.type = 'button'
    laterBtn.className = 'composer-voice-banner-btn is-ghost'
    laterBtn.textContent = 'Позже'
    laterBtn.addEventListener('click', () => {
      if (downloading) return
      localStorage.setItem(DISMISSED_STORAGE_KEY, '1')
      removeBanner()
    })

    actions.append(dlBtn, settingsBtn, laterBtn)
    banner.append(text, actions)

    composer.prepend(banner)
    bannerEl = banner
    bannerTextEl = text
    bannerDownloadBtn = dlBtn
  }

  const checkStartupPrompt = async (): Promise<void> => {
    const isLocal = await isLocalVoiceProvider()
    if (!isLocal) {
      removeBanner()
      return
    }
    const { supported, models } = await getInstalledLocalModels()
    if (!supported || models.length === 0) return

    if (models.some(m => m.installed)) {
      removeBanner()
      return
    }

    if (localStorage.getItem(DISMISSED_STORAGE_KEY) === '1') return
    showMissingModelBanner()
  }

  const startVisualizerLoop = (): void => {
    const analyser = activeAnalyser
    if (!analyser) return
    const bins = new Uint8Array(analyser.frequencyBinCount)
    const tdBins = new Uint8Array(analyser.fftSize)
    let smoothedLevel = 0

    const tick = (): void => {
      if (!recording || !activeAnalyser) return
      analyser.getByteFrequencyData(bins)
      const indices = [3, 6, 10]
      for (let i = 0; i < miniBars.length; i++) {
        const level = bins[indices[i]] / 255
        const height = Math.round(4 + Math.min(1, level * 1.45) * 10)
        miniBars[i].style.height = `${height}px`
      }
      analyser.getByteTimeDomainData(tdBins)
      let sum = 0
      for (let i = 0; i < tdBins.length; i++) {
        const v = (tdBins[i] - 128) / 128
        sum += v * v
      }
      const rms = Math.min(1, Math.sqrt(sum / tdBins.length) * 4.2)
      smoothedLevel += (rms - smoothedLevel) * 0.45
      dune.setLevel(smoothedLevel)
      meterRaf = window.requestAnimationFrame(tick)
    }
    meterRaf = window.requestAnimationFrame(tick)
  }

  const cleanupAudio = (): void => {
    window.cancelAnimationFrame(meterRaf ?? 0)
    window.clearInterval(streamTimer)
    meterRaf = undefined
    streamTimer = undefined
    activeAnalyser = null
    for (const bar of miniBars) bar.style.height = ''
    if (disconnectCaptureNode) {
      disconnectCaptureNode()
      disconnectCaptureNode = null
    }
    if (activeStream) {
      for (const track of activeStream.getTracks()) track.stop()
      activeStream = null
    }
    if (activeCtx) {
      void activeCtx.close().catch(() => {})
      activeCtx = null
    }
  }

  const syncMicState = (): void => {
    micButton.disabled = finalizing
    micButton.setAttribute('aria-pressed', String(recording))
    const active = recording || finalizing
    if (micIcon) micIcon.hidden = active
    miniEq.hidden = !active

    if (addButton) {
      if (active) {
        addButton.removeAttribute('popovertarget')
        addButton.disabled = finalizing
        addButton.setAttribute('aria-label', 'Отменить запись')
        addButton.title = 'Отменить запись (Esc)'
      } else {
        if (addButtonPopoverTarget) {
          addButton.setAttribute('popovertarget', addButtonPopoverTarget)
        }
        addButton.disabled = false
        addButton.setAttribute('aria-label', addButtonDefaultLabel)
        addButton.removeAttribute('title')
      }
    }

    if (recording) {
      micButton.dataset.recording = 'true'
      delete micButton.dataset.busy
      micButton.setAttribute('aria-label', 'Остановить запись')
      micButton.title = 'Остановить запись (Esc — отмена)'
      dune.setPhase('listening')
    } else if (finalizing) {
      delete micButton.dataset.recording
      micButton.dataset.busy = 'true'
      micButton.setAttribute('aria-label', 'Обработка…')
      micButton.title = 'Обработка речи…'
      dune.setPhase('processing')
    } else {
      delete micButton.dataset.recording
      delete micButton.dataset.busy
      micButton.setAttribute('aria-label', 'Голосовой ввод')
      micButton.title = 'Голосовой ввод'
      dune.setPhase('idle')
    }
  }

  const runStreamPass = async (sampleRate: number, preferLocal: boolean): Promise<void> => {
    if (!recording || streamInFlight || !voiceApi?.transcribe) return
    if (totalRecordedSamples - lastStreamedSamples < sampleRate * 0.45) return

    const snapshot = recordedChunks.slice()
    lastStreamedSamples = totalRecordedSamples
    streamInFlight = true
    try {
      const merged = mergeChunks(snapshot)
      const resampled = resampleTo16k(merged, sampleRate)
      const wavBuffer = encodePcm16Wav([resampled], TARGET_SAMPLE_RATE)
      const audioBase64 = arrayBufferToBase64(wavBuffer)
      const res = await voiceApi.transcribe({
        audioBase64,
        mimeType: 'audio/wav',
        preferLocal
      })
      if (recording && res?.text?.trim()) {
        updateDictatedSegment(res.text)
      }
    } catch {
      /* ignore transient chunk errors */
    } finally {
      streamInFlight = false
    }
  }

  const cancelRecording = (): void => {
    if (!recording) return
    recording = false
    recordedChunks = []
    totalRecordedSamples = 0
    lastStreamedSamples = 0
    cleanupAudio()
    restoreOriginalInput()
    syncMicState()
    input.focus()
  }

  const stopAndTranscribe = async (): Promise<void> => {
    if (!recording) return
    recording = false
    const sampleRate = activeSampleRate || activeCtx?.sampleRate || TARGET_SAMPLE_RATE
    const chunks = recordedChunks
    recordedChunks = []
    cleanupAudio()

    if (!voiceApi?.transcribe) {
      syncMicState()
      showTransientError('Голосовой ввод доступен только в приложении Zipply.')
      return
    }

    let totalLen = 0
    for (const c of chunks) totalLen += c.length
    if (totalLen < sampleRate * 0.2) {
      syncMicState()
      return
    }

    finalizing = true
    syncMicState()

    try {
      const merged = mergeChunks(chunks)
      const resampled = resampleTo16k(merged, sampleRate)
      const wavBuffer = encodePcm16Wav([resampled], TARGET_SAMPLE_RATE)
      const audioBase64 = arrayBufferToBase64(wavBuffer)
      const preferLocal = await isLocalVoiceProvider()
      const res = await voiceApi.transcribe({
        audioBase64,
        mimeType: 'audio/wav',
        preferLocal
      })

      const finalRaw = res?.text?.trim() || ''
      if (finalRaw) {
        updateDictatedSegment(finalRaw)
        if (agentApi?.polishVoiceText && finalRaw.length >= 4) {
          const snapshotBeforePolish = readInputValue()
          const polished = await agentApi.polishVoiceText(finalRaw).catch(() => null)
          if (polished?.trim() && readInputValue() === snapshotBeforePolish) {
            updateDictatedSegment(polished)
          }
        }
      }
      if (adapter) adapter.focus()
      else input.focus()
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Не удалось распознать речь'
      showTransientError(msg.replace(/^Error invoking remote method ['"][^'"]+['"]:\s*/i, ''))
    } finally {
      finalizing = false
      syncMicState()
    }
  }

  const startRecording = async (): Promise<void> => {
    if (recording || finalizing) return
    if (!voiceApi?.transcribe) {
      showTransientError('Голосовой ввод доступен только в приложении Zipply.')
      return
    }

    const isLocal = await isLocalVoiceProvider()
    if (isLocal) {
      const { supported, models } = await getInstalledLocalModels()
      if (supported && models.length > 0 && !models.some(m => m.installed)) {
        showMissingModelBanner(`Сначала скачайте модель ${recommendedModel.label} для голосового ввода`)
        return
      }
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      showTransientError('Микрофон недоступен в этом окружении.')
      return
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true
        }
      })
      const ctx = new AudioContext()
      if (ctx.state === 'suspended') await ctx.resume()
      const source = ctx.createMediaStreamSource(stream)
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 512
      analyser.smoothingTimeConstant = 0.72
      const silentGain = ctx.createGain()
      silentGain.gain.value = 0

      if (adapter) {
        const captured = adapter.captureSelection()
        prefixSegments = captured.prefix
        suffixSegments = captured.suffix
        lastAppliedValue = readInputValue()
      } else {
        const rawVal = readInputValue()
        const target = input as unknown as { selectionStart?: number; selectionEnd?: number }
        const selStart = typeof target.selectionStart === 'number' ? target.selectionStart : rawVal.length
        const selEnd = typeof target.selectionEnd === 'number' ? target.selectionEnd : rawVal.length
        prefixText = rawVal.slice(0, selStart)
        suffixText = rawVal.slice(selEnd)
        lastAppliedValue = rawVal
      }

      recordedChunks = []
      totalRecordedSamples = 0
      lastStreamedSamples = 0
      streamInFlight = false

      let captureAttached = false
      if (typeof AudioWorkletNode === 'function' && typeof ctx.audioWorklet?.addModule === 'function') {
        try {
          const workletUrl =
            typeof window !== 'undefined' && window.location?.href
              ? new URL('./audio/wakeword-processor.js', window.location.href).href
              : './audio/wakeword-processor.js'
          await ctx.audioWorklet.addModule(workletUrl)
          const worklet = new AudioWorkletNode(ctx, 'wakeword-resampler', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            channelCount: 1,
            channelCountMode: 'explicit',
            processorOptions: {
              targetSampleRate: TARGET_SAMPLE_RATE,
              frameSize: 640 // 40 ms @ 16 kHz on audio thread
            }
          })
          worklet.port.onmessage = (event: MessageEvent) => {
            if (!recording || !(event.data instanceof Float32Array)) return
            const chunk = new Float32Array(event.data.length)
            chunk.set(event.data)
            recordedChunks.push(chunk)
            totalRecordedSamples += chunk.length
          }
          source.connect(analyser)
          analyser.connect(worklet)
          worklet.connect(silentGain)
          silentGain.connect(ctx.destination)
          activeSampleRate = TARGET_SAMPLE_RATE
          disconnectCaptureNode = () => {
            worklet.port.onmessage = null
            try {
              worklet.disconnect()
              silentGain.disconnect()
            } catch {
              /* ignore */
            }
          }
          captureAttached = true
        } catch {
          captureAttached = false
        }
      }

      if (!captureAttached) {
        const processor = ctx.createScriptProcessor(4096, 1, 1)
        processor.onaudioprocess = event => {
          if (!recording) return
          const ch = event.inputBuffer.getChannelData(0)
          recordedChunks.push(new Float32Array(ch))
          totalRecordedSamples += ch.length
        }
        source.connect(analyser)
        analyser.connect(processor)
        processor.connect(silentGain)
        silentGain.connect(ctx.destination)
        activeSampleRate = ctx.sampleRate || TARGET_SAMPLE_RATE
        disconnectCaptureNode = () => {
          processor.onaudioprocess = null
          try {
            processor.disconnect()
            silentGain.disconnect()
          } catch {
            /* ignore */
          }
        }
      }

      activeStream = stream
      activeCtx = ctx
      activeAnalyser = analyser
      recording = true
      delete micButton.dataset.error

      removeBanner()
      syncMicState()
      dune.setText(readInputValue())
      startVisualizerLoop()

      streamTimer = window.setInterval(() => {
        void runStreamPass(activeSampleRate, isLocal)
      }, STREAM_INTERVAL_MS)
    } catch (err) {
      cleanupAudio()
      const msg = err instanceof Error ? err.message : 'Нет доступа к микрофону'
      showTransientError(msg)
    }
  }

  addButton?.addEventListener('click', event => {
    if (!recording && !finalizing) return
    event.preventDefault()
    event.stopPropagation()
    if (recording) cancelRecording()
  })

  micButton.addEventListener('click', () => {
    if (recording) {
      void stopAndTranscribe()
    } else {
      void startRecording()
    }
  })

  input.addEventListener('input', () => {
    const current = readInputValue()
    if (recording && current !== lastAppliedValue) {
      lastAppliedValue = current
    }
  })

  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && recording) {
      event.preventDefault()
      event.stopPropagation()
      cancelRecording()
    }
  })

  window.addEventListener('zipply:stt-models-changed', () => {
    void checkStartupPrompt()
  })

  syncMicState()
  void checkStartupPrompt()
}
