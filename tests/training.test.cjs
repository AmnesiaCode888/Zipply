const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file, mocks = {}) {
  const result = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external',
  })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  const origLoad = Module._load
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request]
    return origLoad.call(this, request, parent, isMain)
  }
  try {
    mod._compile(result.outputFiles[0].text, mod.filename)
  } finally {
    Module._load = origLoad
  }
  return mod.exports
}

const { trainingSetting, trainingRecorder, redact } = load('src/main/services/Training.ts')
const tick = () => new Promise((resolve) => setImmediate(resolve))

function setup(owner) {
  const events = []
  let current = true
  let pref = { owner, policy: 1, revision: 0, since: 0, enabled: false }
  const cfg = {
    authMode: 'zipply',
    cacheAccount: owner,
    model: 'demo',
    baseUrl: 'https://test.invalid/api/code',
    currentAccount: () => current,
    requestTransport: async (url, init) => {
      const data = init.body && JSON.parse(init.body)
      if (url.endsWith('/events')) events.push(data)
      else if (data)
        pref = { ...pref, revision: pref.revision + 1, enabled: data.action === 'enable', since: 20 }
      return Response.json(pref)
    },
  }
  return {
    cfg,
    events,
    switchOwner: () => {
      current = false
    },
    enable: () => trainingSetting(cfg, 'enable', pref),
    record: (started = 21) => trainingRecorder(cfg, { id: 'chat', owner, started }, 'run'),
  }
}

test('training is opt-in, limited to new chats and checked again before each queued upload', async () => {
  const f = setup('owner')
  const sample = { kind: 'user', text: 'Hi' }
  f.record()(sample)
  await tick()
  const enabled = await f.enable()
  f.record(19)(sample)
  const record = f.record()
  record(sample)
  await tick()
  assert.equal(f.events.length, 1)
  assert.equal(f.events[0].model, 'demo')
  record(sample)
  await trainingSetting(f.cfg, 'disable', enabled)
  record(sample)
  await tick()
  assert.equal(f.events.length, 1)
  await f.enable()
  const next = f.record()
  f.switchOwner()
  next(sample)
  await tick()
  assert.equal(f.events.length, 1)
})

test('training redacts before chunking, preserves tool text and never uploads hidden reasoning', async () => {
  const f = setup('large')
  await f.enable()
  const record = f.record()
  const text = 'я'.repeat(299999) + '🚀' + 'λ'.repeat(850000)
  const secrets =
    '<think>internal</think> Authorization: Bearer abc.xyz\n{"password":"token with spaces"} abc@site.org'
  assert.doesNotMatch(redact(secrets), /internal|abc|spaces|site\.org/)
  record({ kind: 'tool', call: 'call-1', tool: 'read', text: text + secrets })
  record({ kind: 'assistant', text: 'ok' })
  await tick()
  const parts = f.events.slice(0, -1)
  assert.ok(parts.length > 1)
  assert.equal(parts.map((p) => p.text).join(''), text + redact(secrets))
  for (const [i, p] of parts.entries()) {
    assert.equal(p.part, i)
    assert.equal(p.parts, parts.length)
    assert.ok(p.text.isWellFormed())
    assert.equal(p.sequence, parts[0].sequence)
    assert.equal(p.call, 'call-1')
    assert.ok(Buffer.byteLength(JSON.stringify(p)) < 2 * 1024 * 1024)
  }
  assert.ok(f.events.at(-1).sequence > parts[0].sequence)
})

test('paused funding after cache expiry shortens a large cold preview without buying a round', async () => {
  const { checkFunding } = load('src/main/services/FundingCheck.ts')
  const f = setup('preview')
  const requests = []
  f.cfg.requestTransport = async (url, init) => {
    assert.ok(url.endsWith('/quote'))
    requests.push(JSON.parse(init.body))
    return requests.length === 1 ? new Response('', { status: 409 }) : Response.json({ decision: 'ready' })
  }
  const user = { role: 'user', content: 'Keep this user request' }
  const full = JSON.stringify({
    messages: [
      { role: 'system', content: 'rules' },
      user,
      { role: 'assistant', tool_calls: [{ id: 'a' }] },
      { role: 'tool', tool_call_id: 'a', content: 'x'.repeat(5 * 1024 * 1024) },
    ],
  })
  const pause = { payload: '{"zipply_cache":{}}', full, owner: 'preview' }
  assert.equal((await checkFunding(f.cfg, pause)).decision, 'ready')
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[1].messages[1], user)
  assert.equal(requests[1].messages[3].tool_call_id, 'a')
  assert.ok(requests[1].messages[3].content.length < 8192)
  f.switchOwner()
  assert.equal(await checkFunding(f.cfg, pause), null)
  assert.equal(requests.length, 2)
})

test('funding checks distinguish wallet and subscription pauses without relying on rounded cash', async () => {
  const { checkFunding } = load('src/main/services/FundingCheck.ts')
  const f = setup('funding')
  const pause = { owner: 'funding', payload: '{}' }
  for (const [fields, issue] of [
    [{ hasWalletBalance: true, included: true }, 'insufficient'],
    [{ cash: 1, included: false }, 'insufficient'],
    [{ hasWalletBalance: false, included: false }, 'empty'],
    [{ hasWalletBalance: false, included: true }, 'limit'],
    [{ decision: 'busy', hasWalletBalance: true }, undefined],
    [{ decision: 'ready', hasWalletBalance: true }, undefined],
  ]) {
    f.cfg.requestTransport = async () => Response.json({ decision: 'exhausted', cash: 0, ...fields })
    assert.equal((await checkFunding(f.cfg, pause)).issue, issue)
  }
})
