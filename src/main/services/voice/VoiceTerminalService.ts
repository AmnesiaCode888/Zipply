import { exec } from 'child_process'
import { classifyCommand } from '../../agent/core/CommandPolicy'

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

function defaultExec(
  command: string,
  options: { timeoutMs: number; cwd?: string }
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  return new Promise((resolve) => {
    const shell = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh'
    const fullCmd =
      process.platform === 'win32'
        ? `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ${command}`
        : command
    exec(
      fullCmd,
      {
        shell,
        cwd: options.cwd,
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
}

function trimOutput(raw: string, maxChars = 1800): string {
  const clean = raw.trim()
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, maxChars)}\n... [вывод сокращён]`
}

/**
 * Lightweight, safety-gated terminal runner for the voice `terminal` toolkit.
 * Reuses `CommandPolicy.classifyCommand` to block dangerous commands.
 */
export class VoiceTerminalService {
  private readonly execFn: VoiceTerminalExecFn
  private readonly timeoutMs: number

  constructor(options: { execFn?: VoiceTerminalExecFn; timeoutMs?: number } = {}) {
    this.execFn = options.execFn ?? defaultExec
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
    if (assessment.risk === 'dangerous') {
      return {
        ok: false,
        command,
        stdout: '',
        stderr: '',
        exitCode: null,
        durationMs: Date.now() - t0,
        blocked: true,
        error: assessment.reason || 'Опасная команда заблокирована из соображений безопасности.'
      }
    }

    const res = await this.execFn(command, { timeoutMs: this.timeoutMs, cwd })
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
  }
}
