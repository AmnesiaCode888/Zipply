const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')

const bundle = buildSync({
  stdin: {
    contents: "export * from './src/main/services/ZipplyAuthService'; export * from './src/main/agent/services/ChatService'",
    resolveDir: process.cwd()
  },
  bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external'
})
const compiled = new Module(__filename, module)
compiled.paths = module.paths
compiled._compile(bundle.outputFiles[0].text, __filename)
const { ChatService, ZipplyAuthService, ZipplyAuthExpiredError } = compiled.exports

const origin = 'https://example.test'
const chat = origin + '/api/code/task/chat/completions'
const fresh = () => Response.json({ access_token: 'fresh', refresh_token: 'rotated', expires_in: 3600 })

function fixture(t, { expired = false, refresh = fresh, post = () => Response.json({}) } = {}) {
  const secrets = new Map([['zipply_oauth_tokens_v1', JSON.stringify({
    accessToken: 'initial', refreshToken: 'refresh', expiresAt: expired ? 0 : Date.now() + 3600000
  })]])
  const calls = []
  const auth = new ZipplyAuthService({
    apiBaseUrl: origin, userDataDir: '.', openExternal: async () => {},
    secrets: { sessionOnly: true, get: key => secrets.get(key), set: (key, value) => secrets.set(key, value) },
    storage: { get: () => ({ exists: false }), set: () => {} },
    fetchFn: async (url, init) => {
      if (url === origin + '/api/oauth/token') {
        calls.push('refresh')
        return refresh()
      }
      if (url === chat) {
        const header = new Headers(init.headers).get('authorization')
        calls.push(header)
        return post(header)
      }
      return new Response(null, { status: 404 })
    }
  })
  t.after(() => auth.dispose())
  const send = auth.createAuthorizedFetch()
  return { auth, calls, run: signal => send(chat, { method: 'POST', body: '{}', signal }) }
}

test('temporary token failures before a POST and after a 401 are safe to retry', async t => {
  for (const expired of [true, false]) {
    const cause = new Error('offline')
    const { run, calls } = fixture(t, {
      expired,
      refresh: () => { throw new TypeError('fetch failed', { cause }) },
      post: () => new Response(null, { status: 401 })
    })
    await assert.rejects(run(), error => error instanceof TypeError && error.cause === cause && error.beforeDispatch === true)
    assert.deepEqual(calls, expired ? ['refresh'] : ['Bearer initial', 'refresh'])
  }
})

test('a failed token refresh clears the unsent operation and retries the same key without polling', async t => {
  let attempts = 0
  const { auth, calls } = fixture(t, {
    expired: true,
    refresh: () => ++attempts === 1 ? new Response(null, { status: 503 }) : fresh(),
    post: () => Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })
  })
  const send = auth.createAuthorizedFetch()
  const journal = [], requests = []
  const response = await ChatService.chat({
    authMode: 'zipply', model: 'test', baseUrl: origin + '/api/code', billing: { id: 'task', source: 'plan' },
    trackOperation: async key => journal.push(key), maxAttempts: 2, retryBaseDelayMs: 0,
    requestTransport: async (url, init) => {
      requests.push([init.method, new Headers(init.headers).get('idempotency-key')])
      if (init.method === 'GET') return Response.json({ status: 'confirmed', answer: 'unexpected lookup' })
      return send(url, init)
    }
  }, [{ role: 'user', content: 'hi' }])
  assert.equal(response.content, 'ok')
  assert.ok(journal[0])
  assert.deepEqual(journal, [journal[0], null, journal[0]])
  assert.deepEqual(requests, [['POST', journal[0]], ['POST', journal[0]]])
  assert.deepEqual(calls, ['refresh', 'refresh', 'Bearer fresh'])
})

test('an expired refresh token is still recognizable and a second 401 ends the retry', async t => {
  const unauthorized = () => new Response(null, { status: 401 })
  const expired = fixture(t, { refresh: unauthorized, post: unauthorized })
  await assert.rejects(expired.run(), error => error instanceof ZipplyAuthExpiredError && error.beforeDispatch === true)
  assert.deepEqual(expired.calls, ['Bearer initial', 'refresh'])
  const refused = fixture(t, { post: unauthorized })
  assert.equal((await refused.run()).status, 401)
  assert.deepEqual(refused.calls, ['Bearer initial', 'refresh', 'Bearer fresh'])
})

test('a disconnect during either generation POST must remain ambiguous', async t => {
  for (const afterRefresh of [false, true]) {
    const lost = new TypeError('fetch failed')
    const { run, calls } = fixture(t, {
      post: header => {
        if (afterRefresh && header === 'Bearer initial') return new Response(null, { status: 401 })
        throw lost
      }
    })
    await assert.rejects(run(), error => error === lost && !error.beforeDispatch)
    assert.deepEqual(calls, afterRefresh ? ['Bearer initial', 'refresh', 'Bearer fresh'] : ['Bearer initial'])
  }
})

test('Stop detaches a caller from a shared token rotation without a late POST', async t => {
  let release, started
  const waiting = new Promise(resolve => { started = resolve })
  const pending = new Promise(resolve => { release = resolve })
  const { run, calls } = fixture(t, { expired: true, refresh: () => { started(); return pending } })
  const controller = new AbortController()
  const stopped = run(controller.signal)
  await waiting
  const active = run()
  controller.abort()
  await assert.rejects(stopped, error => error === controller.signal.reason)
  release(fresh())
  assert.equal((await active).status, 200)
  assert.deepEqual(calls, ['refresh', 'Bearer fresh'])
})

test('a transport cannot silently switch accounts while awaiting a token or between requests', async t => {
  for (const expired of [true, false]) {
    const { auth, run, calls } = fixture(t, { expired })
    const stale = error => error instanceof ZipplyAuthExpiredError && error.beforeDispatch === true
    const pending = assert.rejects(run(), stale)
    await auth.signOut()
    await pending
    await assert.rejects(run(), stale)
    assert.deepEqual(calls, [])
    assert.equal(auth.getState().sessionStatus, 'signed_out')
  }
})
