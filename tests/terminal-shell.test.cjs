const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')

function load(file) {
  const r = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external',
    loader: { '.svg': 'dataurl' }
  })
  const m = new Module(path.resolve(file), module)
  m.filename = path.resolve(file)
  m.paths = module.paths
  m._compile(r.outputFiles[0].text, m.filename)
  return m.exports
}

function makeMockFs(files) {
  const set = new Set(files.map(f => f.toLowerCase()))
  const exact = new Set(files)
  const has = (p, win) => (win ? set.has(String(p).toLowerCase()) : exact.has(String(p)))
  return {
    win: {
      isFile: p => has(p, true),
      isExecutable: p => has(p, true)
    },
    unix: {
      isFile: p => has(p, false),
      isExecutable: p => has(p, false)
    }
  }
}

test('Windows auto-detection checks SHELL, pwsh, Windows PowerShell, Git Bash, COMSPEC and rejects WindowsApps bash stub', () => {
  const { resolveTerminalShell } = load('src/main/agent/services/TerminalShell.ts')
  const files = [
    'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe',
    'C:\\CustomGit\\cmd\\git.exe',
    'C:\\CustomGit\\bin\\bash.exe',
    'C:\\CustomGit\\usr\\bin\\bash.exe',
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    'C:\\Windows\\System32\\cmd.exe'
  ]
  const fsMock = makeMockFs(files).win
  const baseEnv = {
    PATH: 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps;C:\\CustomGit\\cmd',
    SystemRoot: 'C:\\Windows',
    COMSPEC: 'C:\\Windows\\System32\\cmd.exe'
  }

  // Git Bash resolved via git.exe in PATH, never via WindowsApps\bash.exe
  const gitBash = resolveTerminalShell('git-bash', { platform: 'win32', env: baseEnv, ...fsMock })
  assert.equal(gitBash.id, 'git-bash')
  assert.equal(gitBash.shell, 'C:\\CustomGit\\bin\\bash.exe')
  assert.equal(gitBash.name, 'Git Bash')
  assert.equal(gitBash.available, true)

  // Default without SHELL or pwsh picks Windows PowerShell with full path & canonical name
  const defaultWin = resolveTerminalShell('auto', { platform: 'win32', env: baseEnv, ...fsMock })
  assert.equal(defaultWin.id, 'powershell')
  assert.equal(defaultWin.shell, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  assert.equal(defaultWin.name, 'Windows PowerShell')
  assert.equal(defaultWin.available, true)

  // With PowerShell 7 installed in Program Files, auto prefers PowerShell 7
  const withPwsh = makeMockFs([...files, 'C:\\Program Files\\PowerShell\\7\\pwsh.exe']).win
  const pwshAuto = resolveTerminalShell('auto', {
    platform: 'win32',
    env: { ...baseEnv, ProgramFiles: 'C:\\Program Files' },
    ...withPwsh
  })
  assert.equal(pwshAuto.id, 'pwsh')
  assert.equal(pwshAuto.shell, 'C:\\Program Files\\PowerShell\\7\\pwsh.exe')
  assert.equal(pwshAuto.name, 'PowerShell 7')

  // When launched from Git Bash (SHELL=/usr/bin/bash), auto honors SHELL and maps to Git Bash executable
  const envShell = resolveTerminalShell('auto', {
    platform: 'win32',
    env: { ...baseEnv, SHELL: '/usr/bin/bash' },
    ...withPwsh
  })
  assert.equal(envShell.id, 'git-bash')
  assert.equal(envShell.shell, 'C:\\CustomGit\\usr\\bin\\bash.exe')
  assert.equal(envShell.name, 'Git Bash')
  assert.equal(envShell.source, 'env')

  // When SHELL points to WindowsApps bash.exe stub, auto ignores it
  const stubEnvShell = resolveTerminalShell('auto', {
    platform: 'win32',
    env: { ...baseEnv, SHELL: 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe' },
    ...fsMock
  })
  assert.equal(stubEnvShell.id, 'powershell')

  // When neither PowerShell nor Git Bash exists, auto falls back to COMSPEC
  const cmdOnlyFs = makeMockFs(['D:\\Tools\\cmd.exe']).win
  const cmdFallback = resolveTerminalShell('auto', {
    platform: 'win32',
    env: { PATH: '', SystemRoot: 'C:\\Windows', COMSPEC: 'D:\\Tools\\cmd.exe' },
    ...cmdOnlyFs
  })
  assert.equal(cmdFallback.id, 'cmd')
  assert.equal(cmdFallback.shell, 'D:\\Tools\\cmd.exe')
  assert.equal(cmdFallback.name, 'Командная строка')
})

test('Unix auto-detection validates SHELL, skips blacklisted/missing shells, and uses OS-appropriate fallbacks', () => {
  const { resolveTerminalShell } = load('src/main/agent/services/TerminalShell.ts')

  // macOS without SHELL prefers zsh over bash
  const macFs = makeMockFs(['/bin/zsh', '/bin/bash', '/bin/sh']).unix
  const macAuto = resolveTerminalShell('auto', { platform: 'darwin', env: { PATH: '/bin:/usr/bin' }, ...macFs })
  assert.equal(macAuto.id, 'zsh')
  assert.equal(macAuto.shell, '/bin/zsh')
  assert.equal(macAuto.name, 'Zsh')

  // Minimal Linux (Alpine) with missing SHELL and no bash falls back to /bin/sh
  const alpineFs = makeMockFs(['/bin/sh']).unix
  const alpineAuto = resolveTerminalShell('auto', {
    platform: 'linux',
    env: { PATH: '/bin:/usr/bin', SHELL: '/usr/bin/zsh' },
    ...alpineFs
  })
  assert.equal(alpineAuto.id, 'sh')
  assert.equal(alpineAuto.shell, '/bin/sh')

  // Blacklisted SHELL (nu) is skipped in favor of installed bash
  const linuxFs = makeMockFs(['/usr/bin/nu', '/bin/bash', '/bin/sh']).unix
  const nuSkipped = resolveTerminalShell('auto', {
    platform: 'linux',
    env: { PATH: '/bin:/usr/bin', SHELL: '/usr/bin/nu' },
    ...linuxFs
  })
  assert.equal(nuSkipped.id, 'bash')
  assert.equal(nuSkipped.shell, '/bin/bash')

  // Supported fish SHELL is preserved
  const fishFs = makeMockFs(['/usr/bin/fish', '/bin/bash', '/bin/sh']).unix
  const fishShell = resolveTerminalShell('auto', {
    platform: 'linux',
    env: { PATH: '/bin:/usr/bin', SHELL: '/usr/bin/fish' },
    ...fishFs
  })
  assert.equal(fishShell.id, 'fish')
  assert.equal(fishShell.shell, '/usr/bin/fish')
  assert.equal(fishShell.kind, 'fish')
})

test('Unavailable explicit shell preference falls back to detected auto shell instead of returning missing binary', () => {
  const { resolveTerminalShell } = load('src/main/agent/services/TerminalShell.ts')
  const fsMock = makeMockFs([
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    'C:\\Windows\\System32\\cmd.exe'
  ]).win
  const env = { PATH: '', SystemRoot: 'C:\\Windows', COMSPEC: 'C:\\Windows\\System32\\cmd.exe' }

  const resolvedPwsh = resolveTerminalShell('pwsh', { platform: 'win32', env, ...fsMock })
  assert.equal(resolvedPwsh.id, 'powershell')
  assert.equal(resolvedPwsh.shell, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')

  const resolvedGitBash = resolveTerminalShell('git-bash', { platform: 'win32', env, ...fsMock })
  assert.equal(resolvedGitBash.id, 'powershell')
})

test('discoverTerminalShells reports detected default shell and availability per platform option', () => {
  const { discoverTerminalShells } = load('src/main/agent/services/TerminalShell.ts')
  const fsMock = makeMockFs([
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    'C:\\Windows\\System32\\cmd.exe',
    'C:\\Program Files\\Git\\bin\\bash.exe'
  ]).win
  const discovery = discoverTerminalShells({
    platform: 'win32',
    env: { PATH: '', SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', COMSPEC: 'C:\\Windows\\System32\\cmd.exe' },
    ...fsMock
  })
  assert.equal(discovery.platform, 'win32')
  assert.equal(discovery.detected.id, 'powershell')
  assert.equal(discovery.detected.name, 'Windows PowerShell')
  const byId = Object.fromEntries(discovery.shells.map(s => [s.id, s]))
  assert.equal(byId.pwsh.available, false)
  assert.equal(byId.pwsh.path, null)
  assert.equal(byId.powershell.available, true)
  assert.equal(byId.cmd.available, true)
  assert.equal(byId['git-bash'].available, true)
  assert.equal(byId['git-bash'].path, 'C:\\Program Files\\Git\\bin\\bash.exe')
})

test('EnvironmentProvider distinguishes PowerShell 7 from Windows PowerShell 5.1 and Git Bash', () => {
  const { formatShellPromptHint } = load('src/main/agent/core/PromptProviders.ts')
  assert.match(formatShellPromptHint({ id: 'pwsh', kind: 'powershell', name: 'PowerShell 7' }), /&&/)
  assert.doesNotMatch(formatShellPromptHint({ id: 'pwsh', kind: 'powershell', name: 'PowerShell 7' }), /недоступен/)
  assert.match(formatShellPromptHint({ id: 'powershell', kind: 'powershell', name: 'Windows PowerShell' }), /5\.1.*недоступен/)
  assert.match(formatShellPromptHint({ id: 'git-bash', kind: 'posix', name: 'Git Bash' }), /Git Bash/)
})

test('AgentTab shows auto-detected shell details and availability status', () => {
  const { AgentTab } = load('src/renderer/src/components/settings/tabs/AgentTab.tsx')
  const html = renderToStaticMarkup(React.createElement(AgentTab, {
    instruction: 'test',
    onChange: () => {},
    terminalShell: 'auto',
    onShellChange: () => {},
    shellDiscovery: {
      platform: 'win32',
      detected: {
        id: 'powershell',
        name: 'Windows PowerShell',
        path: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        kind: 'powershell',
        source: 'system',
        available: true
      },
      shells: [
        { id: 'pwsh', name: 'PowerShell 7', path: null, available: false },
        { id: 'powershell', name: 'Windows PowerShell', path: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', available: true },
        { id: 'cmd', name: 'Командная строка', path: 'C:\\Windows\\System32\\cmd.exe', available: true },
        { id: 'git-bash', name: 'Git Bash', path: 'C:\\Program Files\\Git\\bin\\bash.exe', available: true }
      ]
    }
  }))
  assert.match(html, /Автоматически \(Windows PowerShell\)/)
  assert.match(html, /PowerShell 7 \(не найдена\)/)
  assert.match(html, /C:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe/)
})

test('Git Bash resolved on Windows executes POSIX commands cleanly even with spaces in path', async (t) => {
  const { discoverTerminalShells } = load('src/main/agent/services/TerminalShell.ts')
  const { TerminalSessionManager } = load('src/main/agent/services/TerminalSessionManager.ts')
  const discovery = discoverTerminalShells()
  const gitBash = discovery.shells.find(item => item.id === 'git-bash')
  if (process.platform !== 'win32' || !gitBash?.available) {
    t.skip('Git Bash is not available on this host')
    return
  }
  const manager = new TerminalSessionManager({ forceSpawnFallback: true })
  const owner = { senderId: 1, sessionId: 'git-bash-test', workspace: process.cwd() }
  try {
    const res = await manager.startCommand({
      owner,
      cwd: owner.workspace,
      shellPreference: 'git-bash',
      command: 'VALUE="ok-git-bash" && printf "%s\\n" "$VALUE"',
      sandbox: { profile: 'unrestricted', network: 'off', writableRoots: [] }
    })
    assert.equal(res.session.shell, 'Git Bash')
    assert.equal(res.session.exitCode, 0, res.output)
    assert.match(res.output, /ok-git-bash/)
  } finally {
    await manager.shutdown()
  }
})

