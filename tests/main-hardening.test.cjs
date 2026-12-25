const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const EventEmitter = require('node:events')
const fs = require('node:fs/promises')
const http = require('node:http')
const Module = require('node:module')
const os = require('node:os')
const path = require('node:path')

function load(file, mocks = {}) {
  const result = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external',
    external: Object.keys(mocks)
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

test('startup tolerates unreadable settings and secrets without overwriting them', () => {
  const { TrayCoordinator } = load('src/main/services/TrayCoordinator.ts')
  const { ZipplyAuthService } = load('src/main/services/ZipplyAuthService.ts')
  const { ProviderSettings } = load('src/main/services/ProviderSettings.ts')
  let writes = 0
  const broken = { get: () => { throw new Error('locked') }, set: () => { writes++ } }
  const tray = new TrayCoordinator({ storage: broken })
  assert.equal(tray.shouldHideOnClose(), true)
  tray.dispose()
  const auth = new ZipplyAuthService({
    userDataDir: os.tmpdir(), secrets: broken,
    storage: { get: () => ({ exists: true, value: 'null' }), set: broken.set }
  })
  const provider = new ProviderSettings(broken, auth)
  assert.equal(auth.getState().authMode, 'unselected')
  assert.throws(() => provider.save({ authMode: 'guest' }), /locked/)
  assert.equal(writes, 0)
  auth.dispose()
})

test('DocumentUploads.saveDocument rejects executable and non-document extensions', async () => {
  const { saveDocument } = load('src/main/services/DocumentUploads.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-savedoc-'))
  try {
    for (const name of ['payload.exe', 'run.bat', 'page.html', 'script.js', 'noext']) {
      await assert.rejects(
        () => saveDocument(dir, name, Buffer.from('hello')),
        /Формат документа не поддерживается/,
        `Expected saveDocument to reject ${name}`
      )
    }
    const ok = await saveDocument(dir, 'notes.txt', Buffer.from('hello'))
    assert.match(ok.path, /^\.zipply\/uploads\/[a-f0-9-]{36}\.txt$/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('DebugIpcHandler, AgentInteractionBroker, and AgentIpcHandler ipcMain.on handlers ignore subframe events and null payloads without throwing', () => {
  const onHandlers = {}
  const handleHandlers = {}
  const ipcMain = {
    on: (ch, fn) => { onHandlers[ch] = fn },
    handle: (ch, fn) => { handleHandlers[ch] = fn }
  }
  const electronMock = {
    app: { getPath: () => os.tmpdir() },
    BrowserWindow: { fromWebContents: () => null },
    dialog: {},
    clipboard: {},
    shell: { openPath: async () => '', showItemInFolder: () => {} },
    webContents: {},
    ipcMain
  }

  const { DebugIpcHandler } = load('src/main/ipc/DebugIpcHandler.ts', { electron: electronMock })
  const { AgentInteractionBroker } = load('src/main/ipc/AgentInteractionBroker.ts', { electron: electronMock })
  const { AgentIpcHandler } = load('src/main/ipc/AgentIpcHandler.ts', { electron: electronMock })

  new DebugIpcHandler().register()
  new AgentInteractionBroker().register()
  new AgentIpcHandler().register()

  const mainFrame = {}
  const okEvent = { sender: { id: 1, mainFrame, isDestroyed: () => false, send: () => {} }, senderFrame: mainFrame }
  const badEvent = { sender: { id: 1, mainFrame, isDestroyed: () => false, send: () => {} }, senderFrame: {} }

  assert.doesNotThrow(() => onHandlers['debug:log'](badEvent, { event: 'x' }))
  assert.doesNotThrow(() => onHandlers['debug:log'](okEvent, null))
  assert.doesNotThrow(() => onHandlers['agent:approval'](okEvent, null))
  assert.doesNotThrow(() => onHandlers['agent:approval'](badEvent, undefined))
  assert.doesNotThrow(() => onHandlers['agent:answer'](okEvent, null))
  assert.doesNotThrow(() => onHandlers['agent:steer'](okEvent, null))
  assert.doesNotThrow(() => onHandlers['agent:cancel'](okEvent, null))
  assert.doesNotThrow(() => onHandlers['agent:cancelSubagent'](okEvent, undefined))
  assert.doesNotThrow(() => onHandlers['agent:discardSession'](okEvent, null))
})

test('WorkspaceIpcHandler watch/unwatch ignores null payloads without throwing', () => {
  const onHandlers = {}
  const ipcMain = {
    on: (ch, fn) => { onHandlers[ch] = fn },
    handle: () => {}
  }
  const electronMock = {
    app: { getPath: () => os.tmpdir() },
    BrowserWindow: { fromWebContents: () => null },
    dialog: {},
    clipboard: {},
    shell: { openPath: async () => '', showItemInFolder: () => {} },
    webContents: {},
    ipcMain
  }
  const { WorkspaceIpcHandler } = load('src/main/ipc/WorkspaceIpcHandler.ts', { electron: electronMock })
  new WorkspaceIpcHandler().register()

  const mainFrame = {}
  const okEvent = { sender: { id: 1, mainFrame, once: () => {} }, senderFrame: mainFrame }
  assert.doesNotThrow(() => onHandlers['workspace:watch'](okEvent, null))
  assert.doesNotThrow(() => onHandlers['workspace:unwatch'](okEvent, undefined))
  assert.doesNotThrow(() => onHandlers['changes:watch'](okEvent, null))
  assert.doesNotThrow(() => onHandlers['changes:unwatch'](okEvent, undefined))
})

test('ProviderSettings handles corrupt stored JSON, validates keys before mutating, and syncs auth on importGuestModels', async () => {
  const secretMap = new Map([['provider_settings_v2', '{corrupt-json']])
  const secrets = {
    get: k => secretMap.get(k) || '',
    set: (k, v) => {
      if (v) secretMap.set(k, v)
      else secretMap.delete(k)
    }
  }
  let syncedMode = 'unselected'
  const auth = {
    hasTokens: () => false,
    createAuthorizedFetch: () => fetch,
    getState: () => ({ authMode: syncedMode }),
    setAuthMode: mode => { syncedMode = mode }
  }
  const { ProviderSettings } = load('src/main/services/ProviderSettings.ts')
  const ps = new ProviderSettings(secrets, auth, async () => new Response(JSON.stringify({ data: [{ id: 'm1', category: 'chat' }] }), { status: 200 }))

  assert.equal(ps.getStatus().authMode, 'unselected')
  assert.throws(() => ps.save({
    authMode: 'guest',
    baseUrl: 'https://api.example.com/v1',
    model: 'm1',
    tavilyApiKey: 'bad key\nnewline'
  }))
  assert.equal(ps.getStatus().authMode, 'unselected', 'failed save validation must not persist authMode mutation')

  await ps.importGuestModels('https://api.example.com/v1', 'sk-ok')
  assert.equal(syncedMode, 'guest', 'importGuestModels should notify auth.setAuthMode("guest")')
})

test('DocumentUploads concurrent PDF extraction restores original console.log and console.warn', async () => {
  const origLog = console.log
  const origWarn = console.warn
  const { extractDocumentBytes } = load('src/main/services/DocumentUploads.ts', {
    'pdf-parse': async (_buf, opts) => {
      await new Promise(resolve => setTimeout(resolve, opts?.version ? 5 : 20))
      return { text: 'Extracted text' }
    }
  })
  await Promise.all([
    extractDocumentBytes('pdf', Buffer.from('%PDF-1.4 test'), 'a.pdf'),
    extractDocumentBytes('pdf', Buffer.from('%PDF-1.4 test'), 'b.pdf')
  ])
  assert.equal(console.log, origLog, 'console.log must be restored cleanly after concurrent PDF parses')
  assert.equal(console.warn, origWarn, 'console.warn must be restored cleanly after concurrent PDF parses')
})

test('ZipplyAuthService loopback server handles malformed /callback URL without throwing uncaught error', async () => {
  const { ZipplyAuthService } = load('src/main/services/ZipplyAuthService.ts')
  const svc = new ZipplyAuthService({
    userDataDir: os.tmpdir(),
    secrets: { get: () => '', set: () => {} },
    storage: { get: () => ({ exists: false, value: null }), set: () => {}, keys: () => [] },
    openExternal: async () => {},
    focusWindow: () => {}
  })
  const { server, port } = await svc.startLoopbackServer()
  try {
    const status = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/callback?code=1&host=http://[::1', method: 'GET' }, res => {
        res.resume()
        resolve(res.statusCode)
      })
      // Use a truly invalid URL path via raw socket if needed; also check normal /callback works
      req.on('error', reject)
      req.end()
    })
    assert.ok(status === 200 || status === 400)

    // Inject malformed request line directly to force URL parse failure on http://127.0.0.1${rawPath}
    const net = require('node:net')
    const rawResp = await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
        sock.write('GET /callback:bad@host:abc HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n')
      })
      let data = ''
      sock.setEncoding('utf8')
      sock.on('data', c => { data += c })
      sock.on('end', () => resolve(data))
      sock.on('error', reject)
    })
    assert.match(rawResp, /^HTTP\/1\.1 (200|400)/)
  } finally {
    server.close()
    svc.dispose()
  }
})

test('malformed LSP packets and disconnected pipes fail just the analysis', async () => {
  const { runLspSession } = load('src/main/agent/services/LspClient.ts')
  const { PassThrough } = require('node:stream')
  for (const kind of ['packet', 'pipe']) {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, kill: () => false
    })
    const session = runLspSession({ child, serverLabel: 'LSP', timeoutMs: 1000, initializeParams: {} })
    if (kind === 'pipe') child.stdout.emit('error', new Error('EPIPE'))
    else child.stdout.write('Content-Length: 4\r\n\r\nnull')
    assert.match((await session).error, kind === 'pipe' ? /EPIPE/ : /Некорректный ответ/)
  }
})

test('LocalSttService defers Python probing, cancels pending startup and kills active downloads on dispose', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-stt-dl-'))
  const scriptPath = path.join(dir, 'fake-stt.py')
  await fs.writeFile(scriptPath, 'print("ok")')
  let killed = false
  let probes = 0
  let spawns = 0
  const fakeChild = new EventEmitter()
  fakeChild.stderr = new EventEmitter()
  fakeChild.stdout = new EventEmitter()
  fakeChild.kill = () => {
    killed = true
    fakeChild.emit('exit', 1)
    return true
  }
  const { LocalSttService } = load('src/main/services/LocalSttService.ts', {
    'node:child_process': {
      spawnSync: () => { probes++; return { status: 0 } },
      spawn: () => { spawns++; return fakeChild }
    }
  })
  const idle = new LocalSttService({ userDataDir: dir, scriptPath })
  assert.equal(probes, 0)
  idle.dispose()
  const options = {
    userDataDir: dir,
    modelsDir: path.join(dir, 'stt-models'),
    pythonPath: 'python',
    scriptPath
  }
  const pending = new LocalSttService(options)
  const download = pending.downloadModel('faster-whisper-large-v3-turbo')
  const daemon = pending.ensureRunning()
  pending.dispose()
  await Promise.all([assert.rejects(download, /остановлен/), assert.rejects(daemon, /остановлен/)])
  assert.equal(spawns, 0)
  const stt = new LocalSttService(options)
  const dlPromise = stt.downloadModel('faster-whisper-large-v3-turbo').catch(() => {})
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(spawns, 1)
  stt.dispose()
  await dlPromise
  assert.equal(killed, true, 'dispose() must kill active downloadModel child process')
  const voice = new LocalSttService(options)
  const ready = voice.ensureRunning()
  await new Promise(resolve => setImmediate(resolve))
  fakeChild.stdout.emit('data', Buffer.from('READY po'))
  fakeChild.stdout.emit('data', Buffer.from('rt=9001 device=cpu model=test\n'))
  assert.equal((await ready).port, 9001)
  voice.dispose()
  await fs.rm(dir, { recursive: true, force: true })
})


test('WorkspaceIpcHandler rejects malformed workspace:diagnostics payload with missing string paths', async () => {
  const invokeHandlers = new Map()
  const mockElectron = {
    app: { getPath: () => os.tmpdir() },
    BrowserWindow: { fromWebContents: () => null },
    clipboard: {},
    dialog: {},
    ipcMain: {
      handle: (channel, fn) => invokeHandlers.set(channel, fn),
      on: () => {}
    },
    shell: {},
    webContents: {}
  }

  let diagnoseCalled = false
  const { WorkspaceIpcHandler } = load('src/main/ipc/WorkspaceIpcHandler.ts', {
    electron: mockElectron,
    '../services/WorkspaceFiles': {
      diagnoseWorkspaceFile: async () => {
        diagnoseCalled = true
        return {}
      }
    }
  })

  new WorkspaceIpcHandler().register()
  const handler = invokeHandlers.get('workspace:diagnostics')
  assert.ok(handler)

  const mainFrame = { id: 1 }
  const event = { senderFrame: mainFrame, sender: { id: 1, mainFrame } }
  const res = await handler(event, { folderPath: 123, relativePath: null })
  assert.equal(res.error, 'Некорректные параметры диагностики.')
  assert.equal(diagnoseCalled, false)
})
