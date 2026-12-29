const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

const mod = new Module(path.resolve('compaction-budget.cjs'), module)
mod.filename = mod.id
mod.paths = module.paths
mod._compile(buildSync({
  stdin: { contents: ['index', 'core/RunBudget', 'core/CompactionSummary', 'core/RunJournal']
    .map(name => 'export * from "./src/main/agent/' + name + '.ts"').join('\n'), resolveDir: process.cwd() },
  bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external'
}).outputFiles[0].text, mod.filename)
const { AgentRunner, ChatService, RunBudget, ContextCompactor: C, SummaryBudgetExceeded, summaryGenerationLimit } = mod.exports
const handoff = ['Objective', 'Requirements', 'Decisions', 'Work State', 'Next Move', 'Relevant Files', 'Important Context']
  .map(title => '## ' + title + '\nRetain the latest correction.').join('\n')
const agent = { id: 'zipply', getTools: () => [], getHandler: () => undefined }
const history = [
  { role: 'user', content: 'Keep the original file.' }, { role: 'assistant', content: 'Observed the first version.' },
  { role: 'user', content: 'Use only the corrected value.' }
]
const reply = (content, total_tokens = 20) =>
  Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: { total_tokens } })
async function run(options, handler, messages = history) {
  const calls = [], events = [], checkpoints = []
  await AgentRunner.run(agent, structuredClone(messages), {
    model: 'test', stream: false, retryBaseDelayMs: 0, maxAttempts: 2, maxHistoryMessages: 2, ...options,
    onRunCheckpoint: async cp => checkpoints.push(cp),
    requestTransport: async (_, init) => {
      const body = init.body && JSON.parse(init.body)
      const type = init.method === 'GET' ? 'GET' : body.messages[0].content.includes('## Objective') ? 'summary' : 'primary'
      calls.push({ type, body })
      return handler ? handler(type, calls) : reply(type === 'summary' ? handoff : 'Done.')
    }
  }, e => events.push(e), AbortSignal.timeout(5000))
  const summary = events.find(e => e.type === 'run_summary').summary
  return { calls, methods: calls.map(c => c.type), checkpoints, events, summary, usage: summary.usage }
}

test('summary slots are shared across the tree while token reservations stay with their owners', () => {
  assert.equal(summaryGenerationLimit(undefined), undefined)
  assert.equal(summaryGenerationLimit(18), 6)
  const root = new RunBudget({ maxTokens: 10_000, summaryGenerationLimit: 2 })
  const child = root.tryReserveChild(4000)
  const sibling = root.tryReserveChild(5000)
  assert.equal(root.summaryRoom(700), 300)
  const one = child.budget.summaryRequest('context', 2200, 1000, 800)
  one.beforeGeneration('admission')
  assert.equal(root.getTreeUsage().compaction, undefined)
  one.beforeGeneration('dispatch')
  assert.equal(root.summaryRoom(700), 300)
  assert.equal(sibling.budget.summaryRoom(2000), 3000)
  assert.equal(child.budget.summaryRoom(800), 0)
  const two = root.summaryRequest('history', 200, 150, 700)
  assert.throws(() => two.beforeGeneration('dispatch'), SummaryBudgetExceeded)
  assert.equal(root.canSummarize, true)
  one.release()
  one.release()
  sibling.release()
  two.beforeGeneration('dispatch')
  assert.equal(root.summaryRoom(700), 4950)
  assert.equal(child.budget.canSummarize, false)
  assert.throws(() => one.beforeGeneration('admission'), SummaryBudgetExceeded)
  two.release()
  child.release()
  assert.equal(root.remainingTokens(), 10_000)
  const snapshot = root.getTreeUsage()
  assert.deepEqual(snapshot.compaction, { context: 1, history: 1, requests: 2, blockedCount: 1, blockedTokens: 1 })
  snapshot.compaction.requests = 0
  assert.equal(root.canSummarize, false)
})

test('a malformed handoff consumes one slot, not the only working round, and the original journal survives', async () => {
  const { calls, methods, summary, usage, checkpoints } = await run(
    { summaryGenerationLimit: 1, runLimits: { rounds: 1 } }, type => reply(type === 'summary' ? 'incomplete' : 'Done.'))
  assert.equal(summary.reason, 'completed', summary.message)
  assert.deepEqual(methods, ['summary', 'primary'])
  assert.equal(summary.rounds, 1)
  assert.deepEqual(usage.generationCounts, { summary: 1, primary: 1 })
  assert.equal(usage.compaction.requests, 1)
  assert.equal(usage.compaction.history, 1)
  assert.equal(usage.compaction.blockedCount, 1)
  assert.equal(usage.compaction.local, 1)
  const sent = JSON.stringify(calls[1].body.messages)
  assert.match(sent, /Keep the original file/)
  assert.match(sent, /Use only the corrected value/)
  assert.equal((sent.match(/<agent_task_state_json>/g) ?? []).length, 1)
  assert.ok(checkpoints.at(-1).history.some(m => m.content === history[1].content))
})

test('managed checkpoint and recovered GET are one dispatch, an explicitly rejected retry is two', async () => {
  const options = { authMode: 'zipply', billing: { id: 'ab', source: 'balance' },
    baseUrl: 'https://example.test/api/code', reasoningEffort: 'none' }
  const recovered = await run({ ...options, summaryGenerationLimit: 1 }, type => type === 'summary'
    ? new Response(null, { status: 502 }) : type === 'GET'
      ? Response.json({ status: 'confirmed', answer: handoff }) : reply('Done.'))
  assert.equal(recovered.summary.reason, 'completed', recovered.summary.message)
  assert.deepEqual(recovered.methods, ['summary', 'GET', 'primary'])
  assert.equal(recovered.usage.compaction.requests, 1)
  assert.equal(recovered.usage.generationCounts.summary, 1)
  assert.match(JSON.stringify(recovered.calls.at(-1).body.messages), /Retain the latest correction/)
  const retried = await run({ ...options, summaryGenerationLimit: 2 }, (type, calls) => calls.length === 1
    ? Response.json({ error: { message: 'Reasoning cannot be disabled' } }, { status: 400 })
    : reply(type === 'summary' ? handoff : 'Done.'))
  assert.deepEqual(retried.methods, ['summary', 'summary', 'primary'])
  assert.equal(retried.usage.compaction.requests, 2)
  assert.equal(retried.usage.generationCounts.summary, 1)
})

test('a concurrent debit during a managed checkpoint cancels the unsent operation without taking a slot', async () => {
  const budget = new RunBudget({ maxTokens: 1000, summaryGenerationLimit: 1 })
  const attempt = budget.summaryRequest('history', 250, 150, 300)
  const keys = []
  let posts = 0
  await assert.rejects(ChatService.chat({
    model: 'test', stream: false, authMode: 'zipply', maxTokens: 150,
    beforeGeneration: attempt.beforeGeneration,
    trackOperation: async key => {
      keys.push(key)
      if (key) budget.recordUsage({ totalTokens: 400, promptTokens: 300, completionTokens: 100 }, undefined, 'primary')
    },
    requestTransport: async () => { posts++; return reply('Unexpected.') }
  }, history), SummaryBudgetExceeded)
  attempt.release()
  assert.ok(keys[0])
  assert.deepEqual(keys.slice(1), [null])
  assert.equal(posts, 0)
  assert.equal(budget.canSummarize, true)
  assert.deepEqual(budget.getTreeUsage().compaction, { blockedTokens: 1 })
  assert.equal(budget.remainingTokens(), 600)
})

test('Stop during the checkpoint clears the operation and does not count an unsent summary', async () => {
  const stop = new AbortController()
  const budget = new RunBudget({ summaryGenerationLimit: 1 })
  const request = budget.summaryRequest('context', 350, 200, 300)
  const keys = [], methods = []
  await assert.rejects(ChatService.chat({
    model: 'test', authMode: 'zipply', beforeGeneration: request.beforeGeneration,
    trackOperation: async key => { keys.push(key); if (key) stop.abort() },
    requestTransport: async (_, init) => methods.push(init.method)
  }, history, undefined, undefined, undefined, undefined, stop.signal), /Cancelled/)
  request.release()
  assert.ok(keys[0])
  assert.deepEqual(keys.slice(1), [null])
  assert.deepEqual(methods, [])
  assert.equal(budget.getTreeUsage().compaction, undefined)
  assert.equal(budget.canSummarize, true)
})

test('a provider-specific higher output ceiling cannot spend the reserved answer', async () => {
  const budget = new RunBudget({ maxTokens: 3000 })
  const attempt = budget.summaryRequest('forced', 300, 500, 300)
  let posts = 0
  await assert.rejects(ChatService.chat({
    model: 'test', apiMode: 'anthropic_messages', stream: false, reasoningEffort: 'low', maxTokens: 500,
    beforeGeneration: attempt.beforeGeneration,
    requestTransport: async () => { posts++; return reply('Unexpected.') }
  }, history), SummaryBudgetExceeded)
  attempt.release()
  assert.equal(posts, 0)
  assert.equal(budget.remainingTokens(), 3000)
})

test('discarded summary replies consume quota and tokens once, while a saved chunk costs no slot', async () => {
  const first = await run({ summaryGenerationLimit: 2 }, (type, calls) => calls.length === 1
    ? reply('', 45) : reply(type === 'summary' ? handoff : 'Done.'))
  assert.deepEqual(first.methods, ['summary', 'summary', 'primary'])
  assert.deepEqual(first.usage.generationCounts, { discarded: 1, summary: 1, primary: 1 })
  assert.equal(first.usage.summaryTokens, 65)
  assert.equal(first.usage.totalTokens, 85)
  assert.equal(first.usage.compaction.requests, 2)
  const saved = first.checkpoints.find(cp => cp.compactionSummaries)?.compactionSummaries
  assert.ok(saved)
  const second = await run({ summaryGenerationLimit: 0, compactionSummaries: saved })
  assert.deepEqual(second.methods, ['primary'])
  assert.match(JSON.stringify(second.calls[0].body.messages), /Retain the latest correction/)
  assert.equal(second.usage.compaction.requests, undefined)
  assert.equal(second.usage.compaction.applied, 1)
})

for (const legacy of [false, true]) {
  test('journal restores paid chunks across a changed token balance, legacy=' + legacy, async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-chunks-'))
    t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }))
    const prior = [history[0], { role: 'assistant', content: 'xxx'.repeat(9000) }, history[2]]
    const first = await run({ contextLength: 10_000, runLimits: legacy ? {} : { tokens: 5000 },
      authMode: 'zipply', billing: { id: 'ab', source: 'balance' } }, undefined, prior)
    assert.equal(first.summary.reason, 'completed', first.summary.message)
    const pending = first.checkpoints.findLast(cp => cp.pendingSummary && cp.pendingOperation)
    const saved = first.checkpoints.findLast(cp => cp.compactionSummaries)
    assert.ok(Object.keys(saved.compactionSummaries).length > 1)
    assert.equal(pending.compactionChunkTokens, saved.compactionChunkTokens)
    const store = new mod.exports.RunJournalStore(dir)
    const base = { workspacePath: dir, sessionId: 'chat', agentId: 'zipply', requestId: 'request',
      history: prior, taskState: pending.taskState }
    await store.startRun({ ...base, runId: 'first' })
    if (legacy) delete pending.compactionChunkTokens
    await store.updateProgress('chat', pending, 'first')
    await store.finishRun('chat', 'interrupted', undefined, undefined, 'first')
    const next = await store.startRun({ ...base, runId: 'second', resumeRunId: 'first' })
    assert.equal(next.compactionChunkTokens, legacy ? undefined : saved.compactionChunkTokens)
    await store.updateProgress('chat', { pendingOperation: null, compactionSummaries: saved.compactionSummaries }, 'second')
    const record = await store.load('chat')
    const resumed = await run({ contextLength: 10_000, runLimits: { tokens: legacy ? 5000 : 20_000 },
      summaryGenerationLimit: 0, compactionSummaries: record.compactionSummaries,
      compactionChunkTokens: record.compactionChunkTokens }, undefined, prior)
    assert.equal(resumed.summary.reason, 'completed', resumed.summary.message)
    assert.deepEqual(resumed.methods, ['primary'])
    assert.match(JSON.stringify(resumed.calls[0].body.messages), /Retain the latest correction/)
    await store.updateProgress('chat', { compactionSummaries: null }, 'second')
    assert.equal((await store.load('chat')).compactionChunkTokens, undefined)
  })
}

test('a reserved working answer suppresses a summary without raising the public token limit', async () => {
  const { methods, usage, summary } = await run({ runLimits: { rounds: 1, tokens: 650 } })
  assert.deepEqual(methods, ['primary'])
  assert.equal(usage.compaction.blockedTokens, 1)
  assert.equal(usage.totalTokens, 20)
  assert.equal(summary.reason, 'completed')
  const oversized = [history[0], { role: 'assistant', content: 'prior'.repeat(8000) }, history[2]]
  for (const [options, expected, counter] of [
    [{ summaryGenerationLimit: 0 }, 'incomplete', 'blockedCount'],
    [{ runLimits: { tokens: 650 } }, 'limit_tokens', 'blockedTokens']
  ]) {
    const failed = await run({ ...options, contextLength: 10_000 }, undefined, oversized)
    assert.deepEqual(failed.methods, [])
    assert.equal(failed.summary.reason, expected)
    assert.match(failed.summary.message, /История сохранена/)
    assert.equal(failed.usage.compaction[counter], 1)
  }
})

test('temporary tool masking retains every message pair, current rules, resume note and corrections', async () => {
  const state = { goal: 'Original request', constraints: ['No writes'], acceptanceCriteria: ['npm test'],
    confirmedFacts: [], nextStep: 'Read only', userCorrections: ['New correction'] }
  const messages = [
    { role: 'system', content: 'System rules' },
    { role: 'user', name: C.RUNTIME_CONTEXT_NAME, content: 'Project rules\n<agent_task_state_json>{"goal":"obsolete"}</agent_task_state_json>' },
    { role: 'user', content: 'Original request' },
    { role: 'user', name: C.SYSTEM_REMINDER_NAME, content: '<state_delta>\n{"goal":"obsolete"}\n</state_delta>' },
    { role: 'user', name: C.RESUME_CONTEXT_NAME, content: 'Keep existing changes' },
    ...['a', 'b'].flatMap(id => [
      { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'tool', name: 'read_file', tool_call_id: id, content: id === 'a' ? 'first'.repeat(1800) : 'recent result' }
    ]),
    { role: 'user', content: 'New correction' }
  ]
  const original = JSON.stringify(messages)
  const { local, messages: projection } = await C.compactForRequest(messages, { taskState: state,
    maxHistoryMessages: 2, contextLength: 2000, summarize: async () => { throw new SummaryBudgetExceeded('blockedCount') } })
  assert.equal(local, true)
  assert.ok(C._estimateTokens(projection) <= 1600)
  assert.equal(JSON.stringify(messages), original)
  assert.deepEqual(projection.flatMap(m => m.tool_calls?.map(c => c.id) ?? []), ['a', 'b'])
  assert.deepEqual(projection.filter(m => m.role === 'tool').map(m => m.tool_call_id), ['a', 'b'])
  assert.match(projection.find(m => m.role === 'tool').content, /^\[masked/)
  const serialized = JSON.stringify(projection)
  for (const text of ['System rules', 'Project rules', 'Original request', 'No writes', 'npm test',
    'Keep existing changes', 'recent result', 'New correction']) assert.ok(serialized.includes(text))
  assert.ok(!serialized.includes('obsolete'))
  assert.equal((serialized.match(/<agent_task_state_json>/g) ?? []).length, 1)
  assert.deepEqual(projection.at(-1), messages.at(-1))
})

test('model pressure, provider-forced compression and background work have independent counters', async () => {
  const prior = [history[0], { role: 'assistant', content: 'abc'.repeat(7800) }, history[2]]
  const pressure = await run({ maxHistoryMessages: 0, contextLength: 10_000 }, undefined, prior)
  assert.equal(pressure.summary.reason, 'completed', pressure.summary.message)
  assert.equal(pressure.usage.compaction.context, pressure.usage.compaction.requests)
  assert.ok(pressure.usage.compaction.beforeTokens > pressure.usage.compaction.afterTokens)
  const forced = await run({ maxHistoryMessages: 0, contextLength: 50_000 },
    (type, calls) => calls.length === 1 ? Response.json({ error: { message: 'context length exceeded' } }, { status: 400 })
      : reply(type === 'summary' ? handoff : 'Done.'), prior)
  assert.deepEqual(forced.methods, ['primary', 'summary', 'primary'])
  assert.equal(forced.usage.compaction.forced, 1)
  assert.equal(forced.usage.compaction.applied, 1)
  const warm = [...history.slice(0, 2), ...prior]
  const baseline = await run({ maxHistoryMessages: 0, contextLength: 50_000 }, undefined, warm)
  const input = baseline.events.find(e => e.type === 'context_status').estimatedTokens
  const options = { maxHistoryMessages: 0, contextLength: Math.ceil(input / (0.8 * 0.85)) }
  const background = await run(options, async type => {
    if (type === 'primary') await new Promise(resolve => setImmediate(resolve))
    return reply(type === 'summary' ? handoff : 'Done.')
  }, warm)
  assert.equal(background.usage.compaction.background, 1)
  assert.equal(background.usage.generationCounts.primary, 1)
  assert.equal(background.usage.generationCounts.summary, 1)
  assert.deepEqual((await run({ ...options, runLimits: { tokens: 100_000 } }, undefined, warm)).methods, ['primary'])
  assert.deepEqual((await run({ ...options, authMode: 'zipply' }, undefined, warm)).methods, ['primary'])
})
