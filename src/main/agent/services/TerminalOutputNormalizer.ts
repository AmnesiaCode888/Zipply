import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'

// CSI sequences, OSC sequences (BEL or ST terminated), and single-char ESC codes
const ANSI_REGEX = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g

export function redactTerminalSecrets(text: string): string {
  if (!text) return text
  return text
    .replace(/\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED]')
    .replace(/\b(Authorization\s*:\s*(?:Bearer|Basic)\s+)[^\s'"]+/gi, '$1[REDACTED]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._-]{16,}\b/g, '$1[REDACTED]')
    .replace(/(https?:\/\/[^/\s:@]+:)([^@\s/]+)(@)/gi, '$1[REDACTED]$3')
    .replace(/\b([A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_KEY|AUTH_KEY|SECRET|PASSWORD|PASSWD|TOKEN|PRIVATE_KEY)\s*=\s*)(['"]?)([^\s'"\r\n]{6,})\2/gi, '$1$2[REDACTED]$2')
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, '')
}

/**
 * Normalizes raw PTY/pipe output for LLM consumption:
 * - Strips ANSI/VT100 escape codes
 * - Scrubs common API keys/tokens/passwords
 * - Converts CRLF to LF
 * - Resolves bare CR (\r) progress-bar overwrites by keeping the final segment per line
 */
export function normalizeTerminalText(raw: string, options?: { redactSecrets?: boolean }): string {
  if (!raw) return ''
  const clean = stripAnsi(raw).replace(/\r\n/g, '\n')
  const collapsed = clean
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) return line
      const parts = line.split('\r')
      for (let i = parts.length - 1; i >= 0; i--) {
        if (parts[i].length > 0) return parts[i]
      }
      return ''
    })
    .join('\n')
  return options?.redactSecrets === false ? collapsed : redactTerminalSecrets(collapsed)
}

export interface FormatForLlmOptions {
  maxLines?: number
  maxChars?: number
  spillDir?: string
  sessionId?: string
  isError?: boolean
  redactSecrets?: boolean
}

export async function formatForLlm(
  raw: string,
  options: FormatForLlmOptions = {}
): Promise<{ text: string; truncated: boolean; logPath?: string }> {
  const maxLines = options.maxLines ?? 220
  const maxChars = options.maxChars ?? 16000
  const normalized = normalizeTerminalText(raw, { redactSecrets: options.redactSecrets })
  const lines = normalized.split('\n')

  if (lines.length <= maxLines && normalized.length <= maxChars) {
    return { text: normalized, truncated: false }
  }

  let logPath: string | undefined
  try {
    const dir = options.spillDir || path.join(os.tmpdir(), 'zipply-terminal-logs')
    await fs.mkdir(dir, { recursive: true })
    const safeId = (options.sessionId || `cmd-${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '_')
    logPath = path.join(dir, `${safeId}.log`)
    await fs.writeFile(logPath, normalized, 'utf8')
  } catch {
    // Spill-to-disk is best-effort; truncation still protects LLM context.
  }

  // Bias toward keeping the tail on errors so stack traces and failure summaries stay intact.
  const lineHeadRatio = options.isError ? 0.2 : 0.3
  const charHeadRatio = options.isError ? 0.2 : 0.35

  let result = normalized
  if (lines.length > maxLines) {
    const headCount = Math.max(12, Math.floor(maxLines * lineHeadRatio))
    const tailCount = Math.max(40, maxLines - headCount)
    const omitted = lines.length - headCount - tailCount
    if (omitted > 0) {
      result = [
        ...lines.slice(0, headCount),
        `\n... [пропущено ${omitted} строк вывода] ...\n`,
        ...lines.slice(lines.length - tailCount)
      ].join('\n')
    }
  }

  if (result.length > maxChars) {
    const headChars = Math.floor((maxChars - 240) * charHeadRatio)
    const tailChars = Math.max(200, maxChars - 240 - headChars)
    const omittedChars = result.length - headChars - tailChars
    result = `${result.slice(0, headChars)}\n\n... [пропущено ${omittedChars} символов] ...\n\n${result.slice(-tailChars)}`
  }

  const notice = logPath ? `\n[Полный лог сохранён: ${logPath} — можно читать через read_file или искать через grep_files]` : ''
  return { text: result + notice, truncated: true, logPath }
}
