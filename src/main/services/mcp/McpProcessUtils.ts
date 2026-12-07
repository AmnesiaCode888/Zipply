import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'

/** Resolves a bare Windows command against PATH including standard executable extensions. */
export function resolveWindowsExecutable(command: string): string {
  if (path.isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    return command
  }
  const pathEnv = process.env.PATH || process.env.Path || ''
  const pathExts = ['.exe', '.cmd', '.bat', '.com']
  const dirs = pathEnv.split(path.delimiter).filter(Boolean)
  for (const dir of dirs) {
    const direct = path.join(dir, command)
    if (fs.existsSync(direct) && fs.statSync(direct).isFile()) return direct
    for (const ext of pathExts) {
      const withExt = `${direct}${ext}`
      if (fs.existsSync(withExt) && fs.statSync(withExt).isFile()) return withExt
    }
  }
  return command
}

/** Quotes a single cmd.exe argument safely without enabling shell metacharacter expansion. */
export function quoteCmdArg(arg: string): string {
  if (arg === '') return '""'
  if (!/[\s"&|<>^()!%]/.test(arg)) return arg
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1')
  return `"${escaped}"`
}

/** Collects string process.env entries merged with server-specific env overrides. */
export function collectInheritedEnv(overrides?: Record<string, string>): Record<string, string> {
  const merged: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string') merged[k] = v
  }
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      merged[k] = v
    }
  }
  return merged
}

/** Spawns a stdio MCP child process without invoking an interactive shell. */
export function spawnMcpStdio(
  command: string,
  args: string[],
  env: Record<string, string>,
  cwd?: string
): ChildProcessWithoutNullStreams {
  if (process.platform === 'win32') {
    const resolved = resolveWindowsExecutable(command)
    if (/\.(?:cmd|bat)$/i.test(resolved)) {
      const comspec = process.env.ComSpec || 'cmd.exe'
      const cmdLine = [quoteCmdArg(resolved), ...args.map(quoteCmdArg)].join(' ')
      return spawn(comspec, ['/d', '/s', '/c', `"${cmdLine}"`], {
        cwd: cwd || undefined,
        env,
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: true
      })
    }
    return spawn(resolved, args, {
      cwd: cwd || undefined,
      env,
      shell: false,
      windowsHide: true
    })
  }

  return spawn(command, args, {
    cwd: cwd || undefined,
    env,
    shell: false,
    windowsHide: true
  })
}

/** Best-effort termination of an OS process tree by PID (needed on Windows for .cmd trees). */
export async function terminatePidTree(pid: number | null | undefined): Promise<void> {
  if (!pid || !Number.isFinite(pid) || pid <= 0) return
  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => resolve())
    })
    return
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already dead
  }
}

/** Gracefully closes stdin and kills a spawned ChildProcess, escalating to tree kill. */
export async function terminateProcessTree(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  try {
    child.stdin.end()
  } catch {}
  try {
    child.kill()
  } catch {}

  await new Promise<void>((resolve) => {
    const waitTimer = setTimeout(() => {
      if (process.platform === 'win32' && child.pid) {
        void terminatePidTree(child.pid).then(resolve)
      } else {
        try {
          child.kill('SIGKILL')
        } catch {}
        resolve()
      }
    }, 250)
    child.once('exit', () => {
      clearTimeout(waitTimer)
      resolve()
    })
  })
}
