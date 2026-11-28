import { accessSync, constants, statSync } from 'fs'
import * as path from 'path'
import {
  normalizeTerminalShell,
  terminalShells,
  type TerminalShellDiscovery,
  type TerminalShellId,
  type TerminalShellKind,
  type TerminalShellOptionInfo,
  type TerminalShellSource
} from '../../../shared/terminal'

export interface TerminalShell {
  id: TerminalShellId | string
  shell: string
  name: string
  kind: TerminalShellKind
  source: TerminalShellSource
  available: boolean
}

export interface ShellProbeContext {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  isFile?: (filePath: string) => boolean
  isExecutable?: (filePath: string) => boolean
}

const UNSUPPORTED_ENV_SHELLS = new Set([
  'nu',
  'nushell',
  'elvish',
  'xonsh',
  'csh',
  'tcsh',
  'nologin',
  'false',
  'true',
  'sync',
  'halt',
  'shutdown'
])

const WINDOWS_SHELL_ORDER: TerminalShellId[] = ['pwsh', 'powershell', 'cmd', 'git-bash']
const UNIX_SHELL_ORDER: TerminalShellId[] = ['bash', 'zsh', 'sh', 'fish', 'pwsh']

function defaultIsFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function defaultIsExecutable(filePath: string, platform: NodeJS.Platform): boolean {
  if (!defaultIsFile(filePath)) return false
  if (platform === 'win32') return true
  try {
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

interface NormalizedProbe {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  pathMod: typeof path.posix | typeof path.win32
  allowEnvShell: boolean
  isFile: (filePath: string) => boolean
  isExecutable: (filePath: string) => boolean
}

function createProbe(ctx?: ShellProbeContext): NormalizedProbe {
  const platform = ctx?.platform ?? process.platform
  const env = ctx?.env ?? process.env
  const pathMod = platform === 'win32' ? path.win32 : path.posix
  const isFile = ctx?.isFile ?? defaultIsFile
  const isExecutable = ctx?.isExecutable ?? ((p: string) => defaultIsExecutable(p, platform))
  // Inherited Git Bash SHELL under node --test on Windows should not override Windows test commands.
  const allowEnvShell = Boolean(ctx?.env) || !(platform === 'win32' && env.NODE_TEST_CONTEXT)
  return { platform, env, pathMod, allowEnvShell, isFile, isExecutable }
}

function envVar(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name]
  if (typeof direct === 'string') return direct
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && typeof v === 'string') return v
  }
  return undefined
}

function isWindowsBashStub(filePath: string, platform: NodeJS.Platform): boolean {
  if (platform !== 'win32') return false
  const normalized = filePath.replace(/\//g, '\\').toLowerCase()
  return (
    normalized.includes('\\microsoft\\windowsapps\\bash.exe') ||
    normalized.endsWith('\\system32\\bash.exe') ||
    normalized.endsWith('\\syswow64\\bash.exe')
  )
}

function findExecutableInPath(
  names: string[],
  probe: NormalizedProbe,
  rejectStubBash = false
): string | null {
  const rawPath = envVar(probe.env, 'PATH') || ''
  if (!rawPath) return null
  const sep = probe.platform === 'win32' ? ';' : ':'
  const dirs = rawPath
    .split(sep)
    .map(entry => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)

  for (const dir of dirs) {
    for (const rawName of names) {
      const candidates =
        probe.platform === 'win32' && !rawName.toLowerCase().endsWith('.exe')
          ? [`${rawName}.exe`, rawName]
          : [rawName]
      for (const candidateName of candidates) {
        const fullPath = probe.pathMod.join(dir, candidateName)
        if (rejectStubBash && isWindowsBashStub(fullPath, probe.platform)) continue
        if (probe.isExecutable(fullPath)) return fullPath
      }
    }
  }
  return null
}

function baseShellName(shellPath: string, pathMod: typeof path.posix | typeof path.win32): string {
  return pathMod.basename(shellPath).toLowerCase().replace(/\.exe$/, '')
}

function buildShell(
  shell: string,
  id: TerminalShellId | string,
  name: string,
  source: TerminalShellSource,
  available: boolean,
  pathMod: typeof path.posix | typeof path.win32
): TerminalShell {
  const base = baseShellName(shell, pathMod)
  const kind: TerminalShellKind =
    base === 'powershell' || base === 'pwsh'
      ? 'powershell'
      : base === 'cmd'
        ? 'cmd'
        : base === 'fish'
          ? 'fish'
          : 'posix'
  return { id, shell, name, kind, source, available }
}

function identifyShell(
  shell: string,
  probe: NormalizedProbe,
  source: TerminalShellSource,
  preferredId?: TerminalShellId,
  available = true
): TerminalShell {
  if (preferredId && Object.hasOwn(terminalShells, preferredId)) {
    return buildShell(shell, preferredId, terminalShells[preferredId], source, available, probe.pathMod)
  }
  const base = baseShellName(shell, probe.pathMod)
  if (probe.platform === 'win32' && base === 'bash') {
    return buildShell(shell, 'git-bash', terminalShells['git-bash'], source, available, probe.pathMod)
  }
  if (Object.hasOwn(terminalShells, base) && base !== 'auto') {
    const id = base as TerminalShellId
    return buildShell(shell, id, terminalShells[id], source, available, probe.pathMod)
  }
  return buildShell(shell, base || 'sh', probe.pathMod.basename(shell) || shell, source, available, probe.pathMod)
}

function gitRootsFromEnvAndPath(probe: NormalizedProbe): string[] {
  const roots: string[] = []
  const push = (root?: string): void => {
    if (root && !roots.includes(root)) roots.push(root)
  }

  const installRoot = envVar(probe.env, 'GIT_INSTALL_ROOT')?.trim()
  if (installRoot) push(installRoot)

  const msysPrefix = envVar(probe.env, 'MSYSTEM_PREFIX')?.trim()
  if (msysPrefix && probe.pathMod.isAbsolute(msysPrefix)) {
    push(probe.pathMod.resolve(msysPrefix, '..'))
  }

  const gitExe = findExecutableInPath(['git.exe', 'git'], probe)
  if (gitExe) {
    const gitDir = probe.pathMod.dirname(gitExe)
    push(probe.pathMod.resolve(gitDir, '..'))
    push(probe.pathMod.resolve(gitDir, '..', '..'))
    if (/\\shims$/i.test(gitDir)) {
      push(probe.pathMod.resolve(gitDir, '..', 'apps', 'git', 'current'))
    }
  }

  const programRoots = [
    envVar(probe.env, 'ProgramW6432'),
    envVar(probe.env, 'ProgramFiles'),
    envVar(probe.env, 'ProgramFiles(x86)'),
    envVar(probe.env, 'LOCALAPPDATA') && probe.pathMod.join(envVar(probe.env, 'LOCALAPPDATA')!, 'Programs')
  ].filter((root): root is string => Boolean(root && root.trim()))

  for (const root of programRoots) {
    push(probe.pathMod.join(root, 'Git'))
  }
  const userProfile = envVar(probe.env, 'USERPROFILE')?.trim()
  if (userProfile) {
    push(probe.pathMod.join(userProfile, 'scoop', 'apps', 'git', 'current'))
  }
  return roots
}

function findGitBash(probe: NormalizedProbe): { path: string; source: TerminalShellSource } | null {
  for (const overrideKey of ['ZIPPLY_GIT_BASH_PATH', 'OPENCODE_GIT_BASH_PATH']) {
    const explicit = envVar(probe.env, overrideKey)?.trim()
    if (explicit && !isWindowsBashStub(explicit, probe.platform) && probe.isExecutable(explicit)) {
      return { path: explicit, source: 'env' }
    }
  }

  for (const root of gitRootsFromEnvAndPath(probe)) {
    for (const rel of [['bin', 'bash.exe'], ['usr', 'bin', 'bash.exe']]) {
      const candidate = probe.pathMod.join(root, ...rel)
      if (!isWindowsBashStub(candidate, probe.platform) && probe.isExecutable(candidate)) {
        return { path: candidate, source: 'git' }
      }
    }
  }

  const fromPath = findExecutableInPath(['bash.exe'], probe, true)
  if (fromPath) return { path: fromPath, source: 'path' }
  return null
}

function firstExecutable(
  candidates: Array<{ path: string; source: TerminalShellSource }>,
  probe: NormalizedProbe
): { path: string; source: TerminalShellSource } | null {
  for (const item of candidates) {
    if (item.path && probe.isExecutable(item.path)) return item
  }
  return null
}

/** Resolves a specific installed shell profile to its concrete executable path, or null if absent. */
function resolveKnownShell(id: TerminalShellId, probe: NormalizedProbe): TerminalShell | null {
  if (probe.platform === 'win32') {
    if (id === 'pwsh') {
      const fromPath = findExecutableInPath(['pwsh.exe', 'pwsh'], probe)
      if (fromPath) return identifyShell(fromPath, probe, 'path', 'pwsh')
      const localApp = envVar(probe.env, 'LOCALAPPDATA')
      const userProfile = envVar(probe.env, 'USERPROFILE')
      const roots = [
        envVar(probe.env, 'ProgramW6432'),
        envVar(probe.env, 'ProgramFiles'),
        envVar(probe.env, 'ProgramFiles(x86)')
      ].filter((r): r is string => Boolean(r))
      const candidates: Array<{ path: string; source: TerminalShellSource }> = []
      for (const root of roots) {
        candidates.push({ path: probe.pathMod.join(root, 'PowerShell', '7', 'pwsh.exe'), source: 'system' })
        candidates.push({ path: probe.pathMod.join(root, 'PowerShell', '7-preview', 'pwsh.exe'), source: 'system' })
      }
      if (localApp) {
        candidates.push({ path: probe.pathMod.join(localApp, 'Microsoft', 'WindowsApps', 'pwsh.exe'), source: 'system' })
      }
      if (userProfile) {
        candidates.push({ path: probe.pathMod.join(userProfile, 'scoop', 'shims', 'pwsh.exe'), source: 'path' })
        candidates.push({ path: probe.pathMod.join(userProfile, '.dotnet', 'tools', 'pwsh.exe'), source: 'path' })
      }
      const hit = firstExecutable(candidates, probe)
      return hit ? identifyShell(hit.path, probe, hit.source, 'pwsh') : null
    }

    if (id === 'powershell') {
      const sysRoot = envVar(probe.env, 'SystemRoot') || envVar(probe.env, 'windir') || 'C:\\Windows'
      const systemPs = probe.pathMod.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      if (probe.isExecutable(systemPs)) return identifyShell(systemPs, probe, 'system', 'powershell')
      const fromPath = findExecutableInPath(['powershell.exe', 'powershell'], probe)
      return fromPath ? identifyShell(fromPath, probe, 'path', 'powershell') : null
    }

    if (id === 'cmd') {
      const comspec = envVar(probe.env, 'COMSPEC')?.trim()
      if (comspec && probe.isExecutable(comspec)) return identifyShell(comspec, probe, 'env', 'cmd')
      const sysRoot = envVar(probe.env, 'SystemRoot') || envVar(probe.env, 'windir') || 'C:\\Windows'
      const systemCmd = probe.pathMod.join(sysRoot, 'System32', 'cmd.exe')
      if (probe.isExecutable(systemCmd)) return identifyShell(systemCmd, probe, 'system', 'cmd')
      const fromPath = findExecutableInPath(['cmd.exe'], probe)
      return fromPath ? identifyShell(fromPath, probe, 'path', 'cmd') : null
    }

    if (id === 'git-bash') {
      const found = findGitBash(probe)
      return found ? identifyShell(found.path, probe, found.source, 'git-bash') : null
    }

    return null
  }

  if (id === 'cmd' || id === 'git-bash' || id === 'powershell') return null

  const fromPath = findExecutableInPath([id], probe)
  if (fromPath) return identifyShell(fromPath, probe, 'path', id)

  const unixDirs: Record<string, string[]> = {
    pwsh: ['/opt/homebrew/bin/pwsh', '/usr/local/bin/pwsh', '/usr/bin/pwsh', '/snap/bin/pwsh'],
    zsh: ['/bin/zsh', '/usr/bin/zsh', '/usr/local/bin/zsh', '/opt/homebrew/bin/zsh'],
    bash: ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash', '/opt/homebrew/bin/bash'],
    fish: ['/opt/homebrew/bin/fish', '/usr/local/bin/fish', '/usr/bin/fish', '/bin/fish'],
    sh: ['/bin/sh', '/usr/bin/sh']
  }
  const hit = firstExecutable((unixDirs[id] || []).map(p => ({ path: p, source: 'system' as const })), probe)
  return hit ? identifyShell(hit.path, probe, hit.source, id) : null
}

/** Resolves process.env.SHELL when present, valid, executable, and not blacklisted. */
function resolvePreferredEnvShell(probe: NormalizedProbe): TerminalShell | null {
  if (!probe.allowEnvShell) return null
  const raw = envVar(probe.env, 'SHELL')?.trim()
  if (!raw) return null

  const base = baseShellName(raw, probe.platform === 'win32' && !raw.startsWith('/') ? path.win32 : path.posix)
  if (!base || UNSUPPORTED_ENV_SHELLS.has(base)) return null

  if (probe.platform === 'win32') {
    if (raw.startsWith('/')) {
      const rel = raw.replace(/^\/+/, '').split('/')
      for (const root of gitRootsFromEnvAndPath(probe)) {
        for (const candidate of [
          probe.pathMod.join(root, ...rel) + (raw.toLowerCase().endsWith('.exe') ? '' : '.exe'),
          probe.pathMod.join(root, 'usr', 'bin', `${base}.exe`),
          probe.pathMod.join(root, 'bin', `${base}.exe`)
        ]) {
          if (!isWindowsBashStub(candidate, probe.platform) && probe.isExecutable(candidate)) {
            return identifyShell(candidate, probe, 'env', base === 'bash' ? 'git-bash' : undefined)
          }
        }
      }
      return null
    }
    if (probe.pathMod.isAbsolute(raw)) {
      if (isWindowsBashStub(raw, probe.platform) || !probe.isExecutable(raw)) return null
      return identifyShell(raw, probe, 'env')
    }
    const resolved = findExecutableInPath([raw], probe, base === 'bash')
    return resolved ? identifyShell(resolved, probe, 'env') : null
  }

  if (raw.startsWith('/')) {
    return probe.isExecutable(raw) ? identifyShell(raw, probe, 'env') : null
  }
  const resolved = findExecutableInPath([raw], probe)
  return resolved ? identifyShell(resolved, probe, 'env') : null
}

function resolveAutoShell(probe: NormalizedProbe): TerminalShell {
  const preferred = resolvePreferredEnvShell(probe)
  if (preferred) return preferred

  const order: TerminalShellId[] =
    probe.platform === 'win32'
      ? ['pwsh', 'powershell', 'git-bash', 'cmd']
      : probe.platform === 'darwin'
        ? ['zsh', 'bash', 'pwsh', 'sh', 'fish']
        : ['bash', 'zsh', 'sh', 'fish', 'pwsh']

  for (const id of order) {
    const resolved = resolveKnownShell(id, probe)
    if (resolved) return resolved
  }

  if (probe.platform === 'win32') {
    const fallbackPath = envVar(probe.env, 'COMSPEC')?.trim() || 'cmd.exe'
    return identifyShell(fallbackPath, probe, 'fallback', 'cmd', false)
  }
  return identifyShell('/bin/sh', probe, 'fallback', 'sh', false)
}

/** Resolves the effective terminal shell for a saved preference or auto-detection. */
export function resolveTerminalShell(preference: unknown, ctx?: ShellProbeContext): TerminalShell {
  const probe = createProbe(ctx)
  const profile = normalizeTerminalShell(preference)
  if (profile !== 'auto') {
    const explicit = resolveKnownShell(profile, probe)
    if (explicit) return { ...explicit, source: 'preference' }
  }
  return resolveAutoShell(probe)
}

/** Resolves an installed POSIX-compatible shell for Unix subprocess managers. */
export function resolvePosixShell(ctx?: ShellProbeContext): string {
  const probe = createProbe(ctx)
  if (probe.platform === 'win32') {
    return resolveKnownShell('git-bash', probe)?.shell || 'bash.exe'
  }
  const resolved = resolveAutoShell(probe)
  if (resolved.kind === 'posix') return resolved.shell
  return resolveKnownShell('bash', probe)?.shell || resolveKnownShell('sh', probe)?.shell || '/bin/sh'
}

/** Resolves a PowerShell executable path on Windows (prefers Windows PowerShell 5.1 for .NET Framework job scripts). */
export function resolveWindowsPowerShell(ctx?: ShellProbeContext): string {
  const probe = createProbe(ctx)
  return (
    resolveKnownShell('powershell', probe)?.shell ||
    resolveKnownShell('pwsh', probe)?.shell ||
    'powershell.exe'
  )
}

/** Discovers the auto-detected default shell and availability of all platform options for Settings UI. */
export function discoverTerminalShells(ctx?: ShellProbeContext): TerminalShellDiscovery {
  const probe = createProbe(ctx)
  const detected = resolveAutoShell(probe)
  const order = probe.platform === 'win32' ? WINDOWS_SHELL_ORDER : UNIX_SHELL_ORDER
  const shells: TerminalShellOptionInfo[] = order.map(id => {
    const resolved = resolveKnownShell(id, probe)
    return {
      id,
      name: terminalShells[id],
      path: resolved ? resolved.shell : null,
      available: Boolean(resolved)
    }
  })

  return {
    platform: probe.platform,
    detected: {
      id: detected.id,
      name: detected.name,
      path: detected.shell,
      kind: detected.kind,
      source: detected.source,
      available: detected.available
    },
    shells
  }
}

export const CMD_SOURCE_ENV = 'ZIPPLY_TERMINAL_CMD_SOURCE'

export function commandShellArgs({ shell, kind }: Pick<TerminalShell, 'shell' | 'kind'>, command: string): string[] | string {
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

export function interactiveShellArgs({ shell, kind }: Pick<TerminalShell, 'shell' | 'kind'>): string[] | string {
  if (kind === 'powershell') return ['-NoLogo']
  if (kind === 'cmd') return `/d /s /c "chcp 65001>nul & "${shell}" /d"`
  const base = path.basename(shell).toLowerCase().replace(/\.exe$/, '')
  return base === 'zsh' || base === 'bash' ? ['-il'] : ['-i']
}
