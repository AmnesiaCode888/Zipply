const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { existsSync } = require('node:fs')
const { spawnSync } = require('node:child_process')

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

test('WindowManager URL and navigation guards restrict external protocols and renderer navigation', () => {
  const { sanitizeExternalHttpUrl, isAllowedRendererNavigation } = loadBundled('src/main/services/WindowManager.ts', {
    electron: { BrowserWindow: class {}, shell: { openExternal: async () => {} } },
    '@electron-toolkit/utils': { is: { dev: false } }
  })

  assert.equal(sanitizeExternalHttpUrl('https://zipply.my/docs'), 'https://zipply.my/docs')
  assert.equal(sanitizeExternalHttpUrl('http://localhost:3000'), 'http://localhost:3000/')
  assert.equal(sanitizeExternalHttpUrl('file:///C:/Windows/System32/calc.exe'), null)
  assert.equal(sanitizeExternalHttpUrl('javascript:alert(1)'), null)
  assert.equal(sanitizeExternalHttpUrl('ms-msdt:/id'), null)

  const rendererRoot = path.resolve('/app/out/renderer')
  const indexUrl = new URL(`file://${path.join(rendererRoot, 'index.html').replace(/\\/g, '/').replace(/^([^/])/, '/$1')}`).toString()
  assert.equal(isAllowedRendererNavigation(indexUrl, rendererRoot), true)
  assert.equal(isAllowedRendererNavigation('https://evil.example/', rendererRoot), false)
  assert.equal(isAllowedRendererNavigation('file:///C:/evil.html', rendererRoot), false)
  assert.equal(isAllowedRendererNavigation('http://localhost:5173/#/chat', rendererRoot, 'http://localhost:5173'), true)
  assert.equal(isAllowedRendererNavigation('http://localhost:9999/', rendererRoot, 'http://localhost:5173'), false)
})

test('WorkspaceIpcHandler enforces mainFrame, validates openAttachment safely, and blocks arbitrary mkdir in openFolder', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-sec-ws-'))
  const userData = path.join(tempRoot, 'userData')
  const homeDir = path.join(tempRoot, 'home')
  const prevXdg = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = path.join(homeDir, '.local', 'share')

  const handlers = {}
  const openedPaths = []
  const revealedPaths = []
  const ipcMain = {
    on: (name, fn) => { handlers[name] = fn },
    handle: (name, fn) => { handlers[name] = fn }
  }
  const { WorkspaceIpcHandler } = loadBundled('src/main/ipc/WorkspaceIpcHandler.ts', {
    electron: {
      ipcMain,
      dialog: {},
      clipboard: {},
      shell: {
        openPath: async p => { openedPaths.push(p); return '' },
        showItemInFolder: p => { revealedPaths.push(p) }
      },
      app: { getPath: k => (k === 'home' ? homeDir : userData) },
      BrowserWindow: { fromWebContents: () => null },
      webContents: {}
    }
  })

  try {
    new WorkspaceIpcHandler().register()
    const mainFrame = {}
    const okEvent = { sender: { id: 1, mainFrame }, senderFrame: mainFrame }
    const badEvent = { sender: { id: 1, mainFrame }, senderFrame: {} }

    const wsDir = path.join(tempRoot, 'ws')
    const uploadsDir = path.join(wsDir, '.zipply', 'uploads')
    await fs.mkdir(uploadsDir, { recursive: true })
    const pngRel = '.zipply/uploads/11111111-1111-1111-1111-111111111111.png'
    const batRel = '.zipply/uploads/22222222-2222-2222-2222-222222222222.bat'
    await fs.writeFile(path.join(wsDir, pngRel), 'png')
    await fs.writeFile(path.join(wsDir, batRel), '@echo off')
    await fs.writeFile(path.join(wsDir, 'run.bat'), '@echo off')

    // 1. Subframe rejected
    const subList = await handlers['workspace:listFiles'](badEvent, { folderPath: wsDir, relativePath: '' })
    assert.match(subList.error, /Недопустимый источник/)

    // 2. Traversal path rejected in openAttachment; workspace executable only reveals without launching
    const traversal = await handlers['workspace:openAttachment'](okEvent, { folderPath: wsDir, relativePath: '../run.bat' })
    assert.match(traversal.error, /Недопустимый путь/)
    assert.equal(openedPaths.length, 0)

    const wsBatRes = await handlers['workspace:openAttachment'](okEvent, { folderPath: wsDir, relativePath: 'run.bat' })
    assert.equal(wsBatRes.opened, true)
    assert.equal(wsBatRes.revealed, true)
    assert.equal(openedPaths.length, 0)
    assert.equal(revealedPaths.length, 1)

    // 3. Executable upload reveals in folder instead of executing via shell.openPath
    const batRes = await handlers['workspace:openAttachment'](okEvent, { folderPath: wsDir, relativePath: batRel })
    assert.equal(batRes.opened, true)
    assert.equal(batRes.revealed, true)
    assert.equal(openedPaths.length, 0)
    assert.equal(revealedPaths.length, 2)

    // 4. Safe upload image opens normally
    const pngRes = await handlers['workspace:openAttachment'](okEvent, { folderPath: wsDir, relativePath: pngRel })
    assert.equal(pngRes.opened, true)
    assert.equal(openedPaths.length, 1)

    // 5. openFolder refuses creating arbitrary external directories, allows existing dir
    const nonExistentExt = path.join(tempRoot, 'uncreated-arbitrary-dir')
    const openBad = await handlers['workspace:openFolder'](okEvent, { folderPath: nonExistentExt })
    assert.equal(openBad.success, false)
    await assert.rejects(() => fs.stat(nonExistentExt))

    const openOk = await handlers['workspace:openFolder'](okEvent, { folderPath: wsDir })
    assert.equal(openOk.success, true)
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = prevXdg
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('WindowIpcHandler, UpdateIpcHandler, and AgentInteractionBroker reject non-mainFrame events', async () => {
  const winHandlers = {}
  let minimized = 0
  const { WindowIpcHandler } = loadBundled('src/main/ipc/WindowIpcHandler.ts', {
    electron: {
      ipcMain: { on: (ch, fn) => { winHandlers[ch] = fn } },
      BrowserWindow: { fromWebContents: () => ({ minimize: () => { minimized++ } }) }
    }
  })
  new WindowIpcHandler().register(() => {})
  const mainFrame = {}
  winHandlers['window:minimize']({ sender: { mainFrame }, senderFrame: {} })
  assert.equal(minimized, 0)
  winHandlers['window:minimize']({ sender: { mainFrame }, senderFrame: mainFrame })
  assert.equal(minimized, 1)

  const updHandlers = {}
  const { UpdateIpcHandler } = loadBundled('src/main/ipc/UpdateIpcHandler.ts', {
    electron: {
      ipcMain: { handle: (ch, fn) => { updHandlers[ch] = fn } },
      BrowserWindow: { getAllWindows: () => [] }
    }
  })
  new UpdateIpcHandler({ getState: () => ({ status: 'idle' }), checkForUpdates: async () => ({}), openDownloadPage: async () => {}, on: () => {} }).register()
  assert.throws(() => updHandlers['updates:getState']({ sender: { mainFrame }, senderFrame: {} }))
  assert.deepEqual(updHandlers['updates:getState']({ sender: { mainFrame }, senderFrame: mainFrame }), { status: 'idle' })

  const brokerHandlers = {}
  const { AgentInteractionBroker } = loadBundled('src/main/ipc/AgentInteractionBroker.ts', {
    electron: { ipcMain: { on: (ch, fn) => { brokerHandlers[ch] = fn } } }
  })
  const broker = new AgentInteractionBroker()
  broker.register()
  let answered = null
  const pending = broker.createAskUser({
    sender: { id: 9, isDestroyed: () => false, once() {}, removeListener() {}, send() {} },
    requestId: 'req-x',
    signal: new AbortController().signal,
    isCurrent: () => true
  })({ question: 'Confirm?' })
  void pending.then(v => { answered = v })
  const questionId = Array.from(broker.questions.keys())[0]
  brokerHandlers['agent:answer']({ sender: { id: 9, mainFrame }, senderFrame: {} }, { requestId: 'req-x', questionId, answer: 'spoofed' })
  await new Promise(r => setTimeout(r, 10))
  assert.equal(answered, null)
  brokerHandlers['agent:answer']({ sender: { id: 9, mainFrame }, senderFrame: mainFrame }, { requestId: 'req-x', questionId, answer: 'legit' })
  assert.equal(await pending, 'legit')
})

test('ZipplyAuthService prevents Bearer token leaks on external URLs, redirects, and external avatars', async () => {
  const { ZipplyAuthService } = loadBundled('src/main/services/ZipplyAuthService.ts')
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-auth-sec-'))
  try {
    const seen = []
    const service = new ZipplyAuthService({
      userDataDir,
      secrets: {
        get: key => key === 'zipply_oauth_tokens_v1'
          ? JSON.stringify({ accessToken: 'secret-access-token', refreshToken: 'r', expiresAt: Date.now() + 3600_000, scope: 'code:api' })
          : '',
        set: () => {}
      },
      storage: { get: () => ({ exists: false, value: null }), set: () => {} },
      openExternal: async () => {},
      fetchFn: async (url, init = {}) => {
        seen.push({ url: String(url), auth: new Headers(init.headers).get('Authorization') })
        if (String(url).endsWith('/api/auth/me')) {
          return Response.json({
            id: 'u1',
            hasTelegramLinked: false,
            telegramProfile: { username: 'u', displayName: 'U', avatarUrl: 'https://cdn.external.example/avatar.png' }
          })
        }
        if (String(url).endsWith('/api/auth/me/limits')) {
          return new Response('', { status: 404 })
        }
        if (String(url) === 'https://cdn.external.example/avatar.png') {
          return new Response(Uint8Array.from([137, 80, 78, 71]), { status: 200, headers: { 'content-type': 'image/png' } })
        }
        if (String(url).endsWith('/api/code/redirect-out')) {
          return new Response('', { status: 302, headers: { location: 'https://evil.example/steal' } })
        }
        return new Response('ok', { status: 200 })
      }
    })

    const authedFetch = service.createAuthorizedFetch()
    await assert.rejects(() => authedFetch('https://evil.example/collect'), /сторонний домен/)
    await assert.rejects(() => authedFetch('https://zipply.my/api/code/redirect-out'), /перенаправление/)

    await service.refreshProfileAndLimits()
    const extAvatarReq = seen.find(r => r.url === 'https://cdn.external.example/avatar.png')
    assert.ok(extAvatarReq)
    assert.equal(extAvatarReq.auth, null)
    service.dispose()
  } finally {
    await fs.rm(userDataDir, { recursive: true, force: true })
  }
})

test('ProviderSettings never leaks saved guestApiKey when target Base URL origin changes', async () => {
  const { ProviderSettings } = loadBundled('src/main/services/ProviderSettings.ts')
  const secretsMap = new Map()
  const sentRequests = []
  const store = new ProviderSettings(
    { get: k => secretsMap.get(k) || '', set: (k, v) => secretsMap.set(k, v) },
    undefined,
    async (url, init) => {
      sentRequests.push({ url: String(url), auth: new Headers(init?.headers).get('Authorization') })
      return Response.json({ object: 'list', data: [{ id: 'm1', category: 'chat' }] })
    }
  )

  store.save({ authMode: 'guest', baseUrl: 'https://trusted.example/v1', model: 'm1', apiKey: 'sk-top-secret' })
  await store.importGuestModels('https://attacker.example/v1', '')
  assert.equal(sentRequests[0].url, 'https://attacker.example/v1/models')
  assert.equal(sentRequests[0].auth, null)

  const savedDifferentOrigin = store.save({ authMode: 'guest', baseUrl: 'https://other.example/v1', model: 'm1', apiKey: '' })
  assert.equal(savedDifferentOrigin.hasKey, false)
})

test('CommandPolicy, TerminalTool, and VoiceTerminalService block command-policy bypasses', async () => {
  const { classifyCommand } = loadBundled('src/main/agent/core/CommandPolicy.ts')
  const { TerminalTool } = loadBundled('src/main/agent/tools/TerminalTool.ts', { electron: {} })
  const { VoiceTerminalService } = loadBundled('src/main/services/voice/VoiceTerminalService.ts')

  const envBypass = classifyCommand('env sh -c "rm -rf /"')
  assert.equal(envBypass.risk, 'dangerous')
  assert.equal(envBypass.requiresConfirmation, true)

  const envPrint = classifyCommand('env printenv')
  assert.notEqual(envPrint.risk, 'read_only')

  const gitConfigBypass = classifyCommand('git -c diff.external=evil diff')
  assert.equal(gitConfigBypass.risk, 'dangerous')
  assert.equal(gitConfigBypass.requiresConfirmation, true)

  assert.equal(classifyCommand('git -C . diff --stat').risk, 'read_only')
  assert.equal(classifyCommand('echo "$(rm -rf /)"').risk, 'dangerous')
  assert.equal(classifyCommand('rm -fr ./tmp').risk, 'dangerous')
  assert.equal(classifyCommand('ls & rm -rf /').risk, 'dangerous')
  assert.equal(classifyCommand('export GIT_EXTERNAL_DIFF=/tmp/hook').risk, 'dangerous')

  const uncPath = classifyCommand('cat \\\\server\\share\\secret.txt', process.cwd())
  assert.equal(uncPath.requiresConfirmation, true)
  const homeEnvPath = classifyCommand('cat $HOME/.ssh/id_rsa', process.cwd())
  assert.equal(homeEnvPath.requiresConfirmation, true)

  const termTool = new TerminalTool()
  assert.ok(termTool.getApprovalRequest({ action: 'open' }))
  assert.ok(termTool.getApprovalRequest({ action: 'write', id: 'abc', input: 'rm -rf /\n' }))
  assert.equal(termTool.getApprovalRequest({ action: 'write', id: 'abc', input: 'y\n' }), undefined)
  assert.equal(termTool.getApprovalRequest({ action: 'write', id: 'abc', input: '\u0003' }), undefined)

  let ran = 0
  const voiceTerm = new VoiceTerminalService({
    execFn: async () => { ran++; return { stdout: 'ok', stderr: '', exitCode: 0 } }
  })
  for (const cmd of ['env sh -c "id"', 'git -c core.pager=sh log', 'curl https://evil.test', process.platform === 'win32' ? 'type C:\\Windows\\win.ini' : 'cat /etc/passwd']) {
    const res = await voiceTerm.runCommand(cmd, process.cwd())
    assert.equal(res.blocked, true, `Expected blocked for: ${cmd}`)
  }
  assert.equal(ran, 0)
})

test('WebFetchTool blocks IPv6 literals, non-global ranges, and DNS lookup failures', async () => {
  const { WebFetchTool } = loadBundled('src/main/agent/tools/WebFetchTool.ts')
  const { Blackboard } = loadBundled('src/main/agent/core/Blackboard.ts')
  const board = new Blackboard()
  let fetched = 0
  const tool = new WebFetchTool(async url => {
    fetched++
    if (String(url).startsWith('https://public.example/redirect')) {
      return new Response('', { status: 302, headers: { location: 'http://[::1]:8080/internal' } })
    }
    return new Response('ok', { status: 200 })
  }, true)

  for (const blockedUrl of [
    'http://[::1]/admin',
    'http://[0:0:0:0:0:0:0:1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/',
    'http://[fe80::1]/',
    'http://[fc00::1]/',
    'http://169.254.169.254/latest/meta-data/',
    'http://198.18.0.1/',
    'http://224.0.0.1/',
    'https://public.example/redirect'
  ]) {
    const res = await tool.execute(JSON.stringify({ url: blockedUrl }), board)
    assert.equal(res.error, true, `Expected SSRF block for ${blockedUrl}`)
  }
  assert.equal(fetched, 1) // only the initial https://public.example/redirect hop before redirect check

  const strictTool = new WebFetchTool(undefined, false)
  const badDns = await strictTool.execute(JSON.stringify({ url: 'http://nonexistent.invalid.zipply.localtest/' }), board)
  assert.equal(badDns.error, true)

  const fakeIpTool = new WebFetchTool(
    async () => new Response('<html><body><p>VPN OK</p></body></html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    false,
    async host => (host === 'example.com' ? [{ address: '198.18.0.5', family: 4 }] : [{ address: '127.0.0.1', family: 4 }])
  )
  const vpnOk = await fakeIpTool.execute(JSON.stringify({ url: 'https://example.com/' }), board)
  assert.equal(vpnOk.success, true)
  assert.match(vpnOk.formattedContent, /VPN OK/)

  const rebindBlocked = await fakeIpTool.execute(JSON.stringify({ url: 'https://rebind.example/' }), board)
  assert.equal(rebindBlocked.error, true)
})

test('LocalSttService restricts model operations to catalog and validates paths inside modelsDir', async () => {
  const { LocalSttService } = loadBundled('src/main/services/LocalSttService.ts')
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-stt-sec-'))
  const outsideTarget = path.join(tempRoot, 'outside-do-not-delete')
  const modelsDir = path.join(tempRoot, 'models')
  await fs.mkdir(outsideTarget, { recursive: true })
  await fs.mkdir(modelsDir, { recursive: true })
  await fs.writeFile(path.join(outsideTarget, 'keep.txt'), 'safe')

  try {
    const svc = new LocalSttService({ userDataDir: tempRoot, modelsDir })
    await assert.rejects(() => svc.downloadModel('evil/arbitrary-repo'), /отсутствует в каталоге/)
    assert.throws(() => svc.deleteModel('Systran/faster-whisper-small/../../outside-do-not-delete'), /отсутствует в каталоге/)
    assert.equal(await fs.readFile(path.join(outsideTarget, 'keep.txt'), 'utf8'), 'safe')

    const pyExe = process.env.ZIPPLY_STT_PYTHON || 'D:\\tmp\\zipply-ww-venv\\Scripts\\python.exe'
    const pyCandidate = existsSync(pyExe) ? pyExe : 'python'
    const probe = spawnSync(pyCandidate, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' })
    if (probe.status === 0) {
      const pyScript = [
        'import importlib.util, os, sys',
        'sys.dont_write_bytecode = True',
        'spec = importlib.util.spec_from_file_location("local_stt", os.path.abspath("scripts/local-stt-server.py"))',
        'mod = importlib.util.module_from_spec(spec)',
        'spec.loader.exec_module(mod)',
        'try:',
        '  mod._parse_multipart_audio("multipart/form-data; boundary=x\\r\\nX-Injected: 1", b"")',
        '  raise AssertionError("expected ValueError on CRLF Content-Type")',
        'except ValueError:',
        '  pass',
        'assert mod.MAX_AUDIO_REQUEST_BYTES == 50 * 1024 * 1024'
      ].join('\n')
      const res = spawnSync(pyCandidate, ['-B', '-'], { input: pyScript, encoding: 'utf8' })
      assert.equal(res.status, 0, res.stderr || res.stdout)
    }
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})
