const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

function load(file) {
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
  mod._compile(result.outputFiles[0].text, mod.filename)
  return mod.exports
}

function makeBoard(dir, extraConfig = {}) {
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  const board = new Blackboard()
  board.setArtifact('config', {
    workspacePath: dir,
    accessMode: 'unrestricted',
    processOwner: { senderId: 7, sessionId: 'chat-term-1', workspace: dir },
    ...extraConfig
  })
  return board
}

test('TerminalOutputNormalizer redacts tokens, bearer auth, URL passwords, and secret assignments', () => {
  const { normalizeTerminalText } = load('src/main/agent/services/TerminalOutputNormalizer.ts')
  const raw = [
    'API=sk-proj-1234567890abcdef123456',
    'Authorization: Bearer secret_token_abcdef12345',
    'GITHUB_TOKEN=ghp_1234567890abcdef1234567890abcd',
    'https://admin:superpass123@example.com/repo'
  ].join('\n')
  const clean = normalizeTerminalText(raw)
  assert.doesNotMatch(clean, /sk-proj-1234/)
  assert.doesNotMatch(clean, /secret_token_abcdef/)
  assert.doesNotMatch(clean, /ghp_123456/)
  assert.doesNotMatch(clean, /superpass123/)
  assert.match(clean, /\[REDACTED\]/)
})

test('TerminalTool supports one-shot run, auto-background + prefix read/list/stop, open/write persistent shell, and user protection', async () => {
  const { TerminalSessionManager } = load('src/main/agent/services/TerminalSessionManager.ts')
  const { TerminalTool } = load('src/main/agent/tools/TerminalTool.ts')
  const { ToolExecutor } = load('src/main/agent/core/ToolExecutor.ts')
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-terminal-tool-'))
  const mgr = new TerminalSessionManager({ forceSpawnFallback: true })
  const tool = new TerminalTool(mgr)
  const board = makeBoard(dir)
  const owner = { senderId: 7, sessionId: 'chat-term-1', workspace: dir }

  try {
    // 1. Default run creates ONE reusable AI shell and preserves cd/context across subsequent runs without clutter
    await fs.mkdir(path.join(dir, 'sub'), { recursive: true })
    const quick = await tool.execute(JSON.stringify({
      command: `node -e "console.log('zipply-ok-42')"`
    }), board)
    assert.equal(quick.success, true)
    assert.equal(quick.data.exitCode, 0)
    assert.match(quick.formattedContent, /zipply-ok-42/)
    assert.doesNotMatch(quick.formattedContent, /__ZDONE_/)

    const cdCall = await tool.execute(JSON.stringify({
      command: 'cd sub'
    }), board)
    assert.equal(cdCall.success, true)
    assert.equal(cdCall.data.terminalSessionId, quick.data.terminalSessionId)

    const pwdCheck = await tool.execute(JSON.stringify({
      command: `node -e "console.log('cwd=' + require('path').basename(process.cwd()))"`
    }), board)
    assert.equal(pwdCheck.success, true)
    assert.equal(pwdCheck.data.terminalSessionId, quick.data.terminalSessionId)
    assert.match(pwdCheck.formattedContent, /cwd=sub/)
    assert.doesNotMatch(pwdCheck.formattedContent, /__ZDONE_/)

    const failing = await tool.execute(JSON.stringify({
      command: 'node -e "process.exit(2)"'
    }), board)
    assert.equal(failing.error, true)
    assert.equal(failing.data.exitCode, 2)
    assert.equal(failing.data.terminalSessionId, quick.data.terminalSessionId)

    // Still only ONE reusable AI session created after 4 commands!
    assert.equal(mgr.list(owner).length, 1)

    // 2. Background command starts a separate session with short prefix ID; list/stop work
    const bg = await tool.execute(JSON.stringify({
      action: 'run',
      background: true,
      command: `node -e "console.log('bg-boot'); setTimeout(() => console.log('bg-tick'), 3500)"`
    }), board)
    assert.equal(bg.success, true)
    assert.ok(bg.data.status === 'starting' || bg.data.status === 'running')
    assert.notEqual(bg.data.terminalSessionId, quick.data.terminalSessionId)
    const shortId = bg.data.terminalSessionId.slice(0, 8)

    const listed = await tool.execute(JSON.stringify({ action: 'list' }), board)
    assert.equal(listed.success, true)
    assert.match(listed.formattedContent, new RegExp(shortId))

    const stoppedBg = await tool.execute(JSON.stringify({ action: 'stop', id: shortId }), board)
    assert.equal(stoppedBg.success, true)

    // 3. Persistent interactive shell via open -> run inside id -> write -> stop
    const opened = await tool.execute(JSON.stringify({
      action: 'open',
      title: 'Work Shell'
    }), board)
    assert.equal(opened.success, true)
    const shellShortId = opened.data.terminalSessionId.slice(0, 8)

    const ranInside = await tool.execute(JSON.stringify({
      action: 'run',
      id: shellShortId,
      command: 'echo persistent-shell-hit',
      yield_ms: 1200
    }), board)
    assert.equal(ranInside.success, true)
    assert.match(ranInside.formattedContent, /persistent-shell-hit/)

    const wrote = await tool.execute(JSON.stringify({
      action: 'write',
      id: shellShortId,
      input: 'echo second-write\n',
      yield_ms: 1200
    }), board)
    assert.equal(wrote.success, true)
    assert.match(wrote.formattedContent, /second-write/)

    // Unknown ID suggests active ID cleanly
    const badId = await tool.execute(JSON.stringify({ action: 'read', id: 'missing-id' }), board)
    assert.equal(badId.error, true)
    assert.match(badId.formattedContent, new RegExp(shellShortId))

    const stoppedShell = await tool.execute(JSON.stringify({ action: 'stop', id: shellShortId }), board)
    assert.equal(stoppedShell.success, true)

    // 4. User terminal is visible for read/list, but blocked from AI write/stop
    const userSnap = await mgr.startInteractiveShell(owner, dir)
    mgr.writeUserInput(owner, userSnap.id, 'echo user-terminal-visible\r')

    let userRead
    for (let attempt = 0; attempt < 6; attempt++) {
      userRead = await tool.execute(JSON.stringify({
        action: 'read',
        id: userSnap.id.slice(0, 8),
        wait_ms: 1000,
        tail_lines: 30
      }), board)
      if (/user-terminal-visible/.test(userRead.formattedContent)) break
    }
    assert.equal(userRead.success, true)
    assert.match(userRead.formattedContent, /user-terminal-visible/)

    const userWrite = await tool.execute(JSON.stringify({
      action: 'write',
      id: userSnap.id.slice(0, 8),
      input: 'echo nope\n'
    }), board)
    assert.equal(userWrite.error, true)
    assert.match(userWrite.formattedContent, /открыт пользователем/)

    // 5. Read-only mode blocks mutating run, allows non-mutating list/read
    const agent = new ZipplyAgent()
    const roBoard = makeBoard(dir, { accessMode: 'read-only' })
    const roMessages = []
    await ToolExecutor.executeCalls(
      agent,
      [{ id: 't_run', name: 'terminal', argumentsJson: JSON.stringify({ action: 'run', command: 'echo hi' }) }],
      roMessages,
      roBoard,
      () => {}
    )
    assert.match(roMessages[0].content, /только для чтения/i)

    const roListMessages = []
    await ToolExecutor.executeCalls(
      agent,
      [{ id: 't_list', name: 'terminal', argumentsJson: JSON.stringify({ action: 'list' }) }],
      roListMessages,
      roBoard,
      () => {}
    )
    assert.doesNotMatch(roListMessages[0].content, /только для чтения/i)
  } finally {
    await mgr.shutdown()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
})

test('TerminalTool executes real PTY shell commands immediately without >> hang or wrapper noise', async () => {
  const { TerminalSessionManager } = load('src/main/agent/services/TerminalSessionManager.ts')
  const { TerminalTool } = load('src/main/agent/tools/TerminalTool.ts')

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-terminal-pty-'))
  const mgr = new TerminalSessionManager()
  const tool = new TerminalTool(mgr)
  const board = makeBoard(dir)

  try {
    const res = await tool.execute(JSON.stringify({
      command: process.platform === 'win32'
        ? 'echo "Terminal OK"; $PSVersionTable.PSVersion.ToString(); Get-Location | Select-Object -ExpandProperty Path'
        : 'echo "Terminal OK"; uname -s; pwd'
    }), board)
    assert.equal(res.success, true)
    assert.equal(res.data.exitCode, 0)
    assert.match(res.formattedContent, /Terminal OK/)
    assert.doesNotMatch(res.formattedContent, />>/)
    assert.doesNotMatch(res.formattedContent, /__ZDONE_/)
    assert.doesNotMatch(res.formattedContent, /LASTEXITCODE=0/)
  } finally {
    await mgr.shutdown()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
})

test('TerminalTool isolates escalated sandbox sessions, emits exit diagnostics, and surfaces sandbox in EnvironmentProvider', async () => {
  const { TerminalSessionManager } = load('src/main/agent/services/TerminalSessionManager.ts')
  const { TerminalTool } = load('src/main/agent/tools/TerminalTool.ts')
  const { EnvironmentProvider } = load('src/main/agent/core/PromptProviders.ts')

  const ctxBlock = EnvironmentProvider.render({ workspacePath: process.cwd() }, { accessMode: 'confirm', planMode: false })
  assert.match(ctxBlock, /Sandbox:/)
  assert.match(ctxBlock, /net=off/)

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-terminal-sandbox-'))
  const mgr = new TerminalSessionManager({ forceSpawnFallback: true })
  const tool = new TerminalTool(mgr)

  try {
    const restrictedBoard = makeBoard(dir, {
      accessMode: 'confirm',
      sandbox: { profile: 'workspace-write', network: 'off', writableRoots: [dir] }
    })
    const first = await tool.execute(JSON.stringify({ command: 'echo "safe && sound"; node -e "process.exit(127)"' }), restrictedBoard)
    assert.match(first.formattedContent, /Диагностика: код 127: команда не найдена в PATH/)
    assert.doesNotMatch(first.formattedContent, /не поддерживается/)

    const escalatedBoard = makeBoard(dir, {
      accessMode: 'confirm',
      sandbox: { profile: 'unrestricted', network: 'on', writableRoots: [dir] }
    })
    // Reusing explicit restricted id must refuse mismatching sandbox escalation
    const explicitDenied = await tool.execute(JSON.stringify({
      action: 'run',
      id: first.data.terminalSessionId.slice(0, 8),
      command: 'echo blocked'
    }), escalatedBoard)
    assert.equal(explicitDenied.error, true)
    assert.match(explicitDenied.formattedContent, /ограничен песочницей/)

    // Without id, TerminalTool spawns a fresh escalated session instead of reusing the restricted one
    const escalated = await tool.execute(JSON.stringify({ command: 'echo escalated-ok' }), escalatedBoard)
    assert.equal(escalated.success, true)
    assert.notEqual(escalated.data.terminalSessionId, first.data.terminalSessionId)
  } finally {
    await mgr.shutdown()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
})
