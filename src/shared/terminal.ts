import type { SandboxNetworkPolicy, SandboxProfile } from './sandbox'

export type TerminalSessionOrigin = 'ai' | 'user'
export type TerminalSessionStatus = 'starting' | 'running' | 'exited' | 'failed' | 'stopped'

export const terminalShells = {
  auto: 'Автоматически',
  pwsh: 'PowerShell 7',
  powershell: 'Windows PowerShell',
  cmd: 'Командная строка',
  'git-bash': 'Git Bash',
  wsl: 'WSL',
  bash: 'Bash',
  zsh: 'Zsh',
  fish: 'Fish',
  sh: 'sh',
  custom: 'Своя оболочка'
} as const

export type TerminalShellPreference = keyof typeof terminalShells

export type TerminalCursorStyle = 'bar' | 'block' | 'underline'
export type TerminalCwdMode = 'workspace' | 'home'

export const terminalFontPresets = {
  cascadia: {
    label: 'Cascadia Mono',
    css: "'Cascadia Mono', 'SFMono-Regular', Consolas, Menlo, monospace"
  },
  jetbrains: {
    label: 'JetBrains Mono',
    css: "'JetBrains Mono', 'Cascadia Mono', Consolas, Menlo, monospace"
  },
  fira: {
    label: 'Fira Code',
    css: "'Fira Code', 'Cascadia Mono', Consolas, Menlo, monospace"
  },
  consolas: {
    label: 'Consolas',
    css: "Consolas, 'Cascadia Mono', 'Courier New', monospace"
  },
  system: {
    label: 'Системный моноширинный',
    css: "ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace"
  }
} as const

export type TerminalFontPreset = keyof typeof terminalFontPresets

export interface DetectedShellInfo {
  id: TerminalShellPreference
  label: string
  path: string
  available: boolean
  isDefault?: boolean
}

export interface TerminalLaunchOptions {
  customShellPath?: string
  shellArgs?: string
  loadProfile?: boolean
  cwdMode?: TerminalCwdMode
}

export function normalizeTerminalShell(value: unknown): TerminalShellPreference {
  return typeof value === 'string' && Object.hasOwn(terminalShells, value) ? value as TerminalShellPreference : 'auto'
}

export function normalizeTerminalCursorStyle(value: unknown): TerminalCursorStyle {
  return value === 'block' || value === 'underline' ? value : 'bar'
}

export function normalizeTerminalCwdMode(value: unknown): TerminalCwdMode {
  return value === 'home' ? 'home' : 'workspace'
}

export function normalizeTerminalFontPreset(value: unknown): TerminalFontPreset {
  return typeof value === 'string' && Object.hasOwn(terminalFontPresets, value)
    ? (value as TerminalFontPreset)
    : 'cascadia'
}

export function normalizeTerminalFontSize(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return 12
  return Math.max(10, Math.min(20, Math.round(n)))
}

export function normalizeTerminalLineHeight(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return 1.35
  return Math.max(1.0, Math.min(1.8, Math.round(n * 100) / 100))
}

export function normalizeTerminalScrollback(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return 3000
  return Math.max(500, Math.min(20000, Math.round(n)))
}

export function resolveTerminalFontFamily(preset: unknown, customFont?: string): string {
  const trimmed = typeof customFont === 'string' ? customFont.trim() : ''
  if (trimmed) return trimmed
  return terminalFontPresets[normalizeTerminalFontPreset(preset)].css
}

export function parseShellArgs(raw: unknown): string[] {
  if (typeof raw !== 'string') return []
  const input = raw.trim()
  if (!input) return []
  const args: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let escaped = false
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (escaped) current += '\\'
  if (current.length > 0) args.push(current)
  return args
}

export function isTerminalLive(status: TerminalSessionStatus): boolean {
  return status === 'starting' || status === 'running'
}

export interface TerminalOwner {
  senderId: number
  sessionId: string
  workspace: string
}

export interface TerminalSessionSummary {
  id: string
  origin: TerminalSessionOrigin
  background?: boolean
  sandboxProfile?: SandboxProfile
  sandboxNetwork?: SandboxNetworkPolicy
  title: string
  command: string
  cwd: string
  shell: string
  tty: boolean
  status: TerminalSessionStatus
  exitCode: number | null
  signal: string | null
  startedAt: number
  endedAt?: number
  toolCallId?: string
}

export interface TerminalSessionSnapshot extends TerminalSessionSummary {
  /** Raw VT100/ANSI ring buffer for xterm.js replay on attach */
  rawBuffer: string
  /** Current monotonic character offset in the raw stream */
  rawCursor: number
}

export type TerminalEvent =
  | { type: 'session_created'; session: TerminalSessionSummary }
  | { type: 'session_output'; terminalId: string; chunk: string; cursor: number }
  | {
      type: 'session_state'
      terminalId: string
      status: TerminalSessionStatus
      exitCode: number | null
      signal: string | null
      endedAt?: number
      background?: boolean
    }
  | { type: 'session_closed'; terminalId: string }
