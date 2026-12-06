const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const crypto = require('node:crypto')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

function load(file) {
  const built = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

function createMemoryStorage() {
  const map = new Map()
  return {
    get: key => map.has(key) ? { exists: true, value: map.get(key) } : { exists: false, value: null },
    set: (key, value) => {
      if (value === null) map.delete(key)
      else map.set(key, value)
    }
  }
}

function createMemorySecrets() {
  const map = new Map()
  return {
    get: key => map.get(key) || '',
    set: (key, value) => {
      if (value) map.set(key, value)
      else map.delete(key)
    }
  }
}

test('ZipplyAuthService performs PKCE S256 loopback login, fetches me/avatar/limits/models, and revokes on signOut', async () => {
  const { ZipplyAuthService } = load('src/main/services/ZipplyAuthService.ts')
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-auth-'))
  try {
    const secrets = createMemorySecrets()
    const storage = createMemoryStorage()
    const openedUrls = []
    const requests = []

    const service = new ZipplyAuthService({
      userDataDir,
      secrets,
      storage,
      openExternal: async url => {
        openedUrls.push(url)
        const parsed = new URL(url)
        assert.equal(parsed.searchParams.get('client_id'), 'zipply-code')
        assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256')
        assert.equal(parsed.searchParams.get('scope'), 'profile:read limits:read code:api')
        const redirect = parsed.searchParams.get('redirect_uri')
        const state = parsed.searchParams.get('state')
        setTimeout(() => {
          void fetch(`${redirect}?code=auth-code-1&state=${encodeURIComponent(state)}`)
        }, 15)
      },
      fetchFn: async (url, init = {}) => {
        requests.push({ url: String(url), method: init.method || 'GET', body: init.body, headers: init.headers })
        const u = String(url)
        if (u.endsWith('/.well-known/oauth-authorization-server')) {
          return Response.json({
            issuer: 'https://api.zipply.my',
            authorization_endpoint: 'https://web.zipply.my/oauth/authorize',
            token_endpoint: 'https://api.zipply.my/api/oauth/token',
            revocation_endpoint: 'https://api.zipply.my/api/oauth/revoke',
            code_challenge_methods_supported: ['S256']
          })
        }
        if (u.endsWith('/api/oauth/token')) {
          const form = new URLSearchParams(String(init.body))
          assert.equal(form.get('grant_type'), 'authorization_code')
          assert.equal(form.get('code'), 'auth-code-1')
          const verifier = form.get('code_verifier')
          const expectedChallenge = crypto.createHash('sha256').update(verifier).digest('base64url')
          const authUrl = new URL(openedUrls[0])
          assert.equal(expectedChallenge, authUrl.searchParams.get('code_challenge'))
          return Response.json({
            access_token: 'access-1',
            refresh_token: 'refresh-1',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'profile:read limits:read code:api'
          })
        }
        if (u.endsWith('/api/auth/me')) {
          const authHeader = new Headers(init.headers).get('Authorization')
          assert.equal(authHeader, 'Bearer access-1')
          return Response.json({
            id: 'u1',
            hasTelegramLinked: true,
            telegramProfile: { username: 'tester', displayName: 'Tester', avatarUrl: '/api/auth/me/avatar' }
          })
        }
        if (u.endsWith('/api/auth/me/avatar')) {
          return new Response(Uint8Array.from([137, 80, 78, 71]), {
            status: 200,
            headers: { 'content-type': 'image/png' }
          })
        }
        if (u.endsWith('/api/auth/me/limits')) {
          return Response.json({
            fiveHours: { spent: 0.1, reserved: 0, limit: 2, resetsAt: '2026-12-06T23:00:00Z' },
            week: { spent: 0.5, reserved: 0, limit: 10, resetsAt: '2026-12-13T00:00:00Z' },
            requiresTelegramLink: false
          })
        }
        if (u.endsWith('/api/code/models')) {
          return Response.json({
            object: 'list',
            data: [
              { id: 'glm-5-3-flash-uncensored', display_name: 'Zipply Lite', category: 'chat', context_length: 65536, is_default: true },
              { id: 'liquid/d1.3-ultra', display_name: 'Classifier', category: 'classifier', context_length: 65536, is_default: true },
              { id: 'mongodb/voyage-code-4', display_name: 'Voyage Code 4', category: 'embeddings', context_length: 32000, is_default: true }
            ]
          })
        }
        if (u.endsWith('/api/oauth/revoke')) {
          return Response.json({ revoked: true })
        }
        return new Response('Not Found', { status: 404 })
      }
    })

    const signedIn = await service.startSignIn()
    assert.equal(signedIn.authMode, 'zipply')
    assert.equal(signedIn.sessionStatus, 'authenticated')
    assert.equal(signedIn.profile.displayName, 'Tester')
    assert.equal(signedIn.models.length, 3)

    const avatar = await service.getAvatar()
    assert.equal(avatar.mimeType, 'image/png')
    assert.deepEqual(Array.from(avatar.bytes), [137, 80, 78, 71])

    const signedOut = await service.signOut()
    assert.equal(signedOut.sessionStatus, 'signed_out')
    assert.equal(signedOut.authMode, 'unselected')
    assert.equal(service.hasTokens(), false)
    assert.ok(requests.some(r => r.url.endsWith('/api/oauth/revoke')))
    service.dispose()
  } finally {
    await fs.rm(userDataDir, { recursive: true, force: true })
  }
})

test('ZipplyAuthService single-flight refresh prevents rotating refresh_token races and expires on invalid_grant', async () => {
  const { ZipplyAuthService, ZipplyAuthExpiredError } = load('src/main/services/ZipplyAuthService.ts')
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-refresh-'))
  try {
    const secrets = createMemorySecrets()
    secrets.set('zipply_oauth_tokens_v1', JSON.stringify({
      accessToken: 'stale-access',
      refreshToken: 'refresh-1',
      expiresAt: Date.now() + 60 * 60 * 1000,
      scope: 'profile:read limits:read code:api'
    }))

    let refreshCount = 0
    let failRefreshInvalidGrant = false

    const service = new ZipplyAuthService({
      userDataDir,
      secrets,
      storage: createMemoryStorage(),
      openExternal: async () => {},
      fetchFn: async (url, init = {}) => {
        const u = String(url)
        if (u.endsWith('/api/oauth/token')) {
          refreshCount++
          await new Promise(r => setTimeout(r, 20))
          if (failRefreshInvalidGrant) {
            return Response.json({ error: 'invalid_grant' }, { status: 400 })
          }
          const form = new URLSearchParams(String(init.body))
          assert.equal(form.get('refresh_token'), 'refresh-1')
          return Response.json({
            access_token: 'fresh-access',
            refresh_token: 'refresh-2',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'profile:read limits:read code:api'
          })
        }
        if (u.endsWith('/api/code/chat/completions')) {
          const authHeader = new Headers(init.headers).get('Authorization')
          if (authHeader === 'Bearer stale-access') {
            return new Response('Unauthorized', { status: 401 })
          }
          assert.equal(authHeader, 'Bearer fresh-access')
          return Response.json({ choices: [{ message: { content: 'ok' } }] })
        }
        return new Response('Not Found', { status: 404 })
      }
    })

    const authedFetch = service.createAuthorizedFetch()
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => authedFetch('https://api.zipply.my/api/code/chat/completions', { method: 'POST', body: '{}' }))
    )
    assert.equal(refreshCount, 1)
    assert.equal(responses.every(r => r.status === 200), true)

    failRefreshInvalidGrant = true
    await assert.rejects(
      service.refreshSession('fresh-access'),
      err => err instanceof ZipplyAuthExpiredError
    )
    assert.equal(service.getState().sessionStatus, 'expired')
    assert.equal(service.hasTokens(), false)
    service.dispose()
  } finally {
    await fs.rm(userDataDir, { recursive: true, force: true })
  }
})
