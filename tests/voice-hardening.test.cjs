const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const EventEmitter = require('node:events')
const Module = require('node:module')
const path = require('node:path')

function load(file, mocks = {}) {
  const result = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  const origLoad = Module._load
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request]
    return origLoad.call(this, request, parent, isMain)
  }
  try {
    mod._compile(result.outputFiles[0].text, mod.filename)
  } finally {
    Module._load = origLoad
  }
  return mod.exports
}

test('validateVoiceTurnStartRequest preserves concise boolean and ignores invalid concise types', () => {
  const { validateVoiceTurnStartRequest } = load('src/main/ipc/VoiceAssistantIpcHandler.ts', {
    electron: { ipcMain: {} }
  })

  const withTrue = validateVoiceTurnStartRequest({ turnId: 't1', transcript: 'hi', concise: true })
  assert.equal(withTrue.concise, true)

  const withFalse = validateVoiceTurnStartRequest({ turnId: 't2', transcript: 'hi', concise: false })
  assert.equal(withFalse.concise, false)

  const withInvalid = validateVoiceTurnStartRequest({ turnId: 't3', transcript: 'hi', concise: 'yes' })
  assert.equal(withInvalid.concise, undefined)
})

test('VoiceOverlayWindow CSS has balanced braces inside @media reduced-motion and detaches mainWindow listeners on dispose', async () => {
  let loadedHtml = ''
  class FakeBrowserWindow extends EventEmitter {
    constructor() {
      super()
      this.destroyed = false
      this.visible = false
      this.webContents = new EventEmitter()
      this.webContents.setWindowOpenHandler = () => {}
      this.webContents.executeJavaScript = async () => {}
    }
    setAlwaysOnTop() {}
    setIgnoreMouseEvents() {}
    setBounds() {}
    isVisible() { return this.visible }
    showInactive() { this.visible = true }
    hide() { this.visible = false }
    isDestroyed() { return this.destroyed }
    destroy() { this.destroyed = true }
    async loadURL(url) {
      loadedHtml = decodeURIComponent(url.replace(/^data:text\/html;charset=utf-8,/, ''))
    }
  }

  const electronMock = {
    BrowserWindow: FakeBrowserWindow,
    screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }) }
  }
  const { VoiceOverlayWindow } = load('src/main/services/VoiceOverlayWindow.ts', { electron: electronMock })

  const overlay = new VoiceOverlayWindow(() => mainWin, { getMainSection: () => 'workspace' })
  const mainWin = new FakeBrowserWindow()
  mainWin.isMinimized = () => true

  overlay.attachMainWindow(mainWin)
  assert.equal(mainWin.listenerCount('focus'), 1)
  assert.equal(mainWin.listenerCount('restore'), 1)
  assert.equal(mainWin.listenerCount('show'), 1)
  assert.equal(mainWin.listenerCount('closed'), 1)

  const prevEnv = process.env.NODE_ENV
  process.env.NODE_ENV = 'development'
  try {
    overlay.update({ phase: 'thinking', queryText: 'test' })
  } finally {
    process.env.NODE_ENV = prevEnv
  }

  const styleMatch = loadedHtml.match(/<style>([\s\S]*?)<\/style>/)
  assert.ok(styleMatch, 'overlay must include <style>')
  const css = styleMatch[1]
  const openCount = (css.match(/\{/g) || []).length
  const closeCount = (css.match(/\}/g) || []).length
  assert.equal(openCount, closeCount, `CSS brace mismatch: ${openCount} '{' vs ${closeCount} '}'`)

  const mediaIdx = css.indexOf('@media (prefers-reduced-motion: reduce)')
  assert.ok(mediaIdx >= 0)
  const beforeMedia = css.slice(0, mediaIdx)
  assert.equal(beforeMedia.includes('.dots span {\n      animation: none'), false)

  overlay.dispose()
  assert.equal(mainWin.listenerCount('focus'), 0)
  assert.equal(mainWin.listenerCount('restore'), 0)
  assert.equal(mainWin.listenerCount('show'), 0)
  assert.equal(mainWin.listenerCount('closed'), 0)
})

test('ONNX voice runners release late sessions and stay unready if disposed during init', async () => {
  const deferreds = []
  let releasedCount = 0

  const makeSession = () => ({
    inputNames: ['input'],
    outputNames: ['output'],
    run: async () => ({ output: { data: new Float32Array(1) } }),
    release: async () => {
      releasedCount++
    }
  })

  const ortMock = {
    env: { wasm: { wasmPaths: '', numThreads: 1, proxy: false } },
    Tensor: class FakeTensor {
      constructor(type, data, dims) {
        this.type = type
        this.data = data
        this.dims = dims
      }
    },
    InferenceSession: {
      create: () =>
        new Promise((resolve) => {
          deferreds.push(() => resolve(makeSession()))
        })
    }
  }

  const { SileroVadRunner } = load('src/renderer/src/voice/silero-vad-runner.ts', { 'onnxruntime-web': ortMock })
  const { SmartTurnRunner } = load('src/renderer/src/voice/smart-turn-runner.ts', { 'onnxruntime-web': ortMock })
  const { WakeWordOnnxRunner } = load('src/renderer/src/voice/wakeword-onnx-runner.ts', { 'onnxruntime-web': ortMock })
  const { SpeakerVerifier } = load('src/renderer/src/voice/speaker-verifier.ts', { 'onnxruntime-web': ortMock })

  // 1. SileroVadRunner
  const vad = new SileroVadRunner({ modelUrl: 'vad.onnx', wasmPaths: '/ort/' })
  const vadInit = vad.init()
  await vad.dispose()
  while (deferreds.length) deferreds.shift()()
  await vadInit.catch(() => {})
  assert.equal(vad.ready, false)

  // 2. SmartTurnRunner
  const turn = new SmartTurnRunner({ modelUrl: 'turn.onnx', wasmPaths: '/ort/' })
  const turnInit = turn.init()
  await turn.dispose()
  while (deferreds.length) deferreds.shift()()
  assert.equal(await turnInit, false)
  assert.equal(turn.ready, false)

  // 3. WakeWordOnnxRunner
  const ww = new WakeWordOnnxRunner({ melspecUrl: 'm.onnx', embeddingUrl: 'e.onnx', classifierUrl: 'c.onnx', wasmPaths: '/ort/' })
  const wwInit = ww.init()
  await ww.dispose()
  while (deferreds.length) deferreds.shift()()
  await wwInit.catch(() => {})
  assert.equal(ww.ready, false)

  // 4. SpeakerVerifier
  const prevWin = global.window
  global.window = {
    api: { voice: { readSpeakerModelBytes: async () => new Uint8Array(2048) } }
  }
  try {
    const sv = new SpeakerVerifier()
    const svInit = sv.init()
    await new Promise((r) => setTimeout(r, 0))
    await sv.dispose()
    while (deferreds.length) deferreds.shift()()
    assert.equal(await svInit, false)
    assert.equal(sv.ready, false)
  } finally {
    global.window = prevWin
  }

  // 1 (Silero) + 1 (SmartTurn) + 3 (WakeWord) + 1 (SpeakerVerifier) = 6 released sessions
  assert.equal(releasedCount, 6)
})


test('WakeWordOnnxRunner tolerates dispose mid-baseline embedding and cancels superseded setClassifierUrl races', async () => {
  const releaseLog = []
  let clsCount = 0
  const clsResolvers = []
  let embResolve
  let released = 0

  const makeCls = (tag) => {
    const id = ++clsCount
    return {
      id,
      tag,
      inputNames: ['input'],
      outputNames: ['output'],
      run: async () => ({ output: { data: new Float32Array([0.1]) } }),
      release: async () => { released++; releaseLog.push(tag) }
    }
  }

  const ortMock = {
    env: { wasm: { wasmPaths: '', numThreads: 1, proxy: false } },
    Tensor: class { constructor(t, d, dims) { this.type = t; this.data = d; this.dims = dims } },
    InferenceSession: {
      create: async (url) => {
        if (url === 'cls-a.onnx' || url === 'cls-b.onnx') {
          return new Promise((resolve) => {
            clsResolvers.push({ url, resolve: () => resolve(makeCls(url)) })
          })
        }
        if (url === 'e.onnx') {
          return {
            inputNames: ['input_1'],
            outputNames: ['emb'],
            run: () => new Promise((_resolve, reject) => { embResolve = () => reject(new Error('session released during run')) }),
            release: async () => { released++ }
          }
        }
        return makeCls(url)
      }
    }
  }

  const { WakeWordOnnxRunner } = load('src/renderer/src/voice/wakeword-onnx-runner.ts', { 'onnxruntime-web': ortMock })

  // Case 1: dispose called while baseline computeLatestEmbedding() run() is in flight
  const ww1 = new WakeWordOnnxRunner({ melspecUrl: 'm.onnx', embeddingUrl: 'e.onnx', classifierUrl: 'c.onnx', wasmPaths: '/ort/' })
  const p1 = ww1.init()
  await new Promise((r) => setTimeout(r, 10))
  await ww1.dispose()
  embResolve?.()
  await p1
  assert.equal(ww1.ready, false)

  // Case 2: concurrent setClassifierUrl(a) then setClassifierUrl(b) where a resolves LAST -> a must be released, b stays active
  const ww2 = new WakeWordOnnxRunner({ melspecUrl: 'm.onnx', embeddingUrl: 'm2.onnx', classifierUrl: 'c2.onnx', wasmPaths: '/ort/' })
  const ortReady = ortMock.InferenceSession.create
  ortMock.InferenceSession.create = async (url) => {
    if (url === 'cls-a.onnx' || url === 'cls-b.onnx') {
      return new Promise((resolve) => {
        clsResolvers.push({ url, resolve: () => resolve(makeCls(url)) })
      })
    }
    return {
      inputNames: ['input_1'],
      outputNames: ['emb'],
      run: async () => ({ emb: { data: new Float32Array(96) } }),
      release: async () => { released++; releaseLog.push(url) }
    }
  }
  await ww2.init()
  const setA = ww2.setClassifierUrl('cls-a.onnx')
  await new Promise((r) => setTimeout(r, 5))
  const setB = ww2.setClassifierUrl('cls-b.onnx')
  await new Promise((r) => setTimeout(r, 10))
  // Resolve B first, then A late!
  clsResolvers.find(r => r.url === 'cls-b.onnx').resolve()
  await setB
  clsResolvers.find(r => r.url === 'cls-a.onnx').resolve()
  await setA
  assert.equal(releaseLog.includes('cls-a.onnx'), true, 'stale cls-a must be released')
  assert.equal(releaseLog.includes('cls-b.onnx'), false, 'latest cls-b must remain active')
  ortMock.InferenceSession.create = ortReady
  await ww2.dispose()
})
