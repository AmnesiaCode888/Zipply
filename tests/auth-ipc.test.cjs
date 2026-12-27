const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const { EventEmitter } = require('node:events')

function loadWithMockedElectron(file, ipcMainMock) {
  const originalLoad = Module._load
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') {
      return {
        ipcMain: ipcMainMock,
        BrowserWindow: { getAllWindows: () => [] }
      }
    }
    return originalLoad.call(this, request, parent, isMain)
  }
  try {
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
  } finally {
    Module._load = originalLoad
  }
}

test('AuthIpcHandler registers all auth channels, enforces mainFrame, and opens zipply.my safely', async () => {
  const handlers = new Map()
  const ipcMainMock = {
    handle: (ch, fn) => handlers.set(ch, fn),
    on: (ch, fn) => handlers.set(ch, fn)
  }
  const { AuthIpcHandler } = loadWithMockedElectron('src/main/ipc/AuthIpcHandler.ts', ipcMainMock)
  const emitter = new EventEmitter()
  const opened = []
  const fakeAuth = Object.assign(emitter, {
    getState: () => ({ authMode: 'zipply', sessionStatus: 'authenticated' }),
    getAvatar: async () => null,
    startSignIn: async () => ({ authMode: 'zipply', sessionStatus: 'authenticated' }),
    cancelSignIn: () => {},
    signOut: async () => ({ authMode: 'unselected', sessionStatus: 'signed_out' }),
    refreshProfileAndLimits: async options => {
      assert.deepEqual(options, {force:true})
      return {authMode:'zipply', sessionStatus:'authenticated'}
    },
    refreshModels: async () => ({ authMode: 'zipply', sessionStatus: 'authenticated' }),
    enterGuestMode: () => ({ authMode: 'guest', sessionStatus: 'signed_out' })
  })

  new AuthIpcHandler(fakeAuth, async url => opened.push(url)).register()

  for (const ch of [
    'auth:getState',
    'auth:getAvatar',
    'auth:signIn',
    'auth:cancelSignIn',
    'auth:signOut',
    'auth:refreshProfileAndLimits',
    'auth:refreshModels',
    'auth:enterGuestMode',
    'auth:openSessionsWeb'
  ]) {
    assert.equal(handlers.has(ch), true, `Missing ${ch}`)
  }

  const mainFrame = {}
  const badEvent = { senderFrame: {}, sender: { mainFrame } }
  assert.throws(() => handlers.get('auth:getState')(badEvent))

  const okEvent = { senderFrame: mainFrame, sender: { mainFrame } }
  assert.equal(handlers.get('auth:getState')(okEvent).authMode, 'zipply')
  await handlers.get('auth:refreshProfileAndLimits')(okEvent)
  await handlers.get('auth:openSessionsWeb')(okEvent)
  assert.throws(() => handlers.get('auth:openTopUp')(badEvent))
  await handlers.get('auth:openTopUp')(okEvent, 'https://other.invalid/')
  assert.deepEqual(opened, ['https://zipply.my', 'https://zipply.my/#plans?tab=topup'])
})
