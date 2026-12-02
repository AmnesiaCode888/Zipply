const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file, mocks = {}) {
  const out = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const m = new Module(path.resolve(file), module)
  m.filename = path.resolve(file)
  m.paths = module.paths

  const origRequire = m.require.bind(m)
  m.require = (id) => (Object.prototype.hasOwnProperty.call(mocks, id) ? mocks[id] : origRequire(id))

  m._compile(out.outputFiles[0].text, m.filename)
  return m.exports
}

test('WakeWordEngine chunks arbitrary audio, honors 16-frame receptive energy window, and enforces 1.5s cooldown', async () => {
  const { WakeWordEngine, WAKE_WORD_CHUNK_SAMPLES, WAKE_WORD_RECEPTIVE_FRAMES } = load(
    'src/renderer/src/voice/wakeword-engine.ts'
  )

  assert.equal(WAKE_WORD_RECEPTIVE_FRAMES, 16)
  const seenFrames = []
  // 0: quiet/low, 1-2: two transient spikes (must NOT trigger with patience=3), 3: low,
  // 4-6: 3 sustained loud hits (peak 0.89 triggers),
  // 7-9: 3 sustained hits within cooldown (suppressed),
  // 10-12: 3 sustained hits after cooldown (triggers!)
  // 13..(13+15): 16 zero frames to clear receptive energy window,
  // final 3: high scores on dead silence RMS=0 (blocked by minRms!)
  const scores = [
    0.1,
    0.9, 0.9, 0.2,
    0.78, 0.89, 0.81,
    0.85, 0.9, 0.88,
    0.92, 0.95, 0.84,
    ...Array(WAKE_WORD_RECEPTIVE_FRAMES).fill(0.1),
    0.95, 0.95, 0.95
  ]
  let scoreIdx = 0
  let clock = 10_000

  const runner = {
    ready: false,
    async init() {
      this.ready = true
    },
    async processFrame(frame) {
      seenFrames.push(frame.length)
      const val = scores[scoreIdx] ?? 0
      scoreIdx++
      return val
    },
    reset() {},
    dispose() {}
  }

  const events = []
  const engine = new WakeWordEngine({
    runner,
    threshold: 0.75,
    cooldownMs: 1500,
    minConsecutiveHits: 3,
    minRms: 0.003,
    now: () => clock,
    onDetected: (ev) => events.push(ev)
  })

  // 500 + 780 = 1280 (frame 0, score 0.10 -> below threshold)
  await engine.pushAudio(new Float32Array(500).fill(0.1))
  assert.equal(seenFrames.length, 0)
  await engine.pushAudio(new Float32Array(780).fill(0.2))
  assert.deepEqual(seenFrames, [WAKE_WORD_CHUNK_SAMPLES])
  assert.equal(events.length, 0)

  // Two transient high-score frames followed by drop -> must NOT fire (prevents random noise clicks)
  for (let i = 0; i < 3; i++) {
    await engine.pushAudio(new Float32Array(1280).fill(0.15))
  }
  assert.equal(events.length, 0)

  // Three consecutive high-score frames with active RMS -> fires cleanly with streak peak 0.89
  for (let i = 0; i < 3; i++) {
    await engine.pushAudio(new Float32Array(1280).fill(0.2))
  }
  assert.equal(events.length, 1)
  assert.equal(events[0].phrase, 'Zipply')
  assert.ok(Math.abs(events[0].score - 0.89) < 1e-6)
  assert.equal(events[0].timestamp, 10_000)

  // +1499ms -> three high frames suppressed by 1500ms cooldown
  clock = 11_499
  for (let i = 0; i < 3; i++) {
    await engine.pushAudio(new Float32Array(1280).fill(0.2))
  }
  assert.equal(events.length, 1)

  // +1500ms -> delayed post-word peak on trailing silence still fires if speech was within 16-frame window,
  // so verify dead silence after draining all 16 receptive frames does NOT fire even with high scores.
  clock = 11_500
  for (let i = 0; i < 3; i++) {
    await engine.pushAudio(new Float32Array(1280).fill(0.2))
  }
  assert.equal(events.length, 2)
  assert.ok(Math.abs(events[1].score - 0.95) < 1e-6)

  // Drain entire 16-frame receptive energy window + 3 high-score dead-silence frames -> must NOT fire
  clock = 20_000
  for (let i = 0; i < WAKE_WORD_RECEPTIVE_FRAMES + 3; i++) {
    await engine.pushAudio(new Float32Array(1280))
  }
  assert.equal(events.length, 2)
})

test('WakeWordIpcHandler validates mainFrame origin and payload before emitting', async () => {
  const listeners = new Map()
  const handlers = new Map()
  const electronMock = {
    ipcMain: {
      on(channel, fn) {
        listeners.set(channel, fn)
      },
      handle(channel, fn) {
        handlers.set(channel, fn)
      }
    }
  }

  let transcriptionOptions
  const fakeSpeech = {
    async warmup() {
      return { ready: true, installed: true }
    },
    async transcribeWav(buf, _prompt, options) {
      transcriptionOptions = options
      return { text: `len:${buf.length}`, model: 'whisper-1', protocol: 'transcriptions' }
    }
  }
  const fakeLocalStt = {
    listModels() {
      return [{ id: 'faster-whisper-large-v3-turbo', installed: true }]
    }
  }

  const { WakeWordIpcHandler } = load('src/main/ipc/WakeWordIpcHandler.ts', {
    electron: electronMock
  })
  const { WAKE_WORD_CHANNEL, VOICE_TRANSCRIBE_CHANNEL, VOICE_STT_MODELS_CHANNEL, VOICE_WARMUP_CHANNEL } = load(
    'src/shared/wakeWord.ts'
  )

  const detected = []
  const handler = new WakeWordIpcHandler(fakeSpeech, fakeLocalStt)
  handler.register((payload) => detected.push(payload))

  const listener = listeners.get(WAKE_WORD_CHANNEL)
  assert.equal(typeof listener, 'function')

  const mainFrame = { id: 1 }
  const subFrame = { id: 2 }

  // Rejected: subframe sender
  listener({ senderFrame: subFrame, sender: { mainFrame } }, {
    phrase: 'Zipply',
    score: 0.9,
    threshold: 0.55,
    timestamp: 100
  })
  assert.equal(detected.length, 0)

  // Rejected: malformed payload
  listener({ senderFrame: mainFrame, sender: { mainFrame } }, {
    phrase: '',
    score: Number.NaN,
    threshold: 0.55,
    timestamp: 100
  })
  assert.equal(detected.length, 0)

  // Accepted: valid mainFrame + valid payload
  const valid = { phrase: 'Zipply', score: 0.88, threshold: 0.55, timestamp: 12345 }
  listener({ senderFrame: mainFrame, sender: { mainFrame } }, valid)
  assert.deepEqual(detected, [valid])
  assert.deepEqual(handler.getLastDetection(), valid)

  const transcribeHandler = handlers.get(VOICE_TRANSCRIBE_CHANNEL)
  assert.equal(typeof transcribeHandler, 'function')
  await assert.rejects(
    () => transcribeHandler({ senderFrame: subFrame, sender: { mainFrame } }, { mimeType: 'audio/wav', audioBase64: 'AAAA' }),
    /Недопустимый источник/
  )
  const wavRes = await transcribeHandler(
    { senderFrame: mainFrame, sender: { mainFrame } },
    { mimeType: 'audio/wav', audioBase64: Buffer.from('RIFFtest').toString('base64'), preferLocal: true, language: 'ru' }
  )
  assert.equal(wavRes.text, 'len:8')
  assert.equal(wavRes.model, 'whisper-1')
  assert.deepEqual(transcriptionOptions, { preferLocal: true, language: 'ru' })
  await assert.rejects(() => transcribeHandler(
    { senderFrame: mainFrame, sender: { mainFrame } },
    { mimeType: 'audio/wav', audioBase64: 'AAAA', language: 'invalid' }
  ), /Некорректные аудиоданные/)

  const modelsHandler = handlers.get(VOICE_STT_MODELS_CHANNEL)
  const warmupHandler = handlers.get(VOICE_WARMUP_CHANNEL)
  assert.equal(typeof modelsHandler, 'function')
  assert.equal(typeof warmupHandler, 'function')
  assert.deepEqual(modelsHandler({ senderFrame: mainFrame, sender: { mainFrame } }), [
    { id: 'faster-whisper-large-v3-turbo', installed: true }
  ])
  assert.deepEqual(await warmupHandler({ senderFrame: mainFrame, sender: { mainFrame } }), {
    ready: true,
    installed: true
  })
})

test('encodePcm16Wav creates valid 16kHz mono PCM16 WAV header and clamped samples', () => {
  const { encodePcm16Wav } = load('src/renderer/src/voice/wav-encoder.ts')
  const wav = encodePcm16Wav([new Float32Array([0, 1, -1, 2, -2])], 16000)
  const view = new DataView(wav)

  assert.equal(wav.byteLength, 44 + 10)
  assert.equal(String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3)), 'RIFF')
  assert.equal(String.fromCharCode(view.getUint8(8), view.getUint8(9), view.getUint8(10), view.getUint8(11)), 'WAVE')
  assert.equal(view.getUint32(24, true), 16000)
  assert.equal(view.getInt16(44, true), 0)
  assert.equal(view.getInt16(46, true), 32767)
  assert.equal(view.getInt16(48, true), -32768)
  assert.equal(view.getInt16(50, true), 32767)
  assert.equal(view.getInt16(52, true), -32768)
})

test('SpeechQueryRecorder captures VAD utterance after wake word and supports PTT capture', () => {
  const { SpeechQueryRecorder } = load('src/renderer/src/voice/speech-query-recorder.ts')
  const captured = []
  const cancelled = []
  let startedCount = 0

  const recorder = new SpeechQueryRecorder({
    maxWaitFrames: 5,
    silenceStopFrames: 3,
    minSpeechFrames: 2,
    onSpeechStart: () => { startedCount++ },
    onQueryReady: (q) => captured.push(q),
    onQueryCancelled: (r) => cancelled.push(r)
  })

  const quiet = new Float32Array(1280).fill(0.001)
  const loud = new Float32Array(1280).fill(0.2)

  // Warm noise floor in idle, start wake capture, speak for 3 frames, then 3 frames silence -> emits VAD WAV
  recorder.pushFrame(quiet)
  recorder.startWakeWordCapture()
  assert.equal(recorder.mode, 'waiting_speech')
  recorder.pushFrame(quiet)
  recorder.pushFrame(loud)
  assert.equal(recorder.mode, 'speaking')
  assert.equal(startedCount, 1)
  recorder.pushFrame(loud)
  recorder.pushFrame(loud)
  recorder.pushFrame(quiet)
  recorder.pushFrame(quiet)
  assert.equal(captured.length, 0)
  recorder.pushFrame(quiet)
  assert.equal(captured.length, 1)
  assert.equal(captured[0].mode, 'vad')
  assert.ok(captured[0].durationMs >= 240)
  assert.equal(recorder.mode, 'idle')

  // Timeout when user says nothing after wake word
  recorder.startWakeWordCapture()
  for (let i = 0; i < 5; i++) recorder.pushFrame(quiet)
  assert.deepEqual(cancelled, ['timeout'])
  assert.equal(recorder.mode, 'idle')

  // PTT hold & release
  recorder.startPttCapture()
  recorder.pushFrame(loud)
  recorder.pushFrame(loud)
  recorder.stopPttCapture()
  assert.equal(captured.length, 2)
  assert.equal(captured[1].mode, 'ptt')

  // Cached silence before pressing PTT must not count as a recorded request.
  for (let i = 0; i < 10; i++) recorder.pushFrame(quiet)
  recorder.startPttCapture()
  recorder.stopPttCapture()
  assert.equal(captured.length, 2)
  assert.equal(cancelled.at(-1), 'too_short')
})

test('wake capture retains the audio preceding delayed detection', () => {
  const { SpeechQueryRecorder } = load('src/renderer/src/voice/speech-query-recorder.ts')
  const captured = []
  const recorder = new SpeechQueryRecorder({ silenceStopFrames: 3, minSpeechFrames: 1, onQueryReady: q => captured.push(q) })
  for (let i = 0; i < 20; i++) recorder.pushFrame(new Float32Array(1280).fill(i === 2 ? 0.2 : 0.001), 0)
  recorder.startWakeWordCapture()
  recorder.pushFrame(new Float32Array(1280).fill(0.1), 0.9)
  for (let i = 0; i < 3; i++) recorder.pushFrame(new Float32Array(1280), 0)
  assert.equal(captured.length, 1)
  const wav = Buffer.from(captured[0].wavBase64, 'base64')
  const markerOffset = 44 + (3200 + 2 * 1280) * 2
  assert.ok(wav.readInt16LE(markerOffset) > 6000)
})

test('quiet short commands remain recordable when neural VAD is unavailable', () => {
  const { SpeechQueryRecorder } = load('src/renderer/src/voice/speech-query-recorder.ts')
  const captured = []
  const recorder = new SpeechQueryRecorder({ silenceStopFrames: 3, onQueryReady: q => captured.push(q) })
  const silence = new Float32Array(1280).fill(0.0002)
  const wakeWord = new Float32Array(1280).fill(0.08)
  const quietSpeech = new Float32Array(1280).fill(0.006)
  for (let i = 0; i < 10; i++) recorder.pushFrame(silence)
  for (let i = 0; i < 8; i++) recorder.pushFrame(wakeWord)
  recorder.startWakeWordCapture()
  recorder.pushFrame(quietSpeech)
  recorder.pushFrame(quietSpeech)
  for (let i = 0; i < 3; i++) recorder.pushFrame(silence)
  assert.equal(captured.length, 1)
  assert.equal(captured[0].mode, 'vad')
})

test('quiet input hint requires sustained speech and clears after stronger speech', () => {
  const { InputQualityMonitor } = load('src/renderer/src/voice/input-quality.ts')
  const monitor = new InputQualityMonitor()
  for (let i = 0; i < 20; i++) assert.equal(monitor.push(0.001, false), false)
  for (let i = 0; i < 3; i++) assert.equal(monitor.push(0.005, true), false)
  assert.equal(monitor.push(0.005, true), true)
  assert.equal(monitor.push(0.02, true), true)
  assert.equal(monitor.push(0.02, true), true)
  assert.equal(monitor.push(0.02, true), false)
  monitor.reset()
  assert.equal(monitor.push(0.001, false), false)
})

test('assistant playback and echo tail never reach wake detection, and manual capture can resume', async () => {
  const { createVoiceAudioWakeWord } = load('src/renderer/src/voice/voice-audio-wakeword.ts')
  const previousWindow = global.window
  const previousWorklet = global.AudioWorkletNode
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(global, 'navigator')
  const worklets = []
  const transcripts = []
  const requests = []
  const quality = []
  let now = 10000
  let inferenceCount = 0
  let echoWarnings = 0
  class MockNode { connect() {} disconnect() {} }
  global.AudioWorkletNode = class extends MockNode {
    constructor() { super(); this.port = {}; worklets.push(this) }
  }
  const track = { stop() {}, getSettings: () => ({ echoCancellation: false }) }
  Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: {
    async getUserMedia() { return { getTracks: () => [track], getAudioTracks: () => [track] } }
  } } })
  global.window = {
    AudioContext: class {
      constructor() { this.audioWorklet = { addModule: async () => {} } }
      createMediaStreamSource() { return new MockNode() }
      createGain() { return Object.assign(new MockNode(), { gain: {} }) }
      async close() {}
    },
    api: { voice: { transcribe: async request => {
      requests.push(request)
      return { text: 'что такое Зипли', model: 'test', protocol: 'transcriptions' }
    } } }
  }
  const runner = { ready: true, async init() {}, async processFrame() { inferenceCount++; return 0.99 }, reset() {}, dispose() {} }
  const adapter = createVoiceAudioWakeWord({ runner, now: () => now,
    onEchoCancellationUnavailable: () => echoWarnings++,
    onInputQualityChange: value => quality.push(value),
    onTranscript: value => transcripts.push(value.text)
  })
  const flush = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)) }
  const feed = (level, count) => { for (let i = 0; i < count; i++) worklets[0].port.onmessage({ data: new Float32Array(1280).fill(level) }) }
  try {
    adapter.start()
    await flush()
    assert.equal(echoWarnings, 1)
    feed(0.1, 3) // queued just before playback; these frames must become stale
    adapter.setAssistantSpeaking(true)
    feed(0.1, 15)
    await flush()
    assert.equal(inferenceCount, 0)
    assert.deepEqual(transcripts, [])
    adapter.setAssistantSpeaking(false)
    now += 649
    feed(0.1, 5)
    await flush()
    assert.equal(inferenceCount, 0)
    // A deliberate push-to-talk press may be used immediately, even during the tail.
    adapter.setInputMode('ptt')
    adapter.setPttPressed(true)
    feed(0.005, 5)
    await flush()
    assert.deepEqual(quality, [true])
    adapter.setPttPressed(false)
    await flush()
    assert.deepEqual(transcripts, ['что такое Зипли'])
    assert.deepEqual(quality, [true, false])
    const wav = Buffer.from(requests[0].audioBase64, 'base64')
    assert.ok(wav.readInt16LE(44 + 3200 * 2) < 1000, 'playback audio is not retained in the pre-buffer')
    adapter.setInputMode('vad')
    now += 1000
    feed(0.1, 1)
    await flush()
    assert.ok(inferenceCount > 0)
  } finally {
    adapter.dispose()
    global.window = previousWindow
    global.AudioWorkletNode = previousWorklet
    if (navigatorDescriptor) Object.defineProperty(global, 'navigator', navigatorDescriptor)
    else delete global.navigator
  }
})

test('isolated noise during a pause cannot keep a voice recording open', () => {
  const { SpeechQueryRecorder } = load('src/renderer/src/voice/speech-query-recorder.ts')
  const captured = []
  const recorder = new SpeechQueryRecorder({ silenceStopFrames: 14, minSpeechFrames: 3, onQueryReady: q => captured.push(q) })
  const voice = new Float32Array(1280).fill(0.1)
  const quiet = new Float32Array(1280).fill(0.001)
  recorder.startWakeWordCapture()
  for (let i = 0; i < 5; i++) recorder.pushFrame(voice, 0.9)
  for (let i = 0; i < 4; i++) recorder.pushFrame(quiet, 0.05)
  for (let i = 0; i < 5; i++) {
    recorder.pushFrame(voice, 0.5)
    recorder.pushFrame(quiet, 0.05)
  }
  assert.equal(captured.length, 1)
  assert.equal(recorder.mode, 'idle')
})

test('sustained speech after a pause continues the same recording', () => {
  const { SpeechQueryRecorder } = load('src/renderer/src/voice/speech-query-recorder.ts')
  const captured = []
  const recorder = new SpeechQueryRecorder({ silenceStopFrames: 14, minSpeechFrames: 3, onQueryReady: q => captured.push(q) })
  const voice = new Float32Array(1280).fill(0.1)
  const quiet = new Float32Array(1280).fill(0.001)
  recorder.startWakeWordCapture()
  for (let i = 0; i < 5; i++) recorder.pushFrame(voice, 0.9)
  for (let i = 0; i < 10; i++) recorder.pushFrame(quiet, 0.05)
  for (let i = 0; i < 5; i++) recorder.pushFrame(voice, 0.9)
  assert.equal(captured.length, 0)
  assert.equal(recorder.mode, 'speaking')
  for (let i = 0; i < 14; i++) recorder.pushFrame(quiet, 0.05)
  assert.equal(captured.length, 1)
})

test('resumed speech at the timeout boundary is retained', () => {
  const { SpeechQueryRecorder } = load('src/renderer/src/voice/speech-query-recorder.ts')
  const captured = []
  const recorder = new SpeechQueryRecorder({ silenceStopFrames: 14, minSpeechFrames: 3, onQueryReady: q => captured.push(q) })
  const voice = new Float32Array(1280).fill(0.1)
  const quiet = new Float32Array(1280).fill(0.001)
  recorder.startWakeWordCapture()
  for (let i = 0; i < 5; i++) recorder.pushFrame(voice, 0.9)
  for (let i = 0; i < 13; i++) recorder.pushFrame(quiet, 0.05)
  recorder.pushFrame(voice, 0.9)
  recorder.pushFrame(voice, 0.9)
  assert.equal(captured.length, 0)
  assert.equal(recorder.mode, 'speaking')
  for (let i = 0; i < 14; i++) recorder.pushFrame(quiet, 0.05)
  assert.equal(captured.length, 1)
})

test('a late pause prediction cannot end resumed speech', async () => {
  const { SpeechQueryRecorder } = load('src/renderer/src/voice/speech-query-recorder.ts')
  let resolveProbe
  const captured = []
  const recorder = new SpeechQueryRecorder({
    onPauseProbe: () => new Promise(resolve => { resolveProbe = resolve }),
    onQueryReady: q => captured.push(q)
  })
  const voice = new Float32Array(1280).fill(0.1)
  const quiet = new Float32Array(1280).fill(0.001)
  recorder.startWakeWordCapture()
  for (let i = 0; i < 5; i++) recorder.pushFrame(voice, 0.9)
  for (let i = 0; i < 4; i++) recorder.pushFrame(quiet, 0.05)
  recorder.pushFrame(voice, 0.9)
  resolveProbe(0.9)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(captured.length, 0)
  assert.equal(recorder.mode, 'speaking')
})

test('fast wake command uses configured STT and keeps pre-detection audio', async () => {
  const { createVoiceAudioWakeWord } = load('src/renderer/src/voice/voice-audio-wakeword.ts')
  const previousWindow = global.window
  const previousWorklet = global.AudioWorkletNode
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(global, 'navigator')
  const tracks = []
  const worklets = []
  const requests = []
  const transcripts = []
  const statuses = []
  let resolveTranscription
  let constraints
  let audioTrack
  class MockNode { connect() {} disconnect() {} }
  global.AudioWorkletNode = class extends MockNode {
    constructor() { super(); this.port = {}; worklets.push(this) }
  }
  Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: {
    async getUserMedia(value) {
      constraints = value
      audioTrack = { onended: null, stop() { tracks.push('stopped') } }
      return { getTracks: () => [audioTrack], getAudioTracks: () => [audioTrack] }
    }
  } } })
  global.window = {
    AudioContext: class {
      constructor() { this.audioWorklet = { addModule: async () => {} } }
      createMediaStreamSource() { return new MockNode() }
      createGain() { return Object.assign(new MockNode(), { gain: {} }) }
      async close() {}
    },
    api: { voice: {
      transcribe: async request => {
        requests.push(request)
        return new Promise(resolve => { resolveTranscription = resolve })
      }
    } }
  }
  let frames = 0
  const runner = { ready: true, async init() {}, async processFrame() { const n = ++frames; return n === 19 || n === 20 ? 0.99 : 0 }, reset() {}, dispose() {} }
  const { getDefaultVoiceWakePreferences } = load('src/renderer/src/voice/wakeword-preferences.ts')
  const adapter = createVoiceAudioWakeWord({
    runner,
    followUpWindowMs: 0,
    preferences: { ...getDefaultVoiceWakePreferences(), language: 'ru' },
    onTranscript: result => transcripts.push(result.text),
    onStatusChange: status => statuses.push(status)
  })
  try {
    adapter.start()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(constraints.audio.echoCancellation, true)
    assert.equal(constraints.audio.noiseSuppression, false)
    assert.equal(constraints.audio.autoGainControl, false)
    for (let i = 0; i < 20; i++) {
      worklets[0].port.onmessage({ data: new Float32Array(1280).fill(i >= 17 ? 0.1 : 0) })
    }
    for (let i = 0; i < 14; i++) {
      worklets[0].port.onmessage({ data: new Float32Array(1280) })
    }
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
    assert.equal(requests.length, 1)
    assert.equal(statuses.at(-1), 'transcribing')
    // A slow STT must not lose the request when the normal wake wait would expire.
    for (let i = 0; i < 70; i++) worklets[0].port.onmessage({ data: new Float32Array(1280) })
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(transcripts, [])
    assert.equal(statuses.at(-1), 'transcribing')
    resolveTranscription({ text: 'Зипли, открой настройки', model: 'test', protocol: 'transcriptions' })
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
    assert.equal(requests[0].preferLocal, undefined)
    assert.equal(requests[0].language, 'ru')
    const wav = Buffer.from(requests[0].audioBase64, 'base64')
    assert.ok(wav.readInt16LE(44 + (3200 + 17 * 1280) * 2) > 3000)
    assert.deepEqual(transcripts, ['открой настройки'])
    assert.equal(statuses.at(-1), 'listening')
    // Neither ordinary follow-up speech nor loud background during a turn starts a request.
    adapter.beginFollowUp()
    for (let i = 0; i < 12; i++) worklets[0].port.onmessage({ data: new Float32Array(1280).fill(0.1) })
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
    assert.equal(requests.length, 1)
    assert.equal(statuses.at(-1), 'listening')
    adapter.setAssistantBusy(true)
    for (let i = 0; i < 12; i++) worklets[0].port.onmessage({ data: new Float32Array(1280).fill(0.1) })
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
    assert.equal(requests.length, 1)
    assert.equal(statuses.at(-1), 'listening')
    audioTrack.onended()
    assert.equal(statuses.at(-1), 'error')
  } finally {
    adapter.dispose()
    global.window = previousWindow
    global.AudioWorkletNode = previousWorklet
    if (navigatorDescriptor) Object.defineProperty(global, 'navigator', navigatorDescriptor)
    else delete global.navigator
  }
  assert.deepEqual(tracks, ['stopped'])
})

test('wake capture strips only an actual leading invocation, keeping Zipply inside the request', async () => {
  const { createVoiceAudioWakeWord } = load('src/renderer/src/voice/voice-audio-wakeword.ts')
  const previousWindow = global.window
  const previousWorklet = global.AudioWorkletNode
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(global, 'navigator')
  let worklet
  let transcript = ''
  const output = []
  class MockNode { connect() {} disconnect() {} }
  global.AudioWorkletNode = class extends MockNode {
    constructor() { super(); this.port = {}; worklet = this }
  }
  const track = { stop() {} }
  Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: {
    async getUserMedia() { return { getTracks: () => [track], getAudioTracks: () => [track] } }
  } } })
  global.window = {
    AudioContext: class {
      constructor() { this.audioWorklet = { addModule: async () => {} } }
      createMediaStreamSource() { return new MockNode() }
      createGain() { return Object.assign(new MockNode(), { gain: {} }) }
      async close() {}
    },
    api: { voice: { transcribe: async () => ({ text: transcript, model: 'test', protocol: 'transcriptions' }) } }
  }
  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)) }
  try {
    for (const [incoming, expected] of [
      ['Зипли, что такое Зипли?', 'что такое Зипли'],
      ['Что такое Зипли?', 'Что такое Зипли?']
    ]) {
      transcript = incoming
      let frame = 0
      const runner = { ready: true, async init() {}, async processFrame() { const n = ++frame; return n === 19 || n === 20 ? 0.99 : 0 }, reset() {}, dispose() {} }
      const adapter = createVoiceAudioWakeWord({ runner, onTranscript: result => output.push(result.text) })
      adapter.start()
      await flush()
      for (let i = 0; i < 20; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(i >= 17 ? 0.1 : 0) })
      for (let i = 0; i < 5; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.1) })
      for (let i = 0; i < 14; i++) worklet.port.onmessage({ data: new Float32Array(1280) })
      await flush()
      assert.equal(output.at(-1), expected)
      adapter.dispose()
    }
  } finally {
    global.window = previousWindow
    global.AudioWorkletNode = previousWorklet
    if (navigatorDescriptor) Object.defineProperty(global, 'navigator', navigatorDescriptor)
    else delete global.navigator
  }
})

test('SpeechRecognitionService routes OpenRouter Grok STT, Whisper multipart, and Gemini input_audio', async () => {
  const { SpeechRecognitionService, detectSpeechRecognitionProtocol } = load(
    'src/main/services/SpeechRecognitionService.ts'
  )

  assert.equal(detectSpeechRecognitionProtocol('x-ai/grok-stt-2.0', 'openrouter', 'https://openrouter.ai/api/v1'), 'openrouter_transcriptions')
  assert.equal(detectSpeechRecognitionProtocol('whisper-1', 'custom', 'https://api.openai.com/v1'), 'transcriptions')
  assert.equal(detectSpeechRecognitionProtocol('openai/gpt-4o-mini-transcribe', 'custom', 'https://api.openai.com/v1'), 'transcriptions')
  assert.equal(detectSpeechRecognitionProtocol('google/gemini-2.5-flash', 'openrouter', 'https://openrouter.ai/api/v1'), 'chat_input_audio')

  const calls = []
  let activeRouter = 'openrouter'
  let activeUrl = 'https://openrouter.ai/api/v1'
  let activeModel = 'x-ai/grok-stt-2.0'
  const service = new SpeechRecognitionService(() => ({
    router: activeRouter,
    baseUrl: activeUrl,
    apiKey: 'test-key',
    voiceModel: activeModel,
    requestTransport: async (url, init) => {
      calls.push({ url, isForm: init.body instanceof FormData, form: init.body instanceof FormData ? init.body : null, body: typeof init.body === 'string' ? JSON.parse(init.body) : null })
      if (url.endsWith('/audio/transcriptions')) {
        return Response.json({ text: 'привет мир' })
      }
      return Response.json({ choices: [{ message: { content: 'открой настройки проекта' } }] })
    }
  }))

  const fakeWav = Buffer.concat([Buffer.alloc(44), Buffer.from([1, 2, 3, 4])])

  const grokRes = await service.transcribeWav(fakeWav, 'Zipply, Зипли.', { language: 'ru' })
  assert.equal(grokRes.protocol, 'openrouter_transcriptions')
  assert.equal(grokRes.text, 'привет мир')
  assert.equal(calls[0].url, 'https://openrouter.ai/api/v1/audio/transcriptions')
  assert.equal(calls[0].isForm, false)
  assert.equal(calls[0].body.model, 'x-ai/grok-stt-2.0')
  assert.equal(calls[0].body.input_audio.format, 'wav')
  assert.equal(calls[0].body.prompt, 'Zipply, Зипли.')
  assert.deepEqual(calls[0].body.keyterms, ['Zipply', 'Зипли'])
  assert.equal(calls[0].body.language, 'ru')

  activeModel = 'google/gemini-2.5-flash'
  const chatRes = await service.transcribeWav(fakeWav, 'Zipply, Зипли.', { language: 'en' })
  assert.equal(chatRes.protocol, 'chat_input_audio')
  assert.equal(chatRes.text, 'открой настройки проекта')
  assert.equal(calls[1].url, 'https://openrouter.ai/api/v1/chat/completions')
  assert.equal(calls[1].body.model, 'google/gemini-2.5-flash')
  assert.equal(calls[1].body.messages[1].content[1].type, 'input_audio')
  assert.match(calls[1].body.messages[1].content[0].text, /Zipply, Зипли/)
  assert.match(calls[1].body.messages[1].content[0].text, /English/)
  assert.equal(calls[1].body.messages[1].content[1].input_audio.format, 'wav')

  activeRouter = 'custom'
  activeUrl = 'https://api.openai.com/v1'
  activeModel = 'whisper-1'
  const whisperRes = await service.transcribeWav(fakeWav, undefined, { language: 'ru' })
  assert.equal(whisperRes.protocol, 'transcriptions')
  assert.equal(whisperRes.text, 'привет мир')
  assert.equal(calls[2].url, 'https://api.openai.com/v1/audio/transcriptions')
  assert.equal(calls[2].isForm, true)
  assert.equal(calls[2].form.get('language'), 'ru')

  // preferLocal routes to installed local STT even when router voiceProvider is active
  const localCalls = []
  const hybridService = new SpeechRecognitionService(
    () => ({
      router: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'test-key',
      voiceProvider: 'router',
      voiceModel: 'google/gemini-2.5-flash'
    }),
    {
      isModelInstalled: () => false,
      listModels: () => [{ id: 'gigaam-v3', installed: true }],
      transcribeWav: async (_buf, model, _prompt, language) => {
        localCalls.push([model, language])
        return { text: 'джарвис открой настройки', model, protocol: 'local_whisper' }
      }
    }
  )
  const localRes = await hybridService.transcribeWav(fakeWav, 'Джарвис', { preferLocal: true, language: 'ru' })
  assert.deepEqual(localCalls, [['gigaam-v3', 'ru']])
  assert.equal(localRes.protocol, 'local_whisper')
})

test('SpeechQueryRecorder supports Silero vadProb + Smart Turn pause probing and local Whisper routing', async () => {
  const { SpeechQueryRecorder } = load('src/renderer/src/voice/speech-query-recorder.ts')
  const { resolveLocalWhisperModelId } = load('src/main/services/LocalSttService.ts')
  const { isStopCommandText, unwrapIpcErrorMessage } = load('src/renderer/src/voice/voice-audio-wakeword.ts')

  assert.equal(resolveLocalWhisperModelId('x-ai/grok-stt-2.0'), 'deepdml/faster-whisper-large-v3-turbo-ct2')
  assert.equal(resolveLocalWhisperModelId('faster-whisper-small'), 'Systran/faster-whisper-small')
  assert.equal(isStopCommandText('Стоп!'), true)
  assert.equal(isStopCommandText('открой настройки'), false)
  assert.equal(
    unwrapIpcErrorMessage("Error invoking remote method 'voice:transcribe': Error: Ошибка распознавания (402): balance empty"),
    'Ошибка распознавания (402): balance empty'
  )

  const ready = []
  let probeReturn = 0.95
  const rec = new SpeechQueryRecorder({
    silenceStopFrames: 10,
    smartProbeAfterSilenceFrames: 2,
    smartTurnThreshold: 0.55,
    minSpeechFrames: 2,
    onPauseProbe: async () => probeReturn,
    onQueryReady: (q) => ready.push(q)
  })

  const frame = new Float32Array(1280).fill(0.05)
  rec.startWakeWordCapture()
  // High RMS noise with vadProb=0.05 must NOT open speaking mode when neural VAD is active
  rec.pushFrame(frame, 0.05)
  assert.equal(rec.mode, 'waiting_speech')

  // Active speech (vadProb >= 0.45) + 2 frames silence triggers Smart Turn -> finishes early
  rec.pushFrame(frame, 0.9)
  rec.pushFrame(frame, 0.9)
  rec.pushFrame(frame, 0.1)
  rec.pushFrame(frame, 0.1)
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(ready.length, 1)
  assert.equal(ready[0].mode, 'vad')
})

test('LocalSttService.listModels and isModelInstalled detect Whisper HF cache and ONNX ASR folders', () => {
  const fs = require('node:fs')
  const os = require('node:os')
  const { LocalSttService, resolveLocalWhisperModelId } = load('src/main/services/LocalSttService.ts')

  assert.equal(resolveLocalWhisperModelId('gigaam-v3'), 'gigaam-v3-e2e-rnnt')
  assert.equal(resolveLocalWhisperModelId('gigaam-v4'), 'gigaam-v4-e2e-rnnt')
  assert.equal(resolveLocalWhisperModelId('istupakov/gigaam-v4-onnx'), 'gigaam-v4-e2e-rnnt')
  assert.equal(resolveLocalWhisperModelId('parakeet-v3'), 'nemo-parakeet-tdt-0.6b-v3')

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zipply-stt-test-'))
  try {
    const modelsDir = path.join(tmpDir, 'models')
    const snapshotDir = path.join(modelsDir, 'models--deepdml--faster-whisper-large-v3-turbo-ct2', 'snapshots', 'rev1')
    fs.mkdirSync(snapshotDir, { recursive: true })
    fs.writeFileSync(path.join(snapshotDir, 'model.bin'), Buffer.alloc(1024))

    const gigaDir = path.join(modelsDir, 'gigaam-v3-e2e-rnnt')
    fs.mkdirSync(gigaDir, { recursive: true })
    fs.writeFileSync(path.join(gigaDir, 'config.json'), '{}')
    fs.writeFileSync(path.join(gigaDir, 'v3_e2e_rnnt_encoder.int8.onnx'), Buffer.alloc(64))
    fs.writeFileSync(path.join(gigaDir, 'v3_e2e_rnnt_decoder.int8.onnx'), Buffer.alloc(32))
    fs.writeFileSync(path.join(gigaDir, 'v3_e2e_rnnt_joint.int8.onnx'), Buffer.alloc(32))
    fs.writeFileSync(path.join(gigaDir, 'v3_e2e_rnnt_vocab.txt'), '<unk> 0\n')

    const gigaV4Dir = path.join(modelsDir, 'gigaam-v4-e2e-rnnt')
    fs.mkdirSync(gigaV4Dir, { recursive: true })
    fs.writeFileSync(path.join(gigaV4Dir, 'config.json'), '{}')
    fs.writeFileSync(path.join(gigaV4Dir, 'v4_rnnt_encoder.int8.onnx'), Buffer.alloc(64))

    const svc = new LocalSttService({ userDataDir: tmpDir, modelsDir })
    assert.equal(svc.isModelInstalled('faster-whisper-large-v3-turbo'), true)
    assert.equal(svc.isModelInstalled('gigaam-v3'), true)
    assert.equal(svc.isModelInstalled('gigaam-v4'), false)
    fs.writeFileSync(path.join(gigaV4Dir, 'v4_rnnt_e2e_decoder.int8.onnx'), Buffer.alloc(32))
    fs.writeFileSync(path.join(gigaV4Dir, 'v4_rnnt_e2e_joint.int8.onnx'), Buffer.alloc(32))
    fs.writeFileSync(path.join(gigaV4Dir, 'v4_rnnt_e2e_vocab.txt'), '<unk> 0\n')
    assert.equal(svc.isModelInstalled('gigaam-v4'), true)
    assert.equal(svc.isModelInstalled('parakeet-v3'), false)
    assert.equal(svc.isModelInstalled('faster-whisper-small'), false)

    const list = svc.listModels()
    assert.ok(list.length >= 7)
    const giga = list.find((m) => m.id === 'gigaam-v3')
    const gigaV4 = list.find((m) => m.id === 'gigaam-v4')
    const turbo = list.find((m) => m.id === 'faster-whisper-large-v3-turbo')
    const parakeet = list.find((m) => m.id === 'parakeet-v3')
    assert.equal(giga?.installed, true)
    assert.equal(gigaV4?.installed, true)
    assert.equal(turbo?.installed, true)
    assert.equal(parakeet?.installed, false)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('wakeword-preferences matches custom wake words, Russian Zipply variants, noise filter, and dictionary prompts', () => {
  const {
    matchWakePhrase,
    isLikelySttNoise,
    buildDictionaryPrompt,
    getSensitivityParams,
    getDefaultVoiceWakePreferences,
    getCustomWakeWords
  } = load('src/renderer/src/voice/wakeword-preferences.ts')

  // Phonetic RU/GigaAM variants ("Привет, Zipply", "Зепли", "Земли", "Теплый", "Zeppli ...")
  const res1 = matchWakePhrase('Эй, зипли, открой настройки проекта!', ['Zipply', 'Зипли'])
  assert.equal(res1.matched, true)
  assert.equal(res1.commandText, 'открой настройки проекта')

  const resGigaGreet = matchWakePhrase('Привет, Зепли!', ['Zipply', 'Зипли'])
  assert.equal(resGigaGreet.matched, true)
  assert.equal(resGigaGreet.commandText, '')

  const resGigaShortHomophone = matchWakePhrase('Привет, Земли.', ['Zipply', 'Зипли'])
  assert.equal(resGigaShortHomophone.matched, false)
  assert.equal(matchWakePhrase('Тёплый чай', ['Zipply', 'Зипли']).matched, false)
  assert.equal(
    matchWakePhrase('Зипли, открой C:\\Users\\Ivan и README.md', ['Zipply', 'Зипли']).commandText,
    'открой C:\\Users\\Ivan и README.md'
  )

  // Unrelated long sentence containing homophone must NOT false-trigger
  const resLongHomophone = matchWakePhrase('на земле сегодня хорошая погода и тепло', ['Zipply', 'Зипли'])
  assert.equal(resLongHomophone.matched, false)

  // Custom wake word match ("Джарвис") + command extraction
  const res2 = matchWakePhrase('Джарвис скажи статус тестов', ['Zipply', 'Джарвис'])
  assert.equal(res2.matched, true)
  assert.equal(res2.matchedWord, 'Джарвис')
  assert.equal(res2.commandText, 'скажи статус тестов')

  // Random unrelated speech must NOT trigger activation
  const res3 = matchWakePhrase('привет как дела сегодня на улице тепло', ['Zipply', 'Зипли', 'Джарвис'])
  assert.equal(res3.matched, false)

  // Silence, punctuation, and Whisper hallucinations are rejected, but valid short phrases are retained.
  assert.equal(isLikelySttNoise('...'), true)
  assert.equal(isLikelySttNoise('Продолжение следует.'), true)
  assert.equal(isLikelySttNoise('Thank you for watching.'), true)
  assert.equal(isLikelySttNoise('You'), true)
  assert.equal(isLikelySttNoise('Субтитры делал DimaTorzok'), true)
  assert.equal(isLikelySttNoise('♪'), true)
  assert.equal(isLikelySttNoise('the the the'), true)
  assert.equal(isLikelySttNoise('thank you.'), false)
  assert.equal(isLikelySttNoise('пока'), false)
  assert.equal(isLikelySttNoise('спасибо'), false)
  assert.equal(isLikelySttNoise('bye'), false)
  assert.equal(isLikelySttNoise('привет'), false)
  assert.equal(isLikelySttNoise('я'), false)
  assert.equal(isLikelySttNoise('открой файл'), false)
  assert.equal(matchWakePhrase('Что такое Зипли?', ['Zipply', 'Зипли'], { leadingOnly: true }).matched, false)
  assert.equal(matchWakePhrase('Эй, Зипли, что такое Зипли?', ['Zipply', 'Зипли'], { leadingOnly: true }).commandText, 'что такое Зипли')

  // Strict preset requires higher VAD/RMS/threshold than balanced
  const strict = getSensitivityParams('strict')
  const balanced = getSensitivityParams('balanced')
  assert.ok(strict.threshold > balanced.threshold)
  assert.ok(strict.minVadProb > balanced.minVadProb)
  assert.ok(balanced.threshold >= 0.70)
  assert.equal(balanced.instantScoreThreshold, Infinity)
  assert.equal(balanced.minActiveSpeechFrames, 2)
  assert.deepEqual(getCustomWakeWords(['Zipply', 'Зипли']), [])
  assert.deepEqual(getCustomWakeWords(['zipply', 'ЗИПЛИ', 'Джарвис']), ['Джарвис'])

  // Continuous long sentence (> 6 words) with chained leading fillers must match & keep full query
  const resLongContinuous = matchWakePhrase(
    'Ну привет, Зипли, подскажи мне пожалуйста какая завтра будет погода в Москве!',
    ['Zipply', 'Зипли']
  )
  assert.equal(resLongContinuous.matched, true)
  assert.equal(resLongContinuous.commandText, 'подскажи мне пожалуйста какая завтра будет погода в Москве')

  // Bilingual custom wake word transliteration ("Jarvis" <-> "Джарвис") + trailing command
  const resTranslitRu = matchWakePhrase('Слушай, Джарвис расскажи подробно про квантовые компьютеры сегодня', ['Zipply', 'Jarvis'])
  assert.equal(resTranslitRu.matched, true)
  assert.equal(resTranslitRu.matchedWord, 'Jarvis')
  assert.equal(resTranslitRu.commandText, 'расскажи подробно про квантовые компьютеры сегодня')

  const resTranslitEn = matchWakePhrase('Hey jarvis open project folder', ['Джарвис'])
  assert.equal(resTranslitEn.matched, true)
  assert.equal(resTranslitEn.matchedWord, 'Джарвис')
  assert.equal(resTranslitEn.commandText, 'open project folder')

  // Short trailing wake word keeps the preceding command
  const resTrailingWake = matchWakePhrase('Открой браузер, Зипли!', ['Zipply', 'Зипли'])
  assert.equal(resTrailingWake.matched, true)
  assert.equal(resTrailingWake.commandText, 'Открой браузер')

  const prefs = { ...getDefaultVoiceWakePreferences(), dictionaryWords: ['TypeScript', 'Electron'] }
  assert.equal(buildDictionaryPrompt(prefs), 'Zipply, Зипли, TypeScript, Electron.')
  assert.equal(buildDictionaryPrompt({ ...prefs, wakeWords: ['Jarvis'], dictionaryWords: [] }), 'Zipply, Зипли, Jarvis.')
})

test('language preference defaults to auto and survives saved settings', () => {
  const { getDefaultVoiceWakePreferences, loadVoiceWakePreferences, saveVoiceWakePreferences } = load('src/renderer/src/voice/wakeword-preferences.ts')
  const previous = global.localStorage
  const values = new Map()
  global.localStorage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) }
  try {
    assert.equal(loadVoiceWakePreferences().language, 'auto')
    saveVoiceWakePreferences({ ...getDefaultVoiceWakePreferences(), language: 'ru' })
    assert.equal(loadVoiceWakePreferences().language, 'ru')
    values.set('zipply.voice.preferences.v1', '{"language":"xx"}')
    assert.equal(loadVoiceWakePreferences().language, 'auto')
  } finally { global.localStorage = previous }
})

test('WakeWordEngine triggers instantaneously on single high-confidence speech burst when instantScoreThreshold is set', async () => {
  const { WakeWordEngine } = load('src/renderer/src/voice/wakeword-engine.ts')
  let idx = 0
  const scores = [0.2, 0.2, 0.89, 0.1]
  const events = []
  const engine = new WakeWordEngine({
    runner: {
      ready: true,
      async init() {},
      async processFrame() {
        return scores[idx++] ?? 0
      },
      reset() {},
      dispose() {}
    },
    threshold: 0.56,
    instantScoreThreshold: 0.84,
    minConsecutiveHits: 2,
    onDetected: (ev) => events.push(ev)
  })
  const speech = new Float32Array(1280).fill(0.15)
  await engine.pushAudio(speech, 0.9)
  await engine.pushAudio(speech, 0.9)
  assert.equal(events.length, 0)
  // Frame 3 hits single spike 0.89 (>= instantScoreThreshold 0.84) with active speech VAD 0.9 -> instant fire!
  await engine.pushAudio(speech, 0.9)
  assert.equal(events.length, 1)
  assert.ok(Math.abs(events[0].score - 0.89) < 1e-6)
})

test('default wake tuning rejects isolated score spikes but accepts sustained detection', async () => {
  const { WakeWordEngine } = load('src/renderer/src/voice/wakeword-engine.ts')
  const { getSensitivityParams } = load('src/renderer/src/voice/wakeword-preferences.ts')
  const events = []
  const scores = [0, 0.99, 0.1, 0.99, 0.99]
  const runner = { ready: true, async init() {}, async processFrame() { return scores.shift() ?? 0 }, reset() {}, dispose() {} }
  const engine = new WakeWordEngine({ runner, ...getSensitivityParams('balanced'), onDetected: event => events.push(event) })
  const speech = new Float32Array(1280).fill(0.1)
  for (let i = 0; i < 4; i++) await engine.pushAudio(speech, 0.9)
  assert.equal(events.length, 0)
  await engine.pushAudio(speech, 0.9)
  assert.equal(events.length, 1)
})

test('wake-word score can peak just after speech ends without accepting silence alone', async () => {
  const { WakeWordEngine } = load('src/renderer/src/voice/wakeword-engine.ts')
  const events = []
  let score = 0
  const engine = new WakeWordEngine({
    runner: { ready: true, async init() {}, async processFrame() { return score }, reset() {}, dispose() {} },
    instantScoreThreshold: 0.8,
    minActiveSpeechFrames: 1,
    onDetected: event => events.push(event)
  })
  score = 0.9
  await engine.pushAudio(new Float32Array(1280), 0)
  assert.equal(events.length, 0)
  score = 0
  await engine.pushAudio(new Float32Array(1280).fill(0.02), 0.8)
  score = 0.9
  await engine.pushAudio(new Float32Array(1280), 0)
  assert.equal(events.length, 1)
})

test('SpeechQueryRecorder.startFollowUpCapture preserves full onset pre-buffer and pads WAV silence', () => {
  const { SpeechQueryRecorder } = load('src/renderer/src/voice/speech-query-recorder.ts')
  const captured = []
  const rec = new SpeechQueryRecorder({
    preBufferFrames: 6,
    silenceStopFrames: 2,
    minSpeechFrames: 2,
    onQueryReady: (q) => captured.push(q)
  })

  // Feed 5 onset frames while idle (e.g. "открой") before followUp triggers
  const markerFrame = new Float32Array(1280).fill(0.25)
  rec.pushFrame(markerFrame, 0.7)
  rec.pushFrame(new Float32Array(1280).fill(0.2), 0.8)
  rec.pushFrame(new Float32Array(1280).fill(0.2), 0.8)
  rec.startFollowUpCapture(2)
  assert.equal(rec.mode, 'speaking')
  rec.pushFrame(new Float32Array(1280).fill(0.001), 0.05)
  rec.pushFrame(new Float32Array(1280).fill(0.001), 0.05)
  assert.equal(captured.length, 1)

  const wavBuf = Buffer.from(captured[0].wavBase64, 'base64')
  const pcmSamples = (wavBuf.byteLength - 44) / 2
  // 5 frames (6400 samples) + 200 ms head pad (3200) + 160 ms tail pad (2560) = 12160 samples
  assert.equal(pcmSamples, 5 * 1280 + 3200 + 2560)
  // Verify first sample after 200 ms head pad (offset 44 + 3200*2) preserves onset markerFrame (> 0)
  assert.ok(wavBuf.readInt16LE(44 + 3200 * 2) > 5000)
})

test('SpeechQueryRecorder.adoptContinuousSpeech stitches passive speech history and continues until endpoint', () => {
  const { SpeechQueryRecorder } = load('src/renderer/src/voice/speech-query-recorder.ts')
  const captured = []
  let startedCount = 0
  const rec = new SpeechQueryRecorder({
    silenceStopFrames: 3,
    minSpeechFrames: 2,
    onSpeechStart: () => { startedCount++ },
    onQueryReady: (q) => captured.push(q)
  })

  const earlyFrame = new Float32Array(1280).fill(0.3)
  const midFrame = new Float32Array(1280).fill(0.2)
  const quiet = new Float32Array(1280).fill(0.001)

  rec.adoptContinuousSpeech([earlyFrame, midFrame, midFrame], 3, 0)
  assert.equal(rec.mode, 'speaking')
  assert.equal(startedCount, 1)

  // Continue speaking after handoff, then stop with silence
  rec.pushFrame(midFrame, 0.9)
  rec.pushFrame(quiet, 0.05)
  rec.pushFrame(quiet, 0.05)
  assert.equal(captured.length, 0)
  rec.pushFrame(quiet, 0.05)
  assert.equal(captured.length, 1)
  assert.equal(rec.mode, 'idle')

  const wavBuf = Buffer.from(captured[0].wavBase64, 'base64')
  const pcmSamples = (wavBuf.byteLength - 44) / 2
  // 3 adopted frames + 1 live speech frame + 3 silence frames = 7 frames + 3200 head + 2560 tail
  assert.equal(pcmSamples, 7 * 1280 + 3200 + 2560)
  assert.ok(wavBuf.readInt16LE(44 + 3200 * 2) > 8000)

  // finishNow finalizes active speaking capture immediately without waiting full silence
  rec.adoptContinuousSpeech([earlyFrame, midFrame], 2, 0)
  assert.equal(rec.finishNow(), true)
  assert.equal(captured.length, 2)
  assert.equal(rec.mode, 'idle')

  // cancelSilently resets without emitting onQueryCancelled
  let cancelFired = false
  const silentRec = new SpeechQueryRecorder({ onQueryCancelled: () => { cancelFired = true } })
  silentRec.startWakeWordCapture()
  silentRec.cancelSilently()
  assert.equal(silentRec.mode, 'idle')
  assert.equal(cancelFired, false)
})

test('applyDictionaryCorrections repairs Zipply phonetic slips and custom dictionary terms without touching normal words', () => {
  const { applyDictionaryCorrections } = load('src/renderer/src/voice/dictionary-corrector.ts')
  const prefs = {
    wakeWords: ['Zipply', 'Зипли'],
    dictionaryWords: ['TypeScript', 'Electron', 'GigaAM']
  }

  assert.equal(applyDictionaryCorrections('Что такое зип ли?', prefs), 'Что такое Зипли?')
  assert.equal(applyDictionaryCorrections('расскажи про зиплик и тайпскрипт', prefs), 'расскажи про Зипли и TypeScript')
  assert.equal(applyDictionaryCorrections('открой электрон конфиг', prefs), 'открой Electron конфиг')
  assert.equal(applyDictionaryCorrections('Zibli check Electron', prefs), 'Zipply check Electron')
  // Common Russian words must never be corrupted
  assert.equal(applyDictionaryCorrections('на земле сегодня тепло', prefs), 'на земле сегодня тепло')
  assert.equal(applyDictionaryCorrections('сиплый голос и тёплый чай', prefs), 'сиплый голос и тёплый чай')
})

test('wake transcription applies dictionary corrections after stripping leading wake word', async () => {
  const { createVoiceAudioWakeWord } = load('src/renderer/src/voice/voice-audio-wakeword.ts')
  const { getDefaultVoiceWakePreferences } = load('src/renderer/src/voice/wakeword-preferences.ts')
  const previousWindow = global.window
  const previousWorklet = global.AudioWorkletNode
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(global, 'navigator')
  let worklet
  const output = []
  class MockNode { connect() {} disconnect() {} }
  global.AudioWorkletNode = class extends MockNode {
    constructor() { super(); this.port = {}; worklet = this }
  }
  const track = { stop() {} }
  Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: {
    async getUserMedia() { return { getTracks: () => [track], getAudioTracks: () => [track] } }
  } } })
  global.window = {
    AudioContext: class {
      constructor() { this.audioWorklet = { addModule: async () => {} } }
      createMediaStreamSource() { return new MockNode() }
      createGain() { return Object.assign(new MockNode(), { gain: {} }) }
      async close() {}
    },
    api: { voice: { transcribe: async () => ({ text: 'Зипли, проверь зиплик и тайпскрипт', model: 'gigaam-v4', protocol: 'local_whisper' }) } }
  }
  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)) }
  let frame = 0
  const runner = { ready: true, async init() {}, async processFrame() { const n = ++frame; return n === 19 || n === 20 ? 0.99 : 0 }, reset() {}, dispose() {} }
  const adapter = createVoiceAudioWakeWord({
    runner,
    preferences: { ...getDefaultVoiceWakePreferences(), dictionaryWords: ['TypeScript'] },
    onTranscript: result => output.push(result.text)
  })
  try {
    adapter.start()
    await flush()
    for (let i = 0; i < 20; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(i >= 17 ? 0.1 : 0) })
    for (let i = 0; i < 5; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.1) })
    for (let i = 0; i < 14; i++) worklet.port.onmessage({ data: new Float32Array(1280) })
    await flush()
    assert.equal(output.at(-1), 'проверь Зипли и TypeScript')
  } finally {
    adapter.dispose()
    global.window = previousWindow
    global.AudioWorkletNode = previousWorklet
    if (navigatorDescriptor) Object.defineProperty(global, 'navigator', navigatorDescriptor)
    else delete global.navigator
  }
})

test('WakeWordEngine emits onBorderline for sustained mid-confidence speech without firing primary onDetected', async () => {
  const { WakeWordEngine } = load('src/renderer/src/voice/wakeword-engine.ts')
  const detected = []
  const borderline = []
  let idx = 0
  const scores = [0.60, 0.1, 0.52, 0.58]
  const engine = new WakeWordEngine({
    runner: {
      ready: true,
      async init() {},
      async processFrame() { return scores[idx++] ?? 0 },
      reset() {},
      dispose() {}
    },
    threshold: 0.72,
    borderlineThreshold: 0.45,
    minConsecutiveHits: 2,
    onDetected: (ev) => detected.push(ev),
    onBorderline: (ev) => borderline.push(ev)
  })

  // Silence with elevated score must NOT trigger borderline
  await engine.pushAudio(new Float32Array(1280), 0.05)
  // Speech onset + two speech frames in [0.45, 0.72) trigger borderline once
  const speech = new Float32Array(1280).fill(0.08)
  await engine.pushAudio(speech, 0.85)
  await engine.pushAudio(speech, 0.85)
  await engine.pushAudio(speech, 0.85)

  assert.equal(detected.length, 0)
  assert.equal(borderline.length, 1)
  assert.ok(Math.abs(borderline[0].score - 0.58) < 1e-6)
})

test('borderline wake detection confirms via local STT and rejects unrelated speech', async () => {
  const { createVoiceAudioWakeWord } = load('src/renderer/src/voice/voice-audio-wakeword.ts')
  const previousWindow = global.window
  const previousWorklet = global.AudioWorkletNode
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(global, 'navigator')
  let worklet
  let sttText = 'привет как дела'
  const wakes = []
  const transcripts = []
  const sttCalls = []
  class MockNode { connect() {} disconnect() {} }
  global.AudioWorkletNode = class extends MockNode {
    constructor() { super(); this.port = {}; worklet = this }
  }
  const track = { stop() {} }
  Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: {
    async getUserMedia() { return { getTracks: () => [track], getAudioTracks: () => [track] } }
  } } })
  global.window = {
    AudioContext: class {
      constructor() { this.audioWorklet = { addModule: async () => {} } }
      createMediaStreamSource() { return new MockNode() }
      createGain() { return Object.assign(new MockNode(), { gain: {} }) }
      async close() {}
    },
    api: {
      voice: {
        listSttModels: async () => [{ id: 'gigaam-v4', installed: true }],
        transcribe: async (req) => {
          sttCalls.push(req)
          return { text: sttText, model: 'gigaam-v4', protocol: 'local_whisper' }
        }
      }
    }
  }
  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)) }
  let clock = 10_000
  let frame = 0
  // Frames 4-5 hit borderline 0.55, frames 10-11 hit borderline 0.58
  const runner = {
    ready: true,
    async init() {},
    async processFrame() {
      const n = ++frame
      if (n === 4 || n === 5) return 0.55
      if (n === 10 || n === 11) return 0.58
      return 0.1
    },
    reset() {},
    dispose() {}
  }
  const adapter = createVoiceAudioWakeWord({
    runner,
    now: () => clock,
    onWakeWord: (ev) => wakes.push(ev),
    onTranscript: (res) => transcripts.push(res.text)
  })
  try {
    adapter.start()
    await flush()
    for (let i = 0; i < 5; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.1) })
    worklet.port.onmessage({ data: new Float32Array(1280) })
    await flush()
    assert.equal(sttCalls.length, 1)
    assert.equal(sttCalls[0].preferLocal, true)
    assert.equal(wakes.length, 0)
    assert.equal(transcripts.length, 0)

    clock += 2000
    sttText = 'Зипли, открой терминал'
    for (let i = 0; i < 5; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.1) })
    worklet.port.onmessage({ data: new Float32Array(1280) })
    await flush()
    assert.equal(wakes.length, 1)
    assert.deepEqual(transcripts, ['открой терминал'])
  } finally {
    adapter.dispose()
    global.window = previousWindow
    global.AudioWorkletNode = previousWorklet
    if (navigatorDescriptor) Object.defineProperty(global, 'navigator', navigatorDescriptor)
    else delete global.navigator
  }
})

test('voice-audio-wakeword emits partial transcript previews during long speech and commits only on final STT', async () => {
  const { createVoiceAudioWakeWord } = load('src/renderer/src/voice/voice-audio-wakeword.ts')
  const partials = []
  const finals = []
  let transcribeCall = 0
  const previousWindow = global.window
  const previousWorklet = global.AudioWorkletNode
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(global, 'navigator')
  let worklet
  class MockNode { connect() {} disconnect() {} }
  global.AudioWorkletNode = class extends MockNode {
    constructor() { super(); this.port = {}; worklet = this }
  }
  const track = { stop() {} }
  Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: {
    async getUserMedia() { return { getTracks: () => [track], getAudioTracks: () => [track] } }
  } } })
  global.window = {
    AudioContext: class {
      constructor() { this.audioWorklet = { addModule: async () => {} } }
      createMediaStreamSource() { return new MockNode() }
      createGain() { return Object.assign(new MockNode(), { gain: {} }) }
      async close() {}
    },
    api: {
      voice: {
        listSttModels: async () => [{ id: 'gigaam-v4', installed: true }],
        transcribe: async () => {
          transcribeCall++
          return {
            text: transcribeCall === 1 ? 'Зипли, открой' : 'Зипли, открой настройки проекта',
            model: 'gigaam-v4',
            protocol: 'local_whisper'
          }
        }
      }
    }
  }
  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)) }
  let frame = 0
  const runner = { ready: true, async init() {}, async processFrame() { const n = ++frame; return n === 3 || n === 4 ? 0.99 : 0 }, reset() {}, dispose() {} }
  const adapter = createVoiceAudioWakeWord({
    runner,
    onPartialTranscript: (text) => partials.push(text),
    onTranscript: (res) => finals.push(res.text)
  })
  try {
    adapter.start()
    await flush()
    for (let i = 0; i < 4; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.1) })
    await flush()
    for (let i = 0; i < 20; i++) {
      worklet.port.onmessage({ data: new Float32Array(1280).fill(0.1) })
      await flush()
    }
    for (let i = 0; i < 14; i++) worklet.port.onmessage({ data: new Float32Array(1280) })
    await flush()
    assert.deepEqual(partials, ['открой'])
    assert.deepEqual(finals, ['открой настройки проекта'])
  } finally {
    adapter.dispose()
    global.window = previousWindow
    global.AudioWorkletNode = previousWorklet
    if (navigatorDescriptor) Object.defineProperty(global, 'navigator', navigatorDescriptor)
    else delete global.navigator
  }
})

test('WakeWordEngine.reset preserves live runner buffer unless resetRunnerStream is requested', async () => {
  const { WakeWordEngine } = load('src/renderer/src/voice/wakeword-engine.ts')
  let runnerResets = 0
  let scoreIdx = 0
  const detected = []
  const scores = [0.85, 0.2, 0.85, 0.85]
  const runner = {
    ready: true,
    async init() {},
    async processFrame() { return scores[scoreIdx++] ?? 0 },
    reset() { runnerResets++ },
    dispose() {}
  }
  const engine = new WakeWordEngine({
    runner,
    threshold: 0.72,
    minConsecutiveHits: 2,
    onDetected: (ev) => detected.push(ev)
  })
  const speech = new Float32Array(1280).fill(0.1)
  await engine.pushAudio(speech, 0.9)
  // Soft reset clears partial streak without wiping runner's rolling audio context
  engine.reset()
  assert.equal(runnerResets, 0)
  await engine.pushAudio(speech, 0.9)
  assert.equal(detected.length, 0) // streak was cleared, so single 0.85 does not trigger
  await engine.pushAudio(speech, 0.9)
  await engine.pushAudio(speech, 0.9)
  assert.equal(detected.length, 1)

  // Explicit stream boundary reset forwards to runner.reset()
  engine.reset(false, true)
  assert.equal(runnerResets, 1)
})

test('voice-audio-wakeword keeps continuous runner buffer across queries and runs passive ONNX STT assist for Zipply', async () => {
  const { createVoiceAudioWakeWord } = load('src/renderer/src/voice/voice-audio-wakeword.ts')
  const { getDefaultVoiceWakePreferences } = load('src/renderer/src/voice/wakeword-preferences.ts')
  const previousWindow = global.window
  const previousWorklet = global.AudioWorkletNode
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(global, 'navigator')
  let worklet
  class MockNode { connect() {} disconnect() {} }
  global.AudioWorkletNode = class extends MockNode {
    constructor() { super(); this.port = {}; worklet = this }
  }
  const track = { stop() {} }
  Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: {
    async getUserMedia() { return { getTracks: () => [track], getAudioTracks: () => [track] } }
  } } })

  let runnerResets = 0
  let sttCalls = 0
  let installedModels = [{ id: 'faster-whisper-large-v3-turbo', engine: 'faster-whisper', installed: true }]
  const wakes = []
  const transcripts = []
  global.window = {
    AudioContext: class {
      constructor() { this.audioWorklet = { addModule: async () => {} } }
      createMediaStreamSource() { return new MockNode() }
      createGain() { return Object.assign(new MockNode(), { gain: {} }) }
      async close() {}
    },
    api: {
      voice: {
        listSttModels: async () => installedModels,
        transcribe: async () => {
          sttCalls++
          return { text: 'Зипли, открой настройки', model: 'gigaam-v4', protocol: 'local_whisper' }
        }
      }
    }
  }
  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)) }
  const runner = {
    ready: true,
    async init() {},
    async processFrame() { return 0 },
    reset() { runnerResets++ },
    dispose() {}
  }
  const adapter = createVoiceAudioWakeWord({
    runner,
    enablePassiveSttProbe: true,
    preferences: { ...getDefaultVoiceWakePreferences(), wakeWords: ['Zipply', 'Зипли'], customWordsAssist: true },
    onWakeWord: (ev) => wakes.push(ev),
    onTranscript: (res) => transcripts.push(res.text)
  })
  try {
    adapter.start()
    await flush()
    assert.equal(runnerResets, 0)

    // With only heavy faster-whisper and built-in Zipply, passive probe stays idle on normal speech
    for (let i = 0; i < 6; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.1) })
    for (let i = 0; i < 4; i++) worklet.port.onmessage({ data: new Float32Array(1280) })
    await flush()
    assert.equal(sttCalls, 0)

    // Switch to fast local ONNX-ASR (GigaAM v4): passive check covers 'Zipply'/'Зипли' even when ONNX runner scores 0
    installedModels = [{ id: 'gigaam-v4', engine: 'onnx-asr', installed: true }]
    adapter.setPreferences({ ...getDefaultVoiceWakePreferences(), wakeWords: ['Zipply', 'Зипли'], customWordsAssist: true })
    for (let i = 0; i < 6; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.1) })
    for (let i = 0; i < 4; i++) worklet.port.onmessage({ data: new Float32Array(1280) })
    await flush()
    assert.equal(sttCalls, 1)
    assert.equal(wakes.length, 1)
    assert.deepEqual(transcripts, ['открой настройки'])
    // Mid-stream wake match does not wipe runner's continuous audio buffer
    assert.equal(runnerResets, 0)

    // TTS echo boundary resets runner stream cleanly
    adapter.setAssistantSpeaking(true)
    assert.equal(runnerResets, 1)
  } finally {
    adapter.dispose()
    global.window = previousWindow
    global.AudioWorkletNode = previousWorklet
    if (navigatorDescriptor) Object.defineProperty(global, 'navigator', navigatorDescriptor)
    else delete global.navigator
  }
})

test('computeCalibrationProfile calibrates threshold, RMS floor, quality, persists profile, and rejects dangerous aliases', () => {
  const {
    computeCalibrationProfile,
    loadVoiceCalibrationProfile,
    saveVoiceCalibrationProfile,
    clearVoiceCalibrationProfile
  } = load('src/renderer/src/voice/personal-wake-calibrator.ts')
  const profile = computeCalibrationProfile([
    { peakScore: 0.56, hitsAboveBorderline: 2, speechRms: 0.016, noiseRms: 0.001, transcript: 'Зипли' },
    { peakScore: 0.60, hitsAboveBorderline: 2, speechRms: 0.020, noiseRms: 0.0012, transcript: 'зипи' },
    { peakScore: 0.58, hitsAboveBorderline: 2, speechRms: 0.018, noiseRms: 0.001, transcript: 'земли' }
  ])

  assert.equal(profile.takesCount, 3)
  assert.ok(Math.abs(profile.avgPeakScore - 0.58) < 1e-4)
  assert.ok(profile.calibratedThreshold >= 0.48 && profile.calibratedThreshold <= 0.62)
  assert.ok(profile.calibratedBorderline < profile.calibratedThreshold)
  assert.ok(profile.calibratedMinRms >= 0.0012 && profile.calibratedMinRms <= 0.005)
  assert.equal(profile.learnedAliases.includes('земли'), false)
  assert.equal(profile.learnedAliases.includes('зипи'), true)
  assert.equal(profile.quality, 'moderate')

  const previous = global.localStorage
  const storeMap = new Map()
  global.localStorage = {
    getItem: (k) => storeMap.get(k) ?? null,
    setItem: (k, v) => storeMap.set(k, v),
    removeItem: (k) => storeMap.delete(k)
  }
  try {
    assert.equal(loadVoiceCalibrationProfile(), null)
    saveVoiceCalibrationProfile(profile)
    const loaded = loadVoiceCalibrationProfile()
    assert.ok(loaded)
    assert.equal(loaded.calibratedThreshold, profile.calibratedThreshold)
    assert.deepEqual(loaded.learnedAliases, ['зипи'])
    clearVoiceCalibrationProfile()
    assert.equal(loadVoiceCalibrationProfile(), null)
  } finally {
    global.localStorage = previous
  }

  const strong = computeCalibrationProfile([
    { peakScore: 0.96, hitsAboveBorderline: 4, speechRms: 0.05, noiseRms: 0.001, transcript: 'Zipply' },
    { peakScore: 0.94, hitsAboveBorderline: 4, speechRms: 0.04, noiseRms: 0.001, transcript: 'Зипли' },
    { peakScore: 0.95, hitsAboveBorderline: 4, speechRms: 0.045, noiseRms: 0.001, transcript: 'Зипли' }
  ])
  assert.equal(strong.quality, 'strong')
  assert.equal(strong.calibratedThreshold, 0.68)
})

test('createVoiceAudioWakeWord lowers effective wake threshold safely when personal calibration profile is active', async () => {
  const { createVoiceAudioWakeWord } = load('src/renderer/src/voice/voice-audio-wakeword.ts')
  const { computeCalibrationProfile } = load('src/renderer/src/voice/personal-wake-calibrator.ts')
  const previousWindow = global.window
  const previousWorklet = global.AudioWorkletNode
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(global, 'navigator')
  let worklet
  class MockNode { connect() {} disconnect() {} }
  global.AudioWorkletNode = class extends MockNode {
    constructor() { super(); this.port = {}; worklet = this }
  }
  const track = { stop() {} }
  Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: {
    async getUserMedia() { return { getTracks: () => [track], getAudioTracks: () => [track] } }
  } } })
  global.window = {
    AudioContext: class {
      constructor() { this.audioWorklet = { addModule: async () => {} } }
      createMediaStreamSource() { return new MockNode() }
      createGain() { return Object.assign(new MockNode(), { gain: {} }) }
      async close() {}
    },
    api: { voice: {} }
  }
  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)) }
  const wakes = []
  let frame = 0
  // Scores 0.56 on two consecutive frames: misses default balanced 0.72, but hits personal calibrated 0.50
  const runner = {
    ready: true,
    async init() {},
    async processFrame() {
      const n = ++frame
      return (n === 3 || n === 4 || n === 9 || n === 10) ? 0.56 : 0.1
    },
    reset() {},
    dispose() {}
  }
  const adapter = createVoiceAudioWakeWord({
    runner,
    onWakeWord: (ev) => wakes.push(ev)
  })
  try {
    adapter.start()
    await flush()
    for (let i = 0; i < 6; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.05) })
    await flush()
    assert.equal(wakes.length, 0)

    const profile = computeCalibrationProfile([
      { peakScore: 0.57, hitsAboveBorderline: 2, speechRms: 0.04, noiseRms: 0.001 },
      { peakScore: 0.58, hitsAboveBorderline: 2, speechRms: 0.04, noiseRms: 0.001 },
      { peakScore: 0.59, hitsAboveBorderline: 2, speechRms: 0.04, noiseRms: 0.001 }
    ])
    adapter.setCalibrationProfile?.(profile)
    for (let i = 0; i < 6; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.05) })
    await flush()
    assert.equal(wakes.length, 1)
  } finally {
    adapter.dispose()
    global.window = previousWindow
    global.AudioWorkletNode = previousWorklet
    if (navigatorDescriptor) Object.defineProperty(global, 'navigator', navigatorDescriptor)
    else delete global.navigator
  }
})

test('WakeWordOnnxRunner.reset preserves continuity when preserveAudioHistory=true and resets cold on false', async () => {
  const { pathToFileURL } = require('node:url')
  const { WakeWordOnnxRunner } = load('src/renderer/src/voice/wakeword-onnx-runner.ts')
  const assets = path.resolve(__dirname, '../src/renderer/public/models/wakeword')
  const wasmPaths = pathToFileURL(`${path.resolve(__dirname, '../node_modules/onnxruntime-web/dist')}${path.sep}`).href
  const runner = new WakeWordOnnxRunner({
    melspecUrl: path.join(assets, 'melspectrogram.onnx'),
    embeddingUrl: path.join(assets, 'embedding_model.onnx'),
    classifierUrl: path.join(assets, 'zipply.onnx'),
    wasmPaths
  })
  await runner.init()
  try {
    const quiet = new Float32Array(1280)
    // First 5 frames warm up cold baseline -> 0; continuous frames >= 6 score immediately
    for (let i = 0; i < 5; i++) {
      assert.equal(await runner.processFrame(quiet), 0)
    }
    const postWarmScore = await runner.processFrame(quiet)
    assert.ok(postWarmScore > 0 && postWarmScore < 0.2, `Expected low positive silence score, got ${postWarmScore}`)

    // Soft reset preserves rolling buffer so next frame keeps scoring immediately
    runner.reset(true)
    const afterSoftReset = await runner.processFrame(quiet)
    assert.ok(afterSoftReset > 0 && afterSoftReset < 0.2, `Expected immediate continuous score after soft reset, got ${afterSoftReset}`)

    // Full stream reset clears rolling history and requires fresh warmup
    runner.reset(false)
    assert.equal(await runner.processFrame(quiet), 0)
  } finally {
    await runner.dispose()
  }
})

test('computeCalibrationProfile v2 separates whisper/far/normal regimes, checks onboarding, and exposes DSP helpers', () => {
  const {
    computeCalibrationProfile,
    saveVoiceCalibrationProfile,
    needsVoiceCalibrationOnboarding,
    rmsToLogLevel,
    computeHighBandRms,
    normalizeAudioSliceForStt
  } = load('src/renderer/src/voice/personal-wake-calibrator.ts')

  assert.ok(rmsToLogLevel(0.002) > 0.05 && rmsToLogLevel(0.002) < rmsToLogLevel(0.05))
  const quietTone = new Float32Array(1280)
  for (let i = 0; i < quietTone.length; i++) {
    quietTone[i] = 0.004 * (i % 2 === 0 ? 1 : -1)
  }
  assert.ok(computeHighBandRms(quietTone) > 0.005)
  const boosted = normalizeAudioSliceForStt([quietTone])
  assert.ok(Math.abs(boosted[0][0]) > 0.02 && Math.abs(boosted[0][0]) <= 0.96)

  const profile = computeCalibrationProfile([
    { regime: 'normal', peakScore: 0.9, hitsAboveBorderline: 3, speechRms: 0.04, noiseRms: 0.001, transcript: 'Зипли' },
    { regime: 'command', peakScore: 0.88, hitsAboveBorderline: 3, speechRms: 0.038, noiseRms: 0.001, transcript: 'Зипи, который час?' },
    { regime: 'whisper', peakScore: 0.36, hitsAboveBorderline: 0, speechRms: 0.0025, highBandRms: 0.003, noiseRms: 0.001, highBandNoiseRms: 0.0005, transcript: 'зипли' },
    { regime: 'far', peakScore: 0.72, hitsAboveBorderline: 2, speechRms: 0.012, noiseRms: 0.001, transcript: 'Зипли' },
    { regime: 'natural', peakScore: 0.86, hitsAboveBorderline: 3, speechRms: 0.035, noiseRms: 0.001, transcript: 'Зипли, открой заметки' }
  ])

  assert.equal(profile.version, 2)
  assert.equal(profile.calibratedThreshold, 0.68) // low whisper score must NOT drop normal threshold
  assert.equal(profile.whisperEnabled, true)
  assert.equal(profile.farFieldAdapted, true)
  assert.equal(profile.learnedAliases.includes('зипи'), true)
  assert.equal(profile.stepSummaries.length, 5)

  const previous = global.localStorage
  const storeMap = new Map()
  global.localStorage = {
    getItem: (k) => storeMap.get(k) ?? null,
    setItem: (k, v) => storeMap.set(k, v),
    removeItem: (k) => storeMap.delete(k)
  }
  try {
    assert.equal(needsVoiceCalibrationOnboarding(), true)
    saveVoiceCalibrationProfile({ ...profile, version: 1 })
    assert.equal(needsVoiceCalibrationOnboarding(), true)
    saveVoiceCalibrationProfile(profile)
    assert.equal(needsVoiceCalibrationOnboarding(), false)
  } finally {
    global.localStorage = previous
  }
})

test('WakeWordEngine whisper path triggers onBorderline in quiet rooms and disables in noise', async () => {
  const { WakeWordEngine } = load('src/renderer/src/voice/wakeword-engine.ts')
  const borderline = []
  const detected = []
  const runner = {
    ready: true,
    async init() {},
    async processFrame() { return 0.45 },
    reset() {},
    dispose() {}
  }
  const engine = new WakeWordEngine({
    runner,
    threshold: 0.68,
    borderlineThreshold: 0.50,
    minRms: 0.004,
    minVadProb: 0.40,
    minConsecutiveHits: 2,
    whisperEnabled: true,
    whisperThreshold: 0.42,
    whisperHighBandMultiplier: 2.0,
    calibratedNoiseFloorRms: 0.0015,
    onDetected: (e) => detected.push(e),
    onBorderline: (e) => borderline.push(e)
  })

  // High-frequency whispered frame below normal minRms=0.004 and normal vad=0.40
  const whisperFrame = new Float32Array(1280)
  for (let i = 0; i < whisperFrame.length; i++) {
    whisperFrame[i] = 0.0028 * (i % 6 < 3 ? 1 : -1)
  }
  await engine.pushAudio(whisperFrame, 0.22)
  await engine.pushAudio(whisperFrame, 0.22)
  await engine.pushAudio(whisperFrame, 0.22)
  assert.equal(detected.length, 0)
  assert.equal(borderline.length, 1)

  // Raise ambient noise floor -> whisper path auto-disables
  const loudNoise = new Float32Array(1280).fill(0.015)
  for (let i = 0; i < 40; i++) await engine.pushAudio(loudNoise, 0.05)
  await engine.pushAudio(whisperFrame, 0.22)
  await engine.pushAudio(whisperFrame, 0.22)
  assert.equal(borderline.length, 1)
})

test('full-duplex smart soft barge-in ducks, resumes on backchannel, and commits with 300 ms pre-roll', async () => {
  const { createVoiceAudioWakeWord } = load('src/renderer/src/voice/voice-audio-wakeword.ts')
  const { getDefaultVoiceWakePreferences } = load('src/renderer/src/voice/wakeword-preferences.ts')
  const previousWindow = global.window
  const previousWorklet = global.AudioWorkletNode
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(global, 'navigator')
  let worklet
  let now = 1000
  const events = []
  const requests = []
  class MockNode { connect() {} disconnect() {} }
  global.AudioWorkletNode = class extends MockNode {
    constructor() { super(); this.port = {}; worklet = this }
  }
  const track = { stop() {}, getSettings: () => ({ echoCancellation: true }) }
  Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: {
    async getUserMedia() { return { getTracks: () => [track], getAudioTracks: () => [track] } }
  } } })
  global.window = {
    AudioContext: class {
      constructor() { this.audioWorklet = { addModule: async () => {} } }
      createMediaStreamSource() { return new MockNode() }
      createGain() { return Object.assign(new MockNode(), { gain: {} }) }
      async close() {}
    },
    api: { voice: {
      listSttModels: async () => [{ id: 'gigaam-v4', engine: 'onnx-asr', installed: true }],
      transcribe: async (req) => {
        requests.push(req)
        return { text: req.preferLocal ? 'ага' : 'стоп, погоди', model: 'gigaam-v4', protocol: 'local_whisper' }
      }
    } }
  }
  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)) }
  const runner = { ready: true, async init() {}, async processFrame() { return 0 }, reset() {}, dispose() {} }
  const adapter = createVoiceAudioWakeWord({
    runner,
    enablePassiveSttProbe: true,
    now: () => now,
    preferences: { ...getDefaultVoiceWakePreferences(), bargeInEnabled: true },
    onBargeInDuck: () => events.push('duck'),
    onBargeInResume: () => events.push('resume'),
    onBargeInCommit: () => events.push('commit'),
    onTranscript: (res, meta) => events.push(`tx:${res.text}:${Boolean(meta.isFarewell)}`)
  })
  try {
    adapter.start()
    await flush()
    adapter.setAssistantSpeaking(true)

    // 1) Within 200 ms onset grace -> ignored
    for (let i = 0; i < 4; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.05) })
    await flush()
    assert.deepEqual(events, [])

    // 2) Past 200 ms grace: 4 speech frames -> Stage A duck, then brief silence -> local STT "ага" -> resume
    now += 300
    for (let i = 0; i < 4; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.05) })
    await flush()
    assert.deepEqual(events, ['duck'])
    for (let i = 0; i < 3; i++) worklet.port.onmessage({ data: new Float32Array(1280) })
    await flush()
    assert.deepEqual(events, ['duck', 'resume'])

    // 3) Sustained 8 frames -> Stage B hard commit, keeping 300 ms pre-roll, then silence -> STT
    for (let i = 0; i < 8; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.05) })
    await flush()
    assert.equal(events.includes('commit'), true)
    for (let i = 0; i < 20; i++) worklet.port.onmessage({ data: new Float32Array(1280) })
    await flush()
    assert.ok(requests.length >= 2, `Expected >=2 requests, got ${requests.length}, events=${JSON.stringify(events)}`)
    assert.equal(events.includes('tx:стоп, погоди:false'), true)
  } finally {
    adapter.dispose()
    global.window = previousWindow
    global.AudioWorkletNode = previousWorklet
    if (navigatorDescriptor) Object.defineProperty(global, 'navigator', navigatorDescriptor)
    else delete global.navigator
  }
})

test('adaptive follow-up enforces DDSD gate and handles farewell locally without LLM', async () => {
  const { createVoiceAudioWakeWord } = load('src/renderer/src/voice/voice-audio-wakeword.ts')
  const { getDefaultVoiceWakePreferences, assistantReplyExpectsFollowUp } = load('src/renderer/src/voice/wakeword-preferences.ts')
  assert.equal(assistantReplyExpectsFollowUp('Хотите открыть файл?'), true)
  assert.equal(assistantReplyExpectsFollowUp('Готово.'), false)

  const previousWindow = global.window
  const previousWorklet = global.AudioWorkletNode
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(global, 'navigator')
  let worklet
  const seenMeta = []
  class MockNode { connect() {} disconnect() {} }
  global.AudioWorkletNode = class extends MockNode {
    constructor() { super(); this.port = {}; worklet = this }
  }
  const track = { stop() {}, getSettings: () => ({ echoCancellation: true }) }
  Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: {
    async getUserMedia() { return { getTracks: () => [track], getAudioTracks: () => [track] } }
  } } })
  global.window = {
    AudioContext: class {
      constructor() { this.audioWorklet = { addModule: async () => {} } }
      createMediaStreamSource() { return new MockNode() }
      createGain() { return Object.assign(new MockNode(), { gain: {} }) }
      async close() {}
    },
    api: { voice: { transcribe: async () => ({ text: 'спасибо', model: 'gigaam-v4', protocol: 'local_whisper' }) } }
  }
  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)) }
  const runner = { ready: true, async init() {}, async processFrame() { return 0 }, reset() {}, dispose() {} }
  const adapter = createVoiceAudioWakeWord({
    runner,
    preferences: { ...getDefaultVoiceWakePreferences(), continuedConversation: true },
    onTranscript: (res, meta) => seenMeta.push({ text: res.text, ...meta })
  })
  try {
    adapter.start()
    await flush()
    adapter.beginFollowUp(5000)
    for (let i = 0; i < 5; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.04) })
    for (let i = 0; i < 20; i++) worklet.port.onmessage({ data: new Float32Array(1280) })
    await flush()
    assert.deepEqual(seenMeta, [{ text: 'спасибо', isStopCommand: false, isFarewell: true, isFollowUp: true }])
  } finally {
    adapter.dispose()
    global.window = previousWindow
    global.AudioWorkletNode = previousWorklet
    if (navigatorDescriptor) Object.defineProperty(global, 'navigator', navigatorDescriptor)
    else delete global.navigator
  }
})

test('WakeWordOnnxRunner.getTemporalTemplate, WakeWordEngine personal match boost, and recordVerifiedWakeTemplate work together', async () => {
  const { pathToFileURL } = require('node:url')
  const { WakeWordOnnxRunner } = load('src/renderer/src/voice/wakeword-onnx-runner.ts')
  const { WakeWordEngine } = load('src/renderer/src/voice/wakeword-engine.ts')
  const { computeCalibrationProfile, loadVoiceCalibrationProfile, saveVoiceCalibrationProfile, recordVerifiedWakeTemplate } = load('src/renderer/src/voice/personal-wake-calibrator.ts')

  const assets = path.resolve(__dirname, '../src/renderer/public/models/wakeword')
  const wasmPaths = pathToFileURL(`${path.resolve(__dirname, '../node_modules/onnxruntime-web/dist')}${path.sep}`).href
  const runner = new WakeWordOnnxRunner({
    melspecUrl: path.join(assets, 'melspectrogram.onnx'),
    embeddingUrl: path.join(assets, 'embedding_model.onnx'),
    classifierUrl: path.join(assets, 'zipply.onnx'),
    wasmPaths
  })
  await runner.init()
  try {
    const quiet = new Float32Array(1280)
    for (let i = 0; i < 16; i++) await runner.processFrame(quiet)
    const tmpl = runner.getTemporalTemplate()
    assert.ok(tmpl && tmpl.length === 384)
    let normSq = 0
    for (let i = 0; i < tmpl.length; i++) normSq += tmpl[i] * tmpl[i]
    assert.ok(Math.abs(Math.sqrt(normSq) - 1) < 1e-3)
  } finally {
    await runner.dispose()
  }

  // Personal match boost lifts near-miss score when 384-dim template matches, and ignores unrelated templates
  const enrolled = Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0))
  const stranger = Array.from({ length: 384 }, (_, i) => (i === 1 ? 1 : 0))
  let activeTmpl = new Float32Array(stranger)
  const detected = []
  const engine = new WakeWordEngine({
    runner: {
      ready: true,
      async init() {},
      async processFrame() { return 0.60 },
      getTemporalTemplate() { return activeTmpl },
      reset() {},
      dispose() {}
    },
    threshold: 0.68,
    minConsecutiveHits: 2,
    temporalTemplates: [enrolled],
    onDetected: (ev) => detected.push(ev)
  })
  const speech = new Float32Array(1280).fill(0.05)
  await engine.pushAudio(speech, 0.9)
  await engine.pushAudio(speech, 0.9)
  assert.equal(detected.length, 0)

  activeTmpl = new Float32Array(enrolled)
  await engine.pushAudio(speech, 0.9)
  await engine.pushAudio(speech, 0.9)
  assert.equal(detected.length, 1)

  const previous = global.localStorage
  const storeMap = new Map()
  global.localStorage = {
    getItem: (k) => storeMap.get(k) ?? null,
    setItem: (k, v) => storeMap.set(k, v),
    removeItem: (k) => storeMap.delete(k)
  }
  try {
    const p = computeCalibrationProfile([
      { regime: 'normal', peakScore: 0.85, hitsAboveBorderline: 3, speechRms: 0.04, noiseRms: 0.001, temporalTemplate: enrolled }
    ])
    saveVoiceCalibrationProfile(p)
    recordVerifiedWakeTemplate(stranger)
    assert.equal(loadVoiceCalibrationProfile().adaptiveTemplates.length, 0)
    for (let i = 0; i < 10; i++) recordVerifiedWakeTemplate(enrolled)
    assert.equal(loadVoiceCalibrationProfile().adaptiveTemplates.length, 8)
  } finally {
    global.localStorage = previous
  }
})

test('SpeechQueryRecorder.updateSpeechGate captures whispered speech when whisperEnabled is true', () => {
  const { SpeechQueryRecorder } = load('src/renderer/src/voice/speech-query-recorder.ts')
  const captured = []
  const recorder = new SpeechQueryRecorder({
    minSpeechFrames: 2,
    silenceStopFrames: 6,
    onQueryReady: (q) => captured.push(q)
  })
  recorder.updateSpeechGate({ minVadProb: 0.28, minRms: 0.0012, whisperEnabled: true })
  recorder.startWakeWordCapture()
  const whisper = new Float32Array(1280)
  for (let i = 0; i < whisper.length; i++) whisper[i] = 0.0018 * (i % 6 < 3 ? 1 : -1)
  recorder.pushFrame(whisper, 0.2)
  recorder.pushFrame(whisper, 0.2)
  for (let i = 0; i < 6; i++) recorder.pushFrame(new Float32Array(1280), 0.02)
  assert.equal(captured.length, 1)
})

test('detectCalibrationSpeechFrame, matchesZipplyTranscript, and evaluateCalibrationTake reject ambient noise/clicks/wrong phrases and accept real Zipply & whisper takes', () => {
  const {
    CALIBRATION_STEPS,
    detectCalibrationSpeechFrame,
    evaluateCalibrationTake,
    matchesZipplyTranscript,
    buildCalibrationPreviewAudio
  } = load('src/renderer/src/voice/personal-wake-calibrator.ts')

  const normalSpec = CALIBRATION_STEPS[0]
  const whisperSpec = CALIBRATION_STEPS[2]

  // Room hum
  assert.equal(detectCalibrationSpeechFrame({
    spec: normalSpec,
    rms: 0.003,
    peakAbs: 0.008,
    highBand: 0.001,
    zcr: 0.15,
    vad: 0.12,
    baselineNoisePeakRms: 0.0025,
    baselineHighBandPeakRms: 0.001
  }), false)

  // Sharp impulsive click/tap (crestFactor = 0.12 / 0.012 = 10)
  assert.equal(detectCalibrationSpeechFrame({
    spec: normalSpec,
    rms: 0.012,
    peakAbs: 0.12,
    highBand: 0.009,
    zcr: 0.25,
    vad: 0.25,
    baselineNoisePeakRms: 0.002,
    baselineHighBandPeakRms: 0.001
  }), false)

  // Whisper high-band impulse spike (crestFactor = 0.06 / 0.005 = 12)
  assert.equal(detectCalibrationSpeechFrame({
    spec: whisperSpec,
    rms: 0.005,
    peakAbs: 0.06,
    highBand: 0.003,
    zcr: 0.25,
    vad: 0.05,
    baselineNoisePeakRms: 0.001,
    baselineHighBandPeakRms: 0.0007
  }), false)

  // Real normal speech
  assert.equal(detectCalibrationSpeechFrame({
    spec: normalSpec,
    rms: 0.025,
    peakAbs: 0.07,
    highBand: 0.008,
    zcr: 0.18,
    vad: 0.82,
    baselineNoisePeakRms: 0.002,
    baselineHighBandPeakRms: 0.001
  }), true)

  // Genuine sustained whisper
  assert.equal(detectCalibrationSpeechFrame({
    spec: whisperSpec,
    rms: 0.0025,
    peakAbs: 0.009,
    highBand: 0.0028,
    zcr: 0.22,
    vad: 0.28,
    baselineNoisePeakRms: 0.001,
    baselineHighBandPeakRms: 0.0007
  }), true)

  // Transcript matching
  for (const okText of ['Зипли', 'зипи', 'Зипли, который час?', 'зи пли', 'Zipply']) {
    assert.equal(matchesZipplyTranscript(okText), true, `Expected match for ${okText}`)
  }
  for (const badText of ['', 'а', 'привет', 'земли', 'просто шум']) {
    assert.equal(matchesZipplyTranscript(badText), false, `Expected non-match for ${badText}`)
  }

  // evaluateCalibrationTake rejections & acceptances
  const noiseReject = evaluateCalibrationTake({
    spec: normalSpec,
    started: true,
    speechFrames: 4,
    clippedFrames: 0,
    speechPeakRms: 0.01,
    speechPeakHighBand: 0.003,
    speechPeakVad: 0.5,
    baselineNoiseRms: 0.002,
    baselineHighBandRms: 0.001,
    peakScore: 0.02,
    hitsAboveBorderline: 0,
    transcript: '',
    hasLocalStt: true
  })
  assert.equal(noiseReject.accepted, false)
  assert.equal(noiseReject.reason, 'noise_only')

  const shortReject = evaluateCalibrationTake({
    spec: normalSpec,
    started: true,
    speechFrames: 2,
    clippedFrames: 0,
    speechPeakRms: 0.02,
    speechPeakHighBand: 0.006,
    speechPeakVad: 0.7,
    baselineNoiseRms: 0.002,
    baselineHighBandRms: 0.001,
    peakScore: 0.30,
    hitsAboveBorderline: 0,
    hasLocalStt: false
  })
  assert.equal(shortReject.accepted, false)
  assert.equal(shortReject.reason, 'too_short')

  const wrongPhraseReject = evaluateCalibrationTake({
    spec: normalSpec,
    started: true,
    speechFrames: 8,
    clippedFrames: 0,
    speechPeakRms: 0.03,
    speechPeakHighBand: 0.01,
    speechPeakVad: 0.85,
    baselineNoiseRms: 0.002,
    baselineHighBandRms: 0.001,
    peakScore: 0.04,
    hitsAboveBorderline: 0,
    transcript: 'привет как дела',
    hasLocalStt: true
  })
  assert.equal(wrongPhraseReject.accepted, false)
  assert.equal(wrongPhraseReject.reason, 'wrong_phrase')

  const sttAccept = evaluateCalibrationTake({
    spec: normalSpec,
    started: true,
    speechFrames: 6,
    clippedFrames: 0,
    speechPeakRms: 0.024,
    speechPeakHighBand: 0.008,
    speechPeakVad: 0.82,
    baselineNoiseRms: 0.0015,
    baselineHighBandRms: 0.0008,
    peakScore: 0.14,
    hitsAboveBorderline: 0,
    transcript: 'Зипли',
    hasLocalStt: true
  })
  assert.equal(sttAccept.accepted, true)

  const onnxAccept = evaluateCalibrationTake({
    spec: normalSpec,
    started: true,
    speechFrames: 6,
    clippedFrames: 0,
    speechPeakRms: 0.024,
    speechPeakHighBand: 0.008,
    speechPeakVad: 0.82,
    baselineNoiseRms: 0.0015,
    baselineHighBandRms: 0.0008,
    peakScore: 0.55,
    hitsAboveBorderline: 2,
    hasLocalStt: false
  })
  assert.equal(onnxAccept.accepted, true)

  const preview = buildCalibrationPreviewAudio([new Float32Array(1280).fill(0.004)], true)
  assert.ok(preview.previewAudio instanceof Float32Array && preview.previewAudio.length === 1280)
  assert.ok(Array.isArray(preview.previewBars) && preview.previewBars.length === 24)
})

test('WakeWordEngine rejects impulsive high-crest clicks and low-energy whisper hiss', async () => {
  const { WakeWordEngine } = load('src/renderer/src/voice/wakeword-engine.ts')
  const detected = []
  const borderline = []
  const engine = new WakeWordEngine({
    runner: {
      ready: true,
      async init() {},
      async processFrame() { return 0.85 },
      reset() {},
      dispose() {}
    },
    threshold: 0.68,
    borderlineThreshold: 0.45,
    minRms: 0.004,
    minVadProb: 0.40,
    minConsecutiveHits: 2,
    whisperEnabled: true,
    whisperThreshold: 0.42,
    onDetected: (ev) => detected.push(ev),
    onBorderline: (ev) => borderline.push(ev)
  })

  // Sharp impulsive spike (crestFactor >> 7.5) with low VAD must NOT trigger detected or borderline
  const clickFrame = new Float32Array(1280).fill(0.0005)
  clickFrame[0] = 0.25
  for (let i = 0; i < 4; i++) {
    await engine.pushAudio(clickFrame, 0.25)
  }
  assert.equal(detected.length, 0)
  assert.equal(borderline.length, 0)

  // Ultra-quiet electronic high-frequency hiss (rms=0.0003) must NOT trigger whisper borderline
  const hissFrame = new Float32Array(1280)
  for (let i = 0; i < hissFrame.length; i++) hissFrame[i] = 0.0003 * (i % 2 === 0 ? 1 : -1)
  for (let i = 0; i < 4; i++) {
    await engine.pushAudio(hissFrame, 0.05)
  }
  assert.equal(borderline.length, 0)

  // Real sustained speech triggers detection
  const speech = new Float32Array(1280).fill(0.05)
  for (let i = 0; i < 3; i++) {
    await engine.pushAudio(speech, 0.85)
  }
  assert.equal(detected.length, 1)
})

test('voice-audio-wakeword verifies moderate ONNX wake hits with fast local STT, blocks whisper-noise passive probes, and supports resetConversation', async () => {
  const { createVoiceAudioWakeWord } = load('src/renderer/src/voice/voice-audio-wakeword.ts')
  const { getDefaultVoiceWakePreferences } = load('src/renderer/src/voice/wakeword-preferences.ts')
  const { computeCalibrationProfile } = load('src/renderer/src/voice/personal-wake-calibrator.ts')
  const previousWindow = global.window
  const previousWorklet = global.AudioWorkletNode
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(global, 'navigator')
  let worklet
  class MockNode { connect() {} disconnect() {} }
  global.AudioWorkletNode = class extends MockNode {
    constructor() { super(); this.port = {}; worklet = this }
  }
  const track = { stop() {}, getSettings: () => ({ echoCancellation: true }) }
  Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: {
    async getUserMedia() { return { getTracks: () => [track], getAudioTracks: () => [track] } }
  } } })

  let mockSttText = 'просто разговор'
  let sttCalls = 0
  let mockScore = 0.74
  let fakeNow = 10_000
  const wakes = []
  const transcripts = []
  const statuses = []
  global.window = {
    AudioContext: class {
      constructor() { this.audioWorklet = { addModule: async () => {} } }
      createMediaStreamSource() { return new MockNode() }
      createGain() { return Object.assign(new MockNode(), { gain: {} }) }
      async close() {}
    },
    api: { voice: {
      listSttModels: async () => [{ id: 'gigaam-v4', engine: 'onnx-asr', installed: true }],
      transcribe: async () => {
        sttCalls++
        return { text: mockSttText, model: 'gigaam-v4', protocol: 'local_whisper' }
      }
    } }
  }

  const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)) }
  const runner = {
    ready: true,
    async init() {},
    async processFrame() { return mockScore },
    reset() {},
    dispose() {}
  }

  const v2Profile = computeCalibrationProfile([
    { regime: 'normal', peakScore: 0.9, hitsAboveBorderline: 3, speechRms: 0.04, noiseRms: 0.001, transcript: 'Зипли' },
    { regime: 'whisper', peakScore: 0.4, hitsAboveBorderline: 1, speechRms: 0.003, highBandRms: 0.003, noiseRms: 0.001, highBandNoiseRms: 0.0005, transcript: 'Зипли' }
  ])

  const adapter = createVoiceAudioWakeWord({
    runner,
    enablePassiveSttProbe: true,
    now: () => fakeNow,
    calibration: v2Profile,
    preferences: { ...getDefaultVoiceWakePreferences(), antiNoiseVerify: true, customWordsAssist: true },
    onWakeWord: (ev) => wakes.push(ev),
    onTranscript: (res) => transcripts.push(res.text),
    onStatusChange: (s) => statuses.push(s)
  })

  try {
    adapter.start()
    await flush()

    // Test A: moderate score 0.74 < 0.86 with unrelated STT transcript -> phantom wake suppressed!
    mockSttText = 'просто разговор'
    mockScore = 0.74
    for (let i = 0; i < 4; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.05) })
    await flush()
    assert.ok(sttCalls >= 1)
    assert.equal(wakes.length, 0)

    // Test B: moderate score 0.74 < 0.86 with 'Зипли, открой календарь' -> confirmed wake + transcript!
    fakeNow += 2000
    mockSttText = 'Зипли, открой календарь'
    for (let i = 0; i < 4; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.05) })
    for (let i = 0; i < 15; i++) worklet.port.onmessage({ data: new Float32Array(1280) })
    await flush()
    assert.equal(wakes.length, 1)
    assert.ok(transcripts.includes('открой календарь'))

    // Test C: sharp click frames with runner score=0 must NOT trigger passive STT
    adapter.resetConversation()
    mockScore = 0
    const callsBeforeClicks = sttCalls
    const click = new Float32Array(1280).fill(0.0004)
    click[0] = 0.15
    for (let i = 0; i < 6; i++) worklet.port.onmessage({ data: click })
    for (let i = 0; i < 4; i++) worklet.port.onmessage({ data: new Float32Array(1280) })
    await flush()
    assert.equal(sttCalls, callsBeforeClicks)

    // Test D: resetConversation exits followup immediately to listening
    adapter.beginFollowUp(5000)
    assert.equal(statuses[statuses.length - 1], 'followup')
    adapter.resetConversation()
    assert.equal(statuses[statuses.length - 1], 'listening')
  } finally {
    adapter.dispose()
    global.window = previousWindow
    global.AudioWorkletNode = previousWorklet
    if (navigatorDescriptor) Object.defineProperty(global, 'navigator', navigatorDescriptor)
    else delete global.navigator
  }
})

test('assessTranscriptTurnCompleteness, shouldIgnoreTranscriptAsSelfTalkOrNoise, and SpeechQueryRecorder hesitation hold work together', async () => {
  const {
    assessTranscriptTurnCompleteness,
    shouldIgnoreTranscriptAsSelfTalkOrNoise
  } = load('src/renderer/src/voice/wakeword-preferences.ts')
  const { SpeechQueryRecorder } = load('src/renderer/src/voice/speech-query-recorder.ts')

  // Hesitation & trailing connectors
  assert.equal(assessTranscriptTurnCompleteness('эээ').complete, false)
  assert.equal(assessTranscriptTurnCompleteness('ну короче').reason, 'hesitation')
  assert.equal(assessTranscriptTurnCompleteness('открой пожалуйста и').complete, false)
  assert.equal(assessTranscriptTurnCompleteness('поищи про').reason, 'trailing_connector')
  assert.equal(assessTranscriptTurnCompleteness('открой настройки').complete, true)

  // Self-talk vs addressed speech
  assert.equal(shouldIgnoreTranscriptAsSelfTalkOrNoise('эээ...', { isFollowUp: false, hasWakePrefix: true }), true)
  assert.equal(shouldIgnoreTranscriptAsSelfTalkOrNoise('блин', { isFollowUp: true, hasWakePrefix: false }), true)
  assert.equal(shouldIgnoreTranscriptAsSelfTalkOrNoise('угу', { isFollowUp: true, hasWakePrefix: false }), true)
  assert.equal(shouldIgnoreTranscriptAsSelfTalkOrNoise('почему так?', { isFollowUp: true, hasWakePrefix: false }), false)
  assert.equal(shouldIgnoreTranscriptAsSelfTalkOrNoise('открой настройки', { isFollowUp: false, hasWakePrefix: true }), false)

  // SpeechQueryRecorder holds turn when shouldHoldTurn returns true, allowing user to finish after pause
  const captured = []
  const recorder = new SpeechQueryRecorder({
    minSpeechFrames: 2,
    smartProbeAfterSilenceFrames: 4,
    silenceStopFrames: 10,
    hesitationSilenceStopFrames: 20,
    onPauseProbe: async () => 0.85,
    shouldHoldTurn: async () => true,
    onQueryReady: (q) => captured.push(q)
  })
  recorder.startWakeWordCapture()
  for (let i = 0; i < 4; i++) recorder.pushFrame(new Float32Array(1280).fill(0.05), 0.9)
  // Pause 6 frames (> smartProbeAfterSilenceFrames=4): normally Smart Turn 0.85 would cut off, but shouldHoldTurn holds!
  for (let i = 0; i < 6; i++) recorder.pushFrame(new Float32Array(1280), 0.02)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(captured.length, 0)
  assert.equal(recorder.isCapturing, true)

  // User resumes speaking and finishes after full hesitation silence
  for (let i = 0; i < 4; i++) recorder.pushFrame(new Float32Array(1280).fill(0.05), 0.9)
  for (let i = 0; i < 20; i++) recorder.pushFrame(new Float32Array(1280), 0.02)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(captured.length, 1)
})

test('barge-in stops immediately on «тих»/«тихо» and passive probe rejects loose homophones without Zipply ONNX hit', async () => {
  const { createVoiceAudioWakeWord, isStopCommandText } = load('src/renderer/src/voice/voice-audio-wakeword.ts')
  const { getDefaultVoiceWakePreferences, matchWakePhrase } = load('src/renderer/src/voice/wakeword-preferences.ts')

  assert.equal(isStopCommandText('тих'), true)
  assert.equal(isStopCommandText('Тихо!'), true)
  assert.equal(isStopCommandText('тсс'), true)
  assert.equal(isStopCommandText('погоди'), true)

  // Loose homophones must not match in strict passive mode (when ONNX wake score is 0)
  assert.equal(matchWakePhrase('цепли', ['Zipply', 'Зипли'], { strictZipply: true }).matched, false)
  assert.equal(matchWakePhrase('сипли', ['Zipply', 'Зипли'], { strictZipply: true }).matched, false)
  assert.equal(matchWakePhrase('Зипли, открой код', ['Zipply', 'Зипли'], { strictZipply: true }).matched, true)

  const previousWindow = global.window
  const previousWorklet = global.AudioWorkletNode
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(global, 'navigator')
  let worklet
  let now = 1000
  const events = []
  let mockText = 'тих'
  class MockNode { connect() {} disconnect() {} }
  global.AudioWorkletNode = class extends MockNode {
    constructor() { super(); this.port = {}; worklet = this }
  }
  const track = { stop() {}, getSettings: () => ({ echoCancellation: true }) }
  Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: {
    async getUserMedia() { return { getTracks: () => [track], getAudioTracks: () => [track] } }
  } } })
  global.window = {
    AudioContext: class {
      constructor() { this.audioWorklet = { addModule: async () => {} } }
      createMediaStreamSource() { return new MockNode() }
      createGain() { return Object.assign(new MockNode(), { gain: {} }) }
      async close() {}
    },
    api: { voice: {
      listSttModels: async () => [{ id: 'gigaam-v4', engine: 'onnx-asr', installed: true }],
      transcribe: async () => ({ text: mockText, model: 'gigaam-v4', protocol: 'local_whisper' })
    } }
  }
  const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)) }
  const runner = { ready: true, async init() {}, async processFrame() { return 0 }, reset() {}, dispose() {} }
  const adapter = createVoiceAudioWakeWord({
    runner,
    enablePassiveSttProbe: true,
    now: () => now,
    preferences: { ...getDefaultVoiceWakePreferences(), bargeInEnabled: true },
    onBargeInDuck: () => events.push('duck'),
    onBargeInResume: () => events.push('resume'),
    onBargeInCommit: () => events.push('commit'),
    onTranscript: (res, meta) => events.push(`tx:${res.text}:${meta.isStopCommand}`)
  })
  try {
    adapter.start()
    await flush()
    adapter.setAssistantSpeaking(true)
    now += 300
    for (let i = 0; i < 4; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.06) })
    await flush()
    for (let i = 0; i < 3; i++) worklet.port.onmessage({ data: new Float32Array(1280) })
    await flush()
    assert.equal(events.includes('commit'), true)
    assert.equal(events.includes('tx:тих:true'), true)
    assert.equal(events.includes('resume'), false)
  } finally {
    adapter.dispose()
    global.window = previousWindow
    global.AudioWorkletNode = previousWorklet
    if (navigatorDescriptor) Object.defineProperty(global, 'navigator', navigatorDescriptor)
    else delete global.navigator
  }
})


test('cold-start moderate wake score verifies strictly, loud short shout commits even on empty STT, and overlay visibility tracks background state', async () => {
  const { createVoiceAudioWakeWord } = load('src/renderer/src/voice/voice-audio-wakeword.ts')
  const { getDefaultVoiceWakePreferences } = load('src/renderer/src/voice/wakeword-preferences.ts')
  const {
    shouldShowVoiceOverlay,
    shouldResetOverlayDismissal,
    parseOverlayBridgeMessage,
    isMainWindowBackgrounded
  } = load('src/main/services/VoiceOverlayWindow.ts')

  assert.equal(shouldShowVoiceOverlay({ phase: 'capturing' }, false), false)
  assert.equal(shouldShowVoiceOverlay({ phase: 'hidden' }, true), false)
  assert.equal(shouldShowVoiceOverlay({ phase: 'speaking', queryText: 'Привет', answerText: 'Ответ' }, true), true)
  assert.equal(shouldShowVoiceOverlay({ phase: 'speaking', queryText: 'Привет', answerText: 'Ответ' }, true, true), false)
  assert.equal(shouldResetOverlayDismissal('hidden'), true)
  assert.equal(shouldResetOverlayDismissal('capturing'), true)
  assert.equal(shouldResetOverlayDismissal('speaking'), false)
  assert.deepEqual(parseOverlayBridgeMessage('__zipply_overlay:{"type":"interactive","value":true}'), {
    type: 'interactive',
    value: true
  })
  assert.deepEqual(parseOverlayBridgeMessage('__zipply_overlay:{"type":"action","action":"open-app"}'), {
    type: 'action',
    action: 'open-app'
  })
  assert.deepEqual(parseOverlayBridgeMessage('__zipply_overlay:{"type":"action","action":"close"}'), {
    type: 'action',
    action: 'close'
  })
  assert.equal(parseOverlayBridgeMessage('regular console message'), null)
  assert.equal(isMainWindowBackgrounded(null), false)

  const previousWindow = global.window
  const previousWorklet = global.AudioWorkletNode
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(global, 'navigator')
  let worklet
  let now = 2000
  const events = []
  let mockText = 'привет как дела'
  class MockNode { connect() {} disconnect() {} }
  global.AudioWorkletNode = class extends MockNode {
    constructor() { super(); this.port = {}; worklet = this }
  }
  const track = { stop() {}, getSettings: () => ({ echoCancellation: true }) }
  Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: {
    async getUserMedia() { return { getTracks: () => [track], getAudioTracks: () => [track] } }
  } } })
  global.window = {
    AudioContext: class {
      constructor() { this.audioWorklet = { addModule: async () => {} } }
      createMediaStreamSource() { return new MockNode() }
      createGain() { return Object.assign(new MockNode(), { gain: {} }) }
      async close() {}
    },
    api: { voice: {
      listSttModels: async () => [{ id: 'gigaam-v4', engine: 'onnx-asr', installed: true }],
      transcribe: async () => ({ text: mockText, model: 'gigaam-v4', protocol: 'local_whisper' })
    } }
  }
  const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)) }
  let frame = 0
  const runner = {
    ready: true,
    async init() {},
    async processFrame() { frame++; return frame <= 3 ? 0.74 : 0 },
    reset() {},
    dispose() {}
  }
  const adapter = createVoiceAudioWakeWord({
    runner,
    enablePassiveSttProbe: false,
    now: () => now,
    preferences: { ...getDefaultVoiceWakePreferences(), bargeInEnabled: true },
    onWakeWord: () => events.push('wake'),
    onBargeInCommit: () => events.push('commit'),
    onBargeInResume: () => events.push('resume')
  })
  try {
    adapter.start()
    await flush()
    for (let i = 0; i < 3; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.05) })
    await flush()
    assert.equal(events.includes('wake'), false)

    // Loud short cough/burst during TTS when local STT returns empty string resumes TTS instead of interrupting
    mockText = ''
    adapter.setAssistantSpeaking(true)
    now += 300
    for (let i = 0; i < 4; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.06) })
    await flush()
    for (let i = 0; i < 3; i++) worklet.port.onmessage({ data: new Float32Array(1280) })
    await flush()
    assert.equal(events.includes('commit'), false)
    assert.equal(events.includes('resume'), true)
  } finally {
    adapter.dispose()
    global.window = previousWindow
    global.AudioWorkletNode = previousWorklet
    if (navigatorDescriptor) Object.defineProperty(global, 'navigator', navigatorDescriptor)
    else delete global.navigator
  }
})

test('speaker verification extracts 80-dim Fbank, builds voiceprint centroid, and gates mismatched voices when enabled', async () => {
  const { extractLogMelFbank80, extractAcousticVoiceSignature } = load('src/renderer/src/voice/speaker-verifier.ts')
  const { computeCalibrationProfile, verifySpeakerMatch } = load('src/renderer/src/voice/personal-wake-calibrator.ts')
  const { createVoiceAudioWakeWord } = load('src/renderer/src/voice/voice-audio-wakeword.ts')
  const { getDefaultVoiceWakePreferences } = load('src/renderer/src/voice/wakeword-preferences.ts')
  const { SpeakerModelService } = load('src/main/services/SpeakerModelService.ts')

  const makeTone = (freqHz, amp = 0.08, samples = 16000) => {
    const out = new Float32Array(samples)
    for (let i = 0; i < samples; i++) {
      out[i] = Math.sin((2 * Math.PI * freqHz * i) / 16000) * amp
    }
    return out
  }

  const ownerPcm = makeTone(145)
  const friendPcm = makeTone(340)

  const fbank = extractLogMelFbank80(ownerPcm)
  assert.ok(fbank.frames >= 90)
  assert.equal(fbank.data.length, fbank.frames * 80)

  const ownerAc = extractAcousticVoiceSignature(ownerPcm)
  const friendAc = extractAcousticVoiceSignature(friendPcm)
  assert.equal(ownerAc.length, 24)
  assert.equal(friendAc.length, 24)

  const neuralOwner = Array.from({ length: 192 }, (_, i) => (i === 0 ? 1 : 0))
  const neuralFriend = Array.from({ length: 192 }, (_, i) => (i === 1 ? 1 : 0))

  const profile = computeCalibrationProfile([
    { regime: 'normal', peakScore: 0.9, hitsAboveBorderline: 3, speechRms: 0.04, noiseRms: 0.001, transcript: 'Зипли', speakerEmbedding: neuralOwner, speakerAcoustic: ownerAc },
    { regime: 'phrase', peakScore: 0.88, hitsAboveBorderline: 3, speechRms: 0.04, noiseRms: 0.001, transcript: 'Зипли', speakerEmbedding: neuralOwner, speakerAcoustic: ownerAc }
  ])
  assert.ok(Array.isArray(profile.speakerCentroid) && profile.speakerCentroid.length === 192)
  assert.equal(verifySpeakerMatch(profile, neuralOwner, ownerAc).matched, true)
  assert.equal(verifySpeakerMatch(profile, neuralFriend, friendAc).matched, false)

  // Acoustic fallback when neural embedding is unavailable
  const acousticOnlyProfile = { ...profile, speakerCentroid: undefined, speakerEmbeddings: undefined }
  assert.equal(verifySpeakerMatch(acousticOnlyProfile, null, ownerAc).matched, true)
  assert.equal(verifySpeakerMatch(acousticOnlyProfile, null, friendAc).matched, false)

  const svc = new SpeakerModelService({ userDataDir: require('os').tmpdir() })
  assert.equal(typeof svc.getStatus().modelName, 'string')

  // VoiceAudioWakeWord rejects friend's mismatched acoustic voice when speakerVerifyEnabled is true
  const previousWindow = global.window
  const previousWorklet = global.AudioWorkletNode
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(global, 'navigator')
  let worklet
  const wakes = []
  class MockNode { connect() {} disconnect() {} }
  global.AudioWorkletNode = class extends MockNode {
    constructor() { super(); this.port = {}; worklet = this }
  }
  const track = { stop() {}, getSettings: () => ({ echoCancellation: true }) }
  Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: {
    async getUserMedia() { return { getTracks: () => [track], getAudioTracks: () => [track] } }
  } } })
  global.window = {
    AudioContext: class {
      constructor() { this.audioWorklet = { addModule: async () => {} } }
      createMediaStreamSource() { return new MockNode() }
      createGain() { return Object.assign(new MockNode(), { gain: {} }) }
      async close() {}
    },
    api: { voice: {} }
  }
  const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)) }
  const runner = {
    ready: true,
    async init() {},
    async processFrame() { return 0.95 },
    reset() {},
    dispose() {}
  }
  const adapter = createVoiceAudioWakeWord({
    runner,
    calibration: acousticOnlyProfile,
    preferences: { ...getDefaultVoiceWakePreferences(), speakerVerifyEnabled: true },
    onWakeWord: (ev) => wakes.push(ev)
  })
  try {
    adapter.start()
    await flush()
    for (let i = 0; i < 4; i++) {
      worklet.port.onmessage({ data: friendPcm.subarray(i * 1280, (i + 1) * 1280) })
    }
    await flush()
    assert.equal(wakes.length, 0)

    for (let i = 0; i < 10; i++) {
      worklet.port.onmessage({ data: ownerPcm.subarray(i * 1280, (i + 1) * 1280) })
    }
    await flush()
    assert.equal(wakes.length, 1)
  } finally {
    adapter.dispose()
    global.window = previousWindow
    global.AudioWorkletNode = previousWorklet
    if (navigatorDescriptor) Object.defineProperty(global, 'navigator', navigatorDescriptor)
    else delete global.navigator
  }
})

test('VoiceContextClassifier and voice-audio-wakeword filter unaddressed follow-ups and merge incomplete thoughts', async () => {
  const { VoiceContextClassifier } = load('src/main/services/voice/VoiceContextClassifier.ts')
  const { createVoiceAudioWakeWord } = load('src/renderer/src/voice/voice-audio-wakeword.ts')
  const { getDefaultVoiceWakePreferences } = load('src/renderer/src/voice/wakeword-preferences.ts')

  const classifier = new VoiceContextClassifier({
    classifyFn: async (_cfg, messages) => {
      const userMsg = messages[1]?.content || ''
      if (userMsg.includes('где мой телефон')) {
        return '{"addressed":false,"complete":true,"ignoreAsNoise":false,"concise":true,"confidence":0.95}'
      }
      if (userMsg.includes('сделай чтобы кнопка')) {
        return '{"addressed":true,"complete":false,"ignoreAsNoise":false,"concise":false,"confidence":0.9}'
      }
      return '{"addressed":true,"complete":true,"ignoreAsNoise":false,"concise":true,"confidence":0.92}'
    }
  })

  const cfg = { router: 'openrouter', apiKey: 'test', baseUrl: 'https://openrouter.ai/api/v1', model: 'm', classifierModel: 'c' }
  const sideTalk = await classifier.evaluate({ transcript: 'где мой телефон', inFollowUp: true }, cfg)
  assert.equal(sideTalk.addressed, false)

  const filler = await classifier.evaluate({ transcript: 'эээ', inFollowUp: true }, cfg)
  assert.equal(filler.ignoreAsNoise, true)

  const previousWindow = global.window
  const previousWorklet = global.AudioWorkletNode
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(global, 'navigator')
  let worklet
  let now = 3000
  const finals = []
  const cancelled = []
  const partials = []
  let mockText = 'где мой телефон'
  let gateCall = 0
  class MockNode { connect() {} disconnect() {} }
  global.AudioWorkletNode = class extends MockNode {
    constructor() { super(); this.port = {}; worklet = this }
  }
  const track = { stop() {}, getSettings: () => ({ echoCancellation: true }) }
  Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: {
    async getUserMedia() { return { getTracks: () => [track], getAudioTracks: () => [track] } }
  } } })
  global.window = {
    AudioContext: class {
      constructor() { this.audioWorklet = { addModule: async () => {} } }
      createMediaStreamSource() { return new MockNode() }
      createGain() { return Object.assign(new MockNode(), { gain: {} }) }
      async close() {}
    },
    api: { voice: {
      transcribe: async () => ({ text: mockText, model: 'gigaam-v4', protocol: 'local_whisper' }),
      checkContextGate: async ({ transcript, inFollowUp }) => {
        gateCall++
        if (inFollowUp && transcript.includes('где мой телефон')) {
          return { addressed: false, complete: true, ignoreAsNoise: false, concise: true, confidence: 0.95 }
        }
        if (transcript === 'сделай чтобы кнопка') {
          return { addressed: true, complete: false, ignoreAsNoise: false, concise: false, confidence: 0.9 }
        }
        return { addressed: true, complete: true, ignoreAsNoise: false, concise: true, confidence: 0.93 }
      }
    } }
  }
  const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)) }
  const runner = { ready: true, async init() {}, async processFrame() { return 0 }, reset() {}, dispose() {} }
  const adapter = createVoiceAudioWakeWord({
    runner,
    enablePassiveSttProbe: false,
    now: () => now,
    preferences: { ...getDefaultVoiceWakePreferences(), continuedConversation: true },
    onPartialTranscript: (t) => partials.push(t),
    onTranscript: (res, meta) => finals.push({ text: res.text, concise: meta.concise }),
    onQueryCancelled: (r) => cancelled.push(r)
  })
  try {
    adapter.start()
    await flush()

    // 1. Unaddressed side-talk during follow-up is ignored without calling LLM
    adapter.beginFollowUp(24000)
    for (let i = 0; i < 5; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.06) })
    for (let i = 0; i < 20; i++) worklet.port.onmessage({ data: new Float32Array(1280) })
    await flush()
    assert.equal(finals.length, 0)
    assert.ok(cancelled.length >= 1)

    // 2. Incomplete thought is held, then merged with continuation
    mockText = 'сделай чтобы кнопка'
    adapter.beginFollowUp(24000)
    for (let i = 0; i < 5; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.06) })
    for (let i = 0; i < 20; i++) worklet.port.onmessage({ data: new Float32Array(1280) })
    await flush()
    assert.equal(finals.length, 0)
    assert.ok(partials.includes('сделай чтобы кнопка…'))

    mockText = 'светилась синим'
    for (let i = 0; i < 5; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.06) })
    for (let i = 0; i < 20; i++) worklet.port.onmessage({ data: new Float32Array(1280) })
    await flush()
    assert.equal(finals.length, 1)
    assert.equal(finals[0].text, 'сделай чтобы кнопка светилась синим')
    assert.equal(finals[0].concise, true)
    assert.ok(gateCall >= 2)
  } finally {
    adapter.dispose()
    global.window = previousWindow
    global.AudioWorkletNode = previousWorklet
    if (navigatorDescriptor) Object.defineProperty(global, 'navigator', navigatorDescriptor)
    else delete global.navigator
  }
})

test('WakeWordEngine suppresses single-frame onset noise after long silence while accepting real speech', async () => {
  const { WakeWordEngine } = load('src/renderer/src/voice/wakeword-engine.ts')
  const detected = []
  let nextScore = 0
  const runner = {
    ready: true,
    async init() {},
    async processFrame() { return nextScore },
    reset() {},
    dispose() {}
  }
  const engine = new WakeWordEngine({
    runner,
    threshold: 0.56,
    instantScoreThreshold: 0.84,
    minConsecutiveHits: 2,
    minActiveSpeechFrames: 1,
    onDetected: (ev) => detected.push(ev)
  })
  const silence = new Float32Array(1280)
  const speech = new Float32Array(1280).fill(0.05)
  // 80 frames (~6.4s) of silence
  for (let i = 0; i < 80; i++) await engine.pushAudio(silence, 0.05)
  // Single transient noise frame with high ONNX spike should NOT instant-trigger
  nextScore = 0.9
  await engine.pushAudio(speech, 0.85)
  assert.equal(detected.length, 0)
  // Sustained real speech triggers cleanly
  await engine.pushAudio(speech, 0.85)
  await engine.pushAudio(speech, 0.85)
  assert.equal(detected.length, 1)
  await engine.dispose()
})

test('VoiceContextClassifier distinguishes acknowledgement-only vs confirmation answer', async () => {
  const { VoiceContextClassifier, evaluateContextGateDeterministic } = load('src/main/services/voice/VoiceContextClassifier.ts')

  const plainAck = evaluateContextGateDeterministic(
    'понятно',
    [{ role: 'assistant', content: 'Готово, сэр. Я обновил настройки.' }],
    true
  )
  assert.equal(plainAck.addressed, false)
  assert.equal(plainAck.ignoreAsNoise, false)
  assert.equal(plainAck.reason, 'acknowledgement_only')

  const confirmAnswer = evaluateContextGateDeterministic(
    'хорошо',
    [{ role: 'assistant', content: 'Рассказать подробнее?' }],
    true
  )
  assert.equal(confirmAnswer.addressed, true)
  assert.equal(confirmAnswer.ignoreAsNoise, false)
  assert.equal(confirmAnswer.reason, 'acknowledgement_answer')

  const classifier = new VoiceContextClassifier({
    classifyFn: async (_cfg, messages) => {
      const content = messages[1]?.content || ''
      if (content.includes('Рассказать подробнее?')) {
        return '{"addressed":true,"complete":true,"ignoreAsNoise":false,"concise":true,"confidence":0.95}'
      }
      return '{"addressed":false,"complete":true,"ignoreAsNoise":false,"concise":true,"confidence":0.94}'
    }
  })
  const cfg = { router: 'openrouter', apiKey: 'k', baseUrl: 'https://openrouter.ai/api/v1', model: 'm', classifierModel: 'c' }

  const resAck = await classifier.evaluate(
    { transcript: 'понятно', history: [{ role: 'assistant', content: 'Готово, сэр.' }], inFollowUp: true },
    cfg
  )
  assert.equal(resAck.addressed, false)
  assert.equal(resAck.ignoreAsNoise, false)
  assert.equal(resAck.reason, 'acknowledgement_only')

  const resConfirm = await classifier.evaluate(
    { transcript: 'хорошо', history: [{ role: 'assistant', content: 'Рассказать подробнее?' }], inFollowUp: true },
    cfg
  )
  assert.equal(resConfirm.addressed, true)
  assert.equal(resConfirm.ignoreAsNoise, false)
})

test('wake agent presets support Jarvis and Zipply models, display phrases, and phonetic matching', () => {
  const {
    getDefaultVoiceWakePreferences,
    getPresetWakeWords,
    getWakeAgentModelUrl,
    getWakeAgentDisplayPhrase,
    matchWakePhrase
  } = load('src/renderer/src/voice/wakeword-preferences.ts')

  const defaults = getDefaultVoiceWakePreferences()
  assert.equal(defaults.wakeAgent, 'zipply')
  assert.equal(getWakeAgentModelUrl('jarvis'), './models/wakeword/hey_jarvis.onnx')
  assert.equal(getWakeAgentModelUrl('zipply'), './models/wakeword/zipply.onnx')
  assert.equal(getWakeAgentDisplayPhrase('jarvis'), 'Jarvis')
  assert.equal(getWakeAgentDisplayPhrase('zipply'), 'Hey Zipply')

  const jarvisWords = getPresetWakeWords('jarvis')
  assert.equal(matchWakePhrase('Джарвис, какая погода?', jarvisWords).matched, true)
  assert.equal(matchWakePhrase('Hey Jarvis open settings', jarvisWords).commandText, 'open settings')

  const zipplyWords = getPresetWakeWords('zipply')
  assert.equal(matchWakePhrase('Hey Zipply, расскажи анекдот', zipplyWords).matched, true)
  assert.equal(matchWakePhrase('Хей Зипли, привет', zipplyWords).commandText, 'привет')
  assert.equal(matchWakePhrase('Привет Зипли, какая погода?', zipplyWords).matched, true)
  assert.equal(matchWakePhrase('Привет, Джарвис, открой код', jarvisWords).commandText, 'открой код')

  const { isBareZipplyInvocation } = load('src/renderer/src/voice/wakeword-preferences.ts')
  assert.equal(isBareZipplyInvocation('Zipply'), true)
  assert.equal(isBareZipplyInvocation('Зипли'), true)
  assert.equal(isBareZipplyInvocation('Hey Zipply'), false)
  assert.equal(isBareZipplyInvocation('Привет Zipply'), false)
})

test('conversational silence requests stop immediately and micGain / mic quality helpers work cleanly', async () => {
  const { isStopCommandText } = load('src/renderer/src/voice/voice-audio-wakeword.ts')
  const { isDeterministicStopCommand } = load('src/main/services/voice/VoiceIntentRouter.ts')
  const {
    getDefaultVoiceWakePreferences,
    saveVoiceWakePreferences,
    evaluateMicInputQuality
  } = load('src/renderer/src/voice/wakeword-preferences.ts')
  const { VoiceAgent } = load('src/main/services/voice/VoiceAgent.ts')

  assert.equal(isStopCommandText('Ну, в смысле, всё, не говори мне, замолчи.'), true)
  assert.equal(isStopCommandText('Ладно, всё тихо.'), true)
  assert.equal(isDeterministicStopCommand('Ну, в смысле, всё, не говори мне, замолчи.'), true)
  assert.equal(isDeterministicStopCommand('Ладно, всё тихо.'), true)
  assert.equal(isStopCommandText('Почему стало тихо в комнате и кто выключил свет?'), false)

  assert.equal(getDefaultVoiceWakePreferences().micGain, 1.0)
  const saved = saveVoiceWakePreferences({ ...getDefaultVoiceWakePreferences(), micGain: 4.0 })
  assert.equal(saved.micGain, 2.5)
  assert.equal(evaluateMicInputQuality(0.02, false).state, 'idle')
  assert.equal(evaluateMicInputQuality(0.10, true).state, 'quiet')
  assert.equal(evaluateMicInputQuality(0.45, true).state, 'good')
  assert.equal(evaluateMicInputQuality(0.95, true).state, 'loud')

  const leakedTokens = []
  const agent = new VoiceAgent({
    chatFn: async (_cfg, _msgs, _tools, onChunk) => {
      onChunk('[IGN')
      onChunk('ORE]')
      return { content: '[IGNORE]', tool_calls: [] }
    }
  })
  const res = await agent.runTurn({
    transcript: 'всё тихо',
    config: { router: 'openrouter', apiKey: 'k', baseUrl: 'https://openrouter.ai/api/v1', model: 'm' },
    onToken: (t) => leakedTokens.push(t)
  })
  assert.equal(res.ignored, true)
  assert.deepEqual(leakedTokens, [])

  const { isLikelyNonVoiceBurst } = load('src/renderer/src/voice/wakeword-engine.ts')
  const { isLikelySttNoise } = load('src/renderer/src/voice/wakeword-preferences.ts')
  // Sharp cough / desk tap impulse with low VAD must be rejected as non-voice
  const coughFrame = new Float32Array(1280)
  coughFrame[100] = 0.6
  coughFrame[101] = -0.55
  assert.equal(isLikelyNonVoiceBurst(coughFrame, 0.021, 0.6, 0.35), true)
  // Loud non-speech sound (low Silero VAD) must be rejected
  const noiseFrame = new Float32Array(1280).fill(0.03)
  assert.equal(isLikelyNonVoiceBurst(noiseFrame, 0.03, 0.03, 0.25), true)
  // Real speech with high Silero VAD passes cleanly
  assert.equal(isLikelyNonVoiceBurst(noiseFrame, 0.03, 0.06, 0.85), false)
  // STT cough/noise tags are filtered
  assert.equal(isLikelySttNoise('[кашель]'), true)
  assert.equal(isLikelySttNoise('(cough)'), true)
  assert.equal(isLikelySttNoise('кхм'), true)
  assert.equal(isLikelySttNoise('Привет, как дела'), false)
})

test('WakeWordEngine detects bell-shaped [0.65, 0.85, 0.65] streaks, guards stale speech, and allows voiced fricatives', async () => {
  const { WakeWordEngine, isLikelyNonVoiceBurst } = load('src/renderer/src/voice/wakeword-engine.ts')

  // Voiced flat fricative /z/ onset (vad=0.35, zcr>=0.42) must NOT be rejected
  const fricativeFrame = new Float32Array(1280)
  for (let i = 0; i < fricativeFrame.length; i++) {
    fricativeFrame[i] = 0.02 * (i % 3 === 0 ? 1 : -1)
  }
  assert.equal(isLikelyNonVoiceBurst(fricativeFrame, 0.02, 0.025, 0.35), false)
  // Sharp impulse & loud low-VAD noise remain rejected
  const impulseFrame = new Float32Array(1280).fill(0.0005)
  impulseFrame[10] = 0.25
  assert.equal(isLikelyNonVoiceBurst(impulseFrame, 0.007, 0.25, 0.35), true)
  assert.equal(isLikelyNonVoiceBurst(new Float32Array(1280).fill(0.03), 0.03, 0.03, 0.25), true)

  // Bell-shaped [0.65, 0.85, 0.65] must not drop both streaks via mutual reset
  const bellScores = [0.65, 0.85, 0.65]
  let idx = 0
  const bellDetected = []
  const bellBorderline = []
  const bellEngine = new WakeWordEngine({
    runner: {
      ready: true,
      async init() {},
      async processFrame() { return bellScores[idx++] ?? 0 },
      reset() {},
      dispose() {}
    },
    threshold: 0.72,
    borderlineThreshold: 0.45,
    minConsecutiveHits: 2,
    onDetected: (ev) => bellDetected.push(ev),
    onBorderline: (ev) => bellBorderline.push(ev)
  })
  const speech = new Float32Array(1280).fill(0.05)
  for (let i = 0; i < 3; i++) await bellEngine.pushAudio(speech, 0.85)
  assert.equal(bellBorderline.length + bellDetected.length >= 1, true)
  assert.ok(Math.abs((bellBorderline[0] ?? bellDetected[0]).score - 0.85) < 1e-6)

  // Speech older than 6 frames cannot validate a subsequent silence spike
  let staleScore = 0.1
  const staleDetected = []
  const staleEngine = new WakeWordEngine({
    runner: {
      ready: true,
      async init() {},
      async processFrame() { return staleScore },
      reset() {},
      dispose() {}
    },
    threshold: 0.70,
    minConsecutiveHits: 2,
    minActiveSpeechFrames: 2,
    onDetected: (ev) => staleDetected.push(ev)
  })
  await staleEngine.pushAudio(speech, 0.9)
  await staleEngine.pushAudio(speech, 0.9)
  // 6 frames (~0.48 s) of silence clears the 6-frame recent-speech window while 16-frame window still has speech
  for (let i = 0; i < 6; i++) await staleEngine.pushAudio(new Float32Array(1280), 0.05)
  staleScore = 0.95
  for (let i = 0; i < 3; i++) await staleEngine.pushAudio(new Float32Array(1280), 0.05)
  assert.equal(staleDetected.length, 0)
})

test('wakeword-preferences supports editDistance diff-2, Хэй Джарвис, strictZipply Jarvis fuzziness, and agent-scoped prompts', () => {
  const {
    editDistance,
    matchWakePhrase,
    buildDictionaryPrompt,
    buildWakeDetectionPrompt,
    getDefaultVoiceWakePreferences,
    getPresetWakeWords
  } = load('src/renderer/src/voice/wakeword-preferences.ts')

  assert.equal(editDistance('зипли', 'зип'), 2)
  assert.equal(editDistance('джарвис', 'джарви'), 1)

  const jarvisWords = getPresetWakeWords('jarvis')
  const heyRu = matchWakePhrase('Хэй Джарвис', jarvisWords)
  assert.equal(heyRu.matched, true)
  assert.equal(heyRu.commandText, '')

  // strictZipply: true blocks Zipply homophones while still allowing fuzzy Jarvis matches
  assert.equal(matchWakePhrase('Джарвс открой код', jarvisWords, { strictZipply: true }).matched, true)
  assert.equal(matchWakePhrase('Джервис, который час?', jarvisWords, { strictZipply: true }).commandText, 'который час')
  assert.equal(matchWakePhrase('цепли', ['Zipply', 'Зипли'], { strictZipply: true }).matched, false)

  const jarvisPrefs = {
    ...getDefaultVoiceWakePreferences(),
    wakeAgent: 'jarvis',
    wakeWords: ['Jarvis', 'Джарвис'],
    dictionaryWords: ['TypeScript', 'Electron']
  }
  const dictPrompt = buildDictionaryPrompt(jarvisPrefs)
  assert.equal(dictPrompt, 'Jarvis, Джарвис, TypeScript, Electron.')
  assert.equal(dictPrompt.includes('Zipply'), false)

  const probePrompt = buildWakeDetectionPrompt(jarvisPrefs)
  assert.equal(probePrompt.includes('TypeScript'), false)
  assert.equal(probePrompt.includes('Zipply'), false)
  assert.equal(probePrompt.includes('Jarvis'), true)
  assert.equal(probePrompt.includes('Джарвис'), true)
  assert.ok(probePrompt.replace(/\.$/, '').split(',').length <= 10)
})

test('passive STT probe sends wake prompt, preserves ONNX buffer on mismatch, drops bare wake on capture, and keeps micGain after barge-in', async () => {
  const { createVoiceAudioWakeWord } = load('src/renderer/src/voice/voice-audio-wakeword.ts')
  const { getDefaultVoiceWakePreferences, getPresetWakeWords } = load('src/renderer/src/voice/wakeword-preferences.ts')
  const { SpeechRecognitionService } = load('src/main/services/SpeechRecognitionService.ts')

  const previousWindow = global.window
  const previousWorklet = global.AudioWorkletNode
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(global, 'navigator')
  let worklet
  const gainNodes = []
  class MockNode { connect() {} disconnect() {} }
  global.AudioWorkletNode = class extends MockNode {
    constructor() { super(); this.port = {}; worklet = this }
  }
  const track = { stop() {}, getSettings: () => ({ echoCancellation: true }) }
  Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: {
    async getUserMedia() { return { getTracks: () => [track], getAudioTracks: () => [track] } }
  } } })

  const sttRequests = []
  const wakes = []
  const transcripts = []
  const cancelled = []
  let mockSttText = 'случайная фраза'
  let runnerResets = 0
  let mockScore = 0
  let fakeNow = 10_000
  global.window = {
    AudioContext: class {
      constructor() { this.audioWorklet = { addModule: async () => {} } }
      createMediaStreamSource() { return new MockNode() }
      createGain() {
        const g = Object.assign(new MockNode(), { gain: { value: 1 } })
        gainNodes.push(g)
        return g
      }
      async close() {}
    },
    api: { voice: {
      listSttModels: async () => [{ id: 'gigaam-v4', engine: 'onnx-asr', installed: true }],
      transcribe: async (req) => {
        sttRequests.push(req)
        return { text: mockSttText, model: 'gigaam-v4', protocol: 'local_whisper' }
      }
    } }
  }

  const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)) }
  const runner = {
    ready: true,
    async init() {},
    async processFrame() { return mockScore },
    reset() { runnerResets++ },
    dispose() {}
  }

  const jarvisPrefs = {
    ...getDefaultVoiceWakePreferences(),
    wakeAgent: 'jarvis',
    wakeWords: getPresetWakeWords('jarvis'),
    dictionaryWords: ['Kubernetes'],
    customWordsAssist: true,
    antiNoiseVerify: true,
    bargeInEnabled: true
  }
  const adapter = createVoiceAudioWakeWord({
    runner,
    enablePassiveSttProbe: true,
    now: () => fakeNow,
    preferences: jarvisPrefs,
    onWakeWord: (ev) => wakes.push(ev),
    onTranscript: (res) => transcripts.push(res.text),
    onQueryCancelled: (r) => cancelled.push(r)
  })

  try {
    adapter.start()
    await flush()

    // 1. Passive probe sends wake-only prompt and does NOT wipe runner mel/embedding buffers on mismatch
    for (let i = 0; i < 4; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.08) })
    for (let i = 0; i < 3; i++) worklet.port.onmessage({ data: new Float32Array(1280) })
    await flush()
    assert.equal(sttRequests.length, 1)
    assert.ok(sttRequests[0].prompt && sttRequests[0].prompt.includes('Jarvis'))
    assert.equal(sttRequests[0].prompt.includes('Kubernetes'), false)
    assert.equal(runnerResets, 0)
    assert.equal(wakes.length, 0)

    // 2. setAssistantSpeaking(false) preserves runner buffers, and commitHardBargeIn preserves micGainNode
    adapter.setAssistantSpeaking(true)
    assert.equal(runnerResets, 1)
    fakeNow += 300
    for (let i = 0; i < 9; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.06) })
    await flush()
    // After barge-in commit, updating micGain still updates the live micGainNode
    adapter.setPreferences({ ...jarvisPrefs, micGain: 1.75 })
    const micGain = gainNodes.find((g) => g.gain.value === 1.75)
    assert.ok(micGain, 'micGainNode must stay controllable after commitHardBargeIn')

    // Finish the barge-in capture cleanly and reset conversation back to wake listening
    mockSttText = 'стоп'
    for (let i = 0; i < 15; i++) worklet.port.onmessage({ data: new Float32Array(1280) })
    await flush()
    adapter.resetConversation()
    transcripts.length = 0
    cancelled.length = 0

    // 3. Direct wake trigger where post-wake capture only hears bare "Джарвис" drops it instead of forwarding to LLM
    mockScore = 0.95
    fakeNow += 2000
    for (let i = 0; i < 3; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.08) })
    await flush()
    assert.equal(wakes.length, 1)
    mockScore = 0
    mockSttText = 'Джарвис'
    for (let i = 0; i < 3; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.08) })
    for (let i = 0; i < 15; i++) worklet.port.onmessage({ data: new Float32Array(1280) })
    await flush()
    assert.deepEqual(transcripts, [])
    assert.ok(cancelled.includes('aborted'))

    // 4. setAssistantSpeaking(false) does NOT wipe ONNX runner buffers
    const resetsBeforeEndTts = runnerResets
    adapter.setAssistantSpeaking(true)
    assert.equal(runnerResets, resetsBeforeEndTts + 1)
    adapter.setAssistantSpeaking(false)
    assert.equal(runnerResets, resetsBeforeEndTts + 1)

    // 5. SpeechRecognitionService falls back to installed local model when voiceProvider === 'local' without preferLocal
    const localModelsCalled = []
    const localOnlyService = new SpeechRecognitionService(
      () => ({
        router: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: '',
        voiceProvider: 'local',
        voiceModel: 'missing-model'
      }),
      {
        isModelInstalled: () => false,
        listModels: () => [{ id: 'gigaam-v4', installed: true }],
        transcribeWav: async (_buf, model) => {
          localModelsCalled.push(model)
          return { text: 'тест', model, protocol: 'local_whisper' }
        }
      }
    )
    const res = await localOnlyService.transcribeWav(Buffer.alloc(48))
    assert.deepEqual(localModelsCalled, ['gigaam-v4'])
    assert.equal(res.text, 'тест')
  } finally {
    adapter.dispose()
    global.window = previousWindow
    global.AudioWorkletNode = previousWorklet
    if (navigatorDescriptor) Object.defineProperty(global, 'navigator', navigatorDescriptor)
    else delete global.navigator
  }
})

test('trustOnDetected accepts strong onDetected on short/empty STT and calibrator parameterizes Jarvis aliases', async () => {
  const { createVoiceAudioWakeWord } = load('src/renderer/src/voice/voice-audio-wakeword.ts')
  const { getDefaultVoiceWakePreferences, getPresetWakeWords } = load('src/renderer/src/voice/wakeword-preferences.ts')
  const {
    CALIBRATION_STEPS,
    computeCalibrationProfile,
    evaluateCalibrationTake,
    matchesZipplyTranscript
  } = load('src/renderer/src/voice/personal-wake-calibrator.ts')

  assert.equal(matchesZipplyTranscript('Джервис', 'jarvis'), true)
  assert.equal(matchesZipplyTranscript('Зипли', 'jarvis'), false)

  const jarvisAccept = evaluateCalibrationTake({
    spec: CALIBRATION_STEPS[0],
    wakeAgent: 'jarvis',
    started: true,
    speechFrames: 6,
    clippedFrames: 0,
    speechPeakRms: 0.025,
    speechPeakHighBand: 0.008,
    speechPeakVad: 0.85,
    baselineNoiseRms: 0.0015,
    baselineHighBandRms: 0.0008,
    peakScore: 0.14,
    hitsAboveBorderline: 0,
    transcript: 'Джарвиз',
    hasLocalStt: true
  })
  assert.equal(jarvisAccept.accepted, true)

  const jarvisReject = evaluateCalibrationTake({
    spec: CALIBRATION_STEPS[0],
    wakeAgent: 'jarvis',
    started: true,
    speechFrames: 6,
    clippedFrames: 0,
    speechPeakRms: 0.025,
    speechPeakHighBand: 0.008,
    speechPeakVad: 0.85,
    baselineNoiseRms: 0.0015,
    baselineHighBandRms: 0.0008,
    peakScore: 0.14,
    hitsAboveBorderline: 0,
    transcript: 'Зипли',
    hasLocalStt: true
  })
  assert.equal(jarvisReject.accepted, false)
  assert.equal(jarvisReject.reason, 'wrong_phrase')

  const jarvisProfile = computeCalibrationProfile(
    [
      { peakScore: 0.72, hitsAboveBorderline: 2, speechRms: 0.03, noiseRms: 0.001, transcript: 'Джервис' },
      { peakScore: 0.74, hitsAboveBorderline: 2, speechRms: 0.03, noiseRms: 0.001, transcript: 'земли' }
    ],
    1000,
    'jarvis'
  )
  assert.equal(jarvisProfile.learnedAliases.includes('джервис'), true)
  assert.equal(jarvisProfile.learnedAliases.includes('земли'), false)

  const previousWindow = global.window
  const previousWorklet = global.AudioWorkletNode
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(global, 'navigator')
  let worklet
  class MockNode { connect() {} disconnect() {} }
  global.AudioWorkletNode = class extends MockNode {
    constructor() { super(); this.port = {}; worklet = this }
  }
  const track = { stop() {}, getSettings: () => ({ echoCancellation: true }) }
  Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: {
    async getUserMedia() { return { getTracks: () => [track], getAudioTracks: () => [track] } }
  } } })

  let mockSttText = ''
  let mockScore = 0.82
  let fakeNow = 20_000
  const wakes = []
  global.window = {
    AudioContext: class {
      constructor() { this.audioWorklet = { addModule: async () => {} } }
      createMediaStreamSource() { return new MockNode() }
      createGain() { return Object.assign(new MockNode(), { gain: { value: 1 } }) }
      async close() {}
    },
    api: { voice: {
      listSttModels: async () => [{ id: 'gigaam-v4', engine: 'onnx-asr', installed: true }],
      transcribe: async () => ({ text: mockSttText, model: 'gigaam-v4', protocol: 'local_whisper' })
    } }
  }
  const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)) }
  const adapter = createVoiceAudioWakeWord({
    runner: { ready: true, async init() {}, async processFrame() { return mockScore }, reset() {}, dispose() {} },
    enablePassiveSttProbe: false,
    now: () => fakeNow,
    preferences: { ...getDefaultVoiceWakePreferences(), wakeAgent: 'jarvis', wakeWords: getPresetWakeWords('jarvis'), antiNoiseVerify: true },
    onWakeWord: (ev) => wakes.push(ev)
  })
  try {
    adapter.start()
    await flush()
    // 0.82 >= balanced threshold (0.72) + 0.08 -> not discarded when GigaAM returns ""
    for (let i = 0; i < 3; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.06) })
    await flush()
    assert.equal(wakes.length, 1)

    // 0.74 with short distorted 1-word STT -> not discarded
    adapter.resetConversation()
    fakeNow += 2000
    mockScore = 0.74
    mockSttText = 'жарб'
    for (let i = 0; i < 3; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.06) })
    await flush()
    assert.equal(wakes.length, 2)
  } finally {
    adapter.dispose()
    global.window = previousWindow
    global.AudioWorkletNode = previousWorklet
    if (navigatorDescriptor) Object.defineProperty(global, 'navigator', navigatorDescriptor)
    else delete global.navigator
  }
})

test('farewell phrases dismiss cleanly across standalone/follow-up/router and startMicMonitor survives frame gaps', async () => {
  const { isStandaloneFarewellCommand, isFollowUpFarewell } = load('src/renderer/src/voice/wakeword-preferences.ts')
  const { VoiceIntentRouter, isDeterministicFarewellCommand } = load('src/main/services/voice/VoiceIntentRouter.ts')

  for (const phrase of [
    'Пока',
    'Ладно, всё, пока, Джарвис',
    'До свидания',
    'Увидимся!',
    'Спокойной ночи',
    'На сегодня всё',
    'Goodbye'
  ]) {
    assert.equal(isStandaloneFarewellCommand(phrase), true, `Expected standalone farewell: ${phrase}`)
    assert.equal(isFollowUpFarewell(phrase), true, `Expected follow-up farewell: ${phrase}`)
    assert.equal(isDeterministicFarewellCommand(phrase), true, `Expected deterministic farewell: ${phrase}`)
  }

  for (const nonFarewell of [
    'пока не забыл, открой терминал',
    'расскажи пока про физику',
    'что пока происходит в проекте'
  ]) {
    assert.equal(isStandaloneFarewellCommand(nonFarewell), false, `False farewell: ${nonFarewell}`)
    assert.equal(isDeterministicFarewellCommand(nonFarewell), false, `False deterministic farewell: ${nonFarewell}`)
  }

  let llmCalls = 0
  const router = new VoiceIntentRouter({
    classifyFn: async () => {
      llmCalls++
      return { content: '{"route":"quick_qa","confidence":0.9}', reasoningContent: '', toolCalls: [], status: 'completed' }
    }
  })
  const byeRoute = await router.classify({
    transcript: 'Ладно, пока',
    config: { router: 'openrouter', apiKey: 'k', baseUrl: 'https://openrouter.ai/api/v1', model: 'm' }
  })
  assert.equal(byeRoute.route, 'stop')
  assert.equal(llmCalls, 0)

  const { createVoiceCalibrationSession } = load('src/renderer/src/voice/personal-wake-calibrator.ts')
  const prevWin = global.window
  const prevWorklet = global.AudioWorkletNode
  const navDesc = Object.getOwnPropertyDescriptor(global, 'navigator')
  let worklet
  let resumeCalls = 0
  class MockNode { connect() {} disconnect() {} }
  global.AudioWorkletNode = class extends MockNode {
    constructor() { super(); this.port = {}; worklet = this }
  }
  const track = { stop() {}, getSettings: () => ({ echoCancellation: true }) }
  Object.defineProperty(global, 'navigator', {
    configurable: true,
    value: { mediaDevices: { async getUserMedia() { return { getTracks: () => [track], getAudioTracks: () => [track] } } } }
  })
  let gainNode
  global.window = {
    AudioContext: class {
      constructor() {
        this.state = 'suspended'
        this.audioWorklet = { addModule: async () => {} }
      }
      async resume() { resumeCalls++; this.state = 'running' }
      createMediaStreamSource() { return new MockNode() }
      createGain() {
        const g = Object.assign(new MockNode(), { gain: { value: 1 } })
        if (!gainNode) gainNode = g
        return g
      }
      async close() {}
    }
  }

  const session = createVoiceCalibrationSession()
  const ac = new AbortController()
  const levels = []
  try {
    const monitorPromise = session.startMicMonitor((level, speechActive, bars) => {
      levels.push({ level, speechActive, barCount: bars?.length ?? 0 })
      if (levels.length >= 1) ac.abort()
    }, ac.signal)

    // Delay past the 400ms nextFrame timeout to ensure startMicMonitor does not break on silence/startup gaps
    await new Promise((r) => setTimeout(r, 460))
    worklet.port.onmessage({ data: new Float32Array(1280).fill(0.05) })
    await monitorPromise

    assert.equal(levels.length >= 1, true)
    assert.equal(levels[0].speechActive, true)
    assert.equal(levels[0].barCount, 16)
    assert.equal(resumeCalls >= 1, true)
  } finally {
    ac.abort()
    await session.dispose()
    global.window = prevWin
    global.AudioWorkletNode = prevWorklet
    if (navDesc) Object.defineProperty(global, 'navigator', navDesc)
    else delete global.navigator
  }
})

test('VoiceTtsPlayer coalesces queued PCM chunks, applies underrun de-click fade, and micGain scales barge-in threshold', async () => {
  const { createVoiceTtsPlayer } = load('src/renderer/src/voice/voice-tts-player.ts')
  const { SentenceChunker } = load('src/main/services/voice/VoiceTextNormalizer.ts')
  const { extractWhisperMel8s } = load('src/renderer/src/voice/whisper-mel.ts')
  const { buildCalibrationPreviewAudio } = load('src/renderer/src/voice/personal-wake-calibrator.ts')
  const { createVoiceAudioWakeWord } = load('src/renderer/src/voice/voice-audio-wakeword.ts')
  const { getDefaultVoiceWakePreferences } = load('src/renderer/src/voice/wakeword-preferences.ts')

  // 1) Short 3-word opener does not get severed mid-phrase by fastFirstClause
  const chunker = new SentenceChunker({ fastFirstClause: true })
  assert.deepEqual(chunker.push('Хорошо, я посмотрю, '), [])
  assert.deepEqual(chunker.flush(), ['Хорошо, я посмотрю,'])

  // 2) Calibration preview audio fades edges softly to avoid start/end click
  const prevOut = buildCalibrationPreviewAudio([new Float32Array(1280).fill(0.4)], false)
  assert.equal(prevOut.previewAudio[0], 0)
  assert.equal(prevOut.previewAudio[prevOut.previewAudio.length - 1], 0)
  assert.ok(Math.abs(prevOut.previewAudio[400] - 0.4) < 1e-4)

  // 3) Mixed-radix extractWhisperMel8s produces expected bounded [80, 800] log-mel features
  const tone = new Float32Array(16000)
  for (let i = 0; i < tone.length; i++) tone[i] = Math.sin(i * 0.08) * 0.15
  const mel = extractWhisperMel8s(tone)
  assert.equal(mel.length, 80 * 800)
  assert.equal(mel.every(v => Number.isFinite(v)), true)

  // 4) VoiceTtsPlayer coalesces contiguous PCM chunks + recovers from underruns with jitter cushion and edge fade-in
  const previousWindow = global.window
  const startedSources = []
  let mockTime = 1.0
  global.window = {
    AudioContext: class {
      constructor() { this.state = 'running'; this.destination = {} }
      get currentTime() { return mockTime }
      createGain() {
        return {
          gain: { value: 1, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} },
          connect() {}, disconnect() {}
        }
      }
      createBuffer(_ch, len, sr) {
        const data = new Float32Array(len)
        return { sampleRate: sr, length: len, duration: len / sr, getChannelData: () => data }
      }
      createBufferSource() {
        const src = {
          buffer: null,
          onended: null,
          connect() {},
          disconnect() {},
          start(when) { startedSources.push({ when, buffer: this.buffer }) },
          stop() {}
        }
        return src
      }
      async resume() { this.state = 'running' }
      async close() {}
    }
  }
  const makePcmBase64 = (sampleCount, val = 10000) => {
    const buf = new ArrayBuffer(sampleCount * 2)
    const view = new DataView(buf)
    for (let i = 0; i < sampleCount; i++) view.setInt16(i * 2, val, true)
    return Buffer.from(buf).toString('base64')
  }
  const player = createVoiceTtsPlayer()
  try {
    // Queue 2 chunks immediately before drain -> should coalesce into 1 buffer with >= 50ms initial jitter lead + fade-in
    player.enqueueChunk({ turnId: 't-smooth', seq: 0, mimeType: 'audio/pcm;rate=24000', audioBase64: makePcmBase64(1024) })
    player.enqueueChunk({ turnId: 't-smooth', seq: 1, mimeType: 'audio/pcm;rate=24000', audioBase64: makePcmBase64(1024) })
    for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r))
    assert.equal(startedSources.length, 1)
    assert.equal(startedSources[0].buffer.length, 2048)
    assert.ok(startedSources[0].when >= 1.05, `Expected >=50ms jitter lead, got ${startedSources[0].when}`)
    assert.equal(startedSources[0].buffer.getChannelData(0)[0], 0)

    // Simulate continuous next chunk while clock is still behind nextStartTime -> zero gap, no mid-word fade dip
    const prevEnd = startedSources[0].when + startedSources[0].buffer.duration
    player.enqueueChunk({ turnId: 't-smooth', seq: 2, mimeType: 'audio/pcm;rate=24000', audioBase64: makePcmBase64(1024) })
    for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r))
    assert.equal(startedSources.length, 2)
    assert.ok(Math.abs(startedSources[1].when - prevEnd) < 1e-6)
    assert.ok(startedSources[1].buffer.getChannelData(0)[0] > 0.25)

    // Simulate network stall / underrun (currentTime jumps past prevEnd) -> adds recovery cushion + fade-in
    mockTime = prevEnd + 0.3
    player.enqueueChunk({ turnId: 't-smooth', seq: 3, mimeType: 'audio/pcm;rate=24000', audioBase64: makePcmBase64(1024) })
    for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r))
    assert.equal(startedSources.length, 3)
    assert.ok(startedSources[2].when >= mockTime + 0.06)
    assert.equal(startedSources[2].buffer.getChannelData(0)[0], 0)
  } finally {
    player.dispose()
    global.window = previousWindow
  }

  // 5) With micGain=2.0, moderate echo (0.032) does NOT trigger false loudShout barge-in duck
  const prevWin2 = global.window
  const prevWorklet2 = global.AudioWorkletNode
  const navDesc2 = Object.getOwnPropertyDescriptor(global, 'navigator')
  let worklet2
  let fakeNow = 1000
  let ducks = 0
  class MockNode { connect() {} disconnect() {} }
  global.AudioWorkletNode = class extends MockNode {
    constructor() { super(); this.port = {}; worklet2 = this }
  }
  const track2 = { stop() {}, getSettings: () => ({ echoCancellation: true }) }
  Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: {
    async getUserMedia() { return { getTracks: () => [track2], getAudioTracks: () => [track2] } }
  } } })
  global.window = {
    AudioContext: class {
      constructor() { this.audioWorklet = { addModule: async () => {} } }
      createMediaStreamSource() { return new MockNode() }
      createGain() { return Object.assign(new MockNode(), { gain: { value: 1 } }) }
      async close() {}
    }
  }
  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r)) }
  const adapter = createVoiceAudioWakeWord({
    runner: { ready: true, async init() {}, async processFrame() { return 0 }, reset() {}, dispose() {} },
    now: () => fakeNow,
    preferences: { ...getDefaultVoiceWakePreferences(), bargeInEnabled: true, micGain: 2.0 },
    onBargeInDuck: () => { ducks++ }
  })
  try {
    adapter.start()
    await flush()
    adapter.setAssistantSpeaking(true)
    fakeNow += 350
    // 2 frames @ 0.025 (scaled by micGain=2.0 -> below 0.03*2.0 loudShout and below 3 frames) must NOT duck
    for (let i = 0; i < 2; i++) worklet2.port.onmessage({ data: new Float32Array(1280).fill(0.025) })
    await flush()
    assert.equal(ducks, 0)
  } finally {
    adapter.dispose()
    global.window = prevWin2
    global.AudioWorkletNode = prevWorklet2
    if (navDesc2) Object.defineProperty(global, 'navigator', navDesc2)
    else delete global.navigator
  }
})
