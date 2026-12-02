import { spawnSync } from 'child_process'
import { existsSync } from 'fs'
import * as path from 'path'
import { normalizeTerminalShell, terminalShells, type DetectedShellInfo, type TerminalShellPreference } from '../../../shared/terminal'

export interface TerminalShell {
  shell: string
  name: string
  kind: 'powershell' | 'cmd' | 'posix' | 'fish'
}

let defaultShell: TerminalShell | undefined
let cachedDetectedShells: DetectedShellInfo[] | undefined

function identify(shell: string, name = path.basename(shell)): TerminalShell {
  const base = path.basename(shell).toLowerCase().replace(/\.exe$/, '')
  const kind = base === 'powershell' || base === 'pwsh' ? 'powershell' : base === 'cmd' ? 'cmd' : base === 'fish' ? 'fish' : 'posix'
  return { shell, name, kind }
}

function findExecutableOnPath(binary: string): string | null {
  try {
    if (process.platform === 'win32') {
      const res = spawnSync('where.exe', [binary], { windowsHide: true, timeout: 2000, encoding: 'utf8' })
      if (res.status === 0 && res.stdout) {
        const first = res.stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean)
        if (first) return first
      }
      return null
    }
    const res = spawnSync('which', [binary], { timeout: 2000, encoding: 'utf8' })
    if (res.status === 0 && res.stdout) {
      const first = res.stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean)
      if (first) return first
    }
  } catch {
    // Ignore probe failures
  }
  return null
}

function resolveGitBashPath(): string | null {
  const candidates = [
    process.env.ProgramW6432,
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')
  ]
    .filter((root): root is string => Boolean(root))
    .map(root => path.join(root, 'Git', 'bin', 'bash.exe'))
  return candidates.find(existsSync) ?? null
}

export function resolveTerminalShell(preference: unknown, customShellPath?: string): TerminalShell {
  const profile = normalizeTerminalShell(preference)
  if (profile === 'custom') {
    const custom = typeof customShellPath === 'string' ? customShellPath.trim() : ''
    if (custom) {
      return identify(custom, path.basename(custom) || terminalShells.custom)
    }
  }
  if (profile !== 'auto' && profile !== 'custom') {
    if (profile === 'cmd' && process.platform === 'win32') {
      return identify(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'), terminalShells.cmd)
    }
    if (profile === 'git-bash') {
      return identify(resolveGitBashPath() ?? 'bash.exe', terminalShells[profile])
    }
    if (profile === 'wsl') {
      return identify('wsl.exe', terminalShells.wsl)
    }
    const shell = process.platform === 'win32' ? `${profile}.exe` : profile
    return identify(shell, terminalShells[profile])
  }
  if (defaultShell) return defaultShell
  if (process.platform === 'win32') {
    const pwshPath = findExecutableOnPath('pwsh.exe')
    defaultShell = pwshPath
      ? identify(pwshPath, terminalShells.pwsh)
      : identify(
          path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
          terminalShells.powershell
        )
  } else {
    defaultShell = identify(process.env.SHELL?.trim() || '/bin/bash')
  }
  return defaultShell
}

export function detectAvailableShells(forceRefresh = false): DetectedShellInfo[] {
  if (cachedDetectedShells && !forceRefresh) return cachedDetectedShells
  const autoResolved = resolveTerminalShell('auto')
  const autoBase = path.basename(autoResolved.shell).toLowerCase()

  const results: DetectedShellInfo[] = []

  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows'
    const pwshPath = findExecutableOnPath('pwsh.exe')
    const ps5Path = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const cmdPath = path.join(sysRoot, 'System32', 'cmd.exe')
    const gitBashPath = resolveGitBashPath()
    const wslPath = findExecutableOnPath('wsl.exe')

    const entries: Array<{ id: TerminalShellPreference; path: string | null; fallback: string }> = [
      { id: 'pwsh', path: pwshPath, fallback: 'pwsh.exe' },
      { id: 'powershell', path: existsSync(ps5Path) ? ps5Path : findExecutableOnPath('powershell.exe'), fallback: 'powershell.exe' },
      { id: 'cmd', path: existsSync(cmdPath) ? cmdPath : findExecutableOnPath('cmd.exe'), fallback: 'cmd.exe' },
      { id: 'git-bash', path: gitBashPath, fallback: 'C:\\Program Files\\Git\\bin\\bash.exe' },
      { id: 'wsl', path: wslPath, fallback: 'wsl.exe' }
    ]

    for (const item of entries) {
      const resolvedPath = item.path ?? item.fallback
      const available = Boolean(item.path)
      results.push({
        id: item.id,
        label: terminalShells[item.id],
        path: resolvedPath,
        available,
        isDefault: available && path.basename(resolvedPath).toLowerCase() === autoBase
      })
    }
  } else {
    const posixCandidates: Array<{ id: TerminalShellPreference; paths: string[]; bin: string }> = [
      { id: 'zsh', paths: ['/bin/zsh', '/usr/bin/zsh', '/opt/homebrew/bin/zsh', '/usr/local/bin/zsh'], bin: 'zsh' },
      { id: 'bash', paths: ['/bin/bash', '/usr/bin/bash', '/opt/homebrew/bin/bash', '/usr/local/bin/bash'], bin: 'bash' },
      { id: 'fish', paths: ['/usr/bin/fish', '/opt/homebrew/bin/fish', '/usr/local/bin/fish'], bin: 'fish' },
      { id: 'sh', paths: ['/bin/sh', '/usr/bin/sh'], bin: 'sh' },
      { id: 'pwsh', paths: ['/usr/bin/pwsh', '/usr/local/bin/pwsh', '/opt/homebrew/bin/pwsh'], bin: 'pwsh' }
    ]

    for (const item of posixCandidates) {
      const found = item.paths.find(existsSync) ?? findExecutableOnPath(item.bin)
      results.push({
        id: item.id,
        label: terminalShells[item.id],
        path: found ?? item.bin,
        available: Boolean(found),
        isDefault: Boolean(found && path.basename(found).toLowerCase() === autoBase)
      })
    }
  }

  cachedDetectedShells = results
  return results
}

export const CMD_SOURCE_ENV = 'ZIPPLY_TERMINAL_CMD_SOURCE'

export function commandShellArgs({ shell, kind }: TerminalShell, command: string): string[] | string {
  if (kind === 'cmd') {
    // The inner cmd inherits UTF-8. Delayed expansion passes the source without parsing it in the outer cmd.
    return `/d /v:on /s /c "chcp 65001>nul & "${shell}" /d /s /c "!${CMD_SOURCE_ENV}!""`
  }
  if (kind === 'powershell') {
    const wrapped = [
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::UTF8',
      '$OutputEncoding = [System.Text.UTF8Encoding]::UTF8',
      `& { ${command} }`,
      'if (-not $?) { if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE } else { exit 1 } }',
      'if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
      'exit 0'
    ].join('; ')
    return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', wrapped]
  }
  return ['-c', command]
}

export function interactiveShellArgs(
  { shell, kind }: TerminalShell,
  aiFastUtf8 = false,
  options?: { loadProfile?: boolean; extraArgs?: string[] }
): string[] | string {
  const extra = options?.extraArgs ?? []
  if (kind === 'powershell') {
    if (aiFastUtf8) {
      const initCmd =
        '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::UTF8; ' +
        '$OutputEncoding = [System.Text.UTF8Encoding]::UTF8; ' +
        'if (Get-Module PSReadLine) { Remove-Module PSReadLine -Force -ErrorAction SilentlyContinue }; ' +
        'function global:__zr([string]$b,[string]$t){ ' +
        '$global:LASTEXITCODE=0; $__ok=$true; ' +
        'try { . ([scriptblock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b)))); $__ok=$? } ' +
        'catch { $__ok=$false; $host.UI.WriteErrorLine(($_ | Out-String).TrimEnd()) }; ' +
        '$__zc=if(-not $__ok){if($global:LASTEXITCODE -and $global:LASTEXITCODE -ne 0){$global:LASTEXITCODE}else{1}}elseif($global:LASTEXITCODE -and $global:LASTEXITCODE -ne 0){$global:LASTEXITCODE}else{0}; ' +
        'Write-Host ("__ZDONE_${t}:" + $__zc + ":" + (Get-Location).Path + "__") ' +
        '}'
      return [
        '-NoLogo',
        '-NoProfile',
        '-NoExit',
        '-Command',
        initCmd
      ]
    }
    const args = ['-NoLogo']
    if (options?.loadProfile === false) args.push('-NoProfile')
    return [...args, ...extra]
  }
  if (kind === 'cmd') {
    const extraCmd = extra.length > 0 ? ` ${extra.join(' ')}` : ''
    return `/d /s /c "chcp 65001>nul & "${shell}" /d${extraCmd}"`
  }
  const base = path.basename(shell).toLowerCase().replace(/\.exe$/, '')
  if (kind === 'fish') {
    const baseArgs = options?.loadProfile === false ? ['--no-config'] : ['-i']
    return [...baseArgs, ...extra]
  }
  if (options?.loadProfile === false) {
    const noProfileArgs = base === 'bash' ? ['--noprofile', '--norc'] : base === 'zsh' ? ['--no-rcs'] : ['-i']
    return [...noProfileArgs, ...extra]
  }
  const defaultArgs = base === 'zsh' || base === 'bash' ? ['-il'] : ['-i']
  return [...defaultArgs, ...extra]
}
