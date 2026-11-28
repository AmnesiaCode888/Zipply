import * as crypto from 'crypto'
import * as http from 'http'
import { EventEmitter } from 'events'
import type { SecretStore } from './SecretStore'
import type { AuthState, UsageHistory, UsageInfo, UserProfile } from '../../shared/auth'

export const OAUTH_WEB_AUTHORIZE_URL = 'https://web.zipply.my/oauth/authorize'
export const OAUTH_API_BASE_URL = 'https://api.zipply.my'
export const OAUTH_CLIENT_ID = 'zipply-code'
export const OAUTH_SCOPES = 'profile:read limits:read code:api'

const SECRET_TOKENS_KEY = 'zipply_oauth_tokens_v1'
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000
const TOKEN_EXPIRY_BUFFER_MS = 60 * 1000
const PROACTIVE_REFRESH_AHEAD_MS = 5 * 60 * 1000
const MIN_PROACTIVE_DELAY_MS = 1_000
const TIMER_JITTER_TOLERANCE_MS = 1_500
const MAX_TIMER_DELAY_MS = 6 * 60 * 60 * 1000
const DEFAULT_RETRY_DELAYS_MS = [400, 1200, 2500]
const DEFAULT_REFRESH_TIMEOUT_MS = 15 * 1000
const PROACTIVE_RETRY_BASE_MS = 30 * 1000
const PROACTIVE_RETRY_MAX_MS = 10 * 60 * 1000
const DEFAULT_FALLBACK_TTL_SEC = 3600
const MAX_SEEN_REFRESH_TOKENS = 32
const TRANSIENT_OAUTH_ERROR_CODES = new Set([
  'temporarily_unavailable',
  'server_error',
  'rate_limit_exceeded',
  'too_many_requests',
  'slow_down',
  'try_again'
])

interface StoredTokens {
  accessToken: string
  refreshToken: string
  expiresAt: number
  issuedAt?: number
  scope: string
}

export interface AuthServiceDeps {
  secrets: SecretStore
  openExternal: (url: string) => Promise<void>
  fetchFn?: typeof fetch
  retryDelaysMs?: number[]
  refreshTimeoutMs?: number
}

function parsePositiveSeconds(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim())
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return null
}

function parseJwtExpMs(token: string): number | null {
  const parts = token.split('.')
  if (parts.length !== 3 || !parts[1]) return null
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: unknown }
    if (typeof payload?.exp === 'number' && Number.isFinite(payload.exp) && payload.exp > 0) {
      return payload.exp * 1000
    }
  } catch {
    // Opaque or malformed tokens fall back to expires_in / default TTL.
  }
  return null
}

function resolveExpiresAt(data: Record<string, any>, accessToken: string, now: number): number {
  const expiresInSec = parsePositiveSeconds(data.expires_in)
  if (expiresInSec !== null) return now + expiresInSec * 1000

  const rawExpiresAt = data.expires_at ?? data.expiresAt
  if (typeof rawExpiresAt === 'number' && Number.isFinite(rawExpiresAt) && rawExpiresAt > 0) {
    return rawExpiresAt < 1e12 ? rawExpiresAt * 1000 : rawExpiresAt
  }
  if (typeof rawExpiresAt === 'string' && rawExpiresAt.trim()) {
    const asNumber = Number(rawExpiresAt.trim())
    if (Number.isFinite(asNumber) && asNumber > 0) {
      return asNumber < 1e12 ? asNumber * 1000 : asNumber
    }
    const parsedDate = Date.parse(rawExpiresAt.trim())
    if (Number.isFinite(parsedDate) && parsedDate > 0) return parsedDate
  }

  const jwtExpMs = parseJwtExpMs(accessToken)
  if (jwtExpMs !== null) return jwtExpMs

  return now + DEFAULT_FALLBACK_TTL_SEC * 1000
}

function parseStoredTokens(raw: string): StoredTokens | null {
  if (!raw) return null
  const parsed = JSON.parse(raw) as Partial<StoredTokens>
  if (parsed && typeof parsed.accessToken === 'string' && typeof parsed.refreshToken === 'string') {
    return {
      accessToken: parsed.accessToken,
      refreshToken: parsed.refreshToken,
      expiresAt: typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt) ? parsed.expiresAt : 0,
      ...(typeof parsed.issuedAt === 'number' && Number.isFinite(parsed.issuedAt) ? { issuedAt: parsed.issuedAt } : {}),
      scope: typeof parsed.scope === 'string' ? parsed.scope : OAUTH_SCOPES
    }
  }
  return null
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function renderCallbackPage(title: string, subtitle: string, isError = false): string {
  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(title)} — Zipply</title>
  <style>
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      background: #0a0a0a;
      color: #f5f5f5;
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
    }
    .card {
      max-width: 420px;
      margin: 24px;
      padding: 28px 32px;
      border-radius: 22px;
      background: #161616;
      text-align: center;
    }
    h1 {
      margin: 0 0 10px;
      font-size: 20px;
      font-weight: 600;
      color: ${isError ? '#ff6961' : '#ffffff'};
    }
    p {
      margin: 0;
      font-size: 15px;
      line-height: 22px;
      color: #9a9a9a;
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(subtitle)}</p>
  </div>
</body>
</html>`
}

export class AuthService extends EventEmitter {
  private tokens: StoredTokens | null = null
  private state: AuthState = {
    status: 'anonymous',
    subscriptionReady: false,
    profile: null,
    avatarDataUrl: null,
    usage: null,
    history: null,
    error: null,
    scope: null
  }
  private refreshPromise: Promise<string | null> | null = null
  private activeLoginCancel: (() => void) | null = null
  private refreshTimer: ReturnType<typeof setTimeout> | null = null
  private proactiveFailureCount = 0
  private lastRefreshAttemptAt = 0
  private seenRefreshTokens = new Set<string>()
  private disposed = false
  private fetchFn: typeof fetch
  private retryDelaysMs: number[]
  private refreshTimeoutMs: number

  constructor(private readonly deps: AuthServiceDeps) {
    super()
    this.fetchFn = deps.fetchFn || fetch
    this.retryDelaysMs = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS
    this.refreshTimeoutMs = deps.refreshTimeoutMs ?? DEFAULT_REFRESH_TIMEOUT_MS
    this.loadStoredTokens()
    if (this.tokens) {
      this.scheduleProactiveRefresh()
    }
  }

  getState(): AuthState {
    return { ...this.state }
  }

  private setState(patch: Partial<AuthState>): AuthState {
    this.state = { ...this.state, ...patch }
    this.emit('stateChanged', this.getState())
    return this.getState()
  }

  private rememberRefreshToken(token: string): void {
    if (!token) return
    this.seenRefreshTokens.delete(token)
    this.seenRefreshTokens.add(token)
    while (this.seenRefreshTokens.size > MAX_SEEN_REFRESH_TOKENS) {
      const oldest = this.seenRefreshTokens.values().next().value
      if (!oldest) break
      this.seenRefreshTokens.delete(oldest)
    }
  }

  private readPersistedTokens(): StoredTokens | null {
    try {
      const raw = this.deps.secrets.get(SECRET_TOKENS_KEY)
      return parseStoredTokens(raw)
    } catch {
      return null
    }
  }

  private loadStoredTokens(): void {
    const parsed = this.readPersistedTokens()
    if (!parsed) {
      this.tokens = null
      return
    }
    this.tokens = parsed
    this.rememberRefreshToken(parsed.refreshToken)
    this.state = {
      ...this.state,
      status: 'authenticated',
      subscriptionReady: false,
      scope: this.tokens.scope
    }
  }

  private saveTokens(tokens: StoredTokens | null): void {
    this.tokens = tokens
    if (tokens) {
      this.rememberRefreshToken(tokens.refreshToken)
      this.proactiveFailureCount = 0
      this.scheduleProactiveRefresh()
    } else {
      this.seenRefreshTokens.clear()
      this.clearRefreshTimer()
    }
    try {
      this.deps.secrets.set(SECRET_TOKENS_KEY, tokens ? JSON.stringify(tokens) : '')
    } catch (error) {
      console.warn('[AuthService] Failed to persist OAuth tokens:', error)
    }
  }

  private syncTokensFromSecrets(expectedRefresh?: string): boolean {
    const disk = this.readPersistedTokens()
    if (!disk) return false
    const activeRefresh = expectedRefresh ?? this.tokens?.refreshToken
    if (disk.refreshToken === activeRefresh || this.seenRefreshTokens.has(disk.refreshToken)) {
      return false
    }
    this.tokens = disk
    this.rememberRefreshToken(disk.refreshToken)
    this.proactiveFailureCount = 0
    this.scheduleProactiveRefresh()
    if (this.state.status !== 'authenticated' || this.state.scope !== disk.scope || this.state.error) {
      this.setState({
        status: 'authenticated',
        scope: disk.scope,
        error: null
      })
    }
    return true
  }

  private getRefreshTiming(tokens: StoredTokens): { expiryBufferMs: number; proactiveAheadMs: number } {
    if (typeof tokens.issuedAt !== 'number' || tokens.expiresAt <= tokens.issuedAt) {
      return {
        expiryBufferMs: TOKEN_EXPIRY_BUFFER_MS,
        proactiveAheadMs: PROACTIVE_REFRESH_AHEAD_MS
      }
    }
    const ttlMs = tokens.expiresAt - tokens.issuedAt
    const expiryBufferMs = ttlMs >= 5 * 60 * 1000
      ? TOKEN_EXPIRY_BUFFER_MS
      : Math.max(1_000, Math.min(TOKEN_EXPIRY_BUFFER_MS, Math.floor(ttlMs * 0.15)))
    const proactiveAheadMs = ttlMs >= 20 * 60 * 1000
      ? PROACTIVE_REFRESH_AHEAD_MS
      : Math.min(
          Math.floor(ttlMs * 0.5),
          Math.max(expiryBufferMs + 2_000, Math.min(PROACTIVE_REFRESH_AHEAD_MS, Math.floor(ttlMs * 0.25)))
        )
    return { expiryBufferMs, proactiveAheadMs }
  }

  private isTokenValid(tokens: StoredTokens, now = Date.now()): boolean {
    const { expiryBufferMs } = this.getRefreshTiming(tokens)
    return now < tokens.expiresAt - expiryBufferMs
  }

  private isDueForProactiveRefresh(tokens: StoredTokens, toleranceMs = 0, now = Date.now()): boolean {
    const { proactiveAheadMs } = this.getRefreshTiming(tokens)
    return now >= tokens.expiresAt - proactiveAheadMs - toleranceMs
  }

  private clearRefreshTimer(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer)
      this.refreshTimer = null
    }
  }

  private scheduleProactiveRefresh(overrideDelayMs?: number): void {
    this.clearRefreshTimer()
    if (this.disposed || !this.tokens?.refreshToken) return

    let delayMs: number
    if (typeof overrideDelayMs === 'number') {
      delayMs = overrideDelayMs
    } else {
      const { proactiveAheadMs } = this.getRefreshTiming(this.tokens)
      const targetAt = this.tokens.expiresAt - proactiveAheadMs
      delayMs = Math.max(MIN_PROACTIVE_DELAY_MS, targetAt - Date.now())
    }
    const clampedDelay = Math.min(delayMs, MAX_TIMER_DELAY_MS)

    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null
      if (this.disposed || !this.tokens) return
      // If we hit the MAX_TIMER_DELAY_MS cap and the token is not yet due, re-arm the timer.
      if (!this.isDueForProactiveRefresh(this.tokens, TIMER_JITTER_TOLERANCE_MS)) {
        this.scheduleProactiveRefresh()
        return
      }
      void this.runProactiveRefresh()
    }, clampedDelay)
    this.refreshTimer.unref?.()
  }

  private async runProactiveRefresh(): Promise<void> {
    if (this.disposed || !this.tokens) return
    const refreshed = await this.refreshAccessToken()
    if (refreshed || !this.tokens || this.disposed) return
    this.proactiveFailureCount += 1
    const backoff = Math.min(
      PROACTIVE_RETRY_BASE_MS * Math.pow(2, this.proactiveFailureCount - 1),
      PROACTIVE_RETRY_MAX_MS
    )
    this.scheduleProactiveRefresh(backoff)
  }

  async ensureFreshSession(options?: { minRetryIntervalMs?: number }): Promise<void> {
    if (this.disposed || !this.tokens) return
    this.syncTokensFromSecrets(this.tokens.refreshToken)
    if (this.isDueForProactiveRefresh(this.tokens)) {
      if (
        options?.minRetryIntervalMs &&
        this.proactiveFailureCount > 0 &&
        Date.now() - this.lastRefreshAttemptAt < options.minRetryIntervalMs
      ) {
        return
      }
      await this.runProactiveRefresh()
    } else if (!this.refreshTimer) {
      this.scheduleProactiveRefresh()
    }
  }

  dispose(): void {
    this.disposed = true
    this.clearRefreshTimer()
    this.cancelLogin()
  }

  async initialize(): Promise<AuthState> {
    if (!this.tokens) return this.getState()
    await this.ensureFreshSession()
    await this.refreshProfileAndUsage()
    return this.getState()
  }

  cancelLogin(): AuthState {
    if (this.activeLoginCancel) {
      this.activeLoginCancel()
      this.activeLoginCancel = null
    }
    if (this.state.status === 'authorizing') {
      this.setState({
        status: this.tokens ? 'authenticated' : 'anonymous',
        error: null
      })
    }
    return this.getState()
  }

  async login(): Promise<AuthState> {
    if (this.activeLoginCancel) {
      this.activeLoginCancel()
      this.activeLoginCancel = null
    }

    const codeVerifier = crypto.randomBytes(32).toString('base64url')
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url')
    const expectedState = crypto.randomUUID()

    this.setState({ status: 'authorizing', error: null })

    let server: http.Server | null = null
    let timeoutId: ReturnType<typeof setTimeout> | null = null

    const cleanup = (): void => {
      if (timeoutId) {
        clearTimeout(timeoutId)
        timeoutId = null
      }
      if (server) {
        try {
          server.close()
        } catch {}
        server = null
      }
      this.activeLoginCancel = null
    }

    let boundRedirectUri = ''

    try {
      const code = await new Promise<string>((resolve, reject) => {
        let settled = false
        const finish = (err: Error | null, authCode?: string): void => {
          if (settled) return
          settled = true
          cleanup()
          if (err) reject(err)
          else if (authCode) resolve(authCode)
          else reject(new Error('Не получен код авторизации'))
        }

        this.activeLoginCancel = () => finish(new Error('Вход отменён'))

        server = http.createServer((req, res) => {
          try {
            const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
            if (reqUrl.pathname !== '/callback') {
              res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
              res.end('Not found')
              return
            }

            const errorParam = reqUrl.searchParams.get('error')
            const errorDesc = reqUrl.searchParams.get('error_description')
            const codeParam = reqUrl.searchParams.get('code')
            const stateParam = reqUrl.searchParams.get('state')

            if (errorParam) {
              const message = errorDesc || `Ошибка авторизации: ${errorParam}`
              res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
              res.end(renderCallbackPage('Не удалось войти', message, true))
              finish(new Error(message))
              return
            }

            if (!codeParam || stateParam !== expectedState) {
              res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
              res.end(renderCallbackPage('Ошибка проверки', 'Некорректный state или отсутствует код авторизации.', true))
              finish(new Error('Некорректный параметр state при авторизации'))
              return
            }

            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
            res.end(renderCallbackPage('Вход выполнен', 'Можете закрыть эту вкладку и вернуться в Zipply.'))
            finish(null, codeParam)
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
            res.end('Internal error')
            finish(err instanceof Error ? err : new Error('Ошибка обработки callback'))
          }
        })

        server.on('error', err => finish(err))
        server.listen(0, '127.0.0.1', () => {
          const address = server?.address()
          if (!address || typeof address === 'string') {
            finish(new Error('Не удалось запустить локальный callback-сервер'))
            return
          }
          boundRedirectUri = `http://127.0.0.1:${address.port}/callback`
          const params = new URLSearchParams({
            client_id: OAUTH_CLIENT_ID,
            redirect_uri: boundRedirectUri,
            scope: OAUTH_SCOPES,
            state: expectedState,
            code_challenge: codeChallenge,
            code_challenge_method: 'S256'
          })
          const authUrl = `${OAUTH_WEB_AUTHORIZE_URL}?${params.toString()}`
          timeoutId = setTimeout(() => finish(new Error('Время ожидания входа истекло')), LOGIN_TIMEOUT_MS)

          void this.deps.openExternal(authUrl).catch(err => {
            finish(err instanceof Error ? err : new Error('Не удалось открыть браузер для входа'))
          })
        })
      })

      await this.exchangeCodeForTokens(code, boundRedirectUri, codeVerifier)
      await this.refreshProfileAndUsage()
      return this.getState()
    } catch (error) {
      cleanup()
      const msg = error instanceof Error ? error.message : 'Ошибка входа'
      return this.setState({
        status: this.tokens ? 'authenticated' : 'anonymous',
        error: msg === 'Вход отменён' ? null : msg
      })
    }
  }

  private async exchangeCodeForTokens(code: string, redirectUri: string, codeVerifier: string): Promise<void> {
    const response = await this.fetchFn(`${OAUTH_API_BASE_URL}/api/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: OAUTH_CLIENT_ID,
        code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier
      })
    })

    const data = (await response.json().catch(() => ({}))) as Record<string, any>
    if (!response.ok || !data.access_token || !data.refresh_token) {
      throw new Error(data.error_description || data.error || `Ошибка обмена кода (${response.status})`)
    }

    const now = Date.now()
    const accessToken = String(data.access_token)
    const nextTokens: StoredTokens = {
      accessToken,
      refreshToken: String(data.refresh_token),
      expiresAt: resolveExpiresAt(data, accessToken, now),
      issuedAt: now,
      scope: typeof data.scope === 'string' ? data.scope : OAUTH_SCOPES
    }
    this.seenRefreshTokens.clear()
    this.saveTokens(nextTokens)
    this.setState({
      status: 'authenticated',
      subscriptionReady: false,
      scope: nextTokens.scope,
      error: null
    })
  }

  async getValidAccessToken(): Promise<string | null> {
    if (!this.tokens) return null
    if (this.syncTokensFromSecrets(this.tokens.refreshToken) && this.isTokenValid(this.tokens)) {
      return this.tokens.accessToken
    }
    if (this.isTokenValid(this.tokens)) {
      return this.tokens.accessToken
    }
    return this.refreshAccessToken()
  }

  private isTransientOAuthResponse(
    status: number,
    errorCode: unknown,
    contentType: string,
    rawText: string,
    parsedJson: boolean
  ): boolean {
    if (status === 408 || status === 429 || status >= 500) return true
    if (typeof errorCode === 'string' && TRANSIENT_OAUTH_ERROR_CODES.has(errorCode.toLowerCase())) {
      return true
    }
    if ((status === 400 || status === 401) && !parsedJson && (/text\/html/i.test(contentType) || /^\s*</.test(rawText))) {
      return true
    }
    return false
  }

  private async postRefreshToken(refreshToken: string): Promise<Response> {
    const controller = new AbortController()
    const timeoutId = setTimeout(() => {
      controller.abort(new Error('OAuth refresh timeout'))
    }, this.refreshTimeoutMs)
    timeoutId.unref?.()
    try {
      return await this.fetchFn(`${OAUTH_API_BASE_URL}/api/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          client_id: OAUTH_CLIENT_ID,
          refresh_token: refreshToken
        }),
        signal: controller.signal
      })
    } finally {
      clearTimeout(timeoutId)
    }
  }

  async refreshAccessToken(): Promise<string | null> {
    if (this.disposed || !this.tokens?.refreshToken) return null
    if (this.syncTokensFromSecrets(this.tokens.refreshToken) && this.isTokenValid(this.tokens)) {
      return this.tokens.accessToken
    }
    if (this.refreshPromise) return this.refreshPromise

    let currentRefresh = this.tokens.refreshToken
    let adoptedOnce = false
    this.refreshPromise = (async () => {
      try {
        const maxAttempts = this.retryDelaysMs.length + 1
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
          if (this.disposed) return null
          if (this.tokens?.refreshToken !== currentRefresh) {
            return this.tokens?.accessToken ?? null
          }
          if (!adoptedOnce && this.syncTokensFromSecrets(currentRefresh) && this.tokens) {
            adoptedOnce = true
            if (this.isTokenValid(this.tokens)) {
              return this.tokens.accessToken
            }
            currentRefresh = this.tokens.refreshToken
          }

          this.lastRefreshAttemptAt = Date.now()
          let response: Response
          try {
            response = await this.postRefreshToken(currentRefresh)
          } catch {
            if (attempt < this.retryDelaysMs.length) {
              await new Promise(resolve => setTimeout(resolve, this.retryDelaysMs[attempt]))
              continue
            }
            return null
          }

          const rawText = await response.text().catch(() => '')
          let data: Record<string, any> = {}
          let parsedJson = false
          if (rawText.trim()) {
            try {
              const parsed = JSON.parse(rawText)
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                data = parsed as Record<string, any>
                parsedJson = true
              }
            } catch {
              // Non-JSON body (e.g., HTML proxy/captive portal page) is inspected below.
            }
          }

          if (!response.ok || !data.access_token) {
            const contentType = response.headers.get('content-type') || ''
            if (this.isTransientOAuthResponse(response.status, data.error, contentType, rawText, parsedJson)) {
              if (attempt < this.retryDelaysMs.length) {
                await new Promise(resolve => setTimeout(resolve, this.retryDelaysMs[attempt]))
                continue
              }
              return null
            }

            if (response.status === 400 || response.status === 401) {
              if (this.syncTokensFromSecrets(currentRefresh) && this.tokens) {
                return this.tokens.accessToken
              }
              if (this.tokens?.refreshToken === currentRefresh) {
                this.saveTokens(null)
                this.setState({
                  status: 'anonymous',
                  subscriptionReady: false,
                  profile: null,
                  avatarDataUrl: null,
                  usage: null,
                  history: null,
                  scope: null,
                  error: 'Сессия истекла. Войдите в аккаунт снова.'
                })
              } else {
                return this.tokens?.accessToken ?? null
              }
            }
            return null
          }

          if (this.disposed) return null
          if (this.tokens?.refreshToken !== currentRefresh) {
            return this.tokens?.accessToken ?? null
          }

          const now = Date.now()
          const accessToken = String(data.access_token)
          const nextRefreshToken = typeof data.refresh_token === 'string' && data.refresh_token.trim()
            ? data.refresh_token.trim()
            : currentRefresh
          const nextTokens: StoredTokens = {
            accessToken,
            refreshToken: nextRefreshToken,
            expiresAt: resolveExpiresAt(data, accessToken, now),
            issuedAt: now,
            scope: typeof data.scope === 'string' ? data.scope : this.tokens?.scope || OAUTH_SCOPES
          }
          this.saveTokens(nextTokens)
          this.setState({
            status: 'authenticated',
            scope: nextTokens.scope,
            error: null
          })
          return nextTokens.accessToken
        }
        return null
      } finally {
        this.refreshPromise = null
      }
    })()

    return this.refreshPromise
  }

  async authorizedFetch(pathOrUrl: string, init: RequestInit = {}): Promise<Response> {
    const url = pathOrUrl.startsWith('http') ? pathOrUrl : `${OAUTH_API_BASE_URL}${pathOrUrl}`
    if (!this.tokens) {
      throw new Error('Требуется вход в аккаунт Zipply')
    }

    const token = await this.getValidAccessToken()
    if (!token) {
      if (!this.tokens) {
        throw new Error('Сессия истекла. Войдите в аккаунт снова.')
      }
      throw new Error('Не удалось обновить сессию. Проверьте подключение к интернету.')
    }

    const send = (bearer: string): Promise<Response> => {
      const headers = new Headers(init.headers)
      headers.set('Authorization', `Bearer ${bearer}`)
      return this.fetchFn(url, { ...init, headers })
    }

    let response = await send(token)
    if (response.status === 401) {
      const latestToken = this.tokens?.accessToken
      if (latestToken && latestToken !== token) {
        response = await send(latestToken)
        if (response.status !== 401) return response
      }
      const refreshed = await this.refreshAccessToken()
      if (refreshed) {
        response = await send(refreshed)
      }
    }
    return response
  }

  async refreshProfileAndUsage(): Promise<AuthState> {
    if (!this.tokens) return this.getState()

    try {
      const timeZoneId = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
      const historyPath = `/api/auth/me/limits/history?days=365&timeZoneId=${encodeURIComponent(timeZoneId)}`

      const [meRes, avatarRes, limitsRes, historyRes] = await Promise.all([
        this.authorizedFetch('/api/auth/me'),
        this.authorizedFetch('/api/auth/me/avatar').catch(() => null),
        this.authorizedFetch('/api/auth/me/limits').catch(() => null),
        this.authorizedFetch(historyPath).catch(() => null)
      ])

      let usageRes = limitsRes
      if (usageRes && usageRes.status === 404) {
        usageRes = await this.authorizedFetch('/api/usage').catch(() => null)
      }

      let profile: UserProfile | null = this.state.profile
      if (meRes.ok) {
        profile = (await meRes.json().catch(() => null)) as UserProfile | null
      } else if (meRes.status === 401) {
        return this.setState({ subscriptionReady: true })
      }

      let avatarDataUrl: string | null = this.state.avatarDataUrl
      if (avatarRes) {
        if (avatarRes.ok) {
          const buf = Buffer.from(await avatarRes.arrayBuffer())
          const contentType = avatarRes.headers.get('content-type') || 'image/png'
          avatarDataUrl = `data:${contentType};base64,${buf.toString('base64')}`
        } else if (avatarRes.status === 404) {
          avatarDataUrl = null
        }
      }

      let usage: UsageInfo | null = this.state.usage
      if (usageRes && usageRes.ok) {
        usage = (await usageRes.json().catch(() => null)) as UsageInfo | null
      }

      let history: UsageHistory | null = this.state.history
      if (historyRes && historyRes.ok) {
        history = (await historyRes.json().catch(() => null)) as UsageHistory | null
      }

      return this.setState({
        status: this.tokens ? 'authenticated' : 'anonymous',
        subscriptionReady: true,
        profile,
        avatarDataUrl,
        usage,
        history,
        error: null
      })
    } catch (error) {
      return this.setState({
        subscriptionReady: true,
        error: error instanceof Error ? error.message : 'Не удалось загрузить профиль'
      })
    }
  }

  async logout(): Promise<AuthState> {
    const tokenToRevoke = this.tokens?.refreshToken || this.tokens?.accessToken
    if (tokenToRevoke) {
      try {
        await this.fetchFn(`${OAUTH_API_BASE_URL}/api/oauth/revoke`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: tokenToRevoke })
        })
      } catch {
        // Ignore network errors during revoke so local sign-out always succeeds.
      }
    }

    this.saveTokens(null)
    return this.setState({
      status: 'anonymous',
      subscriptionReady: false,
      profile: null,
      avatarDataUrl: null,
      usage: null,
      history: null,
      error: null,
      scope: null
    })
  }
}
