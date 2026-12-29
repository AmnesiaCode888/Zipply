const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const Module = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { buildSync } = require('esbuild')

const mod = new Module(path.resolve(__dirname, 'message-recovery-fixture.cjs'), module)
mod.filename = mod.id
mod.paths = module.paths
mod._compile(buildSync({
  stdin: { resolveDir: path.resolve(__dirname, '../src/main'), contents: [
    'export * from "./services/AgentRunService.ts"',
    'export * from "./ipc/AgentInteractionBroker.ts"',
    'export * from "./agent/core/RunJournal.ts"'
  ].join('\n') },
  platform: 'node', bundle: true, format: 'cjs', packages: 'external', write: false
}).outputFiles[0].text, mod.filename)
const { AgentRunService, AgentInteractionBroker, RunJournalStore } = mod.exports

const fact = 'Файл уже проверен.'
const partial = 'Новый результат'
const full = partial + ' целиком'
const operation = 'operation-before-interruption'
const baseUrl = 'https://example.test/api/code'

async function recover(t, answer, partialText = partial, { legacy = false } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-message-recovery-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const journal = new RunJournalStore(dir)
  const goal = 'Проверь файл и напиши результат.'
  const history = [
    { role: 'user', content: goal },
    { role: 'assistant', content: '', tool_calls: [{ type: 'function', id: 'report', function: {
      name: 'stage_message', arguments: JSON.stringify({ action: 'message', message: fact, target: 'new_message' })
    } }] },
    { role: 'tool', name: 'stage_message', tool_call_id: 'report', content: 'ok {"delivery":"published","outcome":"reported"}',
      publication: { itemId: 'r1:report', roundId: 'r1', delivery: 'published', outcome: 'reported', relatedActionIds: [] } }
  ]
  const taskState = { goal, constraints: [], acceptanceCriteria: [], confirmedFacts: [], nextStep: '',
    stageSnapshot: { lastItems: ['r1:report'], failures: [], actions: [], ...(!legacy && { reports: [{ text: fact }] }) } }
  const sessionId = 'chat'
  await journal.startRun({ runId: 'original', requestId: 'first', sessionId, agentId: 'zipply',
    workspacePath: dir, history, taskState })
  await journal.updateProgress(sessionId, { pendingOperation: operation, partialText }, 'original')
  await journal.finishRun(sessionId, 'interrupted', undefined, undefined, 'original')
  const record = await journal.load(sessionId)
  assert.ok(journal.isResumable(record))
  const events = [], calls = []
  const sender = { id: 8, isDestroyed: () => false, once() {}, removeListener() {},
    send(_, event) { events.push(event) } }
  const service = new AgentRunService(new AgentInteractionBroker(), { getChatConfig: () => ({
    model: 'test', authMode: 'zipply', baseUrl,
    requestTransport: async (url, init) => {
      calls.push([init.method, String(url), init.headers['Idempotency-Key']])
      if (init.method !== 'GET') return new Response(null, { status: 400 })
      return Response.json({ status: 'confirmed', answer })
    }
  }) }, journal)
  // Match the explicit resume path in AgentIpcHandler, including its restored task state.
  await service.execute(sender, { sessionId, requestId: 'resume', history: record.history,
    settings: { workspacePath: dir, taskState: record.taskState },
    resume: { record, reconciliation: await journal.reconcileDiskState(record) } })
  assert.deepEqual(calls, [['GET', baseUrl + '/operation', operation]])
  assert.equal(events.some(e => e.type === 'assistant_message'), false)
  return { events, history, final: await journal.load(sessionId) }
}

for (const [scenario, prefix, missing] of [
  ['only emits the missing suffix', partial, [' целиком']],
  ['emits no empty token for a complete prefix', full, []],
  ['emits only new information for an empty prefix', '', [full]]
]) {
  test('managed recovery skips the delivered paragraph and ' + scenario, async t => {
    const { events, history, final } = await recover(t, fact + '\n\n' + full, prefix)
    assert.deepEqual(events.filter(e => e.type === 'error'), [])
    assert.deepEqual(events.filter(e => e.type === 'token').map(e => e.content), missing)
    assert.equal(events.filter(e => e.type === 'done').length, 1)
    const reply = { role: 'assistant', content: full }
    const updates = events.filter(e => e.type === 'history')
    assert.equal(updates.length, 1)
    assert.deepEqual(updates[0].messages.filter(m => m.name !== 'zipply_context_snapshot'), [reply])
    assert.deepEqual(final.history, [...history, reply])
    assert.equal(final.partialText, undefined)
    assert.equal(final.pendingOperation, undefined)
    assert.equal(final.status, 'completed')
  })
}

test('managed recovery leaves a legacy answer intact when no reports were saved', async t => {
  const raw = fact + '\n\n' + full
  const { events, history, final } = await recover(t, raw, '', { legacy: true })
  assert.deepEqual(events.filter(e => e.type === 'token').map(e => e.content), [raw])
  assert.deepEqual(final.history, [...history, { role: 'assistant', content: raw }])
  assert.equal(final.partialText, undefined)
  assert.equal(final.pendingOperation, undefined)
  assert.equal(final.status, 'completed')
})

test('managed recovery respects a prefix that was already shown with the original report', async t => {
  const raw = fact + '\n\n' + full
  const { events, history, final } = await recover(t, raw, fact + '\n\n' + partial)
  assert.deepEqual(events.filter(e => e.type === 'token').map(e => e.content), [' целиком'])
  assert.deepEqual(final.history, [...history, { role: 'assistant', content: raw }])
  assert.equal(final.status, 'completed')
})

test('managed recovery retains a canonical answer when its entire text was already published', async t => {
  const { events, history, final } = await recover(t, fact, '')
  assert.deepEqual(events.filter(e => e.type === 'error' || e.type === 'token'), [])
  assert.equal(events.filter(e => e.type === 'done').length, 1)
  assert.deepEqual(final.history, [...history, { role: 'assistant', content: fact }])
  assert.equal(final.partialText, undefined)
  assert.equal(final.pendingOperation, undefined)
  assert.equal(final.status, 'completed')
})

test('managed recovery rejects an incompatible visible prefix and keeps the pending operation', async t => {
  const { events, history, final } = await recover(t, fact + '\n\nСовсем другой ответ')
  assert.deepEqual(events.filter(e => ['token', 'answer_committed', 'history', 'done'].includes(e.type)), [])
  const errors = events.filter(e => e.type === 'error')
  assert.equal(errors.length, 1)
  assert.match(errors[0].message, /отличается от показанного текста/)
  assert.equal(errors[0].pendingOperation, true)
  assert.equal(final.pendingOperation, operation)
  assert.equal(final.partialText, partial)
  assert.deepEqual(final.history, history)
  assert.equal(final.status, 'error')
})
