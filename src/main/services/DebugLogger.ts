import * as fs from 'fs'
import * as path from 'path'
import type { AppStorage } from './AppStorage'

export type DebugLogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface DebugLogMeta {
  level?: DebugLogLevel
  sessionId?: string
  runId?: string
  round?: number
}

export interface DebugStatus {
  enabled: boolean
  forcedByFlag: boolean
  logDir: string
  currentLogFile: string
  totalBytes: number
  fileCount: number
}

const SETTINGS_KEY = 'zipply_app_settings_v1'
const MAX_STRING_LENGTH = 8000
const MAX_FILE_BYTES = 25 * 1024 * 1024
const MAX_LOG_FILES = 7

const SENSITIVE_KEY_RE = /^(?:apiKey|api_key|authorization|x-api-key|token|accessToken|refreshToken|secret|password|cookie|set-cookie)$/i
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') {
    const redacted = value.replace(BEARER_RE, '$1[REDACTED]')
    if (redacted.length <= MAX_STRING_LENGTH) return redacted
    return `${redacted.slice(0, MAX_STRING_LENGTH)}... [truncated ${redacted.length - MAX_STRING_LENGTH} chars]`
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeValue(value.message, depth + 1),
      stack: typeof value.stack === 'string' ? sanitizeValue(value.stack, depth + 1) : undefined
    }
  }
  if (depth >= 6) return '[MaxDepth]'
  if (Array.isArray(value)) {
    return value.slice(0, 100).map(item => sanitizeValue(item, depth + 1))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = '[REDACTED]'
      } else {
        out[key] = sanitizeValue(val, depth + 1)
      }
    }
    return out
  }
  return String(value)
}

function hasDebugFlag(argv: readonly string[], env: NodeJS.ProcessEnv): boolean {
  if (argv.includes('--debug') || argv.includes('--zipply-debug')) return true
  const raw = String(env.ZIPPLY_DEBUG || '').trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes'
}

function todayFileName(): string {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `debug-${y}-${m}-${d}.jsonl`
}

/**
 * Opt-in structured JSONL debug logger for main/agent/LLM/renderer diagnostics.
 */
export class DebugLogger {
  private logDir = ''
  private storage: AppStorage | null = null
  private forcedByFlag = false
  private settingEnabled = false
  private initialized = false

  init(
    userDataDir: string,
    storage: AppStorage | null,
    runtime: { argv?: readonly string[]; env?: NodeJS.ProcessEnv } = {}
  ): void {
    this.logDir = path.join(userDataDir, 'debug-logs')
    this.storage = storage
    this.forcedByFlag = hasDebugFlag(runtime.argv ?? process.argv, runtime.env ?? process.env)
    this.initialized = true
    this.refreshFromStorage()
  }

  refreshFromStorage(): void {
    if (!this.storage) {
      this.settingEnabled = false
      return
    }
    try {
      const res = this.storage.get(SETTINGS_KEY)
      if (!res.exists || !res.value) {
        this.settingEnabled = false
        return
      }
      const parsed = JSON.parse(res.value) as { developerMode?: unknown }
      this.settingEnabled = parsed?.developerMode === true
    } catch {
      this.settingEnabled = false
    }
  }

  isEnabled(): boolean {
    if (!this.initialized) return false
    return this.forcedByFlag || this.settingEnabled
  }

  setEnabled(enabled: boolean): void {
    this.settingEnabled = Boolean(enabled)
  }

  getLogDir(): string {
    return this.logDir
  }

  getCurrentLogFile(): string {
    return this.logDir ? path.join(this.logDir, todayFileName()) : ''
  }

  getStatus(): DebugStatus {
    const currentLogFile = this.getCurrentLogFile()
    let totalBytes = 0
    let fileCount = 0
    if (this.logDir && fs.existsSync(this.logDir)) {
      try {
        for (const name of fs.readdirSync(this.logDir)) {
          if (!name.endsWith('.jsonl')) continue
          const stat = fs.statSync(path.join(this.logDir, name))
          if (stat.isFile()) {
            fileCount++
            totalBytes += stat.size
          }
        }
      } catch {
        // ignore stat errors
      }
    }
    return {
      enabled: this.isEnabled(),
      forcedByFlag: this.forcedByFlag,
      logDir: this.logDir,
      currentLogFile,
      totalBytes,
      fileCount
    }
  }

  clearLogs(): { ok: boolean; error?: string } {
    if (!this.logDir || !fs.existsSync(this.logDir)) return { ok: true }
    try {
      for (const name of fs.readdirSync(this.logDir)) {
        if (name.endsWith('.jsonl')) {
          fs.unlinkSync(path.join(this.logDir, name))
        }
      }
      return { ok: true }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  log(category: string, event: string, data?: unknown, meta: DebugLogMeta = {}): void {
    if (!this.isEnabled() || !this.logDir) return
    try {
      fs.mkdirSync(this.logDir, { recursive: true })
      const filePath = this.getCurrentLogFile()
      if (fs.existsSync(filePath)) {
        const size = fs.statSync(filePath).size
        if (size >= MAX_FILE_BYTES) return
      }
      const entry: Record<string, unknown> = {
        ts: new Date().toISOString(),
        level: meta.level ?? 'info',
        category,
        event
      }
      if (meta.sessionId) entry.sessionId = meta.sessionId
      if (meta.runId) entry.runId = meta.runId
      if (typeof meta.round === 'number') entry.round = meta.round
      if (data !== undefined) entry.data = sanitizeValue(data)
      fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf8')
      this.pruneOldFiles()
    } catch {
      // Never let debug logging crash the app
    }
  }

  private pruneOldFiles(): void {
    try {
      const files = fs.readdirSync(this.logDir)
        .filter(name => /^debug-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
        .sort()
      while (files.length > MAX_LOG_FILES) {
        const oldest = files.shift()
        if (oldest) fs.unlinkSync(path.join(this.logDir, oldest))
      }
    } catch {
      // ignore
    }
  }
}

export const debugLogger = new DebugLogger()
