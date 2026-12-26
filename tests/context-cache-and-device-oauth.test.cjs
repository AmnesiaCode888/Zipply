const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const fs = require('node:fs/promises')
const os = require('node:os')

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

test('media references isolate accounts and hosts and share uploads across live consumers', async () => {
  const { replaceInlineImagesWithCacheRefs: convert } = load('src/main/agent/services/chat/zipplyContextCache.ts')
  const state = { sessions: new Map(), mediaBySha: new Map([['old', { expiresAt: 0, ref: 'expired' }]]) }
  const part = { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'a'.repeat(8192) } }
  let count = 0
  const upload = async (_, { signal }) => {
    const ref = 'zipply-cache:' + ++count
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(!signal.aborted)
    return Response.json({ ref })
  }
  const get = async (account, host, signal) => {
    const result = await convert([{ role: 'user', content: [part, part] }], host, upload, {}, signal, state, account)
    return result[0].content.map(p => p.image_url.url)
  }
  const controller = new AbortController()
  const first = get('a', 'one', controller.signal)
  const second = get('a', 'one')
  controller.abort()
  assert.equal((await first)[0], part.image_url.url)
  assert.deepEqual(await second, ['zipply-cache:1', 'zipply-cache:1'])
  assert.equal((await get('a', 'one'))[0], 'zipply-cache:1')
  assert.equal((await get('a', 'two'))[0], 'zipply-cache:2')
  assert.equal((await get('b', 'two'))[0], 'zipply-cache:3')
  assert.equal(state.mediaBySha.has('old'), false)
})

test('zipplyContextCache sends full once, switches to delta omitting tools, and recovers on 409 cache_miss', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  const { clearZipplyContextCache } = load('src/main/agent/services/chat/zipplyContextCache.ts')
  clearZipplyContextCache()

  const sentBodies = []
  let call = 0
  const transport = async (_url, init) => {
    call++
    const body = JSON.parse(init.body)
    sentBodies.push(body)
    if (call === 3) {
      return Response.json({ error: { code: 'cache_miss' } }, { status: 409 })
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }]
      }),
      {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-zipply-cache-hash': `hash-${call}`,
          'x-zipply-cache-count': String(call === 1 ? 1 : 3),
          'x-zipply-cache-expires-at': String(Date.now() + 72 * 3_600_000)
        }
      }
    )
  }

  const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }]
  const cfg = {
    authMode: 'zipply',
    baseUrl: 'https://api.zipply.my/api/code',
    apiKey: 'zpa_test',
    model: 'anthropic/claude-sonnet-4',
    sessionId: 'cache-test-sess',
    stream: false,
    requestTransport: transport
  }

  await ChatService.chat(cfg, [{ role: 'user', content: 'first' }], tools)
  assert.equal(sentBodies[0].zipply_cache.mode, 'full')
  assert.equal(sentBodies[0].tools.length, 1)
  assert.equal(sentBodies[0].messages.length, 1)

  await ChatService.chat(
    cfg,
    [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'second' }
    ],
    tools
  )
  assert.equal(sentBodies[1].zipply_cache.mode, 'delta')
  assert.equal(sentBodies[1].tools, undefined)
  assert.equal(sentBodies[1].messages.length, 2)

  // Next delta hits 409 cache_miss -> transparently retries full!
  await ChatService.chat(
    cfg,
    [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'second' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'third' }
    ],
    tools
  )
  assert.equal(sentBodies[2].zipply_cache.mode, 'delta')
  assert.equal(sentBodies[3].zipply_cache.mode, 'full')
  assert.equal(sentBodies[3].messages.length, 5)
  assert.equal(sentBodies[3].tools.length, 1)
})

test('ZipplyAuthService.startDeviceSignIn polls pending code and stores OAuth tokens', async () => {
  const { ZipplyAuthService } = load('src/main/services/ZipplyAuthService.ts')
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-device-auth-'))
  const store = new Map()
  let openedUrl = ''
  let polls = 0

  try {
    const service = new ZipplyAuthService({
      userDataDir,
      secrets: { get: k => store.get(k) || '', set: (k, v) => store.set(k, v) },
      storage: { get: k => store.get('s:' + k) || '', set: (k, v) => store.set('s:' + k, v) },
      openExternal: async url => { openedUrl = url },
      apiBaseUrl: 'https://api.zipply.test',
      fetchFn: async url => {
        const u = String(url)
        if (u.endsWith('/api/oauth/device/code')) {
          return Response.json({
            device_code: 'zpd_123456',
            user_code: 'ABCD-2345',
            verification_uri_complete: 'https://web.zipply.test/#device?code=ABCD-2345',
            expires_in: 600,
            interval: 2
          })
        }
        if (u.endsWith('/api/oauth/device/token')) {
          polls++
          if (polls === 1) return Response.json({ error: 'authorization_pending' }, { status: 400 })
          return Response.json({
            access_token: 'zpa_' + 'A'.repeat(43),
            refresh_token: 'zpr_' + 'B'.repeat(43),
            expires_in: 3600,
            scope: 'profile:read limits:read code:api'
          })
        }
        if (u.endsWith('/api/auth/me')) return Response.json({ id: 'u1', email: 'dev@zipply.test' })
        if (u.endsWith('/api/code/models')) return Response.json({ data: [] })
        return new Response('Not Found', { status: 404 })
      }
    })
    const state = await service.startDeviceSignIn()
    assert.equal(openedUrl, 'https://web.zipply.test/#device?code=ABCD-2345')
    assert.equal(polls, 2)
    assert.equal(state.authMode, 'zipply')
    assert.equal(state.sessionStatus, 'authenticated')
    assert.equal(state.deviceFlow, null)
    service.dispose()
  } finally {
    await fs.rm(userDataDir, { recursive: true, force: true })
  }
})
