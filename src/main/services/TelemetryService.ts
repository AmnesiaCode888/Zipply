import { bindMeasurements } from './PerformanceSamples'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { ZIPPLY_OAUTH_API_BASE_URL, ZIPPLY_OAUTH_CLIENT_ID } from '../../shared/auth'
import { buildZipplyClientHeaders, type BugReportInput, type TelemetryStatus } from '../../shared/telemetry'
import type { AppStorage } from './AppStorage'
import type { ZipplyAuthService } from './ZipplyAuthService'

// Preserve task outcomes before ancillary samples when the bounded queue fills.
function priority(sample: Record<string, number>): number {
  if (sample.kind === 1) return 3
  if (sample.kind === 5) return sample.transport || sample.status >= 400 ? 2 : 0
  return 1
}

const ENABLED_KEY = 'zipply_telemetry_enabled_v1'
const INSTALL_ID_KEY = 'zipply_telemetry_install_id_v1'
const PENDING_CRASH_DIR = 'pending-crashes'
const MAX_PENDING_CRASHES = 10
const PENDING_CRASH_MAX_AGE_MS = 14 * 86_400_000
const HEARTBEAT_INTERVAL_MS = 30 * 60 * 1000
const INITIAL_DELAY_MS = 15 * 1000
const ERROR_DEDUPE_MS = 5 * 60 * 1000

/** Redact tokens, keys, emails, and user directory paths before anything leaves the device. */
export function scrubReportText(input: string, maxLen: number): string {
  return input
    .replace(/\b(?:an_(?:live|test)_|prl_k\d+_|sk-)[a-zA-Z0-9_-]{12,}/gi, '[token-redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk-zp|zpa|zpr|zpc|dtx|cck)_[A-Za-z0-9_-]{8,}\b/gi, '[token-redacted]')
    .replace(/\b(?:sk-zp|dtx)-[A-Za-z0-9_-]{8,}\b/gi, '[token-redacted]')
    .replace(/\b[0-9]{6,12}:[A-Za-z0-9_-]{25,}\b/g, '[bot-token-redacted]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email-redacted]')
    .replace(/[A-Za-z]:\\Users\\[^\\/\s"']+/gi, 'C:\\Users\\[user]')
    .replace(/\/Users\/[^/\s"']+/g, '/Users/[user]')
    .replace(/\/home\/[^/\s"']+/g, '/home/[user]')
    .slice(0, maxLen)
}

export interface TelemetryServiceDeps {
  appVersion: string
  isPackaged: boolean
  storage: Pick<AppStorage, 'get' | 'set'>
  authService: Pick<ZipplyAuthService, 'hasTokens' | 'createAuthorizedFetch'> & Partial<Pick<ZipplyAuthService,'getState'>>
  userDataDir?: string
  apiBaseUrl?: string
  getUpdateStatus?: () => string
  getScreenBucket?: () => string | null
  getLocale?: () => string | null
  onFatalCrash?: (err: Error) => void
}

/**
 * Transparent, opt-out first-party telemetry and sanitized crash/bug reporter for Zipply Desktop.
 * Never collects prompts, file contents, clipboard, project paths, or raw hardware identifiers.
 */
export class TelemetryService {
  private readonly apiBaseUrl: string
  private readonly installIdHash: string
  private readonly pendingCrashDir: string | null
  private readonly sessionStartMs = Date.now()
  private enabled: boolean
  private hooksInstalled = false
  private handlingFatalCrash = false
  private initialTimer: NodeJS.Timeout | null = null
  private intervalTimer: NodeJS.Timeout | null = null
  private lastHeartbeatAt: number | null = null
  private reportsSent = 0
  private crashCount = 0
  private lastErrorCode: string | null = null
  private authRefreshFailures = 0
  private rateLimitHits = 0
  private securityEventsCount = 0
  private latencies: number[] = []
  private readonly recentErrorKeys = new Map<string, number>()

  constructor(private readonly deps: TelemetryServiceDeps) {
    this.apiBaseUrl = (deps.apiBaseUrl ?? ZIPPLY_OAUTH_API_BASE_URL).replace(/\/+$/, '')
    this.pendingCrashDir = deps.userDataDir ? path.join(deps.userDataDir, PENDING_CRASH_DIR) : null
    const savedEnabled = deps.storage.get(ENABLED_KEY)
    this.enabled = savedEnabled.exists && savedEnabled.value === 'false' ? false : true

    const savedInstallId = deps.storage.get(INSTALL_ID_KEY)
    let installId = savedInstallId.exists && savedInstallId.value ? savedInstallId.value : ''
    if (installId.length < 16) {
      installId = crypto.randomUUID()
      deps.storage.set(INSTALL_ID_KEY, installId)
    }
    this.installIdHash = crypto.createHash('sha256').update('zipply-install:' + installId).digest('hex').slice(0, 32)
  }

  public getStatus(): TelemetryStatus {
    return {
      enabled: this.enabled,
      appVersion: this.deps.appVersion,
      platform: process.platform,
      arch: process.arch,
      lastHeartbeatAt: this.lastHeartbeatAt,
      reportsSent: this.reportsSent
    }
  }

  public setEnabled(enabled: boolean): TelemetryStatus {
    this.enabled = Boolean(enabled)
    if (!this.enabled) this.samples = []
    this.deps.storage.set(ENABLED_KEY, this.enabled ? 'true' : 'false')
    void this.sendHeartbeat()
    return this.getStatus()
  }

  public recordAuthRefreshFailure(): void {
    this.authRefreshFailures++
    this.securityEventsCount++
  }

  public recordHttpOutcome(status: number, latencyMs: number): void {
    if (Number.isFinite(latencyMs) && latencyMs >= 0 && latencyMs <= 600_000) {
      this.latencies.push(Math.round(latencyMs))
      if (this.latencies.length > 50) this.latencies.shift()
    }
    if (status === 429) this.rateLimitHits++
    if (status === 401 || status === 403) this.securityEventsCount++
  }

  private samples: Array<Record<string, number>> = []
  private owner = ''
  private sampleTimer?: ReturnType<typeof setTimeout>
  private delivering = false
  private lastCpu = process.cpuUsage()
  private cpuTime = Date.now()

  public recordSample(sample: Record<string, number>): void {
    if (!this.enabled || !this.deps.authService.hasTokens()) return
    const id = this.deps.authService.getState?.().profile?.id
    if (!id) return
    if (this.owner !== id) { this.samples = []; this.owner = id }
    if (this.samples.length >= 24) {
      const lowest = Math.min(...this.samples.map(priority))
      if (priority(sample) < lowest) return
      this.samples.splice(this.samples.findIndex(row => priority(row) === lowest), 1)
    }
    this.samples.push({ ...sample, at: Date.now() })
    if (!this.sampleTimer) {
      this.sampleTimer = setTimeout(() => {
        this.sampleTimer = undefined
        if (this.samples.length) void this.sendHeartbeat()
      }, 60000 + Math.random() * 15000)
      this.sampleTimer.unref?.()
    }
  }

  public start(): void {
    bindMeasurements(sample => this.recordSample(sample))
    if (this.initialTimer || this.intervalTimer) return
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null
      void this.sendHeartbeat()
      void this.flushPendingCrashes()
    }, INITIAL_DELAY_MS)
    this.initialTimer.unref?.()
    this.intervalTimer = setInterval(() => {
      void this.sendHeartbeat()
    }, HEARTBEAT_INTERVAL_MS)
    this.intervalTimer.unref?.()
  }

  public dispose(): void {
    bindMeasurements()
    if (this.sampleTimer) clearTimeout(this.sampleTimer)
    if (this.initialTimer) { clearTimeout(this.initialTimer); this.initialTimer = null }
    if (this.intervalTimer) { clearInterval(this.intervalTimer); this.intervalTimer = null }
  }

  public installGlobalErrorHooks(): void {
    if (this.hooksInstalled) return
    this.hooksInstalled = true
    process.on('uncaughtException', (err) => {
      this.handleFatalException(err)
    })
    process.on('unhandledRejection', (reason) => {
      this.lastErrorCode = reason instanceof Error ? reason.name : 'UnhandledRejection'
      void this.reportError('auto_error', 'high', reason, 'Unhandled promise rejection')
    })
  }

  /**
   * Synchronously persists a scrubbed crash report for upload on the next launch,
   * then terminates the corrupted process via onFatalCrash (or process.exit(1)).
   */
  public handleFatalException(err: Error): void {
    if (this.handlingFatalCrash) return
    this.handlingFatalCrash = true
    this.crashCount++
    this.lastErrorCode = err?.name || 'UncaughtException'
    this.persistCrashSync(err)
    try {
      console.error('[Zipply] Uncaught main-process exception:', err)
    } catch {
      /* ignore console write errors during fatal shutdown */
    }
    if (this.deps.onFatalCrash) this.deps.onFatalCrash(err)
    else process.exit(1)
  }

  private diagnostics() {
    const memory = process.memoryUsage()
    return {
      stage: 'main', electron: process.versions.electron ?? 'unknown', node: process.versions.node,
      uptimeMs: Math.round(process.uptime() * 1000), rssMiB: Math.round(memory.rss / 1048576),
      heapMiB: Math.round(memory.heapUsed / 1048576), externalMiB: Math.round(memory.external / 1048576),
      freeMiB: Math.round(os.freemem() / 1048576), totalMiB: Math.round(os.totalmem() / 1048576),
      rateLimitHits: this.rateLimitHits
    }
  }

  public persistCrashSync(error: unknown, context?: BugReportInput['context']): string | null {
    if (!this.enabled || !this.pendingCrashDir) return null
    try {
      const errObj = error instanceof Error ? error : null
      const now = Date.now()
      const payload = {
        kind: 'auto_crash',
        severity: 'critical',
        title: scrubReportText(
          errObj ? `${errObj.name}: ${errObj.message}` : 'Uncaught main-process exception',
          160
        ),
        message: scrubReportText(
          errObj ? errObj.message || 'Uncaught main-process exception' : String(error ?? 'Uncaught main-process exception'),
          2000
        ),
        errorCode: errObj?.name || 'UncaughtException',
        stack: errObj?.stack ? scrubReportText(errObj.stack, 4000) : undefined,
        appVersion: this.deps.appVersion,
        platform: process.platform,
        arch: process.arch,
        osVersion: os.release(),
        context: {
          ...this.diagnostics(),
          ...context,
          isPackaged: this.deps.isPackaged,
          installIdHash: this.installIdHash,
          fatal: true,
          queuedAt: now
        }
      }
      fs.mkdirSync(this.pendingCrashDir, { recursive: true })
      const fileName = `crash-${now}-${crypto.randomBytes(4).toString('hex')}.json`
      const filePath = path.join(this.pendingCrashDir, fileName)
      fs.writeFileSync(filePath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 })
      const files = fs
        .readdirSync(this.pendingCrashDir)
        .filter((f) => f.endsWith('.json'))
        .sort()
      while (files.length > MAX_PENDING_CRASHES) {
        const oldest = files.shift()
        if (oldest) fs.unlinkSync(path.join(this.pendingCrashDir, oldest))
      }
      return filePath
    } catch {
      return null
    }
  }

  public async flushPendingCrashes(): Promise<number> {
    if (!this.pendingCrashDir) return 0
    let files: string[]
    try {
      if (!fs.existsSync(this.pendingCrashDir)) return 0
      files = fs
        .readdirSync(this.pendingCrashDir)
        .filter((f) => f.endsWith('.json'))
        .sort()
    } catch {
      return 0
    }
    if (!files.length) return 0
    // Respect opt-out strictly: delete queued crash files instead of uploading them.
    if (!this.enabled) {
      for (const name of files) {
        try { fs.unlinkSync(path.join(this.pendingCrashDir, name)) } catch { /* ignore */ }
      }
      return 0
    }
    if (!this.deps.authService.hasTokens()) return 0
    const now = Date.now()
    const authedFetch = this.deps.authService.createAuthorizedFetch()
    let sent = 0
    for (const name of files) {
      const fullPath = path.join(this.pendingCrashDir, name)
      let parsed: Record<string, unknown>
      try {
        parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as Record<string, unknown>
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid')
      } catch {
        try { fs.unlinkSync(fullPath) } catch { /* ignore */ }
        continue
      }
      const ctx = parsed.context as Record<string, unknown> | undefined
      const queuedAt = typeof ctx?.queuedAt === 'number' ? ctx.queuedAt : 0
      if (queuedAt > 0 && now - queuedAt > PENDING_CRASH_MAX_AGE_MS) {
        try { fs.unlinkSync(fullPath) } catch { /* ignore */ }
        continue
      }
      try {
        const res = await authedFetch(
          `${this.apiBaseUrl}/api/oauth/apps/${ZIPPLY_OAUTH_CLIENT_ID}/reports`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...buildZipplyClientHeaders(this.deps.appVersion)
            },
            body: JSON.stringify(parsed),
            signal: AbortSignal.timeout(8000)
          }
        )
        if (res.ok) {
          this.reportsSent++
          sent++
          fs.unlinkSync(fullPath)
        } else if (res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 429) {
          // Drop permanently invalid payloads so they do not retry forever.
          fs.unlinkSync(fullPath)
        } else {
          // Stop draining on 401/429/5xx so transient outages do not hammer the server.
          break
        }
      } catch {
        // Keep remaining queued reports for the next startup/heartbeat.
        break
      }
    }
    return sent
  }

  public async reportError(
    kind: 'auto_crash' | 'auto_error' | 'security_event',
    severity: 'medium' | 'high' | 'critical',
    error: unknown,
    fallbackTitle: string,
    context?: BugReportInput['context']
  ): Promise<boolean> {
    if (!this.enabled) return false
    const errObj = error instanceof Error ? error : null
    const title = errObj ? `${errObj.name}: ${errObj.message}`.slice(0, 140) : fallbackTitle
    const message = errObj ? errObj.message || fallbackTitle : String(error ?? fallbackTitle)
    const dedupeKey = `${kind}:${title}`
    const now = Date.now()
    const last = this.recentErrorKeys.get(dedupeKey) ?? 0
    if (now - last < ERROR_DEDUPE_MS) return false
    this.recentErrorKeys.set(dedupeKey, now)
    const sent = await this.sendBugReport({
      kind,
      severity,
      title,
      message,
      errorCode: errObj?.name ?? kind.toUpperCase(),
      stack: errObj?.stack,
      context
    })
    if (!sent && kind === 'auto_crash') this.persistCrashSync(error, context)
    return sent
  }

  public async sendHeartbeat(): Promise<boolean> {
    if (!this.deps.authService.hasTokens()) { this.samples = []; return false }
    if (this.delivering) return false
    if (this.owner !== this.deps.authService.getState?.().profile?.id) this.samples = []
    this.samples = this.samples.filter(s => Date.now() - s.at < 600000)
    const batch = [...this.samples].sort((a, b) => priority(b) - priority(a)).slice(0, 12)
    const cpu = process.cpuUsage(this.lastCpu)
    const cpuPct = Math.round((cpu.user + cpu.system) / Math.max(1,Date.now()-this.cpuTime) / 10)
    this.lastCpu = process.cpuUsage()
    this.cpuTime = Date.now()
    const avgLatencyMs = this.latencies.length
      ? Math.round(this.latencies.reduce((a, b) => a + b, 0) / this.latencies.length)
      : null
    const runtimeVersions = `electron/${process.versions.electron ?? '?'} node/${process.versions.node} chrome/${process.versions.chrome ?? '?'}`
    const payload = this.enabled
      ? {
          telemetryEnabled: true,
          samples: [...batch, {kind:4, rss: Math.round(process.memoryUsage.rss()/1048576), cpu:cpuPct, at: Date.now()}],
          appVersion: this.deps.appVersion,
          buildChannel: this.deps.appVersion.includes('-') ? 'beta' : 'stable',
          platform: process.platform,
          arch: process.arch,
          osVersion: os.release(),
          locale: this.deps.getLocale?.() ?? Intl.DateTimeFormat().resolvedOptions().locale ?? null,
          screenBucket: this.deps.getScreenBucket?.() ?? null,
          sessionDurationSec: Math.round((Date.now() - this.sessionStartMs) / 1000),
          crashCount: this.crashCount,
          lastErrorCode: this.lastErrorCode,
          avgLatencyMs,
          isPackaged: this.deps.isPackaged,
          runtimeVersions,
          cpuCores: os.cpus().length || null,
          memoryGb: Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? null,
          installIdHash: this.installIdHash,
          updateStatus: this.deps.getUpdateStatus?.() ?? null,
          authRefreshFailures: this.authRefreshFailures,
          rateLimitHits: this.rateLimitHits,
          securityEventsCount: this.securityEventsCount
        }
      : {
          // Even when opted out, send bare version so outdated-version update notices keep working.
          telemetryEnabled: false,
          appVersion: this.deps.appVersion
        }
    try {
      this.delivering = true
      const authedFetch = this.deps.authService.createAuthorizedFetch()
      const res = await authedFetch(
        `${this.apiBaseUrl}/api/oauth/apps/${ZIPPLY_OAUTH_CLIENT_ID}/telemetry`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...buildZipplyClientHeaders(this.deps.appVersion)
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(8000)
        }
      )
      if (res.ok) {
        if (batch.length) this.samples = this.samples.filter(sample => !batch.includes(sample))
        this.lastHeartbeatAt = Date.now()
        void this.flushPendingCrashes()
      }
      return res.ok
    } catch {
      return false
    } finally {
      this.delivering = false
      if (this.enabled && this.samples.length && !this.sampleTimer) {
        this.sampleTimer = setTimeout(() => { this.sampleTimer = undefined; void this.sendHeartbeat() }, 90000)
        this.sampleTimer.unref?.()
      }
    }
  }

  public async sendBugReport(input: BugReportInput): Promise<boolean> {
    if (!this.deps.authService.hasTokens()) return false
    const payload = {
      kind: input.kind ?? 'manual_bug',
      severity: input.severity ?? 'low',
      title: scrubReportText(input.title.trim() || 'Bug report', 160),
      message: scrubReportText(input.message.trim() || 'No details provided', 2000),
      errorCode: input.errorCode,
      stack: input.stack ? scrubReportText(input.stack, 4000) : undefined,
      appVersion: this.deps.appVersion,
      platform: process.platform,
      arch: process.arch,
      osVersion: os.release(),
      context: {
        ...this.diagnostics(),
        isPackaged: this.deps.isPackaged,
        installIdHash: this.installIdHash,
        ...(input.context ?? {})
      }
    }
    try {
      this.delivering = true
      const authedFetch = this.deps.authService.createAuthorizedFetch()
      const res = await authedFetch(
        `${this.apiBaseUrl}/api/oauth/apps/${ZIPPLY_OAUTH_CLIENT_ID}/reports`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...buildZipplyClientHeaders(this.deps.appVersion)
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(8000)
        }
      )
      if (res.ok) this.reportsSent++
      return res.ok
    } catch {
      return false
    }
  }
}
