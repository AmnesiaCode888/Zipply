import { EventEmitter } from 'events'
import {
  isUpdateAvailable,
  normalizeVersion,
  type UpdateState,
  ZIPPLY_DOWNLOAD_URL,
  ZIPPLY_UPDATE_API_URL
} from '../../shared/updates'

const DEFAULT_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000
const DEFAULT_INITIAL_DELAY_MS = 5000
const REQUEST_TIMEOUT_MS = 10_000

interface ZipplyAppUpdateResponse {
  clientId?: string
  displayName?: string
  latestVersion?: string
  downloadUrl?: string
  downloadUrlWindows?: string | null
  downloadUrlLinux?: string | null
  releaseNotes?: string | null
  releaseImageUrls?: string[] | null
  hasUpdate?: boolean
  updatedAtUtc?: string | null
}

export interface UpdateServiceDeps {
  currentVersion: string
  isPackaged: boolean
  openExternal: (url: string) => Promise<void>
  fetchFn?: typeof fetch
  updateApiUrl?: string
  downloadUrl?: string
  platform?: string
  checkIntervalMs?: number
  initialDelayMs?: number
}

function safeHttpsUrl(candidate: unknown, fallback: string): string {
  if (typeof candidate !== 'string' || !candidate.trim()) return fallback
  try {
    const parsed = new URL(candidate.trim())
    return parsed.protocol === 'https:' ? parsed.toString() : fallback
  } catch {
    return fallback
  }
}

function sanitizeHttpsImageUrls(candidates: unknown): string[] {
  if (!Array.isArray(candidates)) return []
  const result: string[] = []
  for (const item of candidates) {
    if (typeof item !== 'string' || !item.trim()) continue
    try {
      const parsed = new URL(item.trim())
      if (parsed.protocol === 'https:') {
        const normalized = parsed.toString()
        if (!result.includes(normalized)) result.push(normalized)
      }
    } catch {
      // Ignore invalid image URLs.
    }
  }
  return result
}

export class UpdateService extends EventEmitter {
  private state: UpdateState
  private inflight: Promise<UpdateState> | null = null
  private initialTimer: NodeJS.Timeout | null = null
  private intervalTimer: NodeJS.Timeout | null = null
  private readonly fetchFn: typeof fetch
  private readonly updateApiUrl: string
  private readonly downloadUrl: string
  private readonly platform: string
  private readonly checkIntervalMs: number
  private readonly initialDelayMs: number

  constructor(private readonly deps: UpdateServiceDeps) {
    super()
    this.fetchFn = deps.fetchFn ?? fetch
    this.updateApiUrl = deps.updateApiUrl ?? ZIPPLY_UPDATE_API_URL
    this.downloadUrl = deps.downloadUrl ?? ZIPPLY_DOWNLOAD_URL
    this.platform = deps.platform ?? process.platform
    this.checkIntervalMs = deps.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS
    this.initialDelayMs = deps.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS
    this.state = {
      currentVersion: normalizeVersion(deps.currentVersion),
      status: 'idle',
      latestVersion: null,
      releaseName: null,
      releaseUrl: this.downloadUrl,
      releaseNotes: null,
      releaseImages: [],
      publishedAt: null,
      checkedAt: null,
      error: null
    }
  }

  public getState(): UpdateState {
    return { ...this.state }
  }

  public start(): void {
    if (!this.deps.isPackaged || this.initialTimer || this.intervalTimer) return
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null
      void this.checkForUpdates()
    }, this.initialDelayMs)
    this.initialTimer.unref?.()
    this.intervalTimer = setInterval(() => {
      void this.checkForUpdates()
    }, this.checkIntervalMs)
    this.intervalTimer.unref?.()
  }

  public dispose(): void {
    if (this.initialTimer) { clearTimeout(this.initialTimer); this.initialTimer = null }
    if (this.intervalTimer) { clearInterval(this.intervalTimer); this.intervalTimer = null }
  }

  public async openDownloadPage(): Promise<void> {
    const parsed = new URL(this.state.releaseUrl || this.downloadUrl)
    if (parsed.protocol !== 'https:') {
      throw new Error('Недопустимый протокол ссылки обновления.')
    }
    await this.deps.openExternal(parsed.toString())
  }

  public async checkForUpdates(options: { manual?: boolean } = {}): Promise<UpdateState> {
    if (this.inflight) return this.inflight
    const run = this.performCheck(options.manual === true).finally(() => {
      this.inflight = null
    })
    this.inflight = run
    return run
  }

  private async performCheck(manual: boolean): Promise<UpdateState> {
    this.setState({ ...this.state, status: 'checking', error: null })
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const url = new URL(this.updateApiUrl)
      url.searchParams.set('currentVersion', this.state.currentVersion)
      url.searchParams.set('platform', this.platform)
      const response = await this.fetchFn(url.toString(), {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': `Zipply/${this.state.currentVersion}`
        },
        signal: controller.signal
      })
      if (response.status === 404) {
        return this.setState({
          ...this.state,
          status: 'up-to-date',
          latestVersion: this.state.currentVersion,
          releaseName: null,
          releaseNotes: null,
          releaseImages: [],
          publishedAt: null,
          checkedAt: Date.now(),
          error: null
        })
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`)

      const payload = (await response.json()) as ZipplyAppUpdateResponse
      const latestVersion = payload.latestVersion ? normalizeVersion(payload.latestVersion) : this.state.currentVersion
      const available = Boolean(payload.hasUpdate) || (Boolean(payload.latestVersion) && isUpdateAvailable(this.state.currentVersion, latestVersion))
      const platformDownload =
        this.platform === 'win32'
          ? payload.downloadUrlWindows
          : this.platform === 'linux'
            ? payload.downloadUrlLinux
            : null
      return this.setState({
        ...this.state,
        status: available ? 'available' : 'up-to-date',
        latestVersion,
        releaseName: payload.displayName?.trim() || null,
        releaseUrl: safeHttpsUrl(platformDownload || payload.downloadUrl, this.downloadUrl),
        releaseNotes: typeof payload.releaseNotes === 'string' && payload.releaseNotes.trim() ? payload.releaseNotes.trim() : null,
        releaseImages: sanitizeHttpsImageUrls(payload.releaseImageUrls),
        publishedAt: payload.updatedAtUtc || null,
        checkedAt: Date.now(),
        error: null
      })
    } catch (error) {
      const message = error instanceof Error && error.name === 'AbortError'
        ? 'Таймаут проверки обновлений.'
        : 'Не удалось проверить обновления.'
      if (!manual && this.state.latestVersion && isUpdateAvailable(this.state.currentVersion, this.state.latestVersion)) {
        return this.setState({ ...this.state, status: 'available', checkedAt: Date.now() })
      }
      return this.setState({ ...this.state, status: 'error', checkedAt: Date.now(), error: message })
    } finally {
      clearTimeout(timeout)
    }
  }

  private setState(next: UpdateState): UpdateState {
    this.state = next
    this.emit('state-changed', this.getState())
    return this.getState()
  }
}
