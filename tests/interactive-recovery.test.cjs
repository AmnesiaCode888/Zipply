const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const Module = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { buildSync } = require('esbuild')

const mod = new Module(path.resolve(__dirname, 'interactive-recovery.cjs'), module)
mod.filename = mod.id
mod.paths = module.paths
mod._compile(buildSync({
  stdin: { resolveDir: path.resolve(__dirname, '../src/main'), contents: [
    'export * from "./services/AgentRunService.ts"',
    'export * from "./ipc/AgentInteractionBroker.ts"',
    'export * from "./agent/core/RunJournal.ts"',
    'export * from "./agent/services/ChatService.ts"'
  ].join('\n') },
  platform: 'node', bundle: true, format: 'cjs', packages: 'external', write: false
}).outputFiles[0].text, mod.filename)
const { AgentRunService, AgentInteractionBroker, RunJournalStore, ChatService } = mod.exports
const managed = { model: 'test', authMode: 'zipply', billing: { id: 'one', source: 'plan' },
  baseUrl: 'https://example.test/api/code', currentAccount: () => true }
const key = init => init.headers['Idempotency-Key']
const answer = content => Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] })
const frame = data => 'data: ' + JSON.stringify(data) + '\n\n'
const text = content => frame({ choices: [{ delta: { content } }] })

function fakeWait(t) {
  const waits = []
  let now = 0
  t.mock.method(performance, 'now', () => now)
  t.mock.method(require('node:timers/promises'), 'setTimeout', async ms => {
    waits.push(ms)
    now += ms
  })
  return waits
}

async function fixture(t, requestTransport) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-reconnect-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const journal = new RunJournalStore(path.join(dir, 'journal'), async () => 0)
  const events = []
  const sender = { id: 8, isDestroyed: () => false, once() {}, removeListener() {}, send(_, event) { events.push(event) } }
  const provider = { getChatConfig: () => ({ ...managed, turnRecovery: true, cacheAccount: 'owner', requestTransport }) }
  const service = new AgentRunService(new AgentInteractionBroker(), provider, journal)
  const run = (goal, requestId = 'original', owner = sender) => service.execute(owner, {
    sessionId: 'session', requestId, history: [{ role: 'user', content: goal }],
    settings: { accessMode: 'unrestricted', workspacePath: dir, runLimits: { rounds: 3 } }
  })
  return { dir, journal, events, run, sender, service }
}

test('journal outages during a real file edit and final commit never repeat the action or acknowledge early', async t => {
  fakeWait(t)
  const posts = [], acks = [], failed = []
  const { dir, journal, events, run } = await fixture(t, async (url, init) => {
    if (url.endsWith('/operation/ack')) {
      acks.push([key(init), failed.at(-1)])
      return Response.json({})
    }
    posts.push([init.method, key(init)])
    if (posts.length === 1) return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { content: '',
      tool_calls: [{ id: 'tool1', type: 'function', function: { name: 'write_file',
        arguments: JSON.stringify({ path: 'result.txt', content: 'ok' }) } }]
    } }] })
    return answer('Файл готов.')
  })
  for (const method of ['load', 'startRun', 'updateProgress', 'recordToolStart', 'recordToolResult', 'finishRun']) {
    const original = journal[method].bind(journal)
    journal[method] = async (...args) => {
      const step = method === 'updateProgress' ? args[1].pendingBatch ? 'batch'
        : args[1].pendingOperation === null ? 'commit-' + posts.length : method : method
      if (!failed.includes(step)) {
        failed.push(step)
        throw new Error('simulated disk failure')
      }
      return original(...args)
    }
  }
  await run('Создай result.txt с текстом ok')
  assert.equal(await fs.readFile(path.join(dir, 'result.txt'), 'utf8'), 'ok')
  assert.deepEqual(posts.map(p => p[0]), ['POST','POST'])
  assert.deepEqual(acks, [[posts[0][1], 'commit-1'], [posts[1][1], 'commit-2']])
  assert.equal(events.filter(e => e.type === 'tool_start').length, 1)
  assert.equal(events.filter(e => e.type === 'done').length, 1)
  assert.ok(events.every(e => e.type !== 'error' && e.type !== 'assistant_commentary' && e.requestId === 'original'))
  assert.ok(events.some(e => e.type === 'operation_wait'))
  const saved = await journal.load('session')
  assert.equal(saved.status, 'completed')
  assert.equal(saved.pendingOperation, undefined)
  assert.equal(saved.tools.length, 1)
  assert.equal(saved.tools[0].status, 'completed')
  assert.equal(saved.history.at(-1).content, 'Файл готов.')
})

test('the gateway may explicitly release an uncharged draft without leaking its prefix into the next attempt', async t => {
  fakeWait(t)
  const calls = []
  let replacement
  const { journal, events, run } = await fixture(t, async (url, init) => {
    if (url.endsWith('/operation/ack')) return Response.json({})
    calls.push([init.method, key(init)])
    if (calls.length === 1) return new Response(text('Черновик'))
    if (calls.length === 2) return Response.json({ status: 'released', charge_nano: 0, settled: 1, retrySafe: true })
    replacement = await journal.load('session')
    return answer('Итог')
  })
  await run('Скажи итог')
  assert.deepEqual(calls.map(c => c[0]), ['POST', 'GET', 'POST'])
  assert.equal(calls[0][1], calls[1][1])
  assert.notEqual(calls[1][1], calls[2][1])
  assert.equal(replacement.partialText, undefined)
  assert.equal(replacement.pendingOperation, calls[2][1])
  assert.equal(events.filter(e => e.type === 'round_retry').length, 1)
  assert.equal(events.at(-1).type, 'done')
  const saved = await journal.load('session')
  assert.deepEqual(saved.history.filter(m => m.role === 'assistant').map(m => m.content), ['Итог'])
})

test('another sender cannot silently replace a live journal while the first request is streaming', async t => {
  let release, started
  const waiting = new Promise(resolve => { started = resolve })
  const response = new Promise(resolve => { release = resolve })
  const { journal, run, events, sender } = await fixture(t, async (url) => {
    if (url.endsWith('/operation/ack')) return Response.json({})
    started()
    return response
  })
  const first = run('Скажи привет')
  await waiting
  const before = await journal.load('session')
  await run('Другая задача', 'second', { ...sender, id: -1 })
  assert.equal((await journal.load('session')).runId, before.runId)
  release(answer('Привет'))
  await first
  assert.deepEqual(events.filter(e => e.type === 'error').map(e => e.requestId), ['second'])
  assert.equal((await journal.load('session')).status, 'completed')
})

test('checkpoint, refusal cleanup and bare 429 retry in place before a single accepted generation', async t => {
  const waits = fakeWait(t)
  const writes = [], posts = [], hints = [], resets = []
  const result = await ChatService.chat({
    ...managed, onOperationPending: value => hints.push(value),
    trackOperation: async id => {
      writes.push(id)
      if (writes.length === 1 || writes.length === 3) throw new Error('disk busy')
    },
    requestTransport: async (_, init) => {
      posts.push([init.method, key(init), writes.length])
      return posts.length === 1 ? new Response(null, { status: 429, headers: { 'Retry-After': '37' } }) : answer('ok')
    }
  }, [], undefined, undefined, undefined, undefined, undefined, retry => resets.push(retry))
  const id = writes[0]
  assert.ok(id)
  assert.equal(result.content, 'ok')
  assert.deepEqual(writes, [id, id, null, null, id])
  assert.deepEqual(posts, [['POST', id, 2], ['POST', id, 5]])
  assert.deepEqual(waits, [15000, 15000, 37000])
  assert.deepEqual(hints, [false])
  assert.deepEqual(resets, [])
})

test('Stop interrupts a failing journal before dispatch and ownership conflicts never retry', async () => {
  for (const conflict of [false, true]) {
    const stop = new AbortController()
    let writes = 0, calls = 0, waits = 0
    await assert.rejects(ChatService.chat({
      ...managed, onOperationPending: () => { waits++; stop.abort() },
      trackOperation: async () => {
        writes++
        throw Object.assign(new Error('stale'), { permanent: conflict })
      },
      requestTransport: async () => { calls++; return answer('bad') }
    }, [], undefined, undefined, undefined, undefined, stop.signal), conflict ? /stale/ : /Cancelled by user/)
    assert.deepEqual([writes, calls, waits], [1, 0, conflict ? 0 : 1])
  }
})

test('empty result, nested provider 4xx and malformed tool batches use the original GET only', async t => {
  fakeWait(t)
  for (const failure of [
    () => answer(''),
    () => new Response(text('При') + frame({ error: { code: 'invalid_request_error', status: 400 } })),
    () => Response.json({ choices: [{ message: { tool_calls: [{ function: { name: 'write_file', arguments: '{}' } }] } }] })
  ]) {
    const calls = [], chunks = [], hints = [], saved = []
    let saves = 0
    const result = await ChatService.chat({
      ...managed, turnRecovery: true, trackOperation: async id => saved.push(id),
      onOperationPending: value => hints.push(value),
      beforeOperationRecovery: async () => { if (!saves++) throw new Error('temporary write failure') },
      requestTransport: async (_, init) => {
        calls.push([init.method, key(init)])
        if (calls.length === 1) return failure()
        if (calls.length === 2) return Response.json({})
        if (calls.length === 3) return new Response(null, { status: 409 })
        if (calls.length === 4) return Response.json({ status: 'confirmed', turn: {
          text: '', finishReason: 'tool_calls', toolCalls: [{ id: 'x', name: 'write_file', argumentsJson: '{' }]
        } })
        return Response.json({ status: 'confirmed', answer: 'Привет' })
      }
    }, [], undefined, value => chunks.push(value))
    assert.equal(result.content, 'Привет')
    assert.deepEqual(result.toolCalls, [])
    assert.equal(chunks.join(''), result.content)
    assert.deepEqual(hints, [false])
    assert.equal(saved.length, 1)
    assert.deepEqual(calls, ['POST','GET','GET','GET','GET'].map(method => [method, saved[0]]))
    if (chunks[0] === 'При') assert.equal(saves, 2)
  }
})

test('a late receipt stays on the original operation through explicit wait instructions', async t => {
  const waits = fakeWait(t)
  const calls = [], chunks = []
  const result = await ChatService.chat({
    ...managed, trackOperation: async () => {},
    requestTransport: async (_, init) => {
      calls.push([init.method, key(init)])
      if (calls.length === 1) return new Response(text('Часть '))
      if (calls.length === 2) return Response.json({ status: 'released', charge_nano: 0, settled: 1,
        retrySafe: true, next_action: 'wait', retryAfterMs: 20000 })
      if (calls.length === 3) return Response.json({ status: 'confirmed', next_action: 'wait' }, { headers: { 'Retry-After': '35' } })
      return Response.json({ status: 'confirmed', answer: 'Часть ответа' })
    }
  }, [], undefined, value => chunks.push(value))
  assert.equal(result.content, 'Часть ответа')
  assert.deepEqual(chunks, ['Часть ', 'ответа'])
  assert.deepEqual(calls, ['POST','GET','GET','GET'].map(method => [method, calls[0][1]]))
  assert.deepEqual(waits, [20000, 35000])
})

test('an explicit cache miss may recur before admission without changing the generation key', async t => {
  const waits = fakeWait(t)
  const calls = []
  const result = await ChatService.chat({
    ...managed, trackOperation: async () => {},
    requestTransport: async (_, init) => {
      calls.push([init.method, key(init)])
      if (calls.length <= 2) return Response.json({ error: { code: 'cache_miss' } }, { status: 409 })
      return answer('Готово')
    }
  }, [])
  assert.equal(result.content, 'Готово')
  assert.deepEqual(calls, Array(3).fill(['POST', calls[0][1]]))
  assert.deepEqual(waits, [15000, 15000])
})

test('a failed refusal cleanup does not hide a genuine limit or delay the top-up prompt', async t => {
  const waits = fakeWait(t)
  let posts = 0, cleared = 0
  const { journal, events, run } = await fixture(t, async () => {
    posts++
    return Response.json({ error: { code: 'quota_exhausted' } }, { status: 429 })
  })
  const original = journal.updateProgress.bind(journal)
  journal.updateProgress = async (id, progress, ...args) => {
    if (progress.pendingOperation === null && !progress.fundingPause && !cleared++) throw new Error('disk full')
    return original(id, progress, ...args)
  }
  await run('Ответь')
  assert.equal(posts, 1)
  assert.ok(cleared)
  assert.deepEqual(waits, [])
  const saved = await journal.load('session')
  assert.equal(saved.pendingOperation, undefined)
  assert.ok(saved.fundingPause)
  assert.equal(events.find(e => e.type === 'error').topUp, 'subscription')
})

test('failed funding checkpoint preserves the exhausted limit and never resends', async t => {
  const waits = fakeWait(t)
  const { journal, events, run } = await fixture(t, async (_, init) => {
    assert.equal(init.method, 'POST')
    return Response.json({ error: 'quota_exhausted' }, { status: 429 })
  })
  const original = journal.updateProgress.bind(journal)
  let failures = 0
  journal.updateProgress = async (id, progress, ...args) => {
    if (progress.fundingPause) {
      failures++
      throw new Error('disk full')
    }
    return original(id, progress, ...args)
  }
  await run('Ответь')
  assert.equal(failures, 1)
  assert.deepEqual(waits, [])
  assert.equal(events.filter(e => e.type === 'error').length, 1)
  assert.equal(events.find(e => e.type === 'error').topUp, 'subscription')
  assert.ok(!events.some(e => e.type === 'operation_wait' || e.fundingPaused))
})

test('quota and balance are terminal even when the error is in a successful stream or an atypical 429', async t => {
  const waits = fakeWait(t)
  for (const code of ['quota_exhausted', 'insufficient_quota', 'billing_limit_exceeded', 'insufficient_balance', 'context_budget_exceeded']) {
    for (const stream of [false, true]) {
      const methods = []
      await assert.rejects(ChatService.chat({
        ...managed, requestTransport: async (_, init) => {
          methods.push(init.method)
          return stream ? new Response(frame({ error: { code } })) : Response.json({ code }, { status: 429 })
        }
      }, []), error => error.code === code && /лимит|баланс/i.test(error.message))
      assert.deepEqual(methods, ['POST'])
    }
  }
  assert.deepEqual(waits, [])
})

test('interactive external chat survives a long Retry-After and more than five interrupted attempts', async t => {
  const waits = fakeWait(t)
  const resets = []
  let posts = 0
  const result = await ChatService.chat({
    authMode: 'guest', model: 'test', onOperationPending: () => {},
    requestTransport: async () => {
      if (++posts === 1) return new Response(null, { status: 503, headers: { 'Retry-After': '180' } })
      if (posts < 7) return new Response(text('draft'))
      return answer('draft completed')
    }
  }, [], undefined, undefined, undefined, undefined, undefined, retry => resets.push(retry.attempt))
  assert.equal(result.content, 'draft completed')
  assert.deepEqual(resets, [2,3,4,5,6,7])
  assert.deepEqual(waits, [180000,15000,15000,15000,15000,15000])
})

test('Native only reconnects after an explicit temporary rejection, on its own route with the same key', async t => {
  const waits = fakeWait(t)
  const calls = []
  const id = 'zipply-native-test'
  const result = await ChatService.chat({
    ...managed, model: id, cacheAccount: 'owner', billing: undefined,
    native: { id, maxOutput: 512, tier: 'priority', tools: false, allowFlex: false },
    requestTransport: async (url, init) => {
      calls.push([url, key(init)])
      if (calls.length === 1) return Response.json({ error: { code: 'native_offline' } }, { status: 503 })
      const stream = text('ok') + frame({ choices: [{ finish_reason: 'stop' }], usage: { total_tokens: 4 } }) + 'data: [DONE]\n\n'
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    }
  }, [])
  assert.equal(result.content, 'ok')
  assert.deepEqual(waits, [15000])
  assert.deepEqual(calls, Array(2).fill([managed.baseUrl + '/native/chat/completions', calls[0][1]]))
})
