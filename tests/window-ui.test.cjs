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

function makeWindow(url = 'about:blank') {
  const view = Object.assign(new EventEmitter(), {
    mainFrame: {}, ipc: new EventEmitter(), calls: [], handlers: new Map(),
    setWindowOpenHandler(f) { this.open = f },
    send(...args) { this.calls.push(args) },
    getURL: () => url, isDestroyed: () => win.dead
  })
  const event = { sender: view, senderFrame: view.mainFrame }
  view.ipc.handle = (id, f) => view.handlers.set(id, f)
  view.invoke = (id, ...args) => view.handlers.get('window:' + id)(event, ...args)
  view.tell = (id, ...args) => view.ipc.emit('window:' + id, event, ...args)
  const win = Object.assign(new EventEmitter(), {
    webContents: view, visible: false, shows: [], dead: false,
    bounds: {x: 100, y: 80, width: 660, height: 590},
    isVisible() { return this.visible }, isDestroyed() { return this.dead },
    getBounds() { return this.bounds }, setBounds(bounds) { this.bounds = bounds },
    setMenuBarVisibility() {},
    show() { this.visible = true; this.shows.push('active'); this.emit('show') },
    showInactive() { this.visible = true; this.shows.push('inactive'); this.emit('show') },
    hide() { this.visible = false; this.emit('hide') },
    destroy() { this.dead = true; this.emit('closed') }
  })
  return win
}

function windowSet(t) {
  const owner = makeWindow('app')
  const view = owner.webContents
  const screen = new EventEmitter()
  screen.getDisplayMatching = () => ({workArea: { x: 8, y: 30, width: 1000, height: 720 }})
  const { bindWorkspaceWindows } = loadBundled('src/main/services/WorkspaceWindows.ts', {electron: {screen}})
  bindWorkspaceWindows(owner, url => url === 'app', () => {})
  t.after(() => { if (!owner.dead) owner.destroy() })
  function add() {
    const key = view.invoke('requestDocumentView')
    const details = {frameName: key, url: 'about:blank'}
    const opening = view.open(details)
    assert.equal(opening.action, 'allow')
    assert.equal(opening.overrideBrowserWindowOptions.show, false)
    const child = makeWindow()
    child.ready = () => view.invoke('showDocumentView', key)
    view.emit('did-create-window', child, details)
    return child
  }
  return {owner, screen, view, add}
}

test('showing the tray owner restores only visible or newly ready windows without stealing focus', t => {
  const { owner, screen, add } = windowSet(t)
  owner.show()
  const a = add(), b = add(), c = add(), d = add()
  assert.equal(a.ready(), true)
  assert.equal(a.ready(), false)
  b.ready()
  b.hide()
  owner.hide()
  assert.equal(a.isVisible(), false)
  c.ready()
  assert.equal(c.isVisible(), false)
  d.destroy()
  assert.equal(d.ready(), false)
  c.bounds.x = -4000
  owner.show()
  assert.deepEqual(a.shows, ['active', 'inactive'])
  assert.deepEqual(b.shows, ['active'])
  assert.deepEqual(c.shows, ['inactive'])
  assert.equal(c.bounds.x, 178)
  a.bounds.y = 990
  screen.emit('display-removed')
  assert.equal(a.bounds.y, 95)
  owner.destroy()
  assert.equal([a,b,c].every(x => x.dead), true)
  assert.equal(screen.listenerCount('display-removed'), 0)
})

test('cancelled navigation keeps the document and close handshake, a committed reload resets both', t => {
  const { owner, view, add } = windowSet(t)
  let quit = 0, reveal = 0
  const { bindWindowClose } = loadBundled('src/main/services/WindowClose.ts', {electron: {
    app: {quit() { quit++ }}, dialog: {showMessageBoxSync: () => 0}
  }})
  const leave = bindWindowClose(owner, u => u === 'app', () => reveal++, () => false)
  view.tell('ready')
  const a = add()
  a.ready()
  view.emit('did-start-navigation')
  view.emit('will-prevent-unload', {preventDefault: () => assert.fail('reload must remain cancelled')})
  assert.equal(a.dead, false)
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
  assert.equal(a.dead, true)
  view.tell('prepared', view.calls[1][1], true)
  assert.equal(quit, 0)
  assert.equal(leave('quit'), true)
  view.tell('ready')
  assert.equal(leave('quit'), false)
  view.tell('prepared', view.calls[2][1], true)
  assert.equal(quit, 1)
  assert.equal(leave('quit'), true)
  const b = add()
  view.emit('render-process-gone')
  assert.equal(b.dead, true)
  assert.equal(b.ready(), false)
})
