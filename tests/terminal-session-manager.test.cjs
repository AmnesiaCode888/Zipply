const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const fs = require('node:fs/promises')
const os = require('node:os')
const workspace = require('./sandbox-workspace.cjs').createSandboxWorkspace()

function load(file) {
  const r = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const m = new Module(path.resolve(file), module)
  m.filename = path.resolve(file); m.paths = module.paths
  m._compile(r.outputFiles[0].text, m.filename)
  return m.exports
}

test('startCommand returns immediately when command finishes within yieldTimeMs', async () => {
  const { TerminalSessionManager } = load('src/main/agent/services/TerminalSessionManager.ts')
  const mgr = new TerminalSessionManager({ forceSpawnFallback: true })
  const owner = { senderId: 1, sessionId: 'chat-1', workspace }
  try {
    const res = await mgr.startCommand({
      owner,
      command: 'node -e "console.log(\'hello-zipply\')"',
      cwd: workspace,
      yieldTimeMs: 5000
    })
    assert.equal(res.session.status, 'exited')
    assert.equal(res.session.exitCode, 0)
    assert.match(res.output, /hello-zipply/)
  } finally {
    await mgr.shutdown()
  }
})

test('startCommand preserves non-zero exit codes', async () => {
  const { TerminalSessionManager } = load('src/main/agent/services/TerminalSessionManager.ts')
  const mgr = new TerminalSessionManager({ forceSpawnFallback: true })
  const owner = { senderId: 1, sessionId: 'chat-exit', workspace }
  try {
    const res = await mgr.startCommand({
      owner,
      command: 'node -e "console.error(\'boom\'); process.exit(7)"',
      cwd: workspace,
      yieldTimeMs: 5000
    })
    assert.equal(res.session.status, 'exited')
    assert.equal(res.session.exitCode, 7)
    assert.match(res.output, /boom/)
  } finally {
    await mgr.shutdown()
  }
})

test('startCommand auto-backgrounds long commands and writeInput can interact & stop them', async () => {
  const { TerminalSessionManager } = load('src/main/agent/services/TerminalSessionManager.ts')
  const mgr = new TerminalSessionManager({ forceSpawnFallback: true })
  const owner = { senderId: 1, sessionId: 'chat-2', workspace }
  const stranger = { senderId: 1, sessionId: 'chat-other', workspace }
  const events = []
  mgr.on('terminal_event', (_owner, evt) => events.push(evt.type))
  try {
    const started = await mgr.startCommand({
      owner,
      command: 'node -e "console.log(\'ready\'); process.stdin.on(\'data\', d => { console.log(\'GOT:\' + d.toString().trim()); process.exit(0) })"',
      cwd: workspace,
      yieldTimeMs: 800,
      tty: false
    })
    assert.equal(started.session.status, 'running')
    assert.ok(events.includes('session_created'))
    assert.ok(events.includes('session_output'))
    assert.equal(mgr.list(stranger).length, 0)
    assert.throws(() => mgr.attach(stranger, started.session.id), /не найден/i)

    const replied = await mgr.writeInput(owner, started.session.id, 'ping\n', { yieldTimeMs: 3000 })
    assert.equal(replied.session.status, 'exited')
    assert.match(replied.output, /GOT:ping/)
  } finally {
    await mgr.shutdown()
  }
})

test('sanitizeEnv strips sensitive API keys and tokens', () => {
  const { sanitizeEnv } = load('src/main/agent/services/TerminalSessionManager.ts')
  const env = sanitizeEnv({ PATH: '/bin', OPENAI_API_KEY: 'sk-123', ZIPPLY_TOKEN: 'secret', HOME: '/home/u' }, true)
  assert.equal(env.OPENAI_API_KEY, undefined)
  assert.equal(env.ZIPPLY_TOKEN, undefined)
  assert.equal(env.TERM, 'xterm-256color')
  assert.equal(env.HOME, '/home/u')
})

test('background tasks are identified at creation or promoted when a command yields', async () => {
  const { TerminalSessionManager } = load('src/main/agent/services/TerminalSessionManager.ts')
  const manager = new TerminalSessionManager({ forceSpawnFallback: true })
  const owner = { senderId: 1, sessionId: 'background-test', workspace }
  const options = {
    owner, cwd: owner.workspace, command: 'node -e "setTimeout(() => {}, 1500)"',
    sandbox: { profile: 'unrestricted', network: 'off', writableRoots: [] }
  }
  const events = []
  manager.on('terminal_event', (_owner, event) => events.push(event))
  try {
    const explicit = await manager.startCommand({ ...options, background: true, title: 'Dev server' })
    assert.equal(events.find(event => event.type === 'session_created').session.background, true)
    assert.equal(explicit.session.title, 'Dev server')
    const promoted = await manager.startCommand({ ...options, autoBackground: true, yieldTimeMs: 50 })
    assert.equal(promoted.session.background, true)
    assert.ok(events.some(event => event.type === 'session_state' && event.terminalId === promoted.session.id && event.background))
    await manager.sendSignal(owner, promoted.session.id, 'SIGKILL')
    assert.equal(manager.attach(owner, promoted.session.id).background, true)
  } finally {
    await manager.shutdown()
  }
})

test('the configured shell evaluates commands using its native syntax', async () => {
  const { TerminalSessionManager } = load('src/main/agent/services/TerminalSessionManager.ts')
  const manager = new TerminalSessionManager({ forceSpawnFallback: true })
  const owner = { senderId: 1, sessionId: 'shell-test', workspace }
  const windows = process.platform === 'win32'
  try {
    const result = await manager.startCommand({
      owner, cwd: owner.workspace,
      shellPreference: windows ? 'cmd' : 'sh',
      command: windows ? 'echo Привет && node -e "console.log(42)"' : 'printf "%s\\n" "$0" && node -e "console.log(42)"',
      sandbox: { profile: 'unrestricted', network: 'off', writableRoots: [] }
    })
    assert.equal(result.session.shell, windows ? 'Командная строка' : 'sh')
    assert.equal(result.session.exitCode, 0, result.output)
    if (windows) assert.match(result.output, /Привет/)
    assert.match(result.output, /^42\s*$/m)
  } finally {
    await manager.shutdown()
  }
})

test('Enter submits input in the interactive pipe fallback', { skip: process.platform !== 'win32' }, async () => {
  const { TerminalSessionManager } = load('src/main/agent/services/TerminalSessionManager.ts')
  const manager = new TerminalSessionManager({ forceSpawnFallback: true })
  const owner = { senderId: 1, sessionId: 'manual-shell', workspace }
  try {
    const started = await manager.startInteractiveShell(owner, owner.workspace, 80, 24, 'cmd')
    assert.equal(started.shell, 'Командная строка')
    let output = ''
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(output)), 3000)
      manager.on('terminal_event', (_owner, event) => {
        if (event.type !== 'session_output' || event.terminalId !== started.id) return
        output += event.chunk
        if (!/^user-terminal-ready\s*$/m.test(output)) return
        clearTimeout(timer)
        resolve(output)
      })
    })
    manager.writeUserInput(owner, started.id, 'echo user-terminal-ready\r')
    assert.match(await result, /^user-terminal-ready\s*$/m)
  } finally {
    await manager.shutdown()
  }
})

test('persists AI terminal log across manager restarts', async () => {
  const fs = require('node:fs/promises')
  const os = require('node:os')
  const { TerminalSessionManager } = load('src/main/agent/services/TerminalSessionManager.ts')
  const logDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-term-log-'))
  const owner = { senderId: 1, sessionId: 'chat-persist', workspace }
  try {
    const mgr1 = new TerminalSessionManager({ forceSpawnFallback: true, logDir })
    await mgr1.startCommand({
      owner,
      command: 'node -e "console.log(\'persisted-line-1\')"',
      cwd: workspace,
      yieldTimeMs: 5000
    })
    await mgr1.shutdown()

    const mgr2 = new TerminalSessionManager({ forceSpawnFallback: true, logDir })
    const log = await mgr2.getAiLog('chat-persist', owner.workspace)
    assert.match(log, /persisted-line-1/)
    assert.match(log, /\[код 0\]/)
    await mgr2.shutdown()
  } finally {
    await fs.rm(logDir, { recursive: true, force: true })
  }
})

test('sanitizeEnv disables pagers, raw AI logs redact secrets per workspace, findReusableAiSession matches sandbox, and errors keep 80% tail', async () => {
  const fs = require('node:fs/promises')
  const os = require('node:os')
  const { sanitizeEnv, TerminalSessionManager } = load('src/main/agent/services/TerminalSessionManager.ts')
  const { formatForLlm } = load('src/main/agent/services/TerminalOutputNormalizer.ts')

  const env = sanitizeEnv({ PATH: process.env.PATH || '' }, true, true)
  assert.equal(env.GIT_PAGER, 'cat')
  assert.equal(env.PAGER, 'cat')
  assert.equal(env.GIT_TERMINAL_PROMPT, '0')
  assert.equal(env.CI, 'true')

  const logDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-term-sec-'))
  const wsA = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-ws-a-'))
  const wsB = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-ws-b-'))
  const ownerA = { senderId: 1, sessionId: 'chat-sec', workspace: wsA }
  const ownerB = { senderId: 1, sessionId: 'chat-sec', workspace: wsB }
  const mgr = new TerminalSessionManager({ forceSpawnFallback: true, logDir })
  try {
    await mgr.startCommand({
      owner: ownerA,
      command: 'node -e "console.log(\'sk-proj-abcdefghijklmnopqrstuvwxyz123456\')"',
      cwd: wsA,
      sandbox: { profile: 'unrestricted', network: 'on', writableRoots: [wsA] },
      yieldTimeMs: 5000
    })
    await mgr.startCommand({
      owner: ownerB,
      command: 'node -e "console.log(\'workspace-b-only\')"',
      cwd: wsB,
      sandbox: { profile: 'unrestricted', network: 'on', writableRoots: [wsB] },
      yieldTimeMs: 5000
    })

    const logA = await mgr.getAiLog('chat-sec', wsA)
    const logB = await mgr.getAiLog('chat-sec', wsB)
    assert.doesNotMatch(logA, /sk-proj-/)
    assert.match(logA, /\[REDACTED\]/)
    assert.doesNotMatch(logA, /workspace-b-only/)
    assert.match(logB, /workspace-b-only/)

    const openRes = await mgr.openAiShell({
      owner: ownerA,
      cwd: wsA,
      sandbox: { profile: 'workspace-write', network: 'off', writableRoots: [wsA] },
      yieldTimeMs: 1200
    })
    assert.ok(mgr.findReusableAiSession(ownerA, { profile: 'workspace-write', network: 'off', writableRoots: [wsA] }))
    assert.equal(
      mgr.findReusableAiSession(ownerA, { profile: 'unrestricted', network: 'on', writableRoots: [wsA] }),
      undefined
    )
    assert.equal(openRes.session.sandboxNetwork, 'off')
  } finally {
    await mgr.shutdown()
    await fs.rm(logDir, { recursive: true, force: true })
    await fs.rm(wsA, { recursive: true, force: true })
    await fs.rm(wsB, { recursive: true, force: true })
  }

  const manyLines = Array.from({ length: 120 }, (_, i) => `line-${i + 1}`).join('\n')
  const errFmt = await formatForLlm(manyLines, { maxLines: 50, isError: true })
  assert.equal(errFmt.truncated, true)
  // 20% of 50 = 10 head lines, 40 tail lines -> line-10 included, line-15 omitted, line-85 included
  assert.match(errFmt.text, /\bline-10\b/)
  assert.doesNotMatch(errFmt.text, /\bline-15\b/)
  assert.match(errFmt.text, /\bline-85\b/)
})

test('detectAvailableShells, custom shell resolution, interactiveShellArgs, and terminal normalizers work as expected', () => {
  const { detectAvailableShells, resolveTerminalShell, interactiveShellArgs } = load('src/main/agent/services/TerminalShell.ts')
  const {
    parseShellArgs,
    normalizeTerminalFontSize,
    normalizeTerminalLineHeight,
    normalizeTerminalScrollback,
    normalizeTerminalCursorStyle,
    normalizeTerminalCwdMode
  } = load('src/shared/terminal.ts')

  const detected = detectAvailableShells(true)
  assert.ok(Array.isArray(detected) && detected.length > 0)
  assert.ok(detected.some(s => s.available && s.isDefault))

  const customPath = process.platform === 'win32' ? 'C:\\Tools\\pwsh.exe' : '/opt/tools/pwsh'
  const customPs = resolveTerminalShell('custom', customPath)
  assert.equal(customPs.kind, 'powershell')
  assert.equal(customPs.shell, customPath)

  const psNoProfile = interactiveShellArgs(customPs, false, { loadProfile: false, extraArgs: ['-WorkingDirectory', 'C:\\Work'] })
  assert.deepEqual(psNoProfile, ['-NoLogo', '-NoProfile', '-WorkingDirectory', 'C:\\Work'])

  const bashShell = resolveTerminalShell('bash')
  assert.deepEqual(interactiveShellArgs(bashShell, false, { loadProfile: false, extraArgs: ['--login'] }), [
    '--noprofile',
    '--norc',
    '--login'
  ])

  assert.deepEqual(parseShellArgs('-NoLogo -Command "Write-Host \'hi\'"'), ['-NoLogo', '-Command', "Write-Host 'hi'"])
  assert.equal(normalizeTerminalFontSize(6), 10)
  assert.equal(normalizeTerminalFontSize(28), 20)
  assert.equal(normalizeTerminalLineHeight(2.5), 1.8)
  assert.equal(normalizeTerminalScrollback(100), 500)
  assert.equal(normalizeTerminalCursorStyle('block'), 'block')
  assert.equal(normalizeTerminalCursorStyle('invalid'), 'bar')
  assert.equal(normalizeTerminalCwdMode('home'), 'home')
  assert.equal(normalizeTerminalCwdMode('other'), 'workspace')
})

test('piped fish retains cwd, quotes, multiline input and exit status without closing stdin', async t => {
  if (process.platform !== 'linux' || require('node:child_process').spawnSync('fish', ['--version']).status !== 0) {
    return t.skip('requires Linux and fish')
  }
  const { TerminalSessionManager } = load('src/main/agent/services/TerminalSessionManager.ts')
  const mgr = new TerminalSessionManager({ forceSpawnFallback: true })
  const owner = { senderId: 7, sessionId: 'fish-pipe', workspace }
  const folder = path.join(workspace, 'fish-work')
  require('node:fs').mkdirSync(folder, {recursive:true})
  try {
    const first = await mgr.openAiShell({
      owner, cwd: workspace, shellPreference: 'fish',
      initialCommand: "cd fish-work\nbegin\n  echo 'one \\ two'\n  echo \"Привет\"\nend\nfalse",
      yieldTimeMs: 3000,
      sandbox: { profile:'workspace-write', network:'off', writableRoots:[workspace] }
    })
    assert.equal(first.session.sandboxProfile, 'workspace-write')
    assert.equal(first.commandExitCode, 1)
    assert.match(first.output, /one \\ two/)
    assert.match(first.output, /Привет/)
    const invalid = await mgr.runInSession(owner, first.session.id, 'echo (', {yieldTimeMs:3000})
    assert.ok(typeof invalid.commandExitCode === 'number' && invalid.commandExitCode !== 0)
    const next = await mgr.runInSession(owner, first.session.id, 'pwd', {yieldTimeMs:3000})
    assert.equal(next.commandExitCode, 0)
    assert.ok(next.output.includes(folder), next.output)
    assert.doesNotMatch(next.output, /__ZDONE_/)
  } finally { await mgr.shutdown() }
})

test('terminal log batches short writes, keeps the final line, and flushes before reading', async t => {
  const { TerminalSessionManager } = load('src/main/agent/services/TerminalSessionManager.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-log-buffer-'))
  t.after(() => fs.rm(dir, {recursive:true, force:true}))
  const manager = new TerminalSessionManager({logDir:dir})
  const owner = { senderId: 1, sessionId: 'batch-log', workspace:dir }
  for (let i=0;i<2000;i++) manager.appendAiLog(owner, 'строка\n')
  manager.appendAiLog(owner, 'final\n')
  assert.deepEqual(await fs.readdir(dir), [])
  assert.equal(await manager.getAiLog(owner.sessionId,dir), 'строка\n'.repeat(2000)+'final\n')
  manager.appendAiLog(owner, 'shutdown\n')
  await manager.shutdown()
  assert.match(await manager.getAiLog(owner.sessionId,dir), /final\nshutdown\n$/)
})
