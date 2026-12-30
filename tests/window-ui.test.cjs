const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function loadBundled(file, mocks = {}) {
  const result = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external',
    loader: { '.svg': 'dataurl', '.png': 'dataurl' }
  })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  const origLoad = Module._load
  Module._load = function (id, ...args) {
    if (Object.hasOwn(mocks, id)) return mocks[id]
    return origLoad.call(this, id, ...args)
  }
  try {
    mod._compile(result.outputFiles[0].text, mod.filename)
  } finally {
    Module._load = origLoad
  }
  return mod.exports
}

test('cancelled navigation keeps the close handshake and a committed reload resets it', () => {
  const view = Object.assign(new EventEmitter(), {
    mainFrame: {}, ipc: new EventEmitter(), calls: [],
    send(...args) { this.calls.push(args) },
    getURL: () => 'app', isDestroyed: () => false
  })
  const event = { sender: view, senderFrame: view.mainFrame }
  view.tell = (id, ...args) => view.ipc.emit('window:' + id, event, ...args)
  const owner = Object.assign(new EventEmitter(), { webContents: view, isDestroyed: () => false })
  let quit = 0, reveal = 0
  const { bindWindowClose } = loadBundled('src/main/services/WindowClose.ts', {electron: {
    app: {quit() { quit++ }}, dialog: {showMessageBoxSync: () => 0}
  }})
  const leave = bindWindowClose(owner, u => u === 'app', () => reveal++, () => false)
  view.tell('ready')
  view.emit('did-start-navigation')
  view.emit('will-prevent-unload', {preventDefault: () => assert.fail('reload must remain cancelled')})
  assert.equal(leave('quit'), false)
  const key = view.calls[0][1]
  assert.equal(leave('quit'), false)
  assert.equal(view.calls.length, 1)
  view.tell('prepared', key, 'attention')
  assert.equal(reveal, 1)
  view.tell('prepared', key, false)
  assert.equal(quit, 0)
  assert.equal(leave('quit'), false)
  view.emit('did-navigate')
  view.tell('prepared', view.calls[1][1], true)
  assert.equal(quit, 0)
  assert.equal(leave('quit'), true)
  view.tell('ready')
  assert.equal(leave('quit'), false)
  view.tell('prepared', view.calls[2][1], true)
  assert.equal(quit, 1)
  assert.equal(leave('quit'), true)
  view.emit('render-process-gone')
  assert.equal(leave('quit'), true)
})
