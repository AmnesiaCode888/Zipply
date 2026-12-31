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

test('Linux selects Secret Service on standalone desktops and respects KWallet and explicit settings', () => {
  const { configureLinuxPasswordStore, SecretStore } = load('src/main/services/SecretStore.ts')
  const switches = []
  const commandLine = {
    hasSwitch: key => switches.some(([name]) => name === key),
    appendSwitch: (...args) => switches.push(args)
  }
  configureLinuxPasswordStore(commandLine, { XDG_CURRENT_DESKTOP: 'KDE' })
  configureLinuxPasswordStore(commandLine, { DESKTOP_SESSION: 'plasmawayland' })
  assert.deepEqual(switches, [])
  configureLinuxPasswordStore(commandLine, { XDG_CURRENT_DESKTOP: 'Hyprland' })
  assert.deepEqual(switches, [['password-store', 'gnome-libsecret']])
  switches[0][1] = 'kwallet6'
  configureLinuxPasswordStore(commandLine, {})
  assert.deepEqual(switches, [['password-store', 'kwallet6']])

  const store = new SecretStore('.', { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'kwallet6' })
  assert.equal(store.forConnections('linux'), store)
  const basic = new SecretStore('.', { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'basic_text' })
  assert.equal(basic.forConnections('linux').sessionOnly, true)
  assert.equal(basic.forConnections('win32'), basic)
  assert.equal(basic.forConnections('darwin'), basic)
})

test('Linux without a keyring signs in by code and browser, rotates tokens and leaves the locked profile intact', async t => {
  const { SecretStore } = load('src/main/services/SecretStore.ts')
  const { ZipplyAuthService } = load('src/main/services/ZipplyAuthService.ts')
  const { ProviderSettings } = load('src/main/services/ProviderSettings.ts')
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-keyring-'))
  t.after(() => fs.rm(userDataDir, { recursive: true, force: true }))
  const locked = JSON.stringify({ zipply_oauth_tokens_v1: 'locked', provider_settings_v2: 'locked' })
  const secretFile = path.join(userDataDir, 'secrets.json')
  const avatarFile = path.join(userDataDir, 'oauth-avatar.bin')
  await fs.writeFile(secretFile, locked)
  await fs.writeFile(avatarFile, 'locked-avatar')
  const storage = createMemoryStorage()
  const cache = JSON.stringify({ authMode: 'zipply', profile: { id: 'old' } })
  storage.set('zipply_oauth_cache_v1', cache)
  const store = new SecretStore(userDataDir, { isEncryptionAvailable: () => false })
  const secrets = store.forConnections('linux')
  const revoked = []
  const deps = {
    userDataDir, storage, secrets,
    openExternal: async url => {
      const u = new URL(url)
      if (u.searchParams.has('redirect_uri')) {
        const cb = new URL(u.searchParams.get('redirect_uri'))
        cb.searchParams.set('state', u.searchParams.get('state'))
        cb.searchParams.set('code', 'approved')
        await fetch(cb)
      }
    },
    fetchFn: async (url, init) => {
      const route = new URL(url).pathname
      if (route === '/api/oauth/device/code') {
        return Response.json({ device_code: 'private-device', user_code: 'ABCD-2345', interval: 2 })
      }
      if (route === '/api/oauth/device/token' || route === '/api/oauth/token') {
        const rotated = new URLSearchParams(init.body).get('grant_type') === 'refresh_token'
        return Response.json({ access_token: rotated ? 'private-next' : 'private-first', refresh_token: 'private-refresh' })
      }
      if (route === '/api/oauth/revoke') revoked.push(JSON.parse(init.body).token)
      if (route === '/api/auth/me') return Response.json({ id: 'new', avatarUrl: '/avatar' })
      if (route === '/avatar') return new Response('new-avatar', { headers: { 'content-type': 'image/png' } })
      if (route === '/api/code/models') return Response.json({ data: [{ id: 'one' }, { id: 'two' }] })
      return new Response(null, { status: 404 })
    }
  }
  const auth = new ZipplyAuthService(deps)
  const provider = new ProviderSettings(secrets, auth)
  assert.equal(auth.getState().sessionOnly, true)
  assert.equal(auth.getState().sessionStatus, 'signed_out')
  const device = await auth.startDeviceSignIn()
  assert.equal(device.sessionStatus, 'authenticated')
  assert.equal(device.deviceFlow, null)
  assert.equal(device.profile.id, 'new')
  assert.doesNotMatch(JSON.stringify(device), /private-/)
  assert.equal(Buffer.from((await auth.getAvatar()).bytes).toString(), 'new-avatar')
  assert.equal(await auth.getValidAccessToken(), 'private-first')
  await auth.refreshSession()
  assert.equal(await auth.getValidAccessToken(), 'private-next')
  provider.setActiveModel('two')
  assert.equal(provider.getChatConfig().model, 'two')
  await auth.signOut()
  assert.equal(auth.hasTokens(), false)
  assert.deepEqual(revoked.sort(), ['private-next', 'private-refresh'])
  assert.equal((await auth.startSignIn()).sessionStatus, 'authenticated')
  auth.dispose()
  assert.equal(auth.hasTokens(), false)
  const restarted = new ZipplyAuthService({ ...deps, secrets: store.forConnections('linux') })
  assert.equal(restarted.getState().sessionStatus, 'signed_out')
  restarted.dispose()
  assert.equal(await fs.readFile(secretFile, 'utf8'), locked)
  assert.equal(await fs.readFile(avatarFile, 'utf8'), 'locked-avatar')
  assert.equal(storage.get('zipply_oauth_cache_v1').value, cache)
  assert.deepEqual((await fs.readdir(userDataDir)).sort(), ['oauth-avatar.bin', 'secrets.json'])
  assert.throws(() => store.set('unrelated', 'secret'), /хранилище недоступно/)
})

test('a failed token write clears the device code and gives safe feedback', async t => {
  const { ZipplyAuthService } = load('src/main/services/ZipplyAuthService.ts')
  const { connectionFeedback } = load('src/renderer/src/services/connectionFeedback.ts')
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-write-failed-'))
  t.after(() => fs.rm(userDataDir, { recursive: true, force: true }))
  const auth = new ZipplyAuthService({
    userDataDir, storage: createMemoryStorage(), openExternal: async () => {},
    secrets: { get: () => '', set: (_, value) => { if (value) throw new Error('disk full ' + value) } },
    fetchFn: async url => url.endsWith('/code')
      ? Response.json({ device_code: 'private-device', user_code: 'ABCD-2345', interval: 2 })
      : Response.json({ access_token: 'private-access', refresh_token: 'private-refresh' })
  })
  await assert.rejects(auth.startDeviceSignIn(), /Не удалось сохранить сессию/)
  const state = auth.getState()
  assert.equal(state.sessionStatus, 'signed_out')
  assert.equal(state.deviceFlow, null)
  assert.doesNotMatch(JSON.stringify(state), /private-|disk full/)
  assert.match(connectionFeedback(state.lastError, ''), /хранилищу/)
  auth.dispose()
})

test('a cancelled device code response cannot reopen the browser or replace a new attempt', async t => {
  const { ZipplyAuthService } = load('src/main/services/ZipplyAuthService.ts')
  const opened = []
  let finish
  const firstResponse = new Promise(resolve => { finish = resolve })
  let requests = 0
  const auth = new ZipplyAuthService({
    userDataDir: os.tmpdir(), storage: createMemoryStorage(), secrets: createMemorySecrets(),
    openExternal: async url => { opened.push(url) },
    fetchFn: async () => ++requests === 1 ? firstResponse : Response.json({ device_code: 'new', user_code: 'NEW' })
  })
  t.after(() => auth.dispose())
  const old = auth.startDeviceSignIn()
  const current = auth.startDeviceSignIn()
  await new Promise(resolve => setImmediate(resolve))
  finish(Response.json({ device_code: 'old', user_code: 'OLD' }))
  await assert.rejects(old, /отменена/)
  assert.equal(auth.getState().deviceFlow.userCode, 'NEW')
  assert.equal(opened.length, 1)
  auth.cancelSignIn()
  await assert.rejects(current, /отменена/)
  assert.equal(auth.getState().deviceFlow, null)
})

test('offline Stop survives restart, is account-scoped and clears after acknowledgement',async t=>{
  const { ZipplyAuthService } = load('src/main/services/ZipplyAuthService.ts')
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-stop-'))
  t.after(() => fs.rm(userDataDir, {recursive:true,force:true}))
  const secrets = createMemorySecrets()
  secrets.set('zipply_oauth_tokens_v1',JSON.stringify({accessToken:'test',refreshToken:'test',expiresAt:Date.now()+3600000}))
  const storage = createMemoryStorage()
  const profile = id => storage.set('zipply_oauth_cache_v1',JSON.stringify({authMode:'zipply',profile:{id}}))
  const key = crypto.randomUUID()
  const requests = []
  let offline = true
  const deps = {userDataDir,secrets,storage,openExternal:async()=>{},fetchFn:async (url,init)=>{
    requests.push([new URL(url).pathname,init.method,new Headers(init.headers).get('Idempotency-Key')])
    if (offline) throw new Error('offline')
    return Response.json({accepted:true})
  }}
  const flush = ()=>new Promise(resolve=>setImmediate(resolve))
  profile('original')
  const client = new ZipplyAuthService(deps)
  client.cancelTurn('original',key)
  await flush()
  assert.equal(requests.length,1)
  assert.ok(secrets.get('zipply.operationStops'))
  offline = false
  client.dispose()
  profile('other')
  new ZipplyAuthService(deps)
  await flush()
  assert.equal(requests.length,1)
  profile('original')
  new ZipplyAuthService(deps)
  await flush()
  assert.deepEqual(requests[1],['/api/code/operation/cancel','POST',key])
  assert.equal(secrets.get('zipply.operationStops'),'')
})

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
            issuer: 'https://zipply.my',
            authorization_endpoint: 'https://zipply.my/oauth/authorize',
            token_endpoint: 'https://zipply.my/api/oauth/token',
            revocation_endpoint: 'https://zipply.my/api/oauth/revoke',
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
    assert.equal(signedIn.models.length, 1)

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

test('limits stay fresh across late replies, slow history, failures and sign-out', async t => {
  const { ZipplyAuthService } = load('src/main/services/ZipplyAuthService.ts')
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-limits-'))
  t.after(() => fs.rm(userDataDir, {recursive:true, force:true}))
  const secrets = createMemorySecrets()
  secrets.set('zipply_oauth_tokens_v1', JSON.stringify({
    accessToken:'test', refreshToken:'test', expiresAt:Date.now()+3600000
  }))
  const storage = createMemoryStorage()
  const history = Promise.withResolvers()
  const pending = []
  const deps = {userDataDir, storage, secrets, openExternal:async()=>{},
    fetchFn:async url => {
      const route = new URL(url).pathname
      if (route.endsWith('/history')) return history.promise
      if (route.endsWith('/limits')) {
        const reply = Promise.withResolvers()
        pending.push(reply)
        return reply.promise
      }
      return new Response(null, {status:503})
    }}
  const service = new ZipplyAuthService(deps)
  const flush = () => new Promise(resolve => setImmediate(resolve))
  const wallet = available => Response.json({wallet:{available,reserved:0}})
  const old = service.refreshLimits()
  await flush()
  const fresh = service.refreshProfileAndLimits({force:true})
  await flush()
  assert.equal(pending.length, 2)
  pending[1].resolve(wallet(2))
  const state = await fresh
  assert.equal(state.limits.wallet.available,2)
  assert.ok(state.limitsFetchedAt)
  assert.equal(state.limitsStale,false)
  const cached = new ZipplyAuthService(deps).getState()
  assert.equal(cached.limitsStale,true)
  assert.equal(cached.limitsFetchedAt,state.limitsFetchedAt)
  pending[0].resolve(wallet(1))
  await old
  history.resolve(Response.json({days:[]}))
  await flush()
  assert.equal(service.getState().limits.wallet.available,2)
  for (const response of [new Response(null,{status:503}),Response.json({}),Response.json({wallet:{available:'bad'}})]) {
    const failed = service.refreshLimits()
    await flush()
    pending.at(-1).resolve(response)
    const stale = await failed
    assert.equal(stale.limitsStale,true)
    assert.equal(stale.limitsFetchedAt,state.limitsFetchedAt)
    assert.equal(stale.limits.wallet.available,2)
  }
  const last = service.refreshLimits()
  await flush()
  await service.signOut()
  pending.at(-1).resolve(wallet(3))
  await last
  assert.equal(service.getState().limits,null)
  assert.equal(service.getState().limitsFetchedAt,null)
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
      Array.from({ length: 5 }, () => authedFetch('https://zipply.my/api/code/chat/completions', { method: 'POST', body: '{}' }))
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

test('ZipplyAuthService follows avatar redirects without leaking Bearer token and bumps avatarVersion on 404 clear', async () => {
  const { ZipplyAuthService } = load('src/main/services/ZipplyAuthService.ts')
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-auth-avatar-'))
  try {
    const secrets = createMemorySecrets()
    secrets.set('zipply_oauth_tokens_v1', JSON.stringify({
      accessToken: 'secret-token',
      refreshToken: 'refresh-1',
      expiresAt: Date.now() + 3600_000,
      scope: 'profile:read limits:read code:api'
    }))

    let return404 = false
    const seen = []
    const service = new ZipplyAuthService({
      userDataDir,
      secrets,
      storage: createMemoryStorage(),
      openExternal: async () => {},
      fetchFn: async (url, init = {}) => {
        const u = String(url)
        seen.push({ url: u, auth: new Headers(init.headers).get('Authorization') })
        if (u.endsWith('/api/auth/me')) {
          return Response.json({
            id: 'u1',
            email: 'u@zipply.my',
            hasTelegramLinked: true,
            telegramProfile: { username: 'u', displayName: 'U', avatarUrl: '/api/auth/me/avatar' }
          })
        }
        if (u.endsWith('/api/auth/me/avatar')) {
          if (return404) return new Response('', { status: 404 })
          return new Response('', {
            status: 302,
            headers: { location: 'https://cdn.telegram.example/userpic.jpg' }
          })
        }
        if (u === 'https://cdn.telegram.example/userpic.jpg') {
          return new Response(Uint8Array.from([255, 216, 255, 224]), {
            status: 200,
            headers: { 'content-type': 'application/octet-stream' }
          })
        }
        return new Response('', { status: 404 })
      }
    })

    const state1 = await service.refreshProfileAndLimits()
    assert.equal(state1.avatarVersion, 1)
    const avatar1 = await service.getAvatar()
    assert.equal(avatar1?.mimeType, 'image/jpeg')
    assert.deepEqual(Array.from(avatar1?.bytes || []), [255, 216, 255, 224])
    const cdnReq = seen.find(r => r.url === 'https://cdn.telegram.example/userpic.jpg')
    assert.ok(cdnReq)
    assert.equal(cdnReq.auth, null)

    return404 = true
    const state2 = await service.refreshProfileAndLimits()
    assert.equal(state2.avatarVersion, 2)
    assert.equal(await service.getAvatar(), null)
    service.dispose()
  } finally {
    await fs.rm(userDataDir, { recursive: true, force: true })
  }
})

test('ZipplyAuthService handles already-consumed response bodies in refreshProfileAndLimits and Request retries in createAuthorizedFetch', async () => {
  const { ZipplyAuthService } = load(path.join(__dirname, '../src/main/services/ZipplyAuthService.ts'))
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-auth-body-'))
  try {
    const secrets = createMemorySecrets()
    secrets.set('zipply_oauth_tokens_v1', JSON.stringify({
      accessToken: 'at_initial',
      refreshToken: 'rt_initial',
      expiresAt: Date.now() + 600_000,
      scope: 'profile:read limits:read code:api'
    }))

    let retriedPostBody = null
    let chatAttempts = 0
    const service = new ZipplyAuthService({
      userDataDir,
      secrets,
      storage: createMemoryStorage(),
      openExternal: async () => {},
      fetchFn: async (input, init = {}) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (u.endsWith('/.well-known/oauth-authorization-server')) {
          return Response.json({
            authorization_endpoint: 'https://zipply.my/oauth/authorize',
            token_endpoint: 'https://zipply.my/api/oauth/token',
            revocation_endpoint: 'https://zipply.my/api/oauth/revoke'
          })
        }
        if (u.endsWith('/api/oauth/token')) {
          return Response.json({
            access_token: 'at_refreshed',
            refresh_token: 'rt_refreshed',
            expires_in: 3600
          })
        }
        if (u.endsWith('/api/auth/me')) {
          const consumed = Response.json({ id: 'u1' })
          await consumed.text()
          return consumed
        }
        if (u.endsWith('/api/auth/me/limits')) {
          return Response.json({
            fiveHours: { spent: 0.32, reserved: 0, limit: 2, resetsAt: '2026-12-08T00:31:00Z' },
            week: { spent: 2.1, reserved: 0, limit: 10, resetsAt: '2026-12-13T21:58:00Z' },
            requiresTelegramLink: false
          })
        }
        if (u.includes('/api/auth/me/limits/history')) {
          return Response.json({ days: [{ date: '2026-12-07', count: 3 }] })
        }
        if (u.endsWith('/api/code/chat')) {
          chatAttempts += 1
          if (chatAttempts === 1) {
            return new Response('', { status: 401 })
          }
          retriedPostBody = input instanceof Request ? await input.text() : String(init.body ?? '')
          return Response.json({ ok: true })
        }
        return new Response('', { status: 404 })
      }
    })

    const state = await service.refreshProfileAndLimits()
    assert.equal(state.limits?.fiveHours.limit, 2)
    assert.equal(state.limits?.week.limit, 10)
    assert.equal(state.history?.days?.length, 1)

    const authedFetch = service.createAuthorizedFetch()
    const postRes = await authedFetch(new Request('https://zipply.my/api/code/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'hello' })
    }))
    assert.equal(postRes.status, 200)
    assert.equal(chatAttempts, 2)
    assert.equal(retriedPostBody, JSON.stringify({ prompt: 'hello' }))
    service.dispose()
  } finally {
    await fs.rm(userDataDir, { recursive: true, force: true })
  }
})

test('sync shares requests, preserves offline state and discards late results after sign out', async () => {
  const { ZipplyAuthService } = load('src/main/services/ZipplyAuthService.ts')
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-sync-'))
  try {
    const secrets = createMemorySecrets()
    const storage = createMemoryStorage()
    const tokens = { accessToken: 'test', refreshToken: 'test-refresh', expiresAt: Date.now() + 3600000 }
    secrets.set('zipply_oauth_tokens_v1', JSON.stringify(tokens))
    let profiles = 0
    let offline = false
    let release
    let delay
    const deps = {
      userDataDir, secrets, storage, openExternal: async () => {},
      fetchFn: async url => {
        if (offline) throw Error('offline')
        const route = new URL(url).pathname
        if (route === '/api/auth/me') {
          profiles++
          await delay
          return Response.json({ id: 'one', displayName: 'Full Name', email: 'demo@example.org' })
        }
        if (route === '/api/code/models') {
          await delay
          return Response.json({ data: [{ id: 'demo-model', category: 'chat' }] })
        }
        if (route === '/api/auth/me/limits') return Response.json({ wallet: { available: 0.02 } })
        if (route === '/api/auth/me/limits/history') return Response.json({days: []})
        return new Response(null, {status:404})
      }
    }
    const first = new ZipplyAuthService(deps)
    await Promise.all([first.syncInBackground(),first.syncInBackground()])
    assert.equal(profiles,1)
    first.dispose()
    offline = true
    const second = new ZipplyAuthService(deps)
    await second.syncInBackground()
    assert.equal(second.getState().profile.displayName,'Full Name')
    assert.equal(second.getState().limits.wallet.available,0.02)
    offline = false
    delay = new Promise(resolve => { release = resolve })
    second.invalidateModelsCache()
    const pending = second.syncInBackground()
    await new Promise(resolve => setImmediate(resolve))
    await second.signOut()
    release()
    await pending
    assert.equal(second.getState().profile,null)
    assert.equal(second.getState().limits,null)
    assert.deepEqual(second.getState().models,[])
    assert.equal(second.hasTokens(),false)
    second.dispose()
  } finally {
    await fs.rm(userDataDir, { recursive: true, force: true })
  }
})

test('avatar disk cache requires matching profile and data, and explicit removal clears it', async t => {
  const { ZipplyAuthService } = load('src/main/services/ZipplyAuthService.ts')
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-avatar-owner-'))
  t.after(() => fs.rm(userDataDir, { recursive: true, force: true }))
  const secrets = createMemorySecrets()
  const storage = createMemoryStorage()
  secrets.set('zipply_oauth_tokens_v1', JSON.stringify({
    accessToken: 'test', refreshToken: 'test', expiresAt: Date.now() + 3600_000, scope: 'profile:read'
  }))
  const bytes = Uint8Array.of(137, 80, 78, 71)
  const avatarPath = path.join(userDataDir, 'oauth-avatar.bin')
  const metaPath = path.join(userDataDir, 'oauth-avatar.meta.json')
  let id = 'a'
  let avatarUrl = '/api/auth/me/avatar'
  let status = 200
  let requests = 0
  const create = () => new ZipplyAuthService({
    secrets, storage, userDataDir, openExternal: async () => {},
    fetchFn: async url => {
      if (String(url).endsWith('/api/auth/me')) return Response.json({ id, avatarUrl })
      if (String(url).endsWith('/api/auth/me/avatar')) {
        requests++
        return new Response(bytes, { status, headers: { 'content-type': 'image/png' } })
      }
      return new Response(null, { status: 404 })
    }
  })
  const service = create()
  await service.refreshProfileAndLimits()
  assert.equal((await service.getAvatar()).profileId, 'a')
  const restored = create()
  assert.equal((await restored.getAvatar()).profileId, 'a')
  restored.dispose()
  const validMeta = await fs.readFile(metaPath, 'utf8')
  await fs.writeFile(metaPath, JSON.stringify({ mimeType: 'image/png' }))
  assert.equal(await create().getAvatar(), null)
  await fs.writeFile(metaPath, validMeta)
  await fs.writeFile(avatarPath, Uint8Array.of(9))
  assert.equal(await create().getAvatar(), null)
  await fs.writeFile(avatarPath, bytes)
  storage.set('zipply_oauth_cache_v1', JSON.stringify({ profile: {id:'b',avatarUrl} }))
  assert.equal(await create().getAvatar(), null)
  id = 'b'
  status = 503
  await service.refreshProfileAndLimits()
  assert.equal(await service.getAvatar(), null)
  status = 200
  await service.refreshProfileAndLimits()
  assert.equal((await service.getAvatar()).profileId, 'b')
  const before = requests
  avatarUrl = null
  await service.refreshProfileAndLimits()
  assert.equal(requests, before)
  assert.equal(await service.getAvatar(), null)
  await assert.rejects(fs.access(avatarPath), {code:'ENOENT'})
  await assert.rejects(fs.access(metaPath), {code:'ENOENT'})
  service.dispose()
})

test('request telemetry links search and cache to tasks without URLs, bodies or network errors', async () => {
  const built = buildSync({
    stdin:{contents:"export * from './src/main/services/ZipplyAuthService'; export * from './src/main/services/PerformanceSamples'",resolveDir:process.cwd()},
    platform:'node',bundle:true,format:'cjs',write:false,packages:'external'
  })
  const mod = new Module(__filename,module)
  mod.paths=module.paths
  mod._compile(built.outputFiles[0].text,__filename)
  const {ZipplyAuthService,taskContext,bindMeasurements}=mod.exports
  const userDataDir=await fs.mkdtemp(path.join(os.tmpdir(),'zipply-tel-'))
  const rows=[]
  bindMeasurements(row=>rows.push(row))
  const service=new ZipplyAuthService({userDataDir,storage:createMemoryStorage(),secrets:createMemorySecrets(),
    openExternal:async()=>{},apiBaseUrl:'https://example.test',fetchFn:async url=>{
      if(String(url).includes('/search'))throw new DOMException('private data','TimeoutError')
      return Response.json({}, {headers:{'x-zipply-cache-status':'hit'}})
    }})
  service.getValidAccessToken=async()=>'dummy'
  try {
    const send=service.createAuthorizedFetch()
    await taskContext.run(123,async()=>{
      await send('https://example.test/api/code/task/chat/completions')
      await assert.rejects(send('https://example.test/api/code/tools/search?q=private'),/private data/)
    })
    assert.deepEqual(rows.map(x=>[x.task,x.endpoint,x.status,x.transport,x.cache]),[[123,2,200,undefined,1],[123,5,0,2,undefined]])
    assert.ok(rows.every(row=>Object.values(row).every(Number.isSafeInteger)))
  } finally {
    bindMeasurements()
    service.dispose()
    await fs.rm(userDataDir,{recursive:true,force:true})
  }
})
