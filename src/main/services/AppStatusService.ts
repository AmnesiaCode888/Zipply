import { EventEmitter } from 'events'
import {
  createDefaultAppStatus,
  normalizeAppStatusDto,
  ZIPPLY_FALLBACK_STATUS_URL,
  ZIPPLY_STATUS_API_URL,
  type AppStatusSnapshot
} from '../../shared/appStatus'
import type { UpdateChannel } from '../../shared/updates'
import { buildZipplyClientHeaders } from '../../shared/telemetry'

const DEFAULT_POLL_INTERVAL_MS = 2 * 60 * 1000
const DEFAULT_INITIAL_DELAY_MS = 2000
const REQUEST_TIMEOUT_MS = 8000

export interface AppStatusServiceDeps {
  currentVersion: string
  getChannel?: () => UpdateChannel
  onRelease?: (version: string, updatedAt: string) => void
  platform?: string
  statusApiUrls?: string[]
  fetchFn?: typeof fetch
  pollIntervalMs?: number
  initialDelayMs?: number
}

export class AppStatusService extends EventEmitter {
  private state: AppStatusSnapshot = createDefaultAppStatus()
  private inflight: { channel: UpdateChannel; result: Promise<AppStatusSnapshot> } | null = null
  private initialTimer: NodeJS.Timeout | null = null
  private intervalTimer: NodeJS.Timeout | null = null
  private readonly fetchFn: typeof fetch
  private readonly statusUrls: string[]
  private readonly platform: string
  private readonly pollIntervalMs: number
  private readonly initialDelayMs: number

  constructor(private readonly deps: AppStatusServiceDeps) {
    super()
    this.fetchFn = deps.fetchFn ?? fetch
    this.platform = deps.platform ?? process.platform
    this.pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    this.initialDelayMs = deps.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS
    const envOrigin = process.env.ZIPPLY_API_ORIGIN?.trim().replace(/\/+$/, '')
    this.statusUrls =
      deps.statusApiUrls?.length
        ? deps.statusApiUrls
        : envOrigin
          ? [`${envOrigin}/api/app/status`]
          : [ZIPPLY_STATUS_API_URL, ZIPPLY_FALLBACK_STATUS_URL]
  }

  public getState(): AppStatusSnapshot {
    return { ...this.state, services: [...this.state.services], announcements: [...this.state.announcements] }
  }

  public start(): void {
    if (this.initialTimer || this.intervalTimer) return
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null
      void this.refresh()
    }, this.initialDelayMs)
    this.initialTimer.unref?.()
    this.intervalTimer = setInterval(() => {
      void this.refresh()
    }, this.pollIntervalMs)
    this.intervalTimer.unref?.()
  }

  public dispose(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer)
      this.initialTimer = null
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer)
      this.intervalTimer = null
    }
  }

  public async refresh(): Promise<AppStatusSnapshot> {
    const channel = this.deps.getChannel?.() ?? 'stable'
    if (this.inflight?.channel === channel) return this.inflight.result
    const result: Promise<AppStatusSnapshot> = this.performFetch(channel).then(({ state, release }) => {
      // A late response must not overwrite a newer check, even after switching back.
      if (this.inflight?.result !== result) return this.inflight?.result ?? this.getState()
      if (channel !== (this.deps.getChannel?.() ?? 'stable')) return this.refresh()
      if (release) this.deps.onRelease?.(release.latestVersion, release.updatedAtUtc)
      return this.setState(state)
    }).finally(() => {
      if (this.inflight?.result === result) this.inflight = null
    })
    this.inflight = { channel, result }
    return result
  }

  private async performFetch(channel: UpdateChannel): Promise<{
    state: AppStatusSnapshot
    release?: { latestVersion: string; updatedAtUtc: string }
  }> {
    let lastError = 'Не удалось получить статус сервиса.'
    for (const base of this.statusUrls) {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
      try {
        const url = new URL(base)
        url.searchParams.set('clientId', 'zipply-code')
        url.searchParams.set('currentVersion', this.deps.currentVersion)
        url.searchParams.set('channel', channel)
        url.searchParams.set('platform', this.platform)
        const response = await this.fetchFn(url.toString(), {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            ...buildZipplyClientHeaders(this.deps.currentVersion, this.platform)
          },
          signal: controller.signal
        })
        if (!response.ok) {
          lastError = `HTTP ${response.status}`
          continue
        }
        const json = await response.json()
        const state = normalizeAppStatusDto(json)
        if (!state.reachable) {
          lastError = state.error ?? lastError
          continue
        }
        const release = json?.update
        return typeof release?.latestVersion === 'string' && typeof release.updatedAtUtc === 'string'
          ? { state, release } : { state }
      } catch (error) {
        lastError = error instanceof Error && error.name === 'AbortError'
          ? 'Таймаут проверки статуса.'
          : 'Сервер статуса недоступен.'
      } finally {
        clearTimeout(timeout)
      }
    }
    return { state: { ...this.state, attemptedAt: Date.now(), reachable: false, error: lastError } }
  }

  private setState(next: AppStatusSnapshot): AppStatusSnapshot {
    this.state = next
    this.emit('state-changed', this.getState())
    return this.getState()
  }
}
