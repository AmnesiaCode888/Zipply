const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file) {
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
  m._compile(out.outputFiles[0].text, m.filename)
  return m.exports
}

test('voice state store starts idle, activates/deactivates adapter cleanly, and toggles controls', () => {
  const { createVoiceAudioStub } = load('src/renderer/src/voice/voice-audio-stub.ts')
  const { createVoiceStateStore } = load('src/renderer/src/voice/voice-state.ts')

  const adapter = createVoiceAudioStub()
  const store = createVoiceStateStore(adapter)

  assert.equal(adapter.isRunning(), false)
  assert.equal(store.getState().active, false)
  assert.equal(store.getState().headline, 'Привет, я zipply')
  assert.equal(store.getState().status, 'listening')

  store.activate()
  assert.equal(adapter.isRunning(), true)
  assert.equal(store.getState().active, true)

  store.toggleMic()
  assert.equal(store.getState().micMuted, true)
  assert.equal(store.getState().status, 'muted')
  assert.equal(store.getState().subline, 'Микрофон выключен')
  assert.equal(adapter.getSnapshot().micMuted, true)

  store.toggleSpeaker()
  assert.equal(store.getState().speakerMuted, true)
  assert.equal(store.getState().subline, 'Микрофон и звук выключены')
  assert.equal(adapter.getSnapshot().speakerMuted, true)

  store.toggleMic()
  assert.equal(store.getState().micMuted, false)
  assert.equal(store.getState().status, 'listening')
  assert.equal(store.getState().subline, 'Слушаю · звук ответа выключен')

  store.setInputMode('ptt')
  assert.equal(store.getState().status, 'ptt-ready')
  store.setPttPressed(true)
  assert.equal(store.getState().status, 'listening')
  assert.equal(store.getState().headline, 'Слушаю…')

  store.deactivate()
  assert.equal(adapter.isRunning(), false)
  assert.equal(store.getState().active, false)
  assert.equal(store.getState().pttPressed, false)

  store.activate()
  store.toggleCaptions()
  assert.equal(store.getState().captionsOpen, true)
  store.resetSession()
  assert.equal(store.getState().captionsOpen, false)
  assert.equal(store.getState().speakerMuted, false)
  assert.equal(store.getState().inputMode, 'vad')

  store.dispose()
  assert.equal(adapter.isRunning(), false)
})

test('ptt press is ignored when inactive or muted', () => {
  const { createVoiceAudioStub } = load('src/renderer/src/voice/voice-audio-stub.ts')
  const { createVoiceStateStore } = load('src/renderer/src/voice/voice-state.ts')

  const store = createVoiceStateStore(createVoiceAudioStub())
  store.setInputMode('ptt')
  store.setPttPressed(true)
  assert.equal(store.getState().pttPressed, false)

  store.activate()
  store.toggleMic()
  store.setPttPressed(true)
  assert.equal(store.getState().pttPressed, false)
})
