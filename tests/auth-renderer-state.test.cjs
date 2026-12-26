const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file) {
  const built = buildSync({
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
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('settingsService handles local guest defaults without OpenRouter and saves active model/voice model cleanly', async () => {
  const store = new Map()
  global.localStorage = {
    getItem: k => store.has(k) ? store.get(k) : null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
    get length() { return store.size },
    key: i => Array.from(store.keys())[i] ?? null
  }
  const {
    loadRouterStatus,
    saveRouterSettings,
    saveActiveModel,
    saveVoiceModel
  } = load('src/renderer/src/services/settingsService.ts')

  const initial = await loadRouterStatus()
  assert.equal(initial.authMode, 'guest')
  assert.equal(initial.baseUrl, '')

  const saved = await saveRouterSettings({
    authMode: 'guest',
    baseUrl: 'http://localhost:11434/v1/',
    apiMode: 'responses',
    model: 'qwen2.5-coder:32b',
    fastModel: 'qwen2.5:3b',
    classifierModel: 'qwen2.5:3b',
    embeddingModel: 'nomic-embed-text',
    voiceModel: 'gigaam-v3'
  })
  assert.equal(saved.authMode, 'guest')
  assert.equal(saved.baseUrl, 'http://localhost:11434/v1')
  assert.equal(saved.model, 'qwen2.5-coder:32b')

  const afterModel = await saveActiveModel('deepseek-coder-v2', 'high')
  assert.equal(afterModel.model, 'deepseek-coder-v2')
  assert.equal(afterModel.reasoningEffort, 'high')

  const afterVoice = await saveVoiceModel('gigaam-v4')
  assert.equal(afterVoice.voiceModel, 'gigaam-v4')
  delete global.localStorage
})

test('authService returns guest fallback without Electron API and manages blob avatar lifecycle safely', async () => {
  const { loadAuthState, resolveAuthAvatarUrl } = load('src/renderer/src/services/authService.ts')

  const fallback = await loadAuthState()
  assert.equal(fallback.authMode, 'guest')
  assert.equal(fallback.sessionStatus, 'signed_out')

  const revoked = []
  let seq = 0
  const origCreate = URL.createObjectURL
  const origRevoke = URL.revokeObjectURL
  URL.createObjectURL = () => `blob:mock-${++seq}`
  URL.revokeObjectURL = url => { revoked.push(url) }
  global.window = {
    api: {
      auth: {
        getState: async () => ({
          authMode: 'zipply',
          sessionStatus: 'authenticated',
          profile: {
            id: 'u1',
            displayName: 'Alex',
            username: 'alex',
            email: null,
            hasTelegramLinked: true,
            hasGoogleLinked: false,
            avatarUrl: '/api/auth/me/avatar'
          },
          avatarVersion: 1,
          limits: null,
          models: [],
          modelsFetchedAt: null,
          lastError: null
        }),
        getAvatar: async () => ({ profileId: 'u1', bytes: new Uint8Array([137, 80, 78, 71]), mimeType: 'image/png' })
      }
    }
  }

  try {
    const authState = await loadAuthState()
    assert.equal(authState.authMode, 'zipply')
    const url1 = await resolveAuthAvatarUrl(authState)
    assert.equal(url1, 'blob:mock-1')

    const url2 = await resolveAuthAvatarUrl({ ...authState, avatarVersion: 2 })
    assert.equal(url2, 'blob:mock-2')
    assert.deepEqual(revoked, ['blob:mock-1'])

    window.api.auth.getAvatar = async () => null
    const clearedOnEmpty = await resolveAuthAvatarUrl({ ...authState, avatarVersion: 3 })
    assert.equal(clearedOnEmpty, null)
    const stillCleared = await resolveAuthAvatarUrl({ ...authState, avatarVersion: 3 })
    assert.equal(stillCleared, null)
    assert.deepEqual(revoked, ['blob:mock-1', 'blob:mock-2'])

    const cleared = await resolveAuthAvatarUrl({ ...authState, sessionStatus: 'signed_out' })
    assert.equal(cleared, null)
    assert.deepEqual(revoked, ['blob:mock-1', 'blob:mock-2'])
  } finally {
    delete global.window
    URL.createObjectURL = origCreate
    URL.revokeObjectURL = origRevoke
  }
})

test('avatars are isolated across accounts, guest mode, failed requests and delayed IPC replies', async t => {
  const { bindAuthAvatar, resolveAuthAvatarUrl } = load('src/renderer/src/services/authService.ts')
  const image = { src: 'file:///default-avatar.svg', addEventListener(type, cb) { this[type] = cb } }
  const bind = bindAuthAvatar(image)
  const state = id => ({ authMode: 'zipply', sessionStatus: 'authenticated', avatarVersion: 1,
    profile: { id, avatarUrl: '/api/auth/me/avatar' } })
  const photo = id => ({ profileId: id, bytes: Uint8Array.of(1,2,3), mimeType: 'image/png' })
  const auth = { getState: async () => state('a'), getAvatar: async () => photo('a') }
  global.window = { api: { auth } }
  t.after(() => { delete global.window })
  const flush = () => new Promise(resolve => setImmediate(resolve))

  bind(state('a'))
  await flush()
  assert.match(image.src, /^blob:/)
  const original = image.src
  auth.getAvatar = async () => { throw new Error('unavailable') }
  bind(state('b'))
  assert.equal(image.src, 'file:///default-avatar.svg')
  await flush()
  assert.equal(image.src, 'file:///default-avatar.svg')
  auth.getAvatar = async () => photo('a')
  assert.equal(await resolveAuthAvatarUrl(state('b')), null)

  let finish
  auth.getAvatar = () => new Promise(resolve => { finish = resolve })
  bind(state('a'))
  auth.getAvatar = async () => photo('b')
  bind(state('b'))
  await flush()
  const fresh = image.src
  assert.match(fresh, /^blob:/)
  assert.notEqual(fresh, original)
  finish(photo('a'))
  await flush()
  assert.equal(image.src, fresh)
  image.error()
  assert.equal(image.src, 'file:///default-avatar.svg')
  bind({ ...state('b'), authMode: 'guest' })
  await flush()
  assert.equal(image.src, 'file:///default-avatar.svg')
})
