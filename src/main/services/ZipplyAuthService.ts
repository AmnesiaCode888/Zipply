import { NativeAccessView } from './nativeAccessView'
import { measure, taskContext } from './PerformanceSamples'
import { withAbort } from './withAbort'
import * as crypto from 'crypto'
import { EventEmitter } from 'events'
import * as fs from 'fs/promises'
import * as http from 'http'
import * as path from 'path'
import {
  mapUsageLimitsDtoToSnapshot,
  mapUserDtoToProfile,
  normalizeCodeModelsResponse,
  ZIPPLY_OAUTH_API_BASE_URL,
  ZIPPLY_OAUTH_AUTHORIZE_UI_URL,
  ZIPPLY_OAUTH_CLIENT_ID,
  ZIPPLY_OAUTH_SCOPES,
  type AuthMode,
  type UsageHistory,
  type ZipplyAuthState,
  type ZipplyAvatarPayload,
  type ZipplyCodeModel,
  type ZipplyLimitsSnapshot,
  type ZipplySessionStatus,
  type ZipplyUserProfile
} from '../../shared/auth'
import type { AppStorage } from './AppStorage'
import type { ConnectionSecrets } from './SecretStore'
import { buildZipplyClientHeaders } from '../../shared/telemetry'

const OAUTH_TOKENS_SECRET_KEY = 'zipply_oauth_tokens_v1'
const AUTH_CACHE_STORAGE_KEY = 'zipply_oauth_cache_v1'
const ACCESS_TOKEN_REFRESH_SKEW_MS = 5 * 60 * 1000
const SIGN_IN_TIMEOUT_MS = 300_000
const NETWORK_TIMEOUT_MS = 15_000
const MODELS_CACHE_TTL_MS = 3 * 60 * 1000
const MAX_AVATAR_BYTES = 5 * 1024 * 1024

interface StoredOAuthTokens {
  accessToken: string
  refreshToken: string
  expiresAt: number
  scope: string
}

interface DiscoveryMetadata {
  authorization_endpoint: string
  token_endpoint: string
  revocation_endpoint: string
}

interface AuthCachePayload {
  turnRecovery?: boolean
  authMode?: AuthMode
  profile?: ZipplyUserProfile | null
  avatarVersion?: number
  limits?: ZipplyLimitsSnapshot | null
  limitsFetchedAt?: number | null
  history?: UsageHistory | null
  models?: ZipplyCodeModel[]
  modelsFetchedAt?: number | null
}

interface PendingAuthFlow {
  state: string
  codeVerifier: string
  redirectUri: string
  server?: http.Server
  timer: NodeJS.Timeout
  resolve: (code: string) => void
  reject: (err: Error) => void
}

export class ZipplyAuthExpiredError extends Error {
  readonly code = 'ZIPPLY_AUTH_EXPIRED'
  constructor(message = 'Сессия Zipply истекла — войдите снова или переключитесь на свой API.') {
    super(message)
    this.name = 'ZipplyAuthExpiredError'
  }
}

export interface ZipplyAuthServiceDeps {
  userDataDir: string
  secrets: ConnectionSecrets
  storage: Pick<AppStorage, 'get' | 'set'>
  openExternal: (url: string) => Promise<void>
  focusWindow?: () => void
  fetchFn?: typeof fetch
  apiBaseUrl?: string
  authorizeUiUrl?: string
  appVersion?: string
  onAuthRefreshFailure?: () => void
  onHttpOutcome?: (status: number, latencyMs: number) => void
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] || ch))
}

function renderCallbackHtml(title: string, detail: string): string {
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#101010;color:#ededed;font:14px/1.5 Inter,system-ui,sans-serif}
.card{max-width:420px;padding:28px;border-radius:16px;background:#171717;box-shadow:inset 0 0 0 0.4px #303030;text-align:center}
h1{margin:0 0 8px;font-size:18px;font-weight:600;color:#f5f5f5}
p{margin:0;color:#a0a0a0}</style></head>
<body><main class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p></main></body></html>`
}

function resolveImageMimeType(rawMime: string, bytes: Uint8Array): string | null {
  if (rawMime.startsWith('image/')) return rawMime
  if (rawMime && rawMime !== 'application/octet-stream' && rawMime !== 'binary/octet-stream') {
    return null
  }
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'image/gif'
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  return null
}

/**
 * Manages Zipply OAuth 2.0 + PKCE (S256), token rotation, profile/avatar/limits, and model catalog caching.
 */
export class ZipplyAuthService extends EventEmitter {
  private readonly fetchFn: typeof fetch
  private readonly apiBaseUrl: string
  private readonly authorizeUiUrl: string
  private readonly avatarBinPath: string
  private readonly avatarMetaPath: string
  private discoveryCache: DiscoveryMetadata | null = null
  private pendingFlow: PendingAuthFlow | null = null
  private pendingDeviceAbort: AbortController | null = null
  // Invalidate all pending responses when the account changes, including rotating tokens.
  private sessionEpoch = 0
  private signInAttempt = 0
  private profileRefreshPromise: Promise<void> | null = null
  private historyRefreshPromise: Promise<void> | null = null
  private accessView = new NativeAccessView()
  private nativeRecheck?: NodeJS.Timeout
  private limitsRequestOrder = 0
  private limitsRefreshPromise: Promise<ZipplyLimitsSnapshot | null> | null = null
  private avatarWrites = Promise.resolve()
  private refreshPromise: Promise<string> | null = null
  private modelsRefreshPromise: Promise<ZipplyAuthState> | null = null
  private cachedState: ZipplyAuthState
  private cachedAvatar: ZipplyAvatarPayload | null = null

  constructor(private readonly deps: ZipplyAuthServiceDeps) {
    super()
    this.fetchFn = deps.fetchFn ?? fetch
    this.apiBaseUrl = (deps.apiBaseUrl ?? ZIPPLY_OAUTH_API_BASE_URL).replace(/\/+$/, '')
    this.authorizeUiUrl = (deps.authorizeUiUrl ?? ZIPPLY_OAUTH_AUTHORIZE_UI_URL).replace(/\/+$/, '')
    this.avatarBinPath = path.join(deps.userDataDir, 'oauth-avatar.bin')
    this.avatarMetaPath = path.join(deps.userDataDir, 'oauth-avatar.meta.json')

    const tokens = this.readTokens()
    // An inaccessible keyring may still own the on-disk profile and avatar.
    const saved: AuthCachePayload = deps.secrets.sessionOnly ? {} : this.readCache()
    const cache: AuthCachePayload = tokens ? saved : { authMode: saved.authMode }
    const authMode: AuthMode = tokens
      ? 'zipply'
      : cache.authMode === 'guest' || cache.authMode === 'zipply'
        ? cache.authMode
        : 'unselected'
    const sessionStatus: ZipplySessionStatus = tokens
      ? 'authenticated'
      : authMode === 'zipply'
        ? 'expired'
        : 'signed_out'

    this.cachedState = {
      authMode,
      sessionStatus,
      ...(deps.secrets.sessionOnly && { sessionOnly: true }),
      profile: cache.profile ?? null,
      avatarVersion: typeof cache.avatarVersion === 'number' ? cache.avatarVersion : 0,
      limits: cache.limits ? { ...cache.limits, native: undefined } : null,
      limitsFetchedAt: cache.limits && Number.isSafeInteger(cache.limitsFetchedAt) ? cache.limitsFetchedAt : null,
      limitsStale: !!cache.limits,
      history: cache.history ?? null,
      models: Array.isArray(cache.models) ? normalizeCodeModelsResponse({ data: cache.models }).filter(model => !model.native_limit) : [],
      modelsFetchedAt: typeof cache.modelsFetchedAt === 'number' ? cache.modelsFetchedAt : null,
      lastError: null
    }
    this.supportsTurns = cache.turnRecovery === true && !!cache.profile
    if (tokens && cache.profile) queueMicrotask(() => void this.flushStops())
  }

  public supportsTurns = false
  private flushingStops = false
  private stopRetry?: NodeJS.Timeout
  private disposed = false
  private pendingStops(): {account:string; key:string}[] {
    const raw = this.deps.secrets.get('zipply.operationStops')
    return raw ? JSON.parse(raw) : []
  }

  public cancelTurn(account: string, key: string): void {
    const stops = this.pendingStops()
    if (!stops.some(item => item.account === account && item.key === key))
      this.deps.secrets.set('zipply.operationStops', JSON.stringify([...stops, {account,key}]))
    void this.flushStops()
  }

  private async flushStops(): Promise<void> {
    const account = this.cachedState.profile?.id
    if (!account || this.flushingStops || this.disposed) return
    clearTimeout(this.stopRetry)
    this.flushingStops = true
    let retry = false
    try {
      for (const stop of this.pendingStops()) {
        if (stop.account !== String(account) || this.cachedState.profile?.id !== account) continue
        retry = true
        const res = await this.createAuthorizedFetch()(`${this.apiBaseUrl}/api/code/operation/cancel`, {
          method:'POST', headers:{'Idempotency-Key':stop.key}, signal:AbortSignal.timeout(8000)
        })
        if (!res.ok || !(await res.json() as {accepted?:boolean}).accepted) return
        const rest = this.pendingStops().filter(s => s.account !== stop.account || s.key !== stop.key)
        this.deps.secrets.set('zipply.operationStops', rest.length ? JSON.stringify(rest) : '')
        retry = false
      }
      retry = this.pendingStops().some(s => s.account === String(this.cachedState.profile?.id))
    } catch { /* Keep offline cancellations in the secret store. */ }
    finally {
      this.flushingStops = false
      if (retry && !this.disposed)
        this.stopRetry = setTimeout(() => void this.flushStops(), 10000).unref()
    }
  }

  public static createPkcePair(): { codeVerifier: string; codeChallenge: string } {
    const codeVerifier = crypto.randomBytes(48).toString('base64url')
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url')
    return { codeVerifier, codeChallenge }
  }

  public createPkcePair(): { codeVerifier: string; codeChallenge: string } {
    return ZipplyAuthService.createPkcePair()
  }

  public getState(): ZipplyAuthState {
    return {
      ...this.cachedState,
      models: [...this.cachedState.models]
    }
  }

  public hasTokens(): boolean {
    const tokens = this.readTokens()
    return Boolean(tokens?.accessToken && tokens?.refreshToken)
  }

  public setAuthMode(authMode: AuthMode): void {
    const sessionStatus: ZipplySessionStatus = this.hasTokens()
      ? 'authenticated'
      : authMode === 'zipply'
        ? 'expired'
        : 'signed_out'
    this.updateState({ authMode, sessionStatus, lastError: null })
  }

  public enterGuestMode(): ZipplyAuthState {
    this.cancelSignIn()
    this.updateState({ authMode: 'guest', lastError: null })
    return this.getState()
  }

  public async getAvatar(): Promise<ZipplyAvatarPayload | null> {
    const epoch = this.sessionEpoch
    const profile = this.cachedState.profile
    if (!profile?.id || !profile.avatarUrl || !this.hasTokens() || this.cachedState.authMode !== 'zipply') return null
    if (this.cachedAvatar) return this.cachedAvatar.profileId === profile.id ? this.cachedAvatar : null
    if (this.deps.secrets.sessionOnly) return null
    const version = this.cachedState.avatarVersion
    const writes = this.avatarWrites
    try {
      await writes
      const [bytes, metaRaw] = await Promise.all([
        fs.readFile(this.avatarBinPath),
        fs.readFile(this.avatarMetaPath, 'utf8')
      ])
      const meta = JSON.parse(metaRaw) as { mimeType?: unknown; profileId?: string; sha256?: string }
      if (writes !== this.avatarWrites || epoch !== this.sessionEpoch || version !== this.cachedState.avatarVersion ||
          profile.id !== this.cachedState.profile?.id || this.cachedState.authMode !== 'zipply') return null
      // Older caches have no owner. Do not display those or a mismatched pair after an interrupted write.
      if (meta.profileId === profile.id && typeof meta.mimeType === 'string' &&
          bytes.length > 0 && bytes.length <= MAX_AVATAR_BYTES &&
          meta.sha256 === crypto.createHash('sha256').update(bytes).digest('hex')) {
        this.cachedAvatar = { profileId: profile.id, bytes: new Uint8Array(bytes), mimeType: meta.mimeType }
        return this.cachedAvatar
      }
    } catch { /* missing avatar cache */ }
    return null
  }

  public cancelSignIn(): void {
    this.signInAttempt++
    if (this.pendingDeviceAbort) {
      const controller = this.pendingDeviceAbort
      this.pendingDeviceAbort = null
      controller.abort()
      if (this.cachedState.sessionStatus === 'authorizing' || this.cachedState.deviceFlow) {
        this.updateState({
          sessionStatus: this.hasTokens() ? 'authenticated' : 'signed_out',
          deviceFlow: null
        })
      }
    }
    if (!this.pendingFlow) return
    const flow = this.pendingFlow
    this.pendingFlow = null
    clearTimeout(flow.timer)
    try { flow.server?.close() } catch {}
    flow.reject(new Error('Авторизация отменена.'))
    if (this.cachedState.sessionStatus === 'authorizing') {
      this.updateState({
        sessionStatus: this.hasTokens() ? 'authenticated' : 'signed_out',
        deviceFlow: null
      })
    }
  }

  private async requestDeviceCode(signal: AbortSignal) {
    const initRes = await this.fetchFn(`${this.apiBaseUrl}/api/oauth/device/code`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...buildZipplyClientHeaders(this.deps.appVersion ?? '0.0.0')
      },
      body: JSON.stringify({
        client_id: ZIPPLY_OAUTH_CLIENT_ID,
        scope: ZIPPLY_OAUTH_SCOPES
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(NETWORK_TIMEOUT_MS)])
    })
    if (!initRes.ok) {
      throw new Error(`Не удалось запросить код входа (HTTP ${initRes.status}).`)
    }
    const initData = (await initRes.json()) as {
      device_code?: string
      user_code?: string
      verification_uri?: string
      verification_uri_complete?: string
      expires_in?: number
      interval?: number
    }
    if (!initData.device_code || !initData.user_code) {
      throw new Error('Сервер не вернул код подтверждения.')
    }
    return {
      deviceCode: initData.device_code,
      userCode: initData.user_code,
      expiresAt: Date.now() + Math.max(60, Number(initData.expires_in) || 600) * 1000,
      intervalMs: Math.max(2, Number(initData.interval) || 3) * 1000,
      verificationUri: initData.verification_uri_complete || initData.verification_uri || `${this.authorizeUiUrl.replace(/\/oauth\/authorize$/, '')}/#device`
    }
  }

  public async startDeviceSignIn(): Promise<ZipplyAuthState> {
    this.cancelSignIn()
    const controller = new AbortController()
    this.pendingDeviceAbort = controller

    try {
      const { deviceCode, userCode, expiresAt, verificationUri, intervalMs } = await this.requestDeviceCode(controller.signal)
      if (controller.signal.aborted) throw new Error('Авторизация отменена.')
      let pollIntervalMs = intervalMs
      this.updateState({
        sessionStatus: 'authorizing',
        lastError: null,
        deviceFlow: { userCode, verificationUri, expiresAt }
      })
      void this.deps.openExternal(verificationUri).catch(() => {})

      while (Date.now() < expiresAt) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            controller.signal.removeEventListener('abort', onAbort)
            resolve()
          }, pollIntervalMs)
          const onAbort = () => {
            clearTimeout(timer)
            reject(new Error('Авторизация отменена.'))
          }
          if (controller.signal.aborted) {
            clearTimeout(timer)
            reject(new Error('Авторизация отменена.'))
            return
          }
          controller.signal.addEventListener('abort', onAbort, { once: true })
        })

        if (Date.now() >= expiresAt) break
        let tokenRes: Response
        try {
          tokenRes = await this.fetchFn(`${this.apiBaseUrl}/api/oauth/device/token`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...buildZipplyClientHeaders(this.deps.appVersion ?? '0.0.0')
            },
            body: JSON.stringify({
              grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
              device_code: deviceCode,
              client_id: ZIPPLY_OAUTH_CLIENT_ID
            }),
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(NETWORK_TIMEOUT_MS)])
          })
        } catch (error) {
          // A single slow poll does not expire the device grant. Never reissue the code.
          if (controller.signal.aborted) throw new Error('Авторизация отменена.')
          if (error instanceof Error && error.name === 'TimeoutError') {
            pollIntervalMs = Math.min(30000, pollIntervalMs * 2)
            continue
          }
          throw error
        }
        const tokenBody = (await tokenRes.json().catch(() => ({}))) as {
          access_token?: string
          refresh_token?: string
          expires_in?: number
          scope?: string
          error?: string
        }
        if (tokenRes.ok && tokenBody.access_token && tokenBody.refresh_token) {
          if (controller.signal.aborted) throw new Error('Авторизация отменена.')
          await this.resetAccount()
          if (controller.signal.aborted) throw new Error('Авторизация отменена.')
          this.writeTokens({
            accessToken: tokenBody.access_token,
            refreshToken: tokenBody.refresh_token,
            expiresAt: Date.now() + Math.max(60, Number(tokenBody.expires_in) || 3600) * 1000,
            scope: tokenBody.scope || ZIPPLY_OAUTH_SCOPES
          })
          this.pendingDeviceAbort = null
          this.updateState({
            authMode: 'zipply',
            sessionStatus: 'authenticated',
            models: [],
            modelsFetchedAt: null,
            lastError: null,
            deviceFlow: null
          })
          await this.syncInBackground()
          return this.getState()
        }
        if (tokenBody.error === 'authorization_pending') continue
        if (tokenBody.error === 'slow_down') {
          pollIntervalMs += 2000
          continue
        }
        if (tokenBody.error === 'access_denied') {
          throw new Error('Вход по коду отклонён в браузере.')
        }
        if (tokenBody.error === 'expired_token' || tokenBody.error === 'invalid_grant') {
          throw new Error('Срок действия кода истёк. Попробуйте снова.')
        }
        throw new Error(`Ошибка входа по коду (HTTP ${tokenRes.status}).`)
      }
      throw new Error('Срок действия кода истёк. Попробуйте снова.')
    } catch (error) {
      if (this.pendingDeviceAbort !== controller) throw error
      this.pendingDeviceAbort = null
      const msg = controller.signal.aborted
        ? 'Авторизация отменена.'
        : (error instanceof Error ? error.message : 'Не удалось выполнить вход по коду.')
      this.updateState({
        sessionStatus: this.hasTokens() ? 'authenticated' : 'signed_out',
        lastError: msg,
        deviceFlow: null
      })
      throw new Error(msg)
    }
  }

  public async startSignIn(): Promise<ZipplyAuthState> {
    this.cancelSignIn()
    const attempt = this.signInAttempt
    const discovery = await this.getDiscovery()
    const { codeVerifier, codeChallenge } = this.createPkcePair()
    const state = crypto.randomBytes(24).toString('base64url')

    const { server, port } = await this.startLoopbackServer()
    if (attempt !== this.signInAttempt) {
      server.close()
      throw new Error('Авторизация отменена.')
    }
    const redirectUri = `http://127.0.0.1:${port}/callback`

    const codePromise = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingFlow?.state === state) {
          this.pendingFlow = null
          try { server.close() } catch {}
          reject(new Error('Время ожидания входа в браузере истекло.'))
        }
      }, SIGN_IN_TIMEOUT_MS)
      timer.unref?.()
      this.pendingFlow = { state, codeVerifier, redirectUri, server, timer, resolve, reject }
    })
    // Prevent unhandled rejections if openExternal throws before codePromise is awaited.
    codePromise.catch(() => {})

    this.updateState({ sessionStatus: 'authorizing', lastError: null })

    const authUrl = new URL(discovery.authorization_endpoint)
    authUrl.searchParams.set('client_id', ZIPPLY_OAUTH_CLIENT_ID)
    authUrl.searchParams.set('redirect_uri', redirectUri)
    authUrl.searchParams.set('response_type', 'code')
    authUrl.searchParams.set('scope', ZIPPLY_OAUTH_SCOPES)
    authUrl.searchParams.set('state', state)
    authUrl.searchParams.set('code_challenge', codeChallenge)
    authUrl.searchParams.set('code_challenge_method', 'S256')

    try {
      await this.deps.openExternal(authUrl.toString())
      const code = await codePromise
      const tokens = await this.exchangeAuthorizationCode(discovery.token_endpoint, code, redirectUri, codeVerifier)
      if (attempt !== this.signInAttempt) throw new Error('Авторизация отменена.')
      await this.resetAccount()
      if (attempt !== this.signInAttempt) throw new Error('Авторизация отменена.')
      this.writeTokens(tokens)
      this.updateState({
        authMode: 'zipply',
        sessionStatus: 'authenticated',
        models: [],
        modelsFetchedAt: null,
        lastError: null
      })
      await this.syncInBackground()
      return this.getState()
    } catch (error) {
      if (attempt !== this.signInAttempt) throw error
      this.cancelSignIn()
      const msg = error instanceof Error ? error.message : 'Не удалось войти через Zipply.'
      this.updateState({
        sessionStatus: this.hasTokens() ? 'authenticated' : 'signed_out',
        lastError: msg
      })
      throw error
    }
  }

  public async handleCallbackUrl(rawUrl: string): Promise<boolean> {
    let parsed: URL
    try { parsed = new URL(rawUrl) } catch { return false }
    const flow = this.pendingFlow
    if (!flow) return false

    const errorParam = parsed.searchParams.get('error')
    const errorDesc = parsed.searchParams.get('error_description')
    const code = parsed.searchParams.get('code')
    const state = parsed.searchParams.get('state')

    if (!state || state !== flow.state) return false
    this.pendingFlow = null
    clearTimeout(flow.timer)
    try { flow.server?.close() } catch {}
    this.deps.focusWindow?.()

    if (errorParam) {
      flow.reject(new Error(errorDesc || `Ошибка OAuth: ${errorParam}`))
      return true
    }
    if (!code) {
      flow.reject(new Error('Сервер авторизации не вернул код подтверждения.'))
      return true
    }
    flow.resolve(code)
    return true
  }

  private invalidateSession(): void {
    this.sessionEpoch++
    clearTimeout(this.nativeRecheck)
    this.accessView = new NativeAccessView()
    this.refreshPromise = null
    this.modelsRefreshPromise = null
    this.profileRefreshPromise = null
    this.historyRefreshPromise = null
    this.limitsRefreshPromise = null
    this.clearTokens()
  }

  private async resetAccount(): Promise<void> {
    this.invalidateSession()
    const epoch = this.sessionEpoch
    this.updateState({
      profile: null, limits: null, limitsFetchedAt: null, limitsStale: false, history: null, models: [], modelsFetchedAt: null,
      avatarVersion: this.cachedState.avatarVersion + 1
    })
    await this.clearAvatarCache()
    if (epoch !== this.sessionEpoch) throw new ZipplyAuthExpiredError()
  }

  public async signOut(): Promise<ZipplyAuthState> {
    this.cancelSignIn()
    const tokens = this.readTokens()
    this.invalidateSession()
    const clearing = this.clearAvatarCache()
    this.updateState({
      authMode: 'unselected',
      sessionStatus: 'signed_out',
      profile: null,
      avatarVersion: this.cachedState.avatarVersion + 1,
      limits: null,
      limitsFetchedAt: null,
      limitsStale: false,
      history: null,
      models: [],
      modelsFetchedAt: null,
      lastError: null
    })
    if (tokens) {
      try {
        const discovery = await this.getDiscovery()
        await Promise.allSettled([
          this.revokeToken(discovery.revocation_endpoint, tokens.refreshToken),
          this.revokeToken(discovery.revocation_endpoint, tokens.accessToken)
        ])
      } catch { /* best-effort revoke */ }
    }
    await clearing
    return this.getState()
  }

  public async getValidAccessToken(): Promise<string> {
    const tokens = this.readTokens()
    if (!tokens?.accessToken) {
      this.handleExpiredTokens()
      throw new ZipplyAuthExpiredError()
    }
    if (Date.now() + ACCESS_TOKEN_REFRESH_SKEW_MS < tokens.expiresAt) {
      return tokens.accessToken
    }
    return this.refreshSession(tokens.accessToken)
  }

  public async refreshSession(failedAccessToken?: string): Promise<string> {
    const current = this.readTokens()
    if (!current?.refreshToken) {
      this.handleExpiredTokens()
      throw new ZipplyAuthExpiredError()
    }
    if (failedAccessToken && current.accessToken && current.accessToken !== failedAccessToken &&
        Date.now() + ACCESS_TOKEN_REFRESH_SKEW_MS < current.expiresAt) {
      return current.accessToken
    }
    if (this.refreshPromise) return this.refreshPromise
    const epoch = this.sessionEpoch

    const run = (async (): Promise<string> => {
      const discovery = await this.getDiscovery()
      if (epoch !== this.sessionEpoch) throw new ZipplyAuthExpiredError()
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: ZIPPLY_OAUTH_CLIENT_ID,
        refresh_token: current.refreshToken
      })
      const response = await this.fetchFn(discovery.token_endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          ...buildZipplyClientHeaders(this.deps.appVersion ?? '0.0.0')
        },
        body: body.toString(),
        signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS)
      })
      if (epoch !== this.sessionEpoch) throw new ZipplyAuthExpiredError()
      if (response.status === 400 || response.status === 401) {
        this.deps.onAuthRefreshFailure?.()
        this.handleExpiredTokens()
        throw new ZipplyAuthExpiredError()
      }
      if (!response.ok) {
        throw new Error(`Не удалось обновить токен Zipply (HTTP ${response.status}).`)
      }
      const payload = (await response.json()) as {
        access_token?: string
        refresh_token?: string
        expires_in?: number
        scope?: string
      }
      if (epoch !== this.sessionEpoch) throw new ZipplyAuthExpiredError()
      if (!payload.access_token || !payload.refresh_token) {
        this.handleExpiredTokens()
        throw new ZipplyAuthExpiredError()
      }
      const next: StoredOAuthTokens = {
        accessToken: payload.access_token,
        refreshToken: payload.refresh_token,
        expiresAt: Date.now() + Math.max(60, Number(payload.expires_in) || 3600) * 1000,
        scope: typeof payload.scope === 'string' && payload.scope ? payload.scope : current.scope
      }
      this.writeTokens(next)
      this.updateState({ sessionStatus: 'authenticated', lastError: null })
      return next.accessToken
    })().finally(() => {
      if (epoch === this.sessionEpoch) this.refreshPromise = null
    })

    this.refreshPromise = run
    return run
  }

  private assertSameApiOrigin(rawUrl: string): URL {
    const trusted = new URL(this.apiBaseUrl)
    const target = new URL(rawUrl, trusted)
    if (target.origin !== trusted.origin) {
      throw new Error('Запрещена передача токена авторизации на сторонний домен.')
    }
    return target
  }

  public createAuthorizedFetch(): typeof fetch {
    const trusted = new URL(this.apiBaseUrl)
    // A queued retry must stay with the session that created the transport.
    const epoch = this.sessionEpoch
    const owner = this.cachedState.profile?.id
    const mode = this.cachedState.authMode
    return async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
      const checkSession = (): void => {
        signal?.throwIfAborted()
        if (epoch !== this.sessionEpoch || mode !== this.cachedState.authMode ||
            (owner && owner !== this.cachedState.profile?.id)) throw new ZipplyAuthExpiredError()
      }
      const initialRawUrl = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url
      const targetUrl = this.assertSameApiOrigin(initialRawUrl)

      const sendWithToken = async (token: string): Promise<Response> => {
        let currentUrl = targetUrl
        const manualRedirect = init?.redirect === 'manual'
        for (let hop = 0; hop <= 3; hop++) {
          if (hop) checkSession()
          const headers = new Headers(init?.headers)
          headers.set('Authorization', `Bearer ${token}`)
          if (this.deps.appVersion) {
            for (const [k, v] of Object.entries(buildZipplyClientHeaders(this.deps.appVersion))) {
              if (!headers.has(k)) headers.set(k, v)
            }
          }
          if (!headers.has('Accept-Encoding')) {
            headers.set('Accept-Encoding', 'gzip, br')
          }
          const reqInput = typeof input === 'string' || input instanceof URL || hop > 0
            ? currentUrl.toString()
            : input.clone()
          const startedAt = Date.now()
          const path = currentUrl.pathname
          const endpoint = !path.startsWith('/api/code/') || path.endsWith('/models') ? 0
            : path.endsWith('/task/chat/completions') ? 2 : path.endsWith('/chat/completions') ? 1
            : path.endsWith('/operation') ? 3 : path.endsWith('/quote') ? 4
            : path.endsWith('/tools/search') ? 5 : path.endsWith('/cache/media') ? 6 : 7
          const task = taskContext.getStore() ?? 0
          let res: Response
          try {
            res = await this.fetchFn(reqInput, { ...init, redirect: 'manual', headers })
          } catch (error) {
            if (endpoint) {
              const reason = init?.signal?.reason ?? error
              const timeout = reason?.name === 'TimeoutError' || reason?.message === 'Превышено время ожидания ответа от сервера.'
              measure({ kind:5, endpoint, task, ms:Date.now()-startedAt, status:0,
                transport:timeout ? 2 : init?.signal?.aborted ? 3 : 1 })
            }
            throw error
          }
          if (endpoint) {
            const request = Number.parseInt((res.headers.get('x-request-id') || '').replaceAll('-', '').slice(0,12),16)
            const cache = res.headers.get('x-zipply-cache-status')
            measure({ kind:5, endpoint, status:res.status, ms:Date.now()-startedAt, task, request:request || 0,
              cache:cache === 'hit' ? 1 : cache === 'store' ? 2 : 0 })
          }
          this.deps.onHttpOutcome?.(res.status, Date.now() - startedAt)
          if (!manualRedirect && res.status >= 300 && res.status < 400) {
            const location = res.headers.get('location')
            if (!location) return res
            const nextUrl = new URL(location, currentUrl)
            if (nextUrl.origin !== trusted.origin) {
              throw new Error('Запрещено перенаправление токена авторизации на сторонний домен.')
            }
            currentUrl = nextUrl
            continue
          }
          return res
        }
        throw new Error('Слишком много перенаправлений при авторизованном запросе.')
      }

      let rejectedToken: string | undefined
      for (;;) {
        let token: string
        try {
          checkSession()
          const pending = rejectedToken === undefined ? this.getValidAccessToken() : this.refreshSession(rejectedToken)
          // Other requests may still need the same token rotation after Stop.
          token = await (signal ? withAbort(pending, signal) : pending)
          checkSession()
        } catch (error) {
          signal?.throwIfAborted()
          // The generation has either never left the client or was refused
          // with 401. Only token failures are safe to retry without a lookup.
          const failure = error instanceof Error && Object.isExtensible(error) ? error : new Error(String(error), { cause: error })
          throw Object.assign(failure, { beforeDispatch: true })
        }
        const response = await sendWithToken(token)
        if (response.status !== 401 || rejectedToken !== undefined || signal?.aborted) return response
        void response.body?.cancel().catch(() => {})
        rejectedToken = token
      }
    }
  }

  // A payment or completed run can invalidate an older request already in flight.
  // Only the latest request for this session may publish a balance.
  public async refreshLimits(options: { force?: boolean } = {}): Promise<ZipplyAuthState> {
    if (!this.hasTokens()) return this.getState()
    const epoch = this.sessionEpoch
    const run = !options.force && this.limitsRefreshPromise
      ? this.limitsRefreshPromise
      : this.fetchLimits().catch(() => null)
    if (run !== this.limitsRefreshPromise) this.limitsRequestOrder = this.accessView.begin()
    const order = this.limitsRequestOrder
    this.limitsRefreshPromise = run
    const limits = await run
    if (this.limitsRefreshPromise === run && epoch === this.sessionEpoch) {
      this.limitsRefreshPromise = null
      if (limits) {
        const patch = this.accessView.limits(order, limits, this.cachedState)
        this.updateState({ ...patch, limitsFetchedAt: Date.now(), limitsStale: false })
        if (patch.modelsFetchedAt === null) void this.refreshMissingModels(epoch)
      } else this.updateState({ limitsStale: true })
    }
    return this.getState()
  }

  private async refreshMissingModels(epoch: number) {
    // Let an existing catalog load finish before scheduling at most one
    // extra fetch for a grant that was absent from its older snapshot.
    if (this.modelsRefreshPromise) await this.modelsRefreshPromise.catch(() => {})
    if (epoch !== this.sessionEpoch) return
    const { limits, models } = this.cachedState
    if (limits?.native?.some(row => !models.some(model => model.id === row.id))) {
      await this.refreshModels({ force: true }).catch(() => {})
    }
  }

  private async fetchLimits(): Promise<ZipplyLimitsSnapshot | null> {
    const res = await this.createAuthorizedFetch()(`${this.apiBaseUrl}/api/auth/me/limits`, {
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS), cache: 'no-store'
    })
    return res.ok ? mapUsageLimitsDtoToSnapshot(await res.json()) : null
  }

  public async refreshProfileAndLimits(options: { force?: boolean } = {}): Promise<ZipplyAuthState> {
    if (!this.hasTokens()) return this.getState()
    const epoch = this.sessionEpoch
    // History has its own update event. Waiting for all 196 days here delays
    // wallet refreshes and sign-in on slow connections.
    if (!this.historyRefreshPromise) {
      this.historyRefreshPromise = this.fetchHistory(epoch).catch(() => {}).finally(() => {
        if (epoch === this.sessionEpoch) this.historyRefreshPromise = null
      })
    }
    if (!this.profileRefreshPromise) {
      this.profileRefreshPromise = this.fetchProfile(epoch).finally(() => {
        if (epoch === this.sessionEpoch) this.profileRefreshPromise = null
      })
    }
    await Promise.all([this.profileRefreshPromise, this.refreshLimits(options)])
    return this.getState()
  }

  private async fetchHistory(epoch: number): Promise<void> {
    const timeZoneId = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    const historyUrl = `${this.apiBaseUrl}/api/auth/me/limits/history?days=196&timeZoneId=${encodeURIComponent(timeZoneId)}`
    const res = await this.createAuthorizedFetch()(historyUrl, { signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS) })
    if (!res.ok) return
    const history = await this.readJsonSafely<UsageHistory>(res, 'limits-history')
    if (epoch === this.sessionEpoch && Array.isArray(history?.days)) this.updateState({ history })
  }

  private async fetchProfile(epoch: number): Promise<void> {
    const authedFetch = this.createAuthorizedFetch()
    const res = await authedFetch(`${this.apiBaseUrl}/api/auth/me`, {
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS)
    }).catch(() => null)
    if (!res?.ok || epoch !== this.sessionEpoch) return
    const profile = mapUserDtoToProfile(await this.readJsonSafely<unknown>(res, 'profile'))
    if (!profile || epoch !== this.sessionEpoch) return
    const previous = this.cachedState.profile
    const changed = previous && (previous.id !== profile.id || previous.avatarUrl !== profile.avatarUrl)
    if (changed) await this.clearAvatarCache()
    if (epoch !== this.sessionEpoch) return
    const updated = profile.avatarUrl && await this.fetchAndCacheAvatar(authedFetch, profile.avatarUrl, profile.id, epoch)
    if (epoch !== this.sessionEpoch) return
    this.updateState({ profile, avatarVersion: this.cachedState.avatarVersion + (changed || updated ? 1 : 0) })
  }

  public invalidateModelsCache(): void {
    if (this.cachedState.modelsFetchedAt === null) return
    this.updateState({ modelsFetchedAt: null })
  }

  public async refreshModels(options: { force?: boolean } = {}): Promise<ZipplyAuthState> {
    if (!this.hasTokens()) return this.getState()
    const epoch = this.sessionEpoch
    const fetchedAt = this.cachedState.modelsFetchedAt
    if (
      !options.force &&
      this.cachedState.models.length > 0 &&
      typeof fetchedAt === 'number' &&
      Date.now() - fetchedAt < MODELS_CACHE_TTL_MS
    ) {
      return this.getState()
    }
    if (this.modelsRefreshPromise) return this.modelsRefreshPromise
    const order = this.accessView.begin()

    const run = (async (): Promise<ZipplyAuthState> => {
      const authedFetch = this.createAuthorizedFetch()
      const res = await authedFetch(`${this.apiBaseUrl}/api/code/models`, {
        signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS)
      })
      if (!res.ok) {
        throw new Error(`Не удалось загрузить каталог моделей Zipply (HTTP ${res.status}).`)
      }
      const payload = await res.json() as { data?: unknown[] }
      const models = normalizeCodeModelsResponse(payload)
      const list = Array.isArray(payload) ? payload : payload?.data
      if (epoch === this.sessionEpoch && (models.length > 0 || (Array.isArray(list) && list.length === 0))) {
        this.supportsTurns = (payload as {recovery?: string})?.recovery === 'turn-v2'
        this.updateState({ ...this.accessView.catalog(order, models, this.cachedState), lastError: null })
      }
      return this.getState()
    })()

    this.modelsRefreshPromise = run
    try {
      return await run
    } finally {
      if (this.modelsRefreshPromise === run) {
        this.modelsRefreshPromise = null
      }
    }
  }

  public async syncInBackground(): Promise<void> {
    if (!this.hasTokens()) return
    const epoch = this.sessionEpoch
    const previous = this.cachedState.limits
    await Promise.allSettled([this.refreshProfileAndLimits(), this.refreshModels()])
    const next = this.cachedState.limits
    if (epoch === this.sessionEpoch && previous && next && (
      previous.subscription?.planId !== next.subscription?.planId ||
      Boolean(previous.wallet?.available) !== Boolean(next.wallet?.available)
    )) {
      await this.refreshModels({ force: true }).catch(() => {})
    }
  }

  public dispose(): void {
    this.disposed = true
    clearTimeout(this.stopRetry)
    clearTimeout(this.nativeRecheck)
    this.sessionEpoch++
    this.cancelSignIn()
    if (this.deps.secrets.sessionOnly) this.clearTokens()
  }

  private async readJsonSafely<T>(res: Response, label: string): Promise<T | null> {
    if (res.bodyUsed) {
      console.warn(`[ZipplyAuthService] Response body already used for ${label}`)
      return null
    }
    try {
      return (await res.json()) as T
    } catch (error) {
      console.warn(`[ZipplyAuthService] Failed to parse JSON for ${label}:`, error)
      return null
    }
  }

  private async fetchAndCacheAvatar(authedFetch: typeof fetch, avatarPath: string, profileId: string, epoch: number): Promise<boolean> {
    try {
      const apiOrigin = new URL(this.apiBaseUrl).origin
      let currentUrl = new URL(avatarPath, this.apiBaseUrl)
      let res: Response | null = null
      for (let hop = 0; hop <= 3; hop++) {
        if (epoch !== this.sessionEpoch) return false
        if (currentUrl.username || currentUrl.password) return false
        const isSameOrigin = currentUrl.origin === apiOrigin
        if (!isSameOrigin && currentUrl.protocol !== 'https:') return false
        res = isSameOrigin
          ? await authedFetch(currentUrl.toString(), { redirect: 'manual', signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS) })
          : await this.fetchFn(currentUrl.toString(), { redirect: 'manual', signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS) })
        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get('location')
          if (!location) return false
          currentUrl = new URL(location, currentUrl)
          continue
        }
        break
      }
      if (!res) return false
      if (res.status === 404) {
        const hadCached = Boolean(this.cachedAvatar) || await this.hasAvatarCacheFiles()
        if (epoch !== this.sessionEpoch) return false
        await this.clearAvatarCache()
        return hadCached
      }
      if (!res.ok) return false
      const rawMime = res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() || ''
      const contentLength = Number(res.headers.get('content-length') || '0')
      if (Number.isFinite(contentLength) && contentLength > MAX_AVATAR_BYTES) return false
      const bytes = new Uint8Array(await res.arrayBuffer())
      if (bytes.length === 0 || bytes.length > MAX_AVATAR_BYTES) return false
      const mimeType = resolveImageMimeType(rawMime, bytes)
      if (!mimeType || epoch !== this.sessionEpoch) return false
      if (this.cachedAvatar?.profileId === profileId && this.cachedAvatar.mimeType === mimeType &&
          Buffer.from(this.cachedAvatar.bytes).equals(bytes)) return false
      this.cachedAvatar = { profileId, bytes, mimeType }
      if (this.deps.secrets.sessionOnly) return true
      const sha256 = crypto.createHash('sha256').update(bytes).digest('hex')
      this.avatarWrites = this.avatarWrites.then(async () => {
        await fs.mkdir(path.dirname(this.avatarBinPath), { recursive: true })
        await Promise.allSettled([
          fs.writeFile(this.avatarBinPath, bytes),
          fs.writeFile(this.avatarMetaPath, JSON.stringify({ profileId, mimeType, sha256 }), 'utf8')
        ])
      }).catch(() => {})
      await this.avatarWrites
      return true
    } catch {
      return false
    }
  }

  private async hasAvatarCacheFiles(): Promise<boolean> {
    if (this.deps.secrets.sessionOnly) return false
    try {
      await fs.access(this.avatarBinPath)
      return true
    } catch {
      return false
    }
  }

  private async clearAvatarCache(): Promise<void> {
    this.cachedAvatar = null
    if (this.deps.secrets.sessionOnly) return
    this.avatarWrites = this.avatarWrites.then(async () => {
      await Promise.allSettled([fs.unlink(this.avatarBinPath), fs.unlink(this.avatarMetaPath)])
    })
    await this.avatarWrites
  }

  private async getDiscovery(): Promise<DiscoveryMetadata> {
    if (this.discoveryCache) return this.discoveryCache
    const candidates = [
      `${this.apiBaseUrl}/.well-known/oauth-authorization-server`,
      `${this.apiBaseUrl}/api/oauth/.well-known/oauth-authorization-server`
    ]
    for (const url of candidates) {
      try {
        const res = await this.fetchFn(url, { signal: AbortSignal.timeout(5000) })
        if (!res.ok) continue
        const json = (await res.json()) as Partial<DiscoveryMetadata>
        if (json.token_endpoint && json.authorization_endpoint) {
          const authEp = new URL(json.authorization_endpoint)
          const tokenEp = this.assertSameApiOrigin(json.token_endpoint)
          const revokeEp = json.revocation_endpoint
            ? this.assertSameApiOrigin(json.revocation_endpoint).toString()
            : `${this.apiBaseUrl}/api/oauth/revoke`
          const trustedAuthorizeOrigin = new URL(this.authorizeUiUrl).origin
          if (authEp.protocol !== 'https:' && authEp.origin !== trustedAuthorizeOrigin) {
            continue
          }
          this.discoveryCache = {
            authorization_endpoint: authEp.toString(),
            token_endpoint: tokenEp.toString(),
            revocation_endpoint: revokeEp
          }
          return this.discoveryCache
        }
      } catch { /* fallback below */ }
    }
    this.discoveryCache = {
      authorization_endpoint: this.authorizeUiUrl,
      token_endpoint: `${this.apiBaseUrl}/api/oauth/token`,
      revocation_endpoint: `${this.apiBaseUrl}/api/oauth/revoke`
    }
    return this.discoveryCache
  }

  private startLoopbackServer(): Promise<{ server: http.Server; port: number }> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        const rawPath = req.url || '/'
        if (!rawPath.startsWith('/callback')) {
          res.writeHead(404)
          res.end()
          return
        }
        const fullUrl = `http://127.0.0.1${rawPath}`
        let parsed: URL
        try {
          parsed = new URL(fullUrl)
        } catch {
          res.writeHead(400)
          res.end()
          return
        }
        const hasError = Boolean(parsed.searchParams.get('error'))
        void this.handleCallbackUrl(fullUrl)
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(
          hasError
            ? renderCallbackHtml('Вход не выполнен', 'Можно закрыть эту вкладку и вернуться в Zipply.')
            : renderCallbackHtml('Вход выполнен', 'Вы можете закрыть эту вкладку и вернуться в Zipply.')
        )
      })
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        if (!addr || typeof addr === 'string') {
          server.close()
          reject(new Error('Не удалось запустить локальный обработчик OAuth.'))
          return
        }
        resolve({ server, port: addr.port })
      })
    })
  }

  private async exchangeAuthorizationCode(
    tokenEndpoint: string,
    code: string,
    redirectUri: string,
    codeVerifier: string
  ): Promise<StoredOAuthTokens> {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: ZIPPLY_OAUTH_CLIENT_ID,
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier
    })
    const res = await this.fetchFn(tokenEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        ...buildZipplyClientHeaders(this.deps.appVersion ?? '0.0.0')
      },
      body: body.toString(),
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS)
    })
    const payload = (await res.json().catch(() => ({}))) as {
      access_token?: string
      refresh_token?: string
      expires_in?: number
      scope?: string
      error_description?: string
      error?: string
    }
    if (!res.ok || !payload.access_token || !payload.refresh_token) {
      throw new Error(payload.error_description || payload.error || `Ошибка обмена кода OAuth (HTTP ${res.status}).`)
    }
    return {
      accessToken: payload.access_token,
      refreshToken: payload.refresh_token,
      expiresAt: Date.now() + Math.max(60, Number(payload.expires_in) || 3600) * 1000,
      scope: payload.scope || ZIPPLY_OAUTH_SCOPES
    }
  }

  private async revokeToken(revocationEndpoint: string, token: string): Promise<void> {
    if (!token) return
    await this.fetchFn(revocationEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, client_id: ZIPPLY_OAUTH_CLIENT_ID }),
      signal: AbortSignal.timeout(4000)
    })
  }

  private handleExpiredTokens(): void {
    this.invalidateSession()
    void this.clearAvatarCache()
    this.updateState({
      profile: null, limits: null, limitsFetchedAt: null, limitsStale: false, history: null, models: [], modelsFetchedAt: null,
      avatarVersion: this.cachedState.avatarVersion + 1,
      sessionStatus: 'expired',
      lastError: 'Сессия Zipply истекла — войдите снова или переключитесь на свой API.'
    })
  }

  private readTokens(): StoredOAuthTokens | null {
    try {
      const raw = this.deps.secrets.get(OAUTH_TOKENS_SECRET_KEY)
      if (!raw) return null
      const parsed = JSON.parse(raw) as Partial<StoredOAuthTokens>
      if (!parsed.accessToken || !parsed.refreshToken) return null
      return {
        accessToken: parsed.accessToken,
        refreshToken: parsed.refreshToken,
        expiresAt: typeof parsed.expiresAt === 'number' ? parsed.expiresAt : 0,
        scope: typeof parsed.scope === 'string' ? parsed.scope : ZIPPLY_OAUTH_SCOPES
      }
    } catch {
      return null
    }
  }

  private writeTokens(tokens: StoredOAuthTokens): void {
    try {
      this.deps.secrets.set(OAUTH_TOKENS_SECRET_KEY, JSON.stringify(tokens))
    } catch {
      throw new Error('Не удалось сохранить сессию Zipply.')
    }
  }

  private clearTokens(): void {
    try { this.deps.secrets.set(OAUTH_TOKENS_SECRET_KEY, '') } catch {}
  }

  private readCache(): AuthCachePayload {
    try {
      const res = this.deps.storage.get(AUTH_CACHE_STORAGE_KEY)
      if (!res.exists || !res.value) return {}
      const cache = JSON.parse(res.value)
      return cache && typeof cache === 'object' && !Array.isArray(cache) ? cache : {}
    } catch {
      return {}
    }
  }

  private writeCache(state: ZipplyAuthState): void {
    if (this.deps.secrets.sessionOnly) return
    const payload: AuthCachePayload = {
      authMode: state.authMode,
      profile: state.profile,
      avatarVersion: state.avatarVersion,
      limits: state.limits ? { ...state.limits, native: undefined } : null,
      limitsFetchedAt: state.limitsFetchedAt,
      history: state.history ?? null,
      models: state.models.filter(model => !model.native_limit),
      turnRecovery: this.supportsTurns,
      modelsFetchedAt: state.models.some(model => model.native_limit) ? null : state.modelsFetchedAt
    }
    try { this.deps.storage.set(AUTH_CACHE_STORAGE_KEY, JSON.stringify(payload)) } catch {}
  }

  // A server-side pause can expire while the picker or account panel is open.
  // Refresh once, without resending the turn or assuming the GPU came back.
  private scheduleNativeRecheck(): void {
    clearTimeout(this.nativeRecheck)
    if (this.disposed || !this.hasTokens()) return
    const now = Date.now()
    const resumes = this.cachedState.models.flatMap(model => {
      const ms = !model.is_available && model.native_limit && model.resume_at_utc ? Date.parse(model.resume_at_utc) : 0
      return ms > now && ms - now <= 86400000 ? [ms] : []
    })
    if (!resumes.length) return
    const epoch = this.sessionEpoch
    this.nativeRecheck = setTimeout(() => {
      if (!this.disposed && epoch === this.sessionEpoch) void this.refreshModels({ force: true }).catch(() => {})
    }, Math.min(...resumes) - now + 250).unref()
  }

  private updateState(patch: Partial<ZipplyAuthState>): void {
    this.cachedState = { ...this.cachedState, ...patch }
    if (patch.models) this.scheduleNativeRecheck()
    if (patch.profile === null) this.supportsTurns = false
    if (patch.profile) void this.flushStops()
    this.writeCache(this.cachedState)
    this.emit('state-changed', this.getState())
  }
}
