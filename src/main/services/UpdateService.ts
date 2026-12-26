import { EventEmitter } from 'events'
import * as fs from 'fs'
import * as fsp from 'fs/promises'
import * as path from 'path'
import * as crypto from 'crypto'
import { spawn } from 'child_process'
import {
  isPrereleaseVersion,
  isUpdateAvailable,
  normalizeVersion,
  type UpdateChannel,
  type UpdatePreferences,
  type UpdateState,
  ZIPPLY_DOWNLOAD_URL,
  ZIPPLY_GITHUB_RELEASES_API_URL,
  ZIPPLY_UPDATE_API_URL
} from '../../shared/updates'
import { buildZipplyClientHeaders } from '../../shared/telemetry'

const DEFAULT_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000
const DEFAULT_INITIAL_DELAY_MS = 5000
const REQUEST_TIMEOUT_MS = 10_000
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024
const PREFS_STORAGE_KEY = 'zipply_update_prefs'

const DEFAULT_ALLOWED_DOWNLOAD_HOSTS = new Set([
  'api.zipply.my',
  'zipply.my',
  'cdn.zipply.my',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com'
])

interface ZipplyAppUpdateResponse {
  clientId?: string
  channel?: string
  displayName?: string
  latestVersion?: string
  downloadUrl?: string
  downloadUrlWindows?: string | null
  sha256Windows?: string | null
  downloadUrlLinux?: string | null
  downloadUrlLinuxAppimage?: string | null
  sha256LinuxAppimage?: string | null
  downloadUrlLinuxDeb?: string | null
  sha256LinuxDeb?: string | null
  downloadUrlMac?: string | null
  sha256Mac?: string | null
  releaseNotes?: string | null
  releaseImageUrls?: string[] | null
  mandatory?: boolean
  minSupportedVersion?: string | null
  autoDownload?: boolean
  autoInstall?: boolean
  hasUpdate?: boolean
  updatedAtUtc?: string | null
}

interface GitHubReleaseAsset {
  name?: string
  browser_download_url?: string
  digest?: string | null
}

interface GitHubRelease {
  tag_name?: string
  name?: string
  body?: string
  prerelease?: boolean
  draft?: boolean
  html_url?: string
  published_at?: string
  assets?: GitHubReleaseAsset[]
}

export interface UpdateStorageLike {
  get: (key: string) => { value?: string | null; exists?: boolean; error?: boolean }
  set: (key: string, value: string | null) => void | { ok?: boolean; error?: boolean }
}

export interface UpdateServiceDeps {
  currentVersion: string
  isPackaged: boolean
  openExternal: (url: string) => Promise<void>
  openPath?: (targetPath: string) => Promise<string>
  showItemInFolder?: (targetPath: string) => void
  onQuitForInstall?: () => void
  storage?: UpdateStorageLike
  userDataDir?: string
  fetchFn?: typeof fetch
  updateApiUrl?: string
  githubReleasesApiUrl?: string
  downloadUrl?: string
  platform?: string
  arch?: string
  checkIntervalMs?: number
  initialDelayMs?: number
  allowedDownloadHosts?: string[]
  spawnFn?: typeof spawn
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

function parseSha256(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const clean = raw.trim().toLowerCase().replace(/^sha256:/, '')
  return /^[0-9a-f]{64}$/.test(clean) ? clean : null
}

function isDirectInstallerUrl(raw: string | null | undefined, platform: string): boolean {
  if (!raw) return false
  try {
    const p = new URL(raw).pathname.toLowerCase()
    if (platform === 'win32') return p.endsWith('.exe')
    if (platform === 'linux') return p.endsWith('.appimage') || p.endsWith('.deb')
    if (platform === 'darwin') return p.endsWith('.dmg') || p.endsWith('.zip')
    return false
  } catch {
    return false
  }
}

function sanitizeFilename(url: string, version: string, platform: string): string {
  try {
    const rawName = path.basename(new URL(url).pathname)
    const cleaned = rawName.replace(/[^a-zA-Z0-9._-]/g, '_')
    if (cleaned && cleaned.length <= 120 && !cleaned.startsWith('.')) return cleaned
  } catch {
    // Fall through to generated filename.
  }
  const ext = platform === 'win32' ? '.exe' : platform === 'linux' ? '.AppImage' : '.zip'
  return `Zipply-${version.replace(/[^a-zA-Z0-9.-]/g, '_')}${ext}`
}

export class UpdateService extends EventEmitter {
  private state: UpdateState
  private inflightCheck: Promise<UpdateState> | null = null
  private inflightDownload: Promise<UpdateState> | null = null
  private initialTimer: NodeJS.Timeout | null = null
  private intervalTimer: NodeJS.Timeout | null = null
  private readonly fetchFn: typeof fetch
  private readonly updateApiUrl: string
  private readonly githubReleasesApiUrl: string
  private readonly downloadUrl: string
  private readonly platform: string
  private readonly arch: string
  private readonly checkIntervalMs: number
  private readonly initialDelayMs: number
  private readonly allowedHosts: Set<string>
  private readonly devLocalOrigin: string | null
  private readonly spawnFn: typeof spawn
  private installingOnQuit = false

  constructor(private readonly deps: UpdateServiceDeps) {
    super()
    this.fetchFn = deps.fetchFn ?? fetch
    const envOrigin = process.env.ZIPPLY_API_ORIGIN?.trim().replace(/\/+$/, '') || null
    this.devLocalOrigin =
      envOrigin && /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(envOrigin)
        ? envOrigin
        : null
    this.updateApiUrl =
      deps.updateApiUrl ??
      (envOrigin ? `${envOrigin}/api/oauth/apps/zipply-code/update` : ZIPPLY_UPDATE_API_URL)
    this.githubReleasesApiUrl = deps.githubReleasesApiUrl ?? ZIPPLY_GITHUB_RELEASES_API_URL
    this.downloadUrl = deps.downloadUrl ?? ZIPPLY_DOWNLOAD_URL
    this.platform = deps.platform ?? process.platform
    this.arch = deps.arch ?? process.arch
    this.checkIntervalMs = deps.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS
    this.initialDelayMs = deps.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS
    this.spawnFn = deps.spawnFn ?? spawn

    this.allowedHosts = new Set(DEFAULT_ALLOWED_DOWNLOAD_HOSTS)
    for (const extra of deps.allowedDownloadHosts ?? []) {
      this.allowedHosts.add(extra.toLowerCase())
    }
    try {
      this.allowedHosts.add(new URL(this.updateApiUrl).hostname.toLowerCase())
    } catch {
      // Ignore invalid override URL.
    }

    const prefs = this.loadPreferences(deps.currentVersion)
    this.state = {
      currentVersion: normalizeVersion(deps.currentVersion),
      channel: prefs.channel,
      status: 'idle',
      latestVersion: null,
      releaseName: null,
      releaseUrl: this.downloadUrl,
      downloadUrl: null,
      downloadPath: null,
      sha256: null,
      releaseNotes: null,
      releaseImages: [],
      mandatory: false,
      autoInstall: true,
      minSupportedVersion: null,
      progressPercent: null,
      downloadedBytes: 0,
      totalBytes: null,
      autoDownload: prefs.autoDownload,
      autoInstallOnQuit: prefs.autoInstallOnQuit,
      publishedAt: null,
      checkedAt: null,
      error: null
    }
  }

  private loadPreferences(currentVersion: string): UpdatePreferences {
    const defaultChannel: UpdateChannel = isPrereleaseVersion(currentVersion) ? 'beta' : 'stable'
    const fallback: UpdatePreferences = {
      channel: defaultChannel,
      autoDownload: true,
      autoInstallOnQuit: true
    }
    try {
      const raw = this.deps.storage?.get(PREFS_STORAGE_KEY)?.value
      if (!raw) return fallback
      const parsed = JSON.parse(raw) as Partial<UpdatePreferences>
      return {
        channel: parsed.channel === 'beta' || parsed.channel === 'stable' ? parsed.channel : defaultChannel,
        autoDownload: typeof parsed.autoDownload === 'boolean' ? parsed.autoDownload : true,
        autoInstallOnQuit: typeof parsed.autoInstallOnQuit === 'boolean' ? parsed.autoInstallOnQuit : true
      }
    } catch {
      return fallback
    }
  }

  private savePreferences(): void {
    try {
      this.deps.storage?.set(
        PREFS_STORAGE_KEY,
        JSON.stringify({
          channel: this.state.channel,
          autoDownload: this.state.autoDownload,
          autoInstallOnQuit: this.state.autoInstallOnQuit
        })
      )
    } catch {
      // Ignore storage write failure.
    }
  }

  public getChannel(): UpdateChannel {
    return this.state.channel
  }

  public getState(): UpdateState {
    return { ...this.state }
  }

  public setPreferences(patch: Partial<UpdatePreferences>): UpdateState {
    const channelChanged = patch.channel !== undefined && patch.channel !== this.state.channel
    this.setState({
      ...this.state,
      channel: patch.channel === 'beta' || patch.channel === 'stable' ? patch.channel : this.state.channel,
      autoDownload: typeof patch.autoDownload === 'boolean' ? patch.autoDownload : this.state.autoDownload,
      autoInstallOnQuit:
        typeof patch.autoInstallOnQuit === 'boolean' ? patch.autoInstallOnQuit : this.state.autoInstallOnQuit
    })
    this.savePreferences()
    if (channelChanged) {
      void this.checkForUpdates({ manual: false })
    }
    return this.getState()
  }

  public start(): void {
    if (this.initialTimer || this.intervalTimer) return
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
    if (this.initialTimer) {
      clearTimeout(this.initialTimer)
      this.initialTimer = null
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer)
      this.intervalTimer = null
    }
  }

  public async openDownloadPage(): Promise<void> {
    const parsed = new URL(this.state.releaseUrl || this.downloadUrl)
    if (parsed.protocol !== 'https:') {
      throw new Error('Недопустимый протокол ссылки обновления.')
    }
    await this.deps.openExternal(parsed.toString())
  }

  public isAllowedDownloadUrl(rawUrl: string): boolean {
    try {
      const parsed = new URL(rawUrl)
      if (this.devLocalOrigin && parsed.origin === this.devLocalOrigin) return true
      if (parsed.protocol !== 'https:') return false
      return this.allowedHosts.has(parsed.hostname.toLowerCase())
    } catch {
      return false
    }
  }

  public async checkForUpdates(options: { manual?: boolean } = {}): Promise<UpdateState> {
    if (this.inflightDownload) return this.inflightDownload
    if (this.inflightCheck) return this.inflightCheck
    const run = this.performCheck(options.manual === true).finally(() => {
      this.inflightCheck = null
    })
    this.inflightCheck = run
    return run
  }

  public async downloadUpdate(): Promise<UpdateState> {
    if (this.inflightDownload) return this.inflightDownload
    if (this.state.status === 'ready' && this.state.downloadPath && fs.existsSync(this.state.downloadPath)) {
      return this.getState()
    }
    const targetUrl = this.state.downloadUrl
    if (!targetUrl || !isDirectInstallerUrl(targetUrl, this.platform)) {
      await this.openDownloadPage()
      return this.getState()
    }
    if (!this.isAllowedDownloadUrl(targetUrl)) {
      return this.setState({
        ...this.state,
        status: 'error',
        error: 'Недоверенный источник загрузки обновления.'
      })
    }
    if (!this.deps.userDataDir) {
      await this.openDownloadPage()
      return this.getState()
    }
    const run = this.performDownload(targetUrl).finally(() => {
      this.inflightDownload = null
    })
    this.inflightDownload = run
    return run
  }

  public async installAndRestart(options: { silentOnly?: boolean } = {}): Promise<{ ok: boolean; error?: string }> {
    const filePath = this.state.downloadPath
    if (this.state.status !== 'ready' || !filePath || !fs.existsSync(filePath)) {
      return { ok: false, error: 'Файл обновления ещё не загружен.' }
    }
    const updatesRoot = this.deps.userDataDir ? path.resolve(this.deps.userDataDir, 'updates') : ''
    const resolvedFile = path.resolve(filePath)
    if (updatesRoot && !resolvedFile.startsWith(updatesRoot + path.sep)) {
      return { ok: false, error: 'Недопустимый путь к файлу обновления.' }
    }
    if (this.state.sha256) {
      const actual = await this.computeSha256(resolvedFile)
      if (actual !== this.state.sha256) {
        await fsp.rm(resolvedFile, { force: true }).catch(() => {})
        this.setState({
          ...this.state,
          status: 'error',
          downloadPath: null,
          error: 'Контрольная сумма файла обновления не совпала.'
        })
        return { ok: false, error: 'Контрольная сумма файла обновления не совпала.' }
      }
    }

    this.setState({ ...this.state, status: 'installing', error: null })
    try {
      if (this.platform === 'win32' && resolvedFile.toLowerCase().endsWith('.exe')) {
        const child = this.spawnFn(resolvedFile, ['/S', '--force-run'], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true
        })
        child.unref()
        if (!options.silentOnly) this.deps.onQuitForInstall?.()
        return { ok: true }
      }

      if (this.platform === 'linux' && resolvedFile.toLowerCase().endsWith('.appimage')) {
        const appImageTarget = process.env.APPIMAGE
        if (appImageTarget && this.deps.isPackaged) {
          const tempCopy = `${appImageTarget}.zipply-update.tmp`
          await fsp.copyFile(resolvedFile, tempCopy)
          await fsp.chmod(tempCopy, 0o755)
          await fsp.rename(tempCopy, appImageTarget)
          const child = this.spawnFn(appImageTarget, [], {
            detached: true,
            stdio: 'ignore'
          })
          child.unref()
          if (!options.silentOnly) this.deps.onQuitForInstall?.()
          return { ok: true }
        }
      }

      if (this.deps.openPath) {
        const err = await this.deps.openPath(resolvedFile)
        if (err) {
          this.deps.showItemInFolder?.(resolvedFile)
        }
      } else {
        this.deps.showItemInFolder?.(resolvedFile)
      }
      return { ok: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Не удалось запустить установщик обновления.'
      this.setState({ ...this.state, status: 'ready', error: message })
      return { ok: false, error: message }
    }
  }

  public installOnQuitIfReady(): void {
    if (this.installingOnQuit) return
    if (!this.state.autoInstallOnQuit || !this.state.autoInstall) return
    if (this.state.status !== 'ready' || !this.state.downloadPath) return
    if (!fs.existsSync(this.state.downloadPath)) return
    this.installingOnQuit = true
    void this.installAndRestart({ silentOnly: true })
  }

  private async performCheck(manual: boolean): Promise<UpdateState> {
    this.setState({ ...this.state, status: 'checking', error: null })
    let backendFailure: string | null = null
    try {
      const result = await this.checkFromBackend()
      if (result) {
        const next = this.setState(result)
        if (next.status === 'available' && next.autoDownload && next.releaseAutoDownload !== false && this.deps.isPackaged && next.downloadUrl) {
          void this.downloadUpdate()
        }
        return next
      }
    } catch (error) {
      backendFailure = error instanceof Error && error.name === 'AbortError'
        ? 'Таймаут проверки обновлений.'
        : 'Не удалось проверить обновления на сервере.'
    }

    try {
      const fallback = await this.checkFromGitHub()
      if (fallback) {
        const next = this.setState(fallback)
        if (next.status === 'available' && next.autoDownload && next.releaseAutoDownload !== false && this.deps.isPackaged && next.downloadUrl) {
          void this.downloadUpdate()
        }
        return next
      }
    } catch {
      // Keep backend error as primary message.
    }

    if (!manual && this.state.latestVersion && isUpdateAvailable(this.state.currentVersion, this.state.latestVersion, this.state.channel)) {
      return this.setState({ ...this.state, status: 'available', checkedAt: Date.now() })
    }
    return this.setState({
      ...this.state,
      status: 'error',
      checkedAt: Date.now(),
      error: backendFailure ?? 'Не удалось проверить обновления.'
    })
  }

  private async checkFromBackend(): Promise<UpdateState | null> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const url = new URL(this.updateApiUrl)
      url.searchParams.set('currentVersion', this.state.currentVersion)
      url.searchParams.set('platform', this.platform)
      url.searchParams.set('arch', this.arch)
      url.searchParams.set('channel', this.state.channel)
      const response = await this.fetchFn(url.toString(), {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          ...buildZipplyClientHeaders(this.state.currentVersion, this.platform)
        },
        signal: controller.signal
      })
      if (response.status === 404) return null
      if (!response.ok) throw new Error(`HTTP ${response.status}`)

      const payload = (await response.json()) as ZipplyAppUpdateResponse
      const effectiveChannel: UpdateChannel = payload.channel === 'beta' ? 'beta' : this.state.channel
      const latestVersion = payload.latestVersion ? normalizeVersion(payload.latestVersion) : this.state.currentVersion
      const available =
        Boolean(payload.hasUpdate) ||
        (Boolean(payload.latestVersion) && isUpdateAvailable(this.state.currentVersion, latestVersion, effectiveChannel))

      let directUrl: string | null = null
      let sha256: string | null = null
      if (this.platform === 'win32') {
        directUrl = payload.downloadUrlWindows || null
        sha256 = parseSha256(payload.sha256Windows)
      } else if (this.platform === 'linux') {
        if (payload.downloadUrlLinuxAppimage && (process.env.APPIMAGE || !payload.downloadUrlLinuxDeb)) {
          directUrl = payload.downloadUrlLinuxAppimage
          sha256 = parseSha256(payload.sha256LinuxAppimage)
        } else {
          directUrl = payload.downloadUrlLinuxDeb || payload.downloadUrlLinux || null
          sha256 = parseSha256(payload.sha256LinuxDeb)
        }
      } else if (this.platform === 'darwin') {
        directUrl = payload.downloadUrlMac || null
        sha256 = parseSha256(payload.sha256Mac)
      }

      const validDirect = directUrl && isDirectInstallerUrl(directUrl, this.platform) && this.isAllowedDownloadUrl(directUrl)
        ? directUrl
        : null

      const cachedPath = this.state.downloadPath
      const reusable = available && validDirect && cachedPath && this.state.latestVersion === latestVersion &&
        this.state.downloadUrl === validDirect && fs.existsSync(cachedPath) &&
        (sha256 ? this.state.sha256 === sha256 : this.state.publishedAt === (payload.updatedAtUtc || null))
      return {
        ...this.state,
        status: available ? (reusable ? 'ready' : 'available') : 'up-to-date',
        latestVersion,
        releaseName: payload.displayName?.trim() || null,
        releaseUrl: safeHttpsUrl(directUrl || payload.downloadUrl, this.downloadUrl),
        downloadUrl: validDirect,
        downloadPath: reusable ? cachedPath : null,
        sha256: reusable ? this.state.sha256 : sha256,
        releaseNotes: typeof payload.releaseNotes === 'string' && payload.releaseNotes.trim() ? payload.releaseNotes.trim() : null,
        releaseImages: sanitizeHttpsImageUrls(payload.releaseImageUrls),
        mandatory: payload.mandatory === true,
        releaseAutoDownload: payload.autoDownload !== false,
        autoInstall: payload.autoInstall !== false,
        minSupportedVersion: payload.minSupportedVersion ? normalizeVersion(payload.minSupportedVersion) : null,
        progressPercent: reusable ? this.state.progressPercent : null,
        downloadedBytes: reusable ? this.state.downloadedBytes : 0,
        totalBytes: reusable ? this.state.totalBytes : null,
        publishedAt: payload.updatedAtUtc || null,
        checkedAt: Date.now(),
        error: null
      }
    } finally {
      clearTimeout(timeout)
    }
  }

  private async checkFromGitHub(): Promise<UpdateState | null> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const response = await this.fetchFn(this.githubReleasesApiUrl, {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `Zipply/${this.state.currentVersion}`
        },
        signal: controller.signal
      })
      if (!response.ok) return null
      const releases = (await response.json()) as GitHubRelease[]
      if (!Array.isArray(releases)) return null
      const eligible = releases.filter((r) => {
        if (!r || r.draft || !r.tag_name) return false
        if (this.state.channel !== 'beta' && r.prerelease) return false
        return true
      })
      if (!eligible.length) return null
      const latest = eligible[0]
      const latestVersion = normalizeVersion(latest.tag_name!)
      const available = isUpdateAvailable(this.state.currentVersion, latestVersion, this.state.channel)
      const assets = Array.isArray(latest.assets) ? latest.assets : []
      const matchAsset = assets.find((a) => {
        const name = (a.name || '').toLowerCase()
        if (this.platform === 'win32') return name.endsWith('.exe')
        if (this.platform === 'linux') return process.env.APPIMAGE ? name.endsWith('.appimage') : name.endsWith('.appimage') || name.endsWith('.deb')
        if (this.platform === 'darwin') return name.endsWith('.dmg') || name.endsWith('.zip')
        return false
      })
      const assetUrl = matchAsset?.browser_download_url && this.isAllowedDownloadUrl(matchAsset.browser_download_url)
        ? matchAsset.browser_download_url
        : null
      return {
        ...this.state,
        status: available ? 'available' : 'up-to-date',
        latestVersion,
        releaseName: latest.name?.trim() || `Zipply ${latestVersion}`,
        releaseUrl: safeHttpsUrl(latest.html_url || assetUrl, this.downloadUrl),
        downloadUrl: assetUrl,
        downloadPath: available && this.state.latestVersion === latestVersion ? this.state.downloadPath : null,
        sha256: parseSha256(matchAsset?.digest),
        releaseNotes: typeof latest.body === 'string' && latest.body.trim() ? latest.body.trim() : null,
        releaseImages: [],
        mandatory: false,
        releaseAutoDownload: true,
        autoInstall: true,
        minSupportedVersion: null,
        progressPercent: null,
        downloadedBytes: 0,
        totalBytes: null,
        publishedAt: latest.published_at || null,
        checkedAt: Date.now(),
        error: null
      }
    } finally {
      clearTimeout(timeout)
    }
  }

  private async performDownload(targetUrl: string): Promise<UpdateState> {
    const updatesDir = path.join(this.deps.userDataDir!, 'updates')
    await fsp.mkdir(updatesDir, { recursive: true })
    const fileName = sanitizeFilename(targetUrl, this.state.latestVersion || 'update', this.platform)
    const finalPath = path.join(updatesDir, fileName)
    const tempPath = `${finalPath}.part`

    this.setState({
      ...this.state,
      status: 'downloading',
      progressPercent: 0,
      downloadedBytes: 0,
      totalBytes: null,
      error: null
    })

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS)
    try {
      let currentUrl = targetUrl
      let response: Response | null = null
      for (let hops = 0; hops < 5; hops++) {
        if (!this.isAllowedDownloadUrl(currentUrl)) {
          throw new Error('Перенаправление загрузки на недоверенный домен отклонено.')
        }
        const res = await this.fetchFn(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal
        })
        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get('location')
          await res.body?.cancel().catch(() => {})
          if (!location) throw new Error('Пустой redirect при загрузке обновления.')
          currentUrl = new URL(location, currentUrl).toString()
          continue
        }
        response = res
        break
      }
      if (!response || !response.ok || !response.body) {
        throw new Error(`Не удалось скачать обновление (HTTP ${response?.status ?? 0}).`)
      }

      const contentLenHeader = response.headers.get('content-length')
      const totalBytes = contentLenHeader ? Number(contentLenHeader) : null
      if (totalBytes && totalBytes > MAX_DOWNLOAD_BYTES) {
        await response.body.cancel().catch(() => {})
        throw new Error('Размер файла обновления превышает лимит.')
      }

      const hash = crypto.createHash('sha256')
      const handle = await fsp.open(tempPath, 'w')
      let downloaded = 0
      let lastEmit = 0
      const reader = response.body.getReader()
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value) continue
          downloaded += value.byteLength
          if (downloaded > MAX_DOWNLOAD_BYTES) {
            throw new Error('Размер файла обновления превышает лимит.')
          }
          hash.update(value)
          await handle.write(value)
          const now = Date.now()
          if (now - lastEmit >= 120 || (totalBytes && downloaded >= totalBytes)) {
            lastEmit = now
            const percent = totalBytes && totalBytes > 0 ? Math.min(100, Math.round((downloaded / totalBytes) * 100)) : null
            this.setState({
              ...this.state,
              status: 'downloading',
              downloadedBytes: downloaded,
              totalBytes: totalBytes && Number.isFinite(totalBytes) ? totalBytes : null,
              progressPercent: percent
            })
          }
        }
      } finally {
        reader.releaseLock()
        await handle.close()
      }

      const digest = hash.digest('hex')
      if (this.state.sha256 && digest !== this.state.sha256) {
        await fsp.rm(tempPath, { force: true }).catch(() => {})
        throw new Error('Контрольная сумма скачанного обновления не совпала.')
      }

      await fsp.rename(tempPath, finalPath)
      return this.setState({
        ...this.state,
        status: 'ready',
        downloadPath: finalPath,
        sha256: this.state.sha256 ?? digest,
        downloadedBytes: downloaded,
        totalBytes: totalBytes && Number.isFinite(totalBytes) ? totalBytes : downloaded,
        progressPercent: 100,
        error: null
      })
    } catch (error) {
      await fsp.rm(tempPath, { force: true }).catch(() => {})
      const message = error instanceof Error
        ? error.name === 'AbortError'
          ? 'Таймаут загрузки обновления.'
          : error.message
        : 'Не удалось скачать обновление.'
      return this.setState({
        ...this.state,
        status: 'error',
        progressPercent: null,
        error: message
      })
    } finally {
      clearTimeout(timeout)
    }
  }

  private async computeSha256(filePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256')
      const stream = fs.createReadStream(filePath)
      stream.on('data', (chunk) => hash.update(chunk))
      stream.on('end', () => resolve(hash.digest('hex')))
      stream.on('error', reject)
    })
  }

  private setState(next: UpdateState): UpdateState {
    this.state = next
    this.emit('state-changed', this.getState())
    return this.getState()
  }
}
