const { test } = require('node:test')
const assert = require('node:assert/strict')
const { build, buildSync } = require('esbuild')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')

function loadBundled(file, mocks = {}) {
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

test('resolveSessionWorkspaceDir sanitizes sessionId and stays inside getDefaultWorkspacesDir', () => {
  const { resolveSessionWorkspaceDir, getDefaultWorkspacesDir } = loadBundled('src/main/services/PlatformPaths.ts', {
    electron: { app: { getPath: () => os.homedir() } }
  })
  assert.equal(typeof resolveSessionWorkspaceDir, 'function')

  const base = getDefaultWorkspacesDir()
  const normal = resolveSessionWorkspaceDir('chat-123_abc')
  assert.equal(normal, path.join(base, 'chat-123_abc'))

  const escaped = resolveSessionWorkspaceDir('../outside/evil')
  assert.equal(path.dirname(escaped), base)
  assert.ok(!escaped.includes('..'))
})

test('WorkspaceIpcHandler creates per-chat folder and removes only auto-created folder on deleteSession', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-ws-ipc-'))
  const userData = path.join(tempRoot, 'userData')
  const homeDir = path.join(tempRoot, 'home')
  const prevXdg = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = path.join(homeDir, '.local', 'share')

  const handlers = {}
  const ipcMain = {
    on: (name, fn) => { handlers[name] = fn },
    handle: (name, fn) => { handlers[name] = fn }
  }
  const { WorkspaceIpcHandler } = loadBundled('src/main/ipc/WorkspaceIpcHandler.ts', {
    electron: {
      ipcMain,
      dialog: {},
      shell: {},
      app: { getPath: k => (k === 'home' ? homeDir : userData) },
      BrowserWindow: { fromWebContents: () => null },
      webContents: {}
    }
  })

  try {
    new WorkspaceIpcHandler().register()

    const mainFrame = {}
    const mainEvent = { sender: { mainFrame }, senderFrame: mainFrame }
    const created = await handlers['workspace:create'](mainEvent, { sessionId: 'chat_alpha-1' })
    assert.equal(created.success, true)
    assert.ok(created.folderPath.endsWith(path.join('workspaces', 'chat_alpha-1')))
    const stat = await fs.stat(created.folderPath)
    assert.equal(stat.isDirectory(), true)

    // External project folder must NEVER be deleted when deleting a session
    const externalProjectDir = path.join(tempRoot, 'my-real-project')
    await fs.mkdir(externalProjectDir, { recursive: true })
    await fs.writeFile(path.join(externalProjectDir, 'keep.txt'), 'important')

    const frame = {}
    const deletion = await handlers['workspace:deleteSession'](
      { sender: { mainFrame: frame }, senderFrame: frame }, { sessionId: 'chat_alpha-1' }
    )
    assert.deepEqual(deletion, { success: true })
    await assert.rejects(() => fs.stat(created.folderPath))
    assert.equal(await fs.readFile(path.join(externalProjectDir, 'keep.txt'), 'utf8'), 'important')
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = prevXdg
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('AgentIpcHandler assigns and creates an isolated per-chat workspacePath instead of process.cwd()', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-agent-ws-'))
  const homeDir = path.join(tempRoot, 'home')
  const prevXdg = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = path.join(homeDir, '.local', 'share')

  const handlers = {}
  const runs = []
  const ipcMain = {
    on: (name, fn) => { handlers[name] = fn },
    handle: (name, fn) => { handlers[name] = fn }
  }

  // Load AgentIpcHandler using esbuild with an alias plugin/stub for ../agent/index
  const result = await build({
    entryPoints: ['src/main/ipc/AgentIpcHandler.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external',
    plugins: [{
      name: 'mock-agent-runner',
      setup(build) {
        build.onResolve({ filter: /^\.\.\/agent\/index$/ }, () => ({
          path: 'mock-agent-index',
          namespace: 'mock-agent-index'
        }))
        build.onLoad({ filter: /.*/, namespace: 'mock-agent-index' }, () => ({
          contents: 'exports.runAgent = (...args) => globalThis.__capturedRuns.push(args);',
          loader: 'js'
        }))
      }
    }]
  })

  globalThis.__capturedRuns = runs
  const mod = new Module(path.resolve('src/main/ipc/AgentIpcHandler.ts'), module)
  mod.filename = path.resolve('src/main/ipc/AgentIpcHandler.ts')
  mod.paths = module.paths
  const origLoad = Module._load
  Module._load = function (id, ...args) {
    if (id === 'electron') {
      return {
        ipcMain,
        app: { getPath: k => (k === 'home' ? homeDir : tempRoot) },
        BrowserWindow: { getAllWindows: () => [] }
      }
    }
    return origLoad.call(this, id, ...args)
  }
  try {
    mod._compile(result.outputFiles[0].text, mod.filename)
    new mod.exports.AgentIpcHandler().register()

    const sender = new EventEmitter()
    sender.id = 1
    sender.mainFrame = sender
    sender.isDestroyed = () => false
    sender.send = () => {}

    await handlers['agent:chat'](
      { sender, senderFrame: sender },
      {
        history: [{ role: 'user', content: 'привет' }],
        settings: {},
        requestId: 'req-1',
        sessionId: 'chat_isolated_99'
      }
    )

    assert.equal(runs.length, 1)
    const passedConfig = runs[0][2]
    assert.ok(passedConfig.workspacePath, 'workspacePath must be populated')
    assert.notEqual(path.resolve(passedConfig.workspacePath), path.resolve(process.cwd()))
    assert.ok(passedConfig.workspacePath.endsWith(path.join('workspaces', 'chat_isolated_99')))
    const stat = await fs.stat(passedConfig.workspacePath)
    assert.equal(stat.isDirectory(), true)
  } finally {
    Module._load = origLoad
    delete globalThis.__capturedRuns
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = prevXdg
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('resolveNewProjectDir and WorkspaceIpcHandler workspace:createProject support name and optional path', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-proj-create-'))
  const userData = path.join(tempRoot, 'userData')
  const homeDir = path.join(tempRoot, 'home')
  const prevXdg = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = path.join(homeDir, '.local', 'share')

  const handlers = {}
  const ipcMain = {
    on: (name, fn) => { handlers[name] = fn },
    handle: (name, fn) => { handlers[name] = fn }
  }
  const mocks = {
    electron: {
      ipcMain,
      dialog: {},
      shell: {},
      app: { getPath: k => (k === 'home' ? homeDir : userData) },
      BrowserWindow: { fromWebContents: () => null },
      webContents: {}
    }
  }

  try {
    const pathsMod = loadBundled('src/main/services/PlatformPaths.ts', mocks)
    assert.equal(typeof pathsMod.getDefaultProjectsDir, 'function')
    assert.equal(typeof pathsMod.sanitizeProjectFolderName, 'function')
    assert.equal(typeof pathsMod.resolveNewProjectDir, 'function')

    assert.equal(pathsMod.sanitizeProjectFolderName('  My:App/Demo*  '), 'My_App_Demo_')
    assert.equal(pathsMod.sanitizeProjectFolderName('CON'), 'CON_project')

    const baseProjects = pathsMod.getDefaultProjectsDir(process.platform, homeDir)
    assert.ok(baseProjects.endsWith('projects'))

    const firstDefault = await pathsMod.resolveNewProjectDir('Alpha App', undefined, process.platform, homeDir)
    assert.equal(firstDefault.folderPath, path.join(baseProjects, 'Alpha App'))
    await fs.mkdir(firstDefault.folderPath, { recursive: true })
    const secondDefault = await pathsMod.resolveNewProjectDir('Alpha App', undefined, process.platform, homeDir)
    assert.equal(secondDefault.folderPath, path.join(baseProjects, 'Alpha App-2'))

    const customParent = path.join(tempRoot, 'custom-root')
    await fs.mkdir(customParent, { recursive: true })
    const withParent = await pathsMod.resolveNewProjectDir('BetaApp', customParent, process.platform, homeDir)
    assert.equal(withParent.folderPath, path.join(customParent, 'BetaApp'))

    const { WorkspaceIpcHandler } = loadBundled('src/main/ipc/WorkspaceIpcHandler.ts', mocks)
    new WorkspaceIpcHandler().register()

    const frame = {}
    const event = { sender: { mainFrame: frame }, senderFrame: frame }
    const createdDefault = await handlers['workspace:createProject'](event, { name: 'Gamma Tool' })
    assert.equal(createdDefault.success, true)
    assert.equal(createdDefault.name, 'Gamma Tool')
    assert.equal(createdDefault.folderPath, path.join(pathsMod.getDefaultProjectsDir(), 'Gamma Tool'))
    assert.equal((await fs.stat(createdDefault.folderPath)).isDirectory(), true)

    const createdCustom = await handlers['workspace:createProject'](event, {
      name: 'Delta Service',
      parentPath: customParent
    })
    assert.equal(createdCustom.success, true)
    assert.equal(createdCustom.folderPath, path.join(customParent, 'Delta Service'))
    assert.equal((await fs.stat(createdCustom.folderPath)).isDirectory(), true)

    const invalid = await handlers['workspace:createProject'](event, { name: '   ' })
    assert.equal(invalid.success, false)
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = prevXdg
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})
