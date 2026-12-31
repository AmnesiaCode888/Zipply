import { EventEmitter, once } from 'events'
import * as fs from 'fs'
import * as fsp from 'fs/promises'
import * as path from 'path'
import * as crypto from 'crypto'
import { spawn } from 'child_process'
import {
  compareVersions,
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

type PartialDownload = { url: string; sha256: string; etag: string; total: number; paused?: boolean }

function strongETag(value: string | null): value is string {
  return typeof value === 'string' && /^"[\x21\x23-\x7e]*"$/.test(value) && value.length <= 256
}

function contentLength(response: Response): number | null {
  const raw = response.headers.get('content-length')
  const value = raw && /^\d+$/.test(raw) ? Number(raw) : null
  return value !== null && Number.isSafeInteger(value) ? value : null
}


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
  relaunchAppImage?: (execPath: string) => void
  stageMacUpdate?: (filePath: string, version: string) => Promise<void>
  restartMacUpdate?: () => void
  appImagePath?: string
  linuxPackageManager?: 'deb' | 'other'
  executablePath?: string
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

const architectureAliases: Record<string, string> = {
  x64: 'x64', x86_64: 'x64', amd64: 'x64',
  arm64: 'arm64', aarch64: 'arm64', ia32: 'ia32', i386: 'ia32', x86: 'ia32',
  armv7l: 'arm', armhf: 'arm', arm: 'arm', universal: 'universal'
}

function compatibleArchitecture(name: string, platform: string, arch: string): boolean {
  const match = /(?:^|[-_.])(x86_64|x64|amd64|arm64|aarch64|ia32|i386|x86|armv7l|armhf|arm|universal)(?=$|[-_.])/i.exec(name)
  const target = match ? architectureAliases[match[1].toLowerCase()] : platform === 'darwin' ? null : 'x64'
  return target === arch || (target === 'universal' && platform === 'darwin' && ['x64', 'arm64'].includes(arch))
}

function sanitizeFilename(url: string, version: string, platform: string): string {
  const rawName = path.basename(new URL(url).pathname)
  const cleaned = rawName.replace(/[^a-zA-Z0-9._-]/g, '_')
  if (cleaned && cleaned.length <= 120 && !cleaned.startsWith('.')) return cleaned
  const ext = path.extname(cleaned) || (platform === 'win32' ? '.exe' : platform === 'linux' ? '.AppImage' : '.zip')
  return `Zipply-${version.replace(/[^a-zA-Z0-9.-]/g, '_')}${ext}`
}

export class UpdateService extends EventEmitter {
  private state: UpdateState
  private inflightCheck: Promise<UpdateState> | null = null
  private inflightDownload: Promise<UpdateState> | null = null
  private downloadController: AbortController | null = null
  private pauseRequested = false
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
  private inflightInstall: Promise<{ ok: boolean; error?: string }> | null = null
  private readonly appImagePath: string | undefined
  private readonly linuxPackageManager: 'deb' | 'other'
  private readonly portableWindows: boolean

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
    this.appImagePath = deps.appImagePath ?? process.env.APPIMAGE
    this.linuxPackageManager = deps.linuxPackageManager ??
      (this.platform === 'linux' && fs.existsSync('/var/lib/dpkg/status') ? 'deb' : 'other')
    // An unpacked Windows ZIP has no NSIS installation to replace.
    this.portableWindows = this.platform === 'win32' && Boolean(deps.executablePath) &&
      !fs.existsSync(path.join(path.dirname(deps.executablePath!), 'Uninstall Zipply.exe'))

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
    const channel = !this.inflightCheck && !this.inflightDownload && !this.inflightInstall &&
      (patch.channel === 'beta' || patch.channel === 'stable') ? patch.channel : this.state.channel
    const channelChanged = channel !== this.state.channel
    this.setState({
      ...this.state,
      channel,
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
    if (this.inflightInstall || this.state.status === 'installing') return this.getState()
    if (this.inflightDownload) return this.inflightDownload
    if (this.inflightCheck) return this.inflightCheck
    const run = this.performCheck(options.manual === true).finally(() => {
      this.inflightCheck = null
    })
    this.inflightCheck = run
    return run
  }

  public async downloadUpdate(): Promise<UpdateState> {
    if (this.inflightInstall || ['checking', 'installing', 'up-to-date'].includes(this.state.status)) return this.getState()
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
    if (!this.state.sha256) {
      await this.openDownloadPage()
      return this.getState()
    }
    const controller = new AbortController()
    this.downloadController = controller
    this.pauseRequested = false
    const run = this.performDownload(targetUrl, this.state.sha256, controller).finally(() => {
      this.inflightDownload = null
      this.downloadController = null
      this.pauseRequested = false
    })
    this.inflightDownload = run
    return run
  }

  public async pauseDownload(): Promise<UpdateState> {
    if (this.state.status !== 'downloading' || !this.downloadController) return this.getState()
    this.pauseRequested = true
    this.downloadController.abort()
    return this.inflightDownload ?? this.getState()
  }

  private acceptsPackage(url: string | null | undefined, assetName?: string): url is string {
    if (!url || !isDirectInstallerUrl(url, this.platform) || !this.isAllowedDownloadUrl(url)) return false
    const filename = path.basename(new URL(url).pathname)
    const name = assetName || filename
    const compatible = compatibleArchitecture(filename, this.platform, this.arch) &&
      compatibleArchitecture(name, this.platform, this.arch)
    // Unpacked Windows builds can download and verify the installer too.
    // canInstall keeps them out of unattended replacement and restart.
    if (!compatible) return false
    if (this.platform === 'linux') {
      return this.appImagePath ? /\.appimage$/i.test(filename) :
        this.linuxPackageManager === 'deb' && /\.deb$/i.test(filename)
    }
    return true
  }

  private canInstall(url: string | null): boolean {
    if (!url || !this.deps.isPackaged) return false
    const name = new URL(url).pathname.toLowerCase()
    if (this.platform === 'win32') return name.endsWith('.exe') && !this.portableWindows
    if (this.platform === 'linux') return name.endsWith('.appimage') &&
      Boolean(this.appImagePath && path.isAbsolute(this.appImagePath) && this.deps.relaunchAppImage)
    return this.platform === 'darwin' && name.endsWith('.zip') &&
      Boolean(this.deps.stageMacUpdate && this.deps.restartMacUpdate)
  }

  public installAndRestart(options: { silentOnly?: boolean } = {}): Promise<{ ok: boolean; error?: string }> {
    if (this.inflightInstall) return this.inflightInstall
    const run = this.install(options.silentOnly === true).finally(() => { this.inflightInstall = null })
    this.inflightInstall = run
    return run
  }

  private async install(onQuit: boolean): Promise<{ ok: boolean; error?: string }> {
    const { downloadPath, downloadUrl, sha256, latestVersion } = this.state
    if (this.state.status !== 'ready' || !downloadPath || !sha256 || !fs.existsSync(downloadPath)) {
      return { ok: false, error: 'Проверенный файл обновления ещё не загружен.' }
    }
    const managed = this.canInstall(downloadUrl)
    if (onQuit && !managed) return { ok: false }
    this.setState({ ...this.state, status: 'installing', error: null })
    try {
      const resolved = await fsp.realpath(downloadPath)
      const root = this.deps.userDataDir ? await fsp.realpath(path.join(this.deps.userDataDir, 'updates')) : null
      if (!root || path.dirname(resolved) !== root) throw new Error('Недопустимый путь к файлу обновления.')
      if (await this.computeSha256(resolved) !== sha256) {
        await fsp.rm(resolved, { force: true }).catch(() => {})
        const error = 'Контрольная сумма файла обновления не совпала.'
        this.setState({ ...this.state, status: 'error', downloadPath: null, error })
        return { ok: false, error }
      }
      if (!managed) {
        const error = await this.deps.openPath?.(resolved)
        if (!this.deps.openPath || error) {
          this.deps.showItemInFolder?.(resolved)
          if (error) throw new Error('Не удалось открыть установщик. Файл доступен в папке загрузки.')
        }
        this.setState({ ...this.state, status: 'ready' })
        return { ok: true }
      }
      if (this.platform === 'win32') {
        const child = this.spawnFn(resolved, onQuit ? ['/S'] : ['/S', '--force-run'], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true
        })
        await once(child, 'spawn')
        child.unref()
      } else if (this.platform === 'linux') {
        const target = await fsp.realpath(this.appImagePath!)
        const tempCopy = target + '.zipply-' + crypto.randomUUID() + '.tmp'
        try {
          await fsp.copyFile(resolved, tempCopy, fs.constants.COPYFILE_EXCL)
          await fsp.chmod(tempCopy, 0o755)
          await fsp.rename(tempCopy, target)
        } finally {
          await fsp.rm(tempCopy, { force: true }).catch(() => {})
        }
        if (!onQuit) this.deps.relaunchAppImage!(target)
      } else {
        await this.deps.stageMacUpdate!(resolved, latestVersion ?? '')
        if (!onQuit) {
          this.deps.restartMacUpdate!()
          return { ok: true }
        }
      }
      if (!onQuit) this.deps.onQuitForInstall?.()
      return { ok: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Не удалось запустить установщик обновления.'
      this.setState({ ...this.state, status: 'ready', error: message })
      return { ok: false, error: message }
    }
  }

  public async installOnQuitIfReady(): Promise<void> {
    if (this.inflightInstall) {
      await this.inflightInstall
      return
    }
    if (!this.state.autoInstallOnQuit || !this.state.autoInstall) return
    if (this.state.status === 'ready' && this.canInstall(this.state.downloadUrl)) {
      await this.installAndRestart({ silentOnly: true })
    }
  }

  private async performCheck(manual: boolean): Promise<UpdateState> {
    const previousStatus = this.state.status
    const knownUpdate = this.state.latestVersion && isUpdateAvailable(this.state.currentVersion, this.state.latestVersion, this.state.channel)
    const readyPath = previousStatus === 'ready' && knownUpdate && this.state.sha256 && this.state.downloadPath
    if (!readyPath || !fs.existsSync(readyPath)) this.setState({ ...this.state, status: 'checking', checkError: null })
    let backendFailure: string | null = null
    let result: UpdateState | null = null
    try {
      result = await this.checkFromBackend()
    } catch (error) {
      backendFailure = error instanceof Error && error.name === 'AbortError'
        ? 'Таймаут проверки обновлений.'
        : 'Не удалось проверить обновления на сервере.'
    }
    if (!result) {
      try {
        result = await this.checkFromGitHub()
      } catch {
        // Keep the backend error as the primary message.
      }
    }

    if (result?.status === 'available' && result.downloadUrl && result.sha256) {
      const partial = this.deps.userDataDir ? await this.readPartial(result.downloadUrl, result.sha256) : null
      const pausedHere = previousStatus === 'paused' && result.downloadUrl === this.state.downloadUrl &&
        result.sha256 === this.state.sha256
      if (partial?.paused || pausedHere) result = {
        ...result, status: 'paused', downloadedBytes: partial?.size ?? 0, totalBytes: partial?.total ?? null,
        progressPercent: partial ? Math.floor(100 * partial.size / partial.total) : null
      }
    }
    if (this.inflightInstall || this.state.status === 'installing') return this.getState()

    if (result) {
      const next = this.setState({ ...result, checkError: null })
      if (next.status === 'available' && next.autoDownload && next.releaseAutoDownload !== false &&
          this.deps.isPackaged && next.downloadUrl && next.sha256) void this.downloadUpdate()
      return next
    }

    const checkError = backendFailure ?? 'Не удалось проверить обновления.'
    if (readyPath && this.state.downloadPath === readyPath && fs.existsSync(readyPath)) {
      return this.setState({ ...this.state, status: 'ready', checkError })
    }
    if (knownUpdate && (previousStatus === 'paused' || !manual)) {
      return this.setState({ ...this.state, status: previousStatus === 'paused' ? 'paused' : 'available', checkError })
    }
    return this.setState({ ...this.state, status: 'error', checkError, error: checkError })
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
      const latestVersion = payload.latestVersion ? normalizeVersion(payload.latestVersion) : this.state.currentVersion
      const available = isUpdateAvailable(this.state.currentVersion, latestVersion, this.state.channel)

      let directUrl: string | null = null
      let sha256: string | null = null
      if (this.platform === 'win32') {
        directUrl = payload.downloadUrlWindows || null
        sha256 = parseSha256(payload.sha256Windows)
      } else if (this.platform === 'linux') {
        if (this.appImagePath) {
          directUrl = payload.downloadUrlLinuxAppimage || payload.downloadUrlLinux || null
          sha256 = parseSha256(payload.sha256LinuxAppimage)
        } else if (this.linuxPackageManager === 'deb') {
          directUrl = payload.downloadUrlLinuxDeb || (payload.downloadUrlLinux && /\.deb$/i.test(new URL(payload.downloadUrlLinux, this.downloadUrl).pathname) ? payload.downloadUrlLinux : null)
          sha256 = parseSha256(payload.sha256LinuxDeb)
        }
      } else if (this.platform === 'darwin') {
        directUrl = payload.downloadUrlMac || null
        sha256 = parseSha256(payload.sha256Mac)
      }

      const validDirect = sha256 && this.acceptsPackage(directUrl) ? directUrl : null

      const cachedPath = this.state.downloadPath
      const reusable = available && validDirect && cachedPath && this.state.latestVersion === latestVersion &&
        this.state.downloadUrl === validDirect && fs.existsSync(cachedPath) &&
        (sha256 ? this.state.sha256 === sha256 : this.state.publishedAt === (payload.updatedAtUtc || null))
      return {
        ...this.state,
        status: available ? (reusable ? 'ready' : 'available') : 'up-to-date',
        latestVersion,
        releaseName: payload.displayName?.trim() || null,
        releaseUrl: safeHttpsUrl(payload.downloadUrl || validDirect || directUrl, this.downloadUrl),
        downloadUrl: validDirect,
        downloadPath: reusable ? cachedPath : null,
        sha256: reusable ? this.state.sha256 : sha256,
        releaseNotes: typeof payload.releaseNotes === 'string' && payload.releaseNotes.trim() ? payload.releaseNotes.trim() : null,
        releaseImages: sanitizeHttpsImageUrls(payload.releaseImageUrls),
        mandatory: payload.mandatory === true,
        releaseAutoDownload: payload.autoDownload !== false,
        autoInstall: payload.autoInstall !== false && this.canInstall(validDirect),
        installMode: this.canInstall(validDirect) ? 'restart' : 'external',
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
      const eligible = releases.filter(r =>
        r?.tag_name && !r.draft && (this.state.channel === 'beta' || !r.prerelease) &&
        isUpdateAvailable('0.0.0', r.tag_name, this.state.channel)
      ).sort((a, b) => compareVersions(b.tag_name!, a.tag_name!))
      if (!eligible.length) return null
      const ranked = eligible.map(release => {
        const candidates = (Array.isArray(release.assets) ? release.assets : []).filter(a =>
          parseSha256(a.digest) && this.acceptsPackage(a.browser_download_url, a.name)
        )
        const asset = this.platform === 'darwin'
          ? candidates.find(a => /^Zipply-mac-.*\.zip$/i.test(a.name ?? '')) ??
            candidates.find(a => /\.dmg$/i.test(a.name ?? ''))
          : candidates[0]
        return { release, asset }
      })
      const { release: latest, asset: matchAsset } = ranked.find(item => item.asset) ?? ranked[0]
      const latestVersion = normalizeVersion(latest.tag_name!)
      const available = isUpdateAvailable(this.state.currentVersion, latestVersion, this.state.channel)
      const assetUrl = matchAsset?.browser_download_url ?? null
      const sha256 = parseSha256(matchAsset?.digest)
      const cachedPath = this.state.downloadPath
      const reusable = available && assetUrl && cachedPath && this.state.latestVersion === latestVersion &&
        this.state.downloadUrl === assetUrl && this.state.sha256 === sha256 && fs.existsSync(cachedPath)
      return {
        ...this.state,
        status: available ? (reusable ? 'ready' : 'available') : 'up-to-date',
        latestVersion,
        releaseName: latest.name?.trim() || `Zipply ${latestVersion}`,
        releaseUrl: safeHttpsUrl(latest.html_url || assetUrl, this.downloadUrl),
        downloadUrl: assetUrl,
        downloadPath: reusable ? cachedPath : null,
        sha256,
        releaseNotes: typeof latest.body === 'string' && latest.body.trim() ? latest.body.trim() : null,
        releaseImages: [],
        mandatory: false,
        releaseAutoDownload: true,
        autoInstall: this.canInstall(assetUrl),
        installMode: this.canInstall(assetUrl) ? 'restart' : 'external',
        minSupportedVersion: null,
        progressPercent: reusable ? this.state.progressPercent : null,
        downloadedBytes: reusable ? this.state.downloadedBytes : 0,
        totalBytes: reusable ? this.state.totalBytes : null,
        publishedAt: latest.published_at || null,
        checkedAt: Date.now(),
        error: null
      }
    } finally {
      clearTimeout(timeout)
    }
  }

  private partialPaths() {
    const directory = path.join(this.deps.userDataDir!, 'updates')
    return {
      directory,
      part: path.join(directory, '.partial-update.part'),
      metadata: path.join(directory, '.partial-update.json')
    }
  }

  private async readPartial(url: string, sha256: string): Promise<(PartialDownload & { size: number }) | null> {
    const { part, metadata } = this.partialPaths()
    try {
      const [file, sidecar] = await Promise.all([fsp.lstat(part), fsp.lstat(metadata)])
      if (!file.isFile() || !sidecar.isFile() || sidecar.size > 4096) return null
      const record = JSON.parse(await fsp.readFile(metadata, 'utf8')) as PartialDownload | null
      if (!record || record.url !== url || record.sha256 !== sha256 || !strongETag(record.etag) ||
          !Number.isSafeInteger(record.total) || record.total > MAX_DOWNLOAD_BYTES ||
          file.size <= 0 || file.size > record.total) return null
      return { ...record, size: file.size }
    } catch {
      return null
    }
  }

  private async writePartial(record: PartialDownload): Promise<void> {
    const { metadata } = this.partialPaths()
    const temp = metadata + '.' + crypto.randomUUID() + '.tmp'
    try {
      await fsp.writeFile(temp, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
      await fsp.rename(temp, metadata)
    } finally {
      await fsp.rm(temp, { force: true }).catch(() => {})
    }
  }

  private async discardPartial(): Promise<void> {
    const { part, metadata } = this.partialPaths()
    await Promise.all([fsp.rm(part, { force: true }), fsp.rm(metadata, { force: true })])
  }

  private async fetchDownload(targetUrl: string, signal: AbortSignal, partial?: PartialDownload & {size: number}): Promise<Response> {
    let currentUrl = targetUrl
    const headers: Record<string, string> = { 'Accept-Encoding': 'identity' }
    if (partial) {
      headers.Range = `bytes=${partial.size}-`
      headers['If-Range'] = partial.etag
    }
    for (let hops = 0; hops < 5; hops++) {
      if (!this.isAllowedDownloadUrl(currentUrl)) {
        throw new Error('Перенаправление загрузки на недоверенный домен отклонено.')
      }
      const response = await this.fetchFn(currentUrl, { method: 'GET', redirect: 'manual', signal, headers })
      if (response.status < 300 || response.status >= 400) return response
      const location = response.headers.get('location')
      await response.body?.cancel().catch(() => {})
      if (!location) throw new Error('Пустой redirect при загрузке обновления.')
      currentUrl = new URL(location, currentUrl).toString()
    }
    throw new Error('Слишком много перенаправлений при загрузке обновления.')
  }

  private async performDownload(targetUrl: string, expectedSha256: string, controller: AbortController): Promise<UpdateState> {
    const { directory, part, metadata } = this.partialPaths()
    const fileName = sanitizeFilename(targetUrl, this.state.latestVersion || 'update', this.platform)
    const finalPath = path.join(directory, fileName)
    const signal = controller.signal
    const timeout = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS)
    const report = (bytes: number, total: number | null) => this.setState({
      ...this.state, status: 'downloading', error: null, downloadPath: null,
      progressPercent: total ? Math.floor(100 * bytes / total) : null,
      downloadedBytes: bytes, totalBytes: total
    })
    const ready = (bytes: number) => this.setState({
      ...this.state, status: 'ready', downloadPath: finalPath, progressPercent: 100,
      downloadedBytes: bytes, totalBytes: bytes, error: null
    })
    try {
      report(0, null)
      await fsp.mkdir(directory, { recursive: true, mode: 0o700 })
      const cached = await fsp.lstat(finalPath).catch(() => null)
      if (cached?.isFile() && cached.size > 0 && cached.size <= MAX_DOWNLOAD_BYTES &&
          await this.computeSha256(finalPath) === expectedSha256) {
        signal.throwIfAborted()
        await this.discardPartial()
        return ready(cached.size)
      }

      let partial = await this.readPartial(targetUrl, expectedSha256)
      if (partial && partial.size === partial.total) {
        if (await this.computeSha256(part) === expectedSha256) {
          signal.throwIfAborted()
          await fsp.rename(part, finalPath)
          await fsp.rm(metadata, { force: true })
          return ready(partial.total)
        }
        await this.discardPartial()
        partial = null
      }
      if (partial) report(partial.size, partial.total)
      else await this.discardPartial()
      signal.throwIfAborted()
      let response = await this.fetchDownload(targetUrl, signal, partial ?? undefined)
      if (partial && (response.status === 416 || (response.status === 206 && (
          response.headers.get('etag') !== partial.etag ||
          response.headers.get('content-range') !== `bytes ${partial.size}-${partial.total - 1}/${partial.total}` ||
          (contentLength(response) !== null && contentLength(response) !== partial.total - partial.size)
        )))) {
        await response.body?.cancel().catch(() => {})
        await this.discardPartial()
        partial = null
        response = await this.fetchDownload(targetUrl, signal)
      }

      let total: number | null
      if (response.status === 200) {
        if (partial) await this.discardPartial()
        partial = null
        total = contentLength(response)
      } else if (response.status === 206 && partial) {
        total = partial.total
      } else {
        await response.body?.cancel().catch(() => {})
        throw new Error(`Не удалось скачать обновление (HTTP ${response.status}).`)
      }
      if (!response.body) throw new Error('Сервер не вернул файл обновления.')
      if (total !== null && (total <= 0 || total > MAX_DOWNLOAD_BYTES)) {
        await response.body.cancel().catch(() => {})
        throw new Error('Размер файла обновления недопустим.')
      }

      let downloaded = partial?.size ?? 0
      const etag = response.headers.get('etag')
      const reader = response.body.getReader()
      const cancelRead = () => { void reader.cancel().catch(() => {}) }
      signal.addEventListener('abort', cancelRead, { once: true })
      const handle = await fsp.open(part, partial ? 'a' : 'wx', 0o600).catch(async (error: unknown) => {
        signal.removeEventListener('abort', cancelRead)
        await reader.cancel().catch(() => {})
        reader.releaseLock()
        throw error
      })
      try {
        if (partial || (strongETag(etag) && total !== null)) {
          await this.writePartial({
            url: targetUrl, sha256: expectedSha256,
            etag: (partial?.etag ?? etag)!, total: total!
          })
        }
        let lastEmit = 0
        while (true) {
          signal.throwIfAborted()
          const { done, value } = await reader.read()
          signal.throwIfAborted()
          if (done) break
          const next = downloaded + value.byteLength
          if (next > MAX_DOWNLOAD_BYTES || (total !== null && next > total)) {
            throw new Error('Размер файла обновления превышает объявленный.')
          }
          await handle.writeFile(value)
          downloaded = next
          const now = Date.now()
          if (now - lastEmit >= 120 || downloaded === total) {
            lastEmit = now
            report(downloaded, total)
          }
        }
      } finally {
        signal.removeEventListener('abort', cancelRead)
        void reader.cancel().catch(() => {})
        reader.releaseLock()
        await handle.close()
      }

      if (!downloaded || (total !== null && downloaded !== total)) throw new Error('Файл обновления загружен не полностью.')
      const digest = await this.computeSha256(part)
      if (digest !== expectedSha256) {
        await this.discardPartial()
        throw new Error('Контрольная сумма скачанного обновления не совпала.')
      }
      signal.throwIfAborted()
      await fsp.rename(part, finalPath)
      await fsp.rm(metadata, { force: true })
      return ready(downloaded)
    } catch (error) {
      const partial = await this.readPartial(targetUrl, expectedSha256)
      if (partial && this.pauseRequested) {
        const { size: _size, ...record } = partial
        await this.writePartial({ ...record, paused: true }).catch(() => {})
      } else if (!partial) {
        await this.discardPartial().catch(() => {})
      }
      const message = error instanceof Error
        ? error.name === 'AbortError' ? 'Таймаут загрузки обновления.' : error.message
        : 'Не удалось скачать обновление.'
      return this.setState({
        ...this.state, status: this.pauseRequested ? 'paused' : 'error', error: this.pauseRequested ? null : message,
        downloadedBytes: partial?.size ?? 0, totalBytes: partial?.total ?? null,
        progressPercent: partial ? Math.floor(100 * partial.size / partial.total) : null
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
