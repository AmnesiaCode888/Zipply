const { test } = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const { buildSync } = require('esbuild')

const modules = [
  'shared/auth',
  'main/services/ProviderSettings',
  'main/agent/services/ChatService',
  'main/agent/core/RunJournal',
  'main/services/AgentRunService',
  'main/ipc/AgentInteractionBroker',
  'main/services/WebSearchClient',
  'main/services/ZipplyAuthService'
]
const file = path.resolve('test-native.cjs')
const mod = new Module(file, module)
mod.filename = file
mod.paths = module.paths
mod._compile(
  buildSync({
    stdin: {
      contents: modules.map((id) => 'export * from "./src/' + id + '.ts"').join('\n'),
      resolveDir: process.cwd()
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    write: false
  }).outputFiles[0].text,
  file
)
const {
  ZipplyAuthService,
  ProviderSettings,
  ChatService,
  RunJournalStore,
  AgentInteractionBroker,
  AgentRunService,
  normalizeCodeModelsResponse,
  mapUsageLimitsDtoToSnapshot,
  executeWebSearch
} = mod.exports

const id = 'zipply-1-lite'
const balance = {
  group: 'zipply-native',
  unit: 'percent',
  usedPercent: 4,
  heldPercent: 0.2,
  remainingPercent: 95.8,
  resetsAtUtc: '2027-01-04T00:00:00.000Z',
  allowFlex: true
}
const model = {
  id,
  display_name: 'Zipply 1 Lite',
  accounting_group: balance.group,
  native_limit: balance,
  max_output_tokens: 1024,
  is_available: true,
  context_length: 131072,
  supports_tools: true,
  supports_json: true,
  reasoning_levels: ['low', 'medium', 'high', 'xhigh'],
  default_reasoning_effort: 'low'
}
const external = { id: 'external', category: 'chat', is_default: true }
const message = [{ role: 'user', content: 'Привет!' }]
const frame = (obj) => 'data: ' + JSON.stringify(obj) + '\n\n'
const delta = (delta, finish_reason = null) => frame({ choices: [{ index: 0, delta, finish_reason }] })
const position = { position: 2, waiting: 3, running: 2, slots: 2, waitSeconds: 4, flex: true }
const usage = {
  prompt_tokens: 90,
  completion_tokens: 8,
  total_tokens: 98,
  prompt_tokens_details: { cached_tokens: 44 },
  completion_tokens_details: { reasoning_tokens: 3 }
}
const finish = (reason) =>
  frame({ choices: [{ index: 0, delta: {}, finish_reason: reason }], usage }) + 'data: [DONE]\n\n'
const success = delta({ content: 'Привет, я на связи.' }) + finish('stop')
const eventStream = (value) => new Response(value, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })

function accessFixture() {
  const values = new Map(),
    models = [],
    limits = []
  const secrets = new Map([
    [
      'zipply_oauth_tokens_v1',
      JSON.stringify({
        accessToken: 'unit-test',
        refreshToken: 'unit-test',
        expiresAt: Date.now() + 3600000
      })
    ]
  ])
  const deps = {
    userDataDir: os.tmpdir(),
    openExternal: async () => {},
    secrets,
    storage: {
      get: (key) => ({ exists: values.has(key), value: values.get(key) ?? null }),
      set: (key, value) => values.set(key, value)
    },
    fetchFn: async (url) => {
      const task = Promise.withResolvers()
      if (url.endsWith('/models')) models.push(task)
      else if (url.endsWith('/limits')) limits.push(task)
      else throw Error('unexpected auth request')
      return task.promise
    }
  }
  return { service: new ZipplyAuthService(deps), models, limits, values, deps }
}
const authTurn = () => new Promise((resolve) => setImmediate(resolve))
const overview = (available, granted) =>
  Response.json({
    wallet: { available, reserved: 0 },
    ...(granted && { native: [{ id, name: model.display_name, balance }] })
  })
const modelSet = (granted) => Response.json({ data: granted ? [external, model] : [external] })

test('a late model catalog cannot resurrect a revoked model or the second limit', async (t) => {
  const { service, limits, models, values } = accessFixture()
  t.after(() => service.dispose())
  const start = service.refreshModels()
  await authTurn()
  models[0].resolve(modelSet(true))
  await start
  assert.ok(service.getState().models.some((m) => m.id === id))
  const slow = service.refreshModels({ force: true })
  const fresh = service.refreshLimits({ force: true })
  await authTurn()
  limits[0].resolve(overview(8, false))
  await fresh
  models[1].resolve(modelSet(true))
  await slow
  const state = service.getState()
  assert.deepEqual(
    state.models.map((m) => m.id),
    ['external']
  )
  assert.equal(state.limits.native, undefined)
  assert.equal(state.limits.wallet.available, 8)
  assert(!values.get('zipply_oauth_cache_v1').includes(id))
})

test('a slow wallet refresh keeps the newer catalog decision and does not cache private models', async (t) => {
  const { service, limits, models, values, deps } = accessFixture()
  t.after(() => service.dispose())
  const slow = service.refreshLimits()
  const fresh = service.refreshModels()
  await authTurn()
  models[0].resolve(modelSet(true))
  await fresh
  limits[0].resolve(overview(12, false))
  await slow
  assert.equal(service.getState().limits.wallet.available, 12)
  assert.equal(service.getState().limits.native[0].id, id)
  assert(!values.get('zipply_oauth_cache_v1').includes(id))
  const stale = service.refreshLimits()
  const denied = service.refreshModels({ force: true })
  await authTurn()
  models[1].resolve(modelSet(false))
  await denied
  assert.equal(service.getState().limits.native, undefined)
  limits[1].resolve(overview(13, true))
  await stale
  assert.equal(service.getState().limits.native, undefined)
  assert.equal(service.getState().limits.wallet.available, 13)
  // Older caches from a development build must not publish access before a new server check.
  values.set(
    'zipply_oauth_cache_v1',
    JSON.stringify({
      limits: { wallet: { available: 15 }, native: [{ id, name: model.display_name, balance }] },
      models: [external, model]
    })
  )
  const restarted = new ZipplyAuthService(deps)
  t.after(() => restarted.dispose())
  assert.deepEqual(
    restarted.getState().models.map((m) => m.id),
    ['external']
  )
  assert.equal(restarted.getState().limits.native, undefined)
})

test('a grant that crosses an old catalog probe fetches the missing entry once', async (t) => {
  const { service, limits, models } = accessFixture()
  t.after(() => service.dispose())
  const slow = service.refreshModels()
  const granted = service.refreshLimits()
  await authTurn()
  limits[0].resolve(overview(0, true))
  await granted
  models[0].resolve(modelSet(false))
  await slow
  await authTurn()
  assert.equal(models.length, 2)
  models[1].resolve(modelSet(true))
  await authTurn()
  assert.deepEqual(
    service.getState().models.map((m) => m.id),
    ['external', id]
  )
  assert.equal(service.getState().limits.native[0].id, id)
})

function fixture(handler = () => eventStream(success)) {
  const calls = []
  const state = {
    authMode: 'zipply',
    profile: { id: 'account-1' },
    models: normalizeCodeModelsResponse([external, model])
  }
  const store = new Map()
  const provider = new ProviderSettings(
    { get: (key) => store.get(key) || '', set: (k, v) => store.set(k, v) },
    {
      hasTokens: () => true,
      getState: () => state,
      supportsTurns: true,
      createAuthorizedFetch: () => async (url, init) => {
        const call = { url, headers: new Headers(init.headers), signal: init.signal, payload: JSON.parse(init.body) }
        calls.push(call)
        if (url.endsWith('/native/cancel')) return Response.json({ accepted: true })
        assert.ok(url.endsWith('/api/code/native/chat/completions'), url)
        return handler(call)
      }
    }
  )
  provider.setActiveModel(id)
  return { provider, calls, state, config: () => ({ ...provider.getChatConfig(), sessionId: 'private-chat' }) }
}

test('Native catalog needs a verified public contract and never replaces an external default', () => {
  const data = normalizeCodeModelsResponse([
    external,
    { id },
    { id: 'zipply-native' },
    { ...model, id: 'external-alias' },
    model
  ])
  assert.deepEqual(
    data.map((x) => x.id),
    ['external', id]
  )
  const limits = mapUsageLimitsDtoToSnapshot({
    wallet: { available: 2, reserved: 1 },
    native: [{ id, name: model.display_name, balance }]
  })
  assert.equal(limits.native[0].balance.remainingPercent, 95.8)
  assert.equal(limits.native[0].balance.used, undefined)
  assert.equal(limits.wallet.available, 2)
  const { provider, state, config } = fixture()
  assert.equal(config().fastModel, id)
  provider.setActiveModel(id, 'high')
  assert.equal(config().reasoningEffort, 'high')
  provider.setActiveModel(id, 'invalid')
  assert.equal(config().reasoningEffort, 'low')
  assert.equal(config().billing, undefined)
  assert.equal(config().turnRecovery, false)
  state.models = [external]
  assert.equal(provider.getStatus().model, id)
  assert.throws(config, /Нет доступа/)
  assert.throws(() => provider.setActiveModel('zipply-native'), /Нет доступа/)
  provider.setActiveModel(external.id)
  assert.equal(config().billing.source, 'overage:account-1')
  state.authMode = 'guest'
  assert.throws(() => provider.setActiveModel(id), /Нет доступа/)
})

test('streamed calls, queue and usage are separate from reasoning, cache keys and the external wallet', async () => {
  const tool = {
    type: 'function',
    function: { name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }
  }
  const call = { index: 0, id: 't1', type: 'function', function: { name: 'read', arguments: '{"key":"abc"}' } }
  const stream =
    frame({ choices: [], zipply_queue: position }) +
    ': alive\n\n' +
    delta({ reasoning_content: 'мысль' }) +
    delta({ tool_calls: [call] }) +
    finish('tool_calls')
  const { calls, config, provider } = fixture(() => eventStream(stream))
  provider.setActiveModel(id, 'xhigh')
  const queue = []
  const cfg = config()
  cfg.native.tier = 'flex'
  cfg.onNativeQueue = (x) => queue.push(x)
  const chat = [{ ...message[0], itemId: 'local-only', roundId: 'internal-1' }]
  const visible = [],
    thoughts = []
  const reply = await ChatService.chat(
    cfg,
    chat,
    [tool],
    (s) => visible.push(s),
    (s) => thoughts.push(s)
  )
  assert.deepEqual(queue, [position, null])
  assert.deepEqual(visible, [])
  assert.equal(thoughts.join(''), 'мысль')
  assert.equal(reply.toolCalls.length, 1)
  assert.equal(reply.toolCalls[0].id, 't1')
  assert.equal(reply.toolCalls[0].argumentsJson, '{"key":"abc"}')
  assert.equal(reply.usage.reasoningTokens, 3)
  assert.equal(reply.usage.cachedTokens, 44)
  assert.equal(reply.usage.totalTokens, 98)
  assert.deepEqual(calls[0].payload.messages, message)
  assert.equal(calls[0].payload.max_tokens, 1024)
  assert.equal(calls[0].payload.reasoning_effort, 'xhigh')
  assert.equal(calls[0].payload.reasoning_budget_tokens, undefined)
  assert.equal(calls[0].payload.service_tier, 'flex')
  assert.equal(calls[0].headers.get('x-zipply-session').length, 64)
  await ChatService.chat(cfg, chat, [tool])
  assert.notEqual(calls[0].headers.get('idempotency-key'), calls[1].headers.get('idempotency-key'))
  assert.equal(calls[0].headers.get('x-zipply-session'), calls[1].headers.get('x-zipply-session'))
  await assert.rejects(executeWebSearch({ query: 'hello' }, cfg), /поиск отключён/)
  await assert.rejects(cfg.requestTransport(cfg.baseUrl + '/task/chat/completions'), /Нет доступа/)
  assert.equal(calls.length, 2)
})

test('no forwarding on override, expired owner, changed model or an unsupported media request', async () => {
  const { calls, state, config } = fixture()
  const cfg = config()
  await assert.rejects(ChatService.chat({ ...cfg, model: 'paid' }, message), /Нет доступа/)
  await assert.rejects(ChatService.chat({ ...cfg, native: undefined }, message), /Нет доступа/)
  await assert.rejects(
    ChatService.chat(cfg, [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'local' } }] }]),
    /текстом/
  )
  state.profile.id = 'someone-else'
  await assert.rejects(ChatService.chat(cfg, message), /Нет доступа/)
  assert.equal(calls.length, 0)
})

test('offline, duplicate, exhausted and network errors do not enter managed retries or fallback', async () => {
  for (const [status, code, messageText] of [
    [503, 'native_offline', 'Временно выключен'],
    [409, 'native_already_seen', 'Уже запущено'],
    [429, 'native_quota_exhausted', 'Лимит недели']
  ]) {
    const { config, calls } = fixture(() => Response.json({ error: { code, message: messageText } }, { status }))
    await assert.rejects(
      ChatService.chat({ ...config(), fallbackModel: external.id, maxAttempts: 6 }, message),
      (e) => e.code === code && e.message === messageText
    )
    assert.equal(calls.length, 1)
  }
  const { config, calls } = fixture(() => {
    throw new Error('offline')
  })
  await assert.rejects(ChatService.chat(config(), message), /offline/)
  assert.equal(calls.filter((c) => !c.url.endsWith('/cancel')).length, 1)
})

test('truncated streams never release tool calls for execution and cancellation references the right child', async () => {
  const { config, calls } = fixture(() =>
    eventStream(
      delta({ tool_calls: [{ index: 0, id: 't1', type: 'function', function: { name: 'edit', arguments: '{}' } }] }) +
        delta({}, 'tool_calls')
    )
  )
  await assert.rejects(ChatService.chat(config(), message), /прерван/)
  assert.equal(calls.length, 2)
  assert.ok(calls[1].url.endsWith('/native/cancel'))
  assert.equal(calls[0].headers.get('idempotency-key'), calls[1].headers.get('idempotency-key'))
  const stuck = fixture(() =>
    eventStream(
      new ReadableStream({
        start(target) {
          target.enqueue(new TextEncoder().encode(frame({ zipply_queue: position })))
        }
      })
    )
  )
  const abort = new AbortController()
  await assert.rejects(
    ChatService.chat(
      {
        ...stuck.config(),
        onNativeQueue: (q) => {
          if (q) abort.abort()
        }
      },
      message,
      undefined,
      undefined,
      undefined,
      undefined,
      abort.signal
    ),
    { name: 'AbortError' }
  )
  assert.ok(stuck.calls[1].url.endsWith('/native/cancel'))
})

test('actual agent dispatch ignores spoofed billing, emits queue, keeps journal private and guards handoff after restart', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-native-agent-'))
  t.after(async () => {
    assert.equal(path.dirname(dir), path.resolve(os.tmpdir()))
    assert.match(path.basename(dir), /^zipply-native-agent-/)
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const { provider, calls } = fixture(() => eventStream(frame({ choices: [], zipply_queue: position }) + success))
  const broker = new AgentInteractionBroker()
  const journal = new RunJournalStore(path.join(dir, 'journal'))
  const events = []
  const sender = Object.assign(new EventEmitter(), {
    id: 8,
    isDestroyed: () => false,
    send(channel, event) {
      events.push(event)
      if (event.type === 'approval_request') setImmediate(() => broker.resolveApproval(event.approvalId, false))
    }
  })
  const turn = {
    requestId: 'n1',
    sessionId: 'room',
    history: message,
    settings: {
      workspacePath: dir,
      model: 'forged',
      billing: { source: 'plan' },
      nativeTier: 'flex',
      native: { id: 'forged' },
      fallbackModel: external.id,
      baseUrl: 'https://forged.invalid'
    }
  }
  await new AgentRunService(broker, provider, journal).execute(sender, turn)
  assert.deepEqual(
    events.filter((e) => e.type === 'error'),
    []
  )
  assert.ok(events.some((e) => e.type === 'native_queue' && e.queue?.position === 2))
  assert.equal(calls.length, 1)
  assert.ok(calls[0].payload.tools.length)
  assert.ok(!calls[0].payload.tools.some((tool) => tool.function.name === 'web_search'))
  assert.equal(calls[0].payload.model, id)
  assert.equal(calls[0].payload.service_tier, 'flex')
  assert.equal(calls[0].payload.messages.at(0).role, 'system')
  const record = await journal.load('room')
  assert.equal(record.nativeHistory, true)
  assert.equal(record.trainingChat, undefined)
  provider.setActiveModel(external.id)
  const next = new AgentRunService(broker, provider, new RunJournalStore(path.join(dir, 'journal')))
  await next.execute(sender, { ...turn, requestId: 'n2' })
  assert.equal(calls.length, 1)
  const offer = events.find((e) => e.type === 'approval_request')
  assert.match(offer.details, /внешних моделей/)
  assert.match(offer.command, /external/)
  assert.equal((await journal.load('room')).runId, record.runId)
  assert.match(events.at(-1).message, /не отправлен/)
})

test('a later outage cannot be undone by stale model results. Recheck once at the deadline without assuming recovery', async (t) => {
  const { service, limits, models } = accessFixture()
  t.after(() => service.dispose())
  const start = service.refreshModels()
  await authTurn()
  models[0].resolve(modelSet(true))
  await start
  const older = service.refreshModels({ force: true })
  const fresh = service.refreshLimits({ force: true })
  await authTurn()
  const resumeAtUtc = new Date(Date.now() + 200).toISOString()
  limits[0].resolve(
    Response.json({
      wallet: { available: 10 },
      native: [
        {
          id,
          name: model.display_name,
          online: false,
          is_beta: true,
          resumeAtUtc,
          balance
        }
      ]
    })
  )
  await fresh
  models[1].resolve(modelSet(true))
  await older
  let info = service.getState()
  assert.equal(info.models[1].is_available, false)
  assert.equal(info.models[1].is_beta, true)
  assert.equal(info.models[1].resume_at_utc, resumeAtUtc)
  assert.equal(info.limits.native[0].online, false)
  assert.equal(info.limits.native[0].balance.remainingPercent, 95.8)
  for (let i = 0; i < 100 && models.length < 3; i++) await new Promise((r) => setTimeout(r, 20))
  assert.equal(models.length, 3)
  assert.equal(service.getState().models[1].is_available, false)
  models[2].resolve(
    Response.json({ data: [external, { ...model, is_available: false, is_beta: true, resume_at_utc: null }] })
  )
  await authTurn()
  info = service.getState()
  assert.equal(info.limits.native[0].resumeAtUtc, null)
  assert.equal(info.limits.native[0].online, false)
  const recovery = service.refreshModels({ force: true })
  await authTurn()
  models[3].resolve(modelSet(true))
  await recovery
  assert.equal(service.getState().limits.native[0].online, true)
  assert.equal(service.getState().limits.wallet.available, 10)
})

test('paused Native keeps the selected chat and never routes to the paid default', () => {
  const { provider, config, calls, state } = fixture()
  state.models.find((m) => m.id === id).is_available = false
  assert.equal(provider.getStatus().model, id)
  assert.throws(config, /временно недоступен/i)
  assert.deepEqual(calls, [])
  state.models.find((m) => m.id === id).is_available = true
  assert.equal(config().model, id)
})
