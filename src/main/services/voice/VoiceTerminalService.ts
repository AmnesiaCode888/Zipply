import { execFile } from 'child_process'
import * as os from 'os'
import * as path from 'path'
import { classifyCommand } from '../../agent/core/CommandPolicy'
import { ProcessSandbox } from '../../agent/services/ProcessSandbox'
import { sanitizeEnv } from '../../agent/services/TerminalSessionManager'
import { CMD_SOURCE_ENV, commandShellArgs, resolveTerminalShell } from '../../agent/services/TerminalShell'

export interface VoiceTerminalRunResult {
  ok: boolean
  command: string
  stdout: string
  stderr: string
  exitCode: number | null
  durationMs: number
  blocked?: boolean
  error?: string
}

export type VoiceTerminalExecFn = (
  command: string,
  options: { timeoutMs: number; cwd?: string }
) => Promise<{ stdout: string; stderr: string; exitCode: number | null }>

async function defaultSandboxedExec(
  sandbox: ProcessSandbox,
  command: string,
  options: { timeoutMs: number; cwd?: string; readOnly: boolean }
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  const effectiveCwd = options.cwd ? path.resolve(options.cwd) : os.tmpdir()
  const selectedShell = resolveTerminalShell('auto')
  const baseEnv = sanitizeEnv(process.env, false, true)
  if (selectedShell.kind === 'cmd') {
    baseEnv[CMD_SOURCE_ENV] = command
  }
  const rawArgs = commandShellArgs(selectedShell, command)
  const prepared = await sandbox.prepareSpawn({
    shell: selectedShell.shell,
    args: rawArgs,
    cwd: effectiveCwd,
    env: baseEnv,
    policy: {
      profile: options.readOnly || !options.cwd ? 'read-only' : 'workspace-write',
      network: 'off',
      writableRoots: !options.readOnly && options.cwd ? [effectiveCwd] : []
    },
    workspaceRoot: effectiveCwd
  })

  try {
    return await new Promise((resolve) => {
      execFile(
        prepared.command,
        prepared.args,
        {
          cwd: prepared.cwd,
          env: prepared.env,
          timeout: options.timeoutMs,
          maxBuffer: 512 * 1024,
          windowsHide: true
        },
        (error, stdout, stderr) => {
          const code =
            error && typeof (error as { code?: unknown }).code === 'number'
              ? ((error as { code: number }).code ?? 1)
              : error
                ? 1
                : 0
          resolve({
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? (error && !stderr ? error.message : '')),
            exitCode: code
          })
        }
      )
    })
  } finally {
    await prepared.cleanup?.()
  }
}

function trimOutput(raw: string, maxChars = 1800): string {
  const clean = raw.trim()
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, maxChars)}\n... [вывод сокращён]`
}

/**
 * Lightweight, safety-gated terminal runner for the voice `terminal` toolkit.
 * Enforces `CommandPolicy.classifyCommand` and executes inside `ProcessSandbox`.
 */
export class VoiceTerminalService {
  private readonly customExecFn?: VoiceTerminalExecFn
  private readonly sandbox: ProcessSandbox
  private readonly timeoutMs: number

  constructor(options: { execFn?: VoiceTerminalExecFn; timeoutMs?: number; sandbox?: ProcessSandbox } = {}) {
    this.customExecFn = options.execFn
    this.sandbox = options.sandbox ?? new ProcessSandbox()
    this.timeoutMs = options.timeoutMs ?? 12_000
  }

  async runCommand(rawCommand: string, cwd?: string): Promise<VoiceTerminalRunResult> {
    const command = rawCommand.trim()
    const t0 = Date.now()
    if (!command) {
      return {
        ok: false,
        command: '',
        stdout: '',
        stderr: '',
        exitCode: null,
        durationMs: 0,
        error: 'Команда пуста.'
      }
    }

    const assessment = classifyCommand(command, cwd)
    if (
      assessment.risk !== 'read_only' ||
      assessment.requiresConfirmation ||
      assessment.requiresNetwork ||
      Boolean(assessment.externalPaths?.length)
    ) {
      return {
        ok: false,
        command,
        stdout: '',
        stderr: '',
        exitCode: null,
        durationMs: Date.now() - t0,
        blocked: true,
        error:
          assessment.reason ||
          assessment.networkReason ||
          'В голосовом режиме разрешены только безопасные read-only команды в пределах проекта.'
      }
    }

    try {
      const res = this.customExecFn
        ? await this.customExecFn(command, { timeoutMs: this.timeoutMs, cwd })
        : await defaultSandboxedExec(this.sandbox, command, {
            timeoutMs: this.timeoutMs,
            cwd,
            readOnly: assessment.risk === 'read_only'
          })
      const stdout = trimOutput(res.stdout)
      const stderr = trimOutput(res.stderr, 800)
      const ok = (res.exitCode ?? 0) === 0
      return {
        ok,
        command,
        stdout,
        stderr,
        exitCode: res.exitCode,
        durationMs: Date.now() - t0,
        ...(!ok ? { error: stderr || `Команда завершилась с кодом ${res.exitCode ?? 1}` } : {})
      }
    } catch (err) {
      return {
        ok: false,
        command,
        stdout: '',
        stderr: '',
        exitCode: null,
        durationMs: Date.now() - t0,
        blocked: true,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }
}
