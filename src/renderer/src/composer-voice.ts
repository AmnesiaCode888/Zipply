import type { UserMessageSegment } from '../../shared/attachments'
import { initSttOnboarding } from './voice/stt-onboarding'
import { dictationLanguage, polishEnabled, rankedModels } from './voice/dictation-options'
import { STT_MISSING_COMPONENT, STT_MISSING_MODEL, type VoiceRecognitionLanguage } from '../../shared/wakeWord'
import { createComposerDune } from './composer-dune'
import { arrayBufferToBase64, encodePcm16Wav } from './voice/wav-encoder'

const TARGET_SAMPLE_RATE = 16000
const STREAM_INTERVAL_MS = 1200
const MINI_BARS = 3

export interface ComposerVoiceAdapter {
  draftKey: () => string
  getDisplayText: () => string
  captureSelection: () => { prefix: UserMessageSegment[]; suffix: UserMessageSegment[] }
  applyDictation: (prefix: readonly UserMessageSegment[], suffix: readonly UserMessageSegment[], text: string) => void
  revision: () => number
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

export function initComposerVoice(options: ComposerVoiceOptions): () => void {
  const { field, input, micButton, adapter } = options
  const voiceApi = typeof window !== 'undefined' ? window.api?.voice : undefined
  const agentApi = typeof window !== 'undefined' ? window.api?.agent : undefined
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

  let language: VoiceRecognitionLanguage | undefined
  let recordingId = 0
  let draft = ''
  let revision = 0
  let capturedRevision = 0
  input.addEventListener('input', () => { revision++ })
  const draftRevision = (): number => adapter?.revision() ?? revision
  const unchanged = () => draft === (adapter?.draftKey() ?? '') &&
    draftRevision() === capturedRevision && readInputValue() === lastAppliedValue
  let starting = false
  const dune = createComposerDune({ field })
  const errorNotice = document.createElement('span')
  errorNotice.className = 'voice-error'
  errorNotice.setAttribute('role', 'alert')
  field.parentElement?.insertBefore(errorNotice, field.nextSibling)

  let recording = false
  let finalizing = false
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

  let errorTimer: number | undefined

  const showTransientError = (message: string): void => {
    window.clearTimeout(errorTimer)
    micButton.dataset.error = 'true'
    micButton.title = message
    errorNotice.textContent = message
    errorTimer = window.setTimeout(() => {
      delete micButton.dataset.error
      errorNotice.textContent = ''
      if (!recording && !finalizing) {
        micButton.title = 'Голосовой ввод'
      }
    }, 3500)
  }
  window.addEventListener('zipply:stt-setup-error', event => {
    showTransientError((event as CustomEvent<string>).detail)
  })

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


  // One native Chromium edit keeps Ctrl+Z and redo scoped to the dictated text.
  const replaceTranscript = (raw: string, polished: string): void => {
    let offset = prefixSegments.reduce((sum, seg) => sum + (seg.type === 'text' ? seg.text.length : 0), 0)
    for (const node of Array.from(input.childNodes)) {
      if (!(node instanceof Text)) continue
      if (offset >= node.length) {
        offset -= node.length
        continue
      }
      const start = node.data.indexOf(raw, offset)
      if (start < offset || start > offset + 1) return
      const range = document.createRange()
      range.setStart(node, start)
      range.setEnd(node, start + raw.length)
      const selection = window.getSelection()
      if (!selection) return
      selection.removeAllRanges()
      selection.addRange(range)
      document.execCommand('insertText', false, polished)
      return
    }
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
    micButton.disabled = finalizing || starting
    micButton.setAttribute('aria-pressed', String(recording))
    const active = recording || finalizing || starting
    input.inert = active
    for (const control of field.querySelectorAll<HTMLElement>('.composer-send, .composer-stop-extra, .composer-attachments, .composer-plan-chip')) {
      control.inert = active
    }
    if (micIcon) micIcon.hidden = active
    miniEq.hidden = !active

    if (addButton) {
      if (active) {
        addButton.removeAttribute('popovertarget')
        addButton.disabled = false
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
    } else if (finalizing || starting) {
      delete micButton.dataset.recording
      micButton.dataset.busy = 'true'
      micButton.setAttribute('aria-label', starting ? 'Подключаю микрофон…' : 'Распознаю речь…')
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

  const runStreamPass = async (sampleRate: number): Promise<void> => {
    if (!recording || streamInFlight || !voiceApi?.transcribe) return
    if (totalRecordedSamples - lastStreamedSamples < sampleRate * 0.45) return

    const id = recordingId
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
        language,
        preferLocal: true
      })
      if (recording && id === recordingId && unchanged() && res?.text?.trim()) {
        // Streaming text is a preview. The editor (including the selected
        // text and attachment chips) is committed exactly once on completion.
        dune.setText(res.text.trim())
      }
    } catch {
      /* ignore transient chunk errors */
    } finally {
      if (id === recordingId) streamInFlight = false
    }
  }

  const cancelRecording = (focus = true): void => {
    if (!starting && !recording && !finalizing) return
    ++recordingId
    starting = false
    finalizing = false
    recording = false
    recordedChunks = []
    totalRecordedSamples = 0
    lastStreamedSamples = 0
    cleanupAudio()
    syncMicState()
    if (focus) input.focus({ preventScroll: true })
  }

  const stopAndTranscribe = async (): Promise<void> => {
    if (!recording) return
    const id = recordingId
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
      showTransientError('Запись слишком короткая. Попробуйте ещё раз.')
      return
    }

    finalizing = true
    syncMicState()

    try {
      const merged = mergeChunks(chunks)
      const resampled = resampleTo16k(merged, sampleRate)
      const wavBuffer = encodePcm16Wav([resampled], TARGET_SAMPLE_RATE)
      const audioBase64 = arrayBufferToBase64(wavBuffer)
      const res = await voiceApi.transcribe({
        audioBase64,
        mimeType: 'audio/wav',
        language,
        preferLocal: true
      })

      const finalRaw = res?.text?.trim() || ''
      if (id !== recordingId || !unchanged()) return
      finalizing = false
      syncMicState()
      input.focus({ preventScroll: true })
      if (finalRaw) {
        updateDictatedSegment(finalRaw)
        capturedRevision = draftRevision()
        if (polishEnabled() && agentApi?.polishVoiceText && finalRaw.length <= 8000) {
          const snapshotBeforePolish = input.innerHTML
          const polished = await agentApi.polishVoiceText(finalRaw).catch(() => null)
          if (id === recordingId && polished?.trim() && polished.trim() !== finalRaw && unchanged() && polishEnabled() &&
              input.innerHTML === snapshotBeforePolish && document.activeElement === input) {
            replaceTranscript(finalRaw, polished.trim())
          }
        }
      } else showTransientError('Речь не распознана. Попробуйте ещё раз.')

    } catch (err) {
      if (id !== recordingId) return
      // Electron can wrap a Python exception with the full executable path.
      // Only display known messages, never the text returned by IPC.
      const message = err instanceof Error ? err.message : ''
      if (message.includes(STT_MISSING_MODEL)) showTransientError(STT_MISSING_MODEL)
      else if (message.includes(STT_MISSING_COMPONENT)) showTransientError(STT_MISSING_COMPONENT)
      else if (message.includes('Запись слишком короткая')) showTransientError('Запись слишком короткая. Попробуйте ещё раз.')
      else if (message.includes('Таймаут локального распознавания')) showTransientError('Распознавание заняло слишком много времени. Попробуйте ещё раз.')
      else showTransientError('Сервис недоступен. Попробуйте перезапустить голосовой ввод.')
    } finally {
      if (id === recordingId && finalizing) {
        finalizing = false
        syncMicState()
      }
    }
  }

  const startRecording = async (): Promise<void> => {
    if (starting || recording || finalizing) return
    if (!voiceApi?.transcribe) {
      showTransientError('Голосовой ввод доступен только в приложении Zipply.')
      return
    }


    errorNotice.textContent = ''
    window.clearTimeout(errorTimer)
    const id = ++recordingId
    draft = adapter?.draftKey() ?? ''
    capturedRevision = draftRevision()
    lastAppliedValue = readInputValue()
    if (adapter) {
      const captured = adapter.captureSelection()
      prefixSegments = captured.prefix
      suffixSegments = captured.suffix
    } else {
      const target = input as unknown as { selectionStart?: number; selectionEnd?: number }
      const start = target.selectionStart ?? lastAppliedValue.length
      prefixText = lastAppliedValue.slice(0, start)
      suffixText = lastAppliedValue.slice(target.selectionEnd ?? start)
    }
    const current = (): boolean => id === recordingId && unchanged()
    const lang = dictationLanguage()
    language = lang === 'auto' ? undefined : lang
    starting = true
    syncMicState()
    try {
      if (voiceApi.listSttModels) {
        const models = await voiceApi.listSttModels().catch(() => null)
        if (!current()) return
        if (!Array.isArray(models)) {
          showTransientError('Не удалось проверить модели распознавания речи. Попробуйте ещё раз.')
          return
        }
        const compatible = rankedModels(models, lang)
        if (!compatible.some(model => model.installed)) {
          if (compatible.some(model => model.downloading)) {
            showTransientError('Модель распознавания речи скачивается. Дождитесь окончания загрузки.')
          } else if (voiceApi.downloadSttModel && models.length) {
            initSttOnboarding(models)
          } else {
            showTransientError(STT_MISSING_MODEL)
          }
          return
        }
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        showTransientError('Микрофон недоступен в этом окружении.')
        return
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true
        }
      })
      if (!current()) {
        for (const track of stream.getTracks()) track.stop()
        return
      }
      activeStream = stream
      const ctx = activeCtx = new AudioContext()
      if (ctx.state === 'suspended') await ctx.resume()
      if (!current()) return
      const source = ctx.createMediaStreamSource(stream)
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 512
      analyser.smoothingTimeConstant = 0.72
      const silentGain = ctx.createGain()
      silentGain.gain.value = 0


      recordedChunks = []
      totalRecordedSamples = 0
      lastStreamedSamples = 0
      streamInFlight = false

      let captureAttached = false
      if (typeof AudioWorkletNode === 'function' && typeof ctx.audioWorklet?.addModule === 'function') {
        try {
          const workletUrl =
            typeof window !== 'undefined' && window.location?.href
              ? new URL('./audio/dictation-processor.js', window.location.href).href
              : './audio/dictation-processor.js'
          await ctx.audioWorklet.addModule(workletUrl)
          if (!current()) return
          const worklet = new AudioWorkletNode(ctx, 'dictation-resampler', {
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
            if (!recording || id !== recordingId || !(event.data instanceof Float32Array)) return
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

      if (!current()) return
      if (!captureAttached) {
        const processor = ctx.createScriptProcessor(4096, 1, 1)
        processor.onaudioprocess = event => {
          if (!recording || id !== recordingId) return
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

      starting = false
      activeAnalyser = analyser
      recording = true
      delete micButton.dataset.error

      syncMicState()
      micButton.focus({ preventScroll: true })
      dune.setText('')
      startVisualizerLoop()

      streamTimer = window.setInterval(() => {
        void runStreamPass(activeSampleRate)
      }, STREAM_INTERVAL_MS)
    } catch (err) {
      if (id !== recordingId) return
      const denied = err instanceof Error && (err.name === 'NotAllowedError' || err.name === 'SecurityError')
      showTransientError(denied ? 'Доступ к микрофону запрещён. Проверьте системные настройки.'
        : 'Не удалось включить микрофон. Проверьте подключение и доступ к нему.')
    } finally {
      if (starting && id === recordingId) cancelRecording(false)
    }
  }

  addButton?.addEventListener('click', event => {
    if (!starting && !recording && !finalizing) return
    event.preventDefault()
    event.stopPropagation()
    cancelRecording()
  })

  micButton.addEventListener('click', () => {
    if (recording) {
      void stopAndTranscribe()
    } else {
      void startRecording()
    }
  })


  window.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
    if (!recording && !starting && !finalizing) return
    if (document.querySelector(':popover-open, dialog[open], .zipply-context-menu')) return
    event.preventDefault()
    event.stopPropagation()
    cancelRecording()
  })

  syncMicState()
  return () => {
    cancelRecording(false)
    errorNotice.textContent = ''
    window.clearTimeout(errorTimer)
    delete micButton.dataset.error
    // An optional polish pass can still be in flight after visible recording ends.
    ++recordingId
  }
}
