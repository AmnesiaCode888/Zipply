const { test } = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { buildSync } = require('esbuild')
const root = path.resolve(__dirname, '..')
const bundle = new Module(path.join(root, 'messages.cjs'), module)
bundle.filename = bundle.id
bundle.paths = module.paths
bundle._compile(buildSync({
  stdin: { contents: ['index', 'core/Blackboard', 'core/RunStages', 'core/PlanProgress', 'services/chat/responsesProtocol',
    '../services/PerformanceSamples']
    .map(name => 'export * from "./src/main/agent/' + name + '.ts"').join('\n'), resolveDir: root },
  write: false, platform: 'node', bundle: true, packages: 'external', format: 'cjs'
}).outputFiles[0].text, bundle.filename)
const { AgentRunner, ZipplyAgent, ChatService, buildResponsesBody, summaryTranscript, RunStages } = bundle.exports

const item = (phase, text, id = phase) => ({ type: 'message', id, role: 'assistant', phase, content: [{ type: 'output_text', text }] })
const call = (name, args, id = name) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
const start = call('stage_message', { action: 'start', message: 'Inspect' })
const fail = call('read_file', { path: 'a.txt' })
const finish = call('stage_message', { action: 'finish', message: 'File is fine' })
const sse = (...events) => new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
  { headers: { 'content-type': 'text/event-stream' } })

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-msg-'))
  await fs.writeFile(path.join(dir, 'b.txt'), 'second')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return async (script, config = {}, goal = 'Inspect data', observe = () => {}) => {
    const events = [], requests = []
    const agent = new ZipplyAgent()
    const writer = Object.create(agent.getHandler('write_file'))
    let cp, effects = 0
    writer.execute = async () => { effects++; return { formattedContent: 'mock', success: true } }
    agent.addTool(writer)
    const requestTransport = async (_, options) => {
      const turn = requests.push(JSON.parse(options.body))
      const next = typeof script === 'function' ? script(requests.at(-1), turn) : script[turn - 1]
      if (next instanceof Response) return next
      return Response.json({ choices: [{ message: next ? { tool_calls: next } : { content: 'Final.' } }] })
    }
    await AgentRunner.run(agent, [{ role: 'user', content: goal }], {
      workspacePath: dir, model: 'test', accessMode: 'automatic', maxAttempts: 1, stream: false, runLimits: { rounds: 8 },
      onRunCheckpoint: async value => { cp = value }, requestTransport, ...config
    }, event => { observe(event); events.push(event) })
    return { events, requests, cp, effects, summary: events.find(e => e.type === 'run_summary').summary }
  }
}

for (const apiMode of ['chat_completions', 'responses', 'anthropic_messages']) {
  for (const stream of [false, true]) {
    test('duplicate and missing call IDs prevent every effect in ' + apiMode + ' stream=' + stream, async t => {
      const run = await fixture(t)
      for (const id of ['a', '']) {
        const input = [{ id: 'a', path: 'one.txt' }, { id, path: 'two.txt' }]
        const writes = input.map(({ id, path }) => call('write_file', { path, content: 'mock' }, id))
        let wire
        if (apiMode === 'responses') {
          const output = writes.map((c, i) => ({ type: 'function_call', id: 'fc_' + i, call_id: c.id, ...c.function }))
          const response = { status: 'completed', output }
          wire = stream ? sse(...output.map((item, output_index) => ({ type: 'response.output_item.added', item, output_index })),
            { type: 'response.completed', response }) : Response.json(response)
        } else if (apiMode === 'anthropic_messages') {
          const content = input.map(({ id, path }) => ({ type: 'tool_use', id, name: 'write_file', input: { path, content: 'mock' } }))
          wire = stream ? sse(...content.map((content_block, index) => ({ type: 'content_block_start', index, content_block })),
            { type: 'message_delta', delta: { stop_reason: 'tool_use' } }, { type: 'message_stop' })
            : Response.json({ content, stop_reason: 'tool_use' })
        } else {
          wire = stream ? sse({ choices: [{ delta: { tool_calls: writes.map((c, index) => ({ ...c, index })) }, finish_reason: 'tool_calls' }] }) : [start, ...writes]
        }
        const { summary, effects, events } = await run([wire], { apiMode, stream })
        assert.equal(effects, 0)
        assert.match(summary.message, /ID/)
        assert.equal(events.some(e => e.type === 'stage_start' || e.type === 'tool_start'), false)
      }
    })
  }
}

test('repeated provider IDs across rounds get separate local execution IDs and matching results', async t => {
  const run = await fixture(t)
  const { events, cp } = await run([[fail], [fail]])
  const ids = type => events.filter(e => e.type === type).map(e => e.callId)
  assert.equal(new Set(ids('tool_start')).size, 2)
  assert.deepEqual(ids('tool_start'), ids('tool_result'))
  assert.deepEqual(cp.history.filter(m => m.role === 'tool').map(m => m.tool_call_id), ['read_file', 'read_file'])
})

for (const stream of [false, true]) {
  const send = output => stream
    ? sse(...output.flatMap((message, output_index) => message.type === 'function_call' ? [
        { type: 'response.output_item.added', output_index, item: { ...message, arguments: '' } },
        { type: 'response.function_call_arguments.delta', output_index, item_id: message.id, delta: message.arguments },
        { type: 'response.output_item.done', output_index, item: message }
      ] : [
        { type: 'response.output_item.added', output_index, item: { ...message, content: [] } },
        { type: 'response.output_text.delta', output_index, delta: message.content[0].text },
        { type: 'response.output_item.done', output_index, item: message }
      ]), { type: 'response.completed', response: { status: 'completed', output } })
    : Response.json({ status: 'completed', output })
  const config = { stream, apiMode: 'responses' }
  const note = item('commentary', 'Looking now.')
  const answer = item('final_answer', 'Found it.')
  test('phases and savedReplay preserve commentary without mixing into final, stream=' + stream, async t => {
    const run = await fixture(t)
    const result = await run([send([note, answer])], config)
    assert.equal(result.summary.taskOutcome, 'answered')
    assert.deepEqual(result.events.filter(e => e.type === 'answer_committed').map(e => e.content), ['Found it.'])
    assert.equal(result.events.find(e => e.type === 'answer_committed').itemId, result.cp.history.at(-1).itemId)
    const clean = ChatService.sanitizeMessages(result.cp.history, config)
    const replay = buildResponsesBody('test', clean, undefined, config, false, '')
    assert.deepEqual(replay.input.filter(m => m.role === 'assistant').map(m => m.phase), ['commentary', 'final_answer'])
    assert.ok(!JSON.stringify(ChatService.sanitizeMessages(result.cp.history, {})).includes('"phase"'))
    const retry = await run([send([note]), send([answer])], config)
    assert.equal(retry.requests.length, 2)
    assert.equal(retry.requests[1].input.find(m => m.role === 'assistant').phase, 'commentary')
    const noFinal = await run([send([note]), send([note])], config)
    assert.equal(noFinal.summary.reason, 'incomplete')
    assert.equal(noFinal.requests.length, 2)
    assert.equal(noFinal.events.some(e => e.type === 'answer_committed'), false)
  })

  test('Responses commentary and a read precede one final answer across two rounds and replay, stream=' + stream, async t => {
    const run = await fixture(t)
    const read = { type: 'function_call', id: 'fc_read', call_id: 'wire_read', name: 'read_file',
      arguments: JSON.stringify({ path: 'b.txt' }) }
    const { events, requests, cp, summary } = await run([send([note, read]), send([answer])], config)
    assert.equal(requests.length, 2)
    assert.equal(summary.taskOutcome, 'answered')
    const timeline = events.filter(e => ['assistant_commentary', 'tool_start', 'tool_result', 'answer_committed'].includes(e.type))
    assert.deepEqual(timeline.map(e => e.type), ['assistant_commentary', 'tool_start', 'tool_result', 'answer_committed'])
    const [progress, startRead, result, final] = timeline
    assert.equal(progress.content, 'Looking now.')
    assert.equal(final.content, 'Found it.')
    assert.notEqual(progress.roundId, final.roundId)
    assert.equal(startRead.callId, result.callId)
    assert.match(result.result, /second/)
    const saved = JSON.parse(JSON.stringify(cp.history))
    const identities = saved.filter(m => m.phase || m.role === 'tool').map(m => [m.phase ?? m.role, m.itemId, m.roundId])
    assert.deepEqual(identities, [['commentary', progress.itemId, progress.roundId], ['tool', result.callId, progress.roundId],
      ['final_answer', final.itemId, final.roundId]])
    assert.equal(new Set(identities.map(([, id]) => id)).size, 3)
    const replay = buildResponsesBody('test', ChatService.sanitizeMessages(saved, config), undefined, config, false, '')
    const pairs = input => input.filter(m => m.call_id || m.phase).map(m => [m.phase || m.type, m.call_id || m.content])
    const expected = [['commentary', 'Looking now.'], ['function_call', 'wire_read'], ['function_call_output', 'wire_read']]
    assert.deepEqual(pairs(requests[1].input), expected)
    assert.deepEqual(pairs(replay.input), [...expected, ['final_answer', 'Found it.']])
  })
}

test('sameRound and nextRound deliver the same failure to the card, history and summarizer', async t => {
  const run = await fixture(t)
  for (const calls of [[[fail, finish]], [[fail], [finish]], [[fail], [call('read_file', { path: 'b.txt' })], [finish]]]) {
    const { cp, events, requests } = await run([[start], ...calls])
    const stage = events.findLast(e => e.type === 'stage_rewrite')
    const result = cp.history.findLast(m => m.publication)?.publication
    assert.match(stage.message, /Не удалось.*a.txt/)
    assert.equal(result.itemId, stage.itemId)
    assert.equal(result.outcome, 'failed')
    assert.equal(result.delivery, 'published')
    const compact = await summaryTranscript(cp.history, cp.taskState)
    assert.ok(JSON.stringify(compact).includes(stage.message))
    assert.doesNotMatch(JSON.stringify({ cp, requests, compact }), /File is fine/)
  }
})

test('service message redaction, cancellation before execution and attachment idempotence', async t => {
  const run = await fixture(t)
  const message = call('stage_message', { action: 'message', message: 'Read failed. token=FAKE1234', attachments: ['b.txt'] })
  const { events, requests, cp } = await run([[fail, message]])
  const visible = events.find(e => e.type === 'assistant_message')
  assert.match(visible.message, /Read failed/)
  assert.equal(visible.attachments.length, 1)
  assert.doesNotMatch(JSON.stringify({ events, requests, cp }), /FAKE1234/)
  const pending = []
  const cancelled = await run([[message]], { consumeSteers: () => pending.splice(0) }, 'Inspect',
    e => { if (e.type === 'round_end' && e.hasToolCalls) pending.push('Stop sending reports') })
  assert.equal(cancelled.events.some(e => e.type === 'assistant_message'), false)
  assert.doesNotMatch(JSON.stringify(cancelled.cp.history), /Read failed/)
  const cards = []
  const control = { action: 'message', message: 'Note', attachments: visible.attachments }
  const stages = new RunStages('r', e => cards.push(e))
  stages.publish(control, 'stable', 'r1')
  const restored = new RunStages('r2', e => cards.push(e))
  restored.restore(stages.snapshot())
  const duplicate = restored.publish(control, 'stable', 'r1')
  assert.equal(duplicate.publication.delivery, 'duplicate')
  assert.equal(cards.length, 1)
})

test('autoStages opens an action without requiring a commentary-only round', async t => {
  const run = await fixture(t)
  const { requests, events } = await run([[call('read_file', { path: 'b.txt' })]],
    { harnessExperiments: { autoStages: true } }, 'Inspect data '.repeat(15))
  assert.equal(events.filter(e => e.type === 'stage_start').length, 1)
  assert.doesNotMatch(JSON.stringify(requests[0].messages), /lead each major phase|then stage_message|Start each phase/)
})

test('C1 paired replay removes title-only rounds but keeps both stages, a finding and a single final answer', async t => {
  const run = await fixture(t)
  const goal = 'Read b.txt, report the value, then find other text files containing it.'
  const finding = 'b.txt contains “second”.'
  const compare = async autoStages => {
    // The same single-call-per-turn model stub follows the actual output-style prompt in each run.
    const policy = ({ messages }) => {
      const explicit = messages.some(m => m.role === 'system' && m.content.includes('lead each major phase'))
      const done = new Set(messages.filter(m => m.role === 'tool').map(m => m.tool_call_id))
      if (explicit && !done.has('phase1')) return [call('stage_message', { action: 'start', message: 'Inspect b.txt' }, 'phase1')]
      if (!done.has('read')) return [call('read_file', { path: 'b.txt' }, 'read')]
      if (!done.has('finding')) return [call('stage_message', { action: 'message', message: finding }, 'finding')]
      if (explicit && !done.has('phase2')) return [call('stage_message', { action: 'start', message: 'Find matches' }, 'phase2')]
      if (!done.has('search')) return [call('grep_files', { pattern: 'second', glob: '*.txt' }, 'search')]
      return Response.json({ choices: [{ message: { content: 'Only b.txt matched.' } }] })
    }
    const { requests, events, cp, summary } = await run(policy, { harnessExperiments: { autoStages } }, goal)
    assert.equal(summary.taskOutcome, 'answered')
    const titles = events.filter(e => e.type === 'stage_start')
    assert.equal(titles.length, 2)
    const actions = events.filter(e => e.type === 'tool_start')
    assert.deepEqual(actions.map(e => e.toolName), ['read_file', 'grep_files'])
    assert.deepEqual(actions.map(e => e.stageId), titles.map(e => e.stageId))
    const results = events.filter(e => e.type === 'tool_result')
    assert.deepEqual(results.map(e => e.callId), actions.map(e => e.callId))
    assert.ok(results.every(e => !e.error))
    assert.match(results[0].result, /second/)
    assert.match(results[1].result, /b\.txt/)
    const notices = events.filter(e => e.type === 'assistant_message')
    assert.deepEqual(notices.map(e => e.message), [finding])
    assert.equal(notices[0].itemId, cp.history.find(m => m.tool_call_id === 'finding').publication.itemId)
    assert.deepEqual(events.filter(e => e.type === 'answer_committed').map(e => e.content), ['Only b.txt matched.'])
    assert.deepEqual(cp.history.filter(m => m.role === 'assistant' && !m.tool_calls?.length).map(m => m.content), ['Only b.txt matched.'])
    const statusOnly = cp.history.filter(m => m.role === 'assistant' && !m.content && m.tool_calls?.length &&
      m.tool_calls.every(c => c.function.name === 'stage_message' && JSON.parse(c.function.arguments).action === 'start')).length
    return { rounds: requests.length, statusOnly }
  }
  const baseline = await compare(false)
  const automatic = await compare(true)
  assert.deepEqual(baseline, { rounds: 6, statusOnly: 2 })
  assert.deepEqual(automatic, { rounds: 4, statusOnly: 0 })
  t.diagnostic('C1 single-call stub: ' + JSON.stringify({ baseline, automatic }))
})

test('twoTargets and omittedStep cannot disappear behind a successful read or a shorter snapshot', async t => {
  const run = await fixture(t)
  const b = call('read_file', { path: 'b.txt' })
  const plan = steps => [call('update_plan', { steps })]
  const first = { id: 'a', text: 'Inspect both files', kind: 'research', status: 'in_progress' }
  const done = { ...first, status: 'completed', result: 'Both are fine.' }
  const goal = 'Inspect both files, a.txt and b.txt'
  const two = await run([plan([first]), [fail], [b], plan([done])], {}, goal)
  assert.equal(two.summary.reason, 'incomplete')
  assert.deepEqual(two.cp.taskState.plan[0].obligations.map(o => [o.target, o.outcome]), [['a.txt', 'failed'], ['b.txt', 'ok']])
  assert.ok(two.requests.find(req => JSON.stringify(req.messages).includes('a.txt (failed)')))
  const step = { ...first, text: 'Read b.txt' }
  const other = { ...step, text: 'Read a.txt', id: 'b', status: 'pending' }
  const short = await run([plan([step, other]), [b], plan([{ ...done, text: step.text, result: 'Read b.txt' }])], {}, goal)
  assert.equal(short.summary.reason, 'incomplete')
  assert.equal(short.events.filter(e => e.type === 'round_end' && !e.hasToolCalls && !e.discardDraft).length, 1)
  assert.equal(short.events.filter(e => e.type === 'round_end' && e.discardDraft).length, 1)
  assert.deepEqual(short.cp.taskState.plan.map(s => [s.id, s.status]), [['a', 'completed'], ['b', 'in_progress']])
})

function planFixture(goal = 'Inspect') {
  const board = new bundle.exports.Blackboard()
  board.setTaskState({ goal })
  const tool = new ZipplyAgent().getHandler('update_plan')
  const update = args => tool.execute(JSON.stringify(args), board)
  const patch = (...operations) => update({ expectedRevision: board.getTaskState().planRevision ?? 0, operations })
  const observe = (target, outcome, callId, tool = 'read_file') => {
    const state = board.getTaskState()
    const id = bundle.exports.activeStep(state).id
    assert.ok(bundle.exports.recordEvidence(state, id, state.planRevision, { callId, kind: 'research', tool, outcome }, target))
    board.setTaskState(state, false)
  }
  return { board, update, patch, observe }
}

const brokenPlan = id => call('update_plan', { expectedRevision: 0, operations: [
  { op: 'add', id: 'inspect-' + id, kind: 'research', text: 'Read b.txt' },
  { op: 'add', id, kind: 'edit', text: 'Save the result', targets_id: ['saved.txt'], dependsOnID: ['inspect-' + id] }
] }, 'plan-' + id)

for (const code of ['invalid_request', 'invalid_graph', 'stale_revision']) {
  test('rejected initial add skips later effects and counts only executed calls: ' + code, async t => {
    const run = await fixture(t)
    const samples = []
    bundle.exports.bindMeasurements(row => { if (row.kind === 1) samples.push(row) })
    t.after(() => bundle.exports.bindMeasurements())
    const rejected = code === 'invalid_request' ? brokenPlan('save') : call('update_plan', {
      expectedRevision: code === 'stale_revision' ? 1 : 0,
      operations: [{ op: 'add', id: 'save', kind: 'edit', text: 'Save the result',
        ...(code === 'invalid_graph' && { dependsOn: ['missing'] }) }]
    })
    const write = call('write_file', { path: 'saved.txt', content: 'must not run' })
    const read = call('read_file', { path: 'b.txt' })
    const { effects, events, requests } = await run([[rejected, write, read], [read]])
    assert.equal(effects, 0)
    const results = events.filter(e => e.type === 'tool_result')
    assert.equal(results[0].data.rejected[0].code, code)
    assert.equal(results.filter(e => e.data?.skippedAfterPlanRejection).length, 2)
    assert.ok(requests[1].tools.some(t => t.function.name === 'read_file'))
    assert.equal(results.at(-1).data.range.path, 'b.txt')
    assert.equal(samples.length, 1)
    const { tool, reads, failedTools, repeatedReads, planOnlyRounds } = samples[0]
    assert.deepEqual({ tool, reads, failedTools, repeatedReads, planOnlyRounds },
      { tool: 1, reads: 1, failedTools: 0, repeatedReads: 0, planOnlyRounds: 1 })
  })
}

test('a rejected add on an accepted plan keeps later evidence in the same batch', async t => {
  const run = await fixture(t)
  const add = call('update_plan', { expectedRevision: 0, operations: [
    { op: 'add', id: 'inspect', kind: 'research', text: 'Read b.txt', targets: ['b.txt'] }
  ] })
  const stale = call('update_plan', { expectedRevision: 0, operations: [
    { op: 'add', id: 'later', text: 'Compare' }
  ] })
  const close = call('update_plan', { expectedRevision: 1, operations: [
    { op: 'complete', id: 'inspect', result: 'Read b.txt' }
  ] })
  const { events, cp, summary } = await run([[add], [stale, call('read_file', { path: 'b.txt' })], [close]])
  assert.ok(events.some(e => e.data?.rejected?.[0]?.code === 'stale_revision'))
  assert.ok(!events.some(e => e.data?.skippedAfterPlanRejection))
  assert.equal(summary.reason, 'completed', summary.message)
  assert.deepEqual(cp.taskState.plan.map(s => [s.id, s.status]), [['inspect', 'completed']])
  assert.equal(cp.taskState.plan[0].obligations[0].outcome, 'ok')
})

test('malformed creation skips the rest of the batch and offers one repair even across reads and changing step IDs', async t => {
  const run = await fixture(t)
  const read = call('read_file', { path: 'b.txt' })
  const write = call('write_file', { path: 'saved.txt', content: 'must not run' })
  const valid = call('update_plan', { expectedRevision: 0, operations: [
    { op: 'add', id: 'inspect', text: 'Read b.txt', kind: 'research', targets: ['b.txt'] }
  ] })
  const close = call('update_plan', { expectedRevision: 1, operations: [
    { op: 'complete', id: 'inspect', result: 'Read b.txt' }
  ] })
  const { requests, summary, effects, events, cp } = await run([
    [brokenPlan('one'), write, read], [read], [brokenPlan('two')], [valid], [read], [close]
  ])
  assert.equal(effects, 0)
  assert.equal(events.filter(e => e.type === 'tool_result' && e.data?.skippedAfterPlanRejection).length, 2)
  assert.equal(requests.length, 7)
  assert.ok(requests[1].tools.length > 1)
  assert.deepEqual(requests[3].tools.map(t => t.function.name), ['update_plan'])
  assert.match(requests[3].messages.at(-1).content, /One repair attempt.*"expectedRevision":0.*"kind":"research"/)
  assert.ok(requests[4].tools.some(t => t.function.name === 'read_file'))
  assert.equal(cp.taskState.plan[0].status, 'completed')
  assert.equal(summary.reason, 'completed')
})

test('a third malformed creation ends with an explicit unverified result, never an 18-round cycle', async t => {
  const run = await fixture(t)
  const { requests, summary, effects } = await run([[brokenPlan('a')], [brokenPlan('b')], [brokenPlan('c')]],
    { runLimits: { rounds: 18 } })
  assert.equal(requests.length, 3)
  assert.equal(effects, 0)
  assert.equal(summary.reason, 'incomplete')
  assert.equal(summary.taskOutcome, 'unverified')
  assert.match(summary.message, /трёх попыток/)
})

test('a hidden write during initial plan repair ends on the third request without execution', async t => {
  const run = await fixture(t)
  const write = call('write_file', { path: 'saved.txt', content: 'must not run' })
  const { requests, summary, effects } = await run([[brokenPlan('a')], [brokenPlan('b')], [write]])
  assert.equal(effects, 0)
  assert.equal(requests.length, 3)
  assert.deepEqual(requests[2].tools.map(t => t.function.name), ['update_plan'])
  assert.equal(summary.reason, 'incomplete')
  assert.equal(summary.taskOutcome, 'unverified')
})

test('a model that answers during plan repair cannot claim successful completion', async t => {
  const run = await fixture(t)
  const { requests, summary, events } = await run([[brokenPlan('a')], [brokenPlan('b')]])
  assert.equal(requests.length, 3)
  assert.equal(summary.reason, 'incomplete')
  assert.equal(summary.taskOutcome, 'unverified')
  assert.match(events.find(e => e.type === 'answer_committed').content, /Начальный план не принят/)
})

test('one working round breaks repeated rejected completions without losing the plan or tool evidence', async t => {
  const run = await fixture(t)
  const edit = (expectedRevision, ...operations) => call('update_plan', { expectedRevision, operations })
  const complete = result => edit(1, { op: 'complete', id: 'read', result })
  const { requests, summary, cp, events } = await run([
    [edit(0, { op: 'add', id: 'read', kind: 'research', text: 'Read b.txt', targets: ['b.txt'] })],
    [complete('Premature.')],
    [complete('Still premature, with different wording.')],
    [call('read_file', { path: 'b.txt' })],
    [complete('Read b.txt after recovery.')]
  ])
  assert.equal(summary.reason, 'completed', summary.message)
  assert.deepEqual(requests.map(r => r.tools.some(t => t.function.name === 'update_plan')), [true, true, true, false, true, true])
  assert.match(requests[3].messages.at(-1).content, /paused this round/)
  assert.equal(events.filter(e => e.type === 'tool_result' && e.error && e.data?.rejected?.length).length, 2)
  assert.equal(cp.taskState.plan[0].status, 'completed')
  assert.equal(cp.taskState.plan[0].obligations[0].outcome, 'ok')
})

test('unrelated reads and changed batch composition do not hide a repeated rejected completion', async t => {
  const run = await fixture(t)
  const edit = (expectedRevision, ...operations) => call('update_plan', { expectedRevision, operations })
  const complete = { op: 'complete', id: 'a', result: 'Read files.' }
  const { requests, events } = await run([
    [edit(0, { op: 'add', id: 'a', kind: 'research', text: 'Read required.txt', targets: ['required.txt'] },
      { op: 'add', id: 'b', kind: 'research', text: 'Compare', dependsOn: ['a'] })],
    [edit(1, complete)],
    [call('read_file', { path: 'b.txt' })],
    [edit(1, complete, { op: 'activate', id: 'b' })],
    [call('read_file', { path: 'required.txt' })]
  ])
  assert.equal(events.filter(e => e.type === 'tool_result' && e.data?.rejected?.some(r => r.id === 'a')).length, 2)
  assert.ok(!requests[4].tools.some(t => t.function.name === 'update_plan'))
  assert.match(requests[4].messages.at(-1).content, /paused this round/)
})

test('a published transition advances a covered phase before the next tool in its batch', async t => {
  const run = await fixture(t)
  const add = id => ({ op: 'add', id, kind: 'research', text: 'Read ' + id, targets: ['b.txt'] })
  const first = call('update_plan', { expectedRevision: 0, operations: [add('inspect'), { ...add('compare'), dependsOn: ['inspect'] }] })
  const transition = call('stage_message', { action: 'start', message: 'Compare', previous_result: 'Read b.txt.' })
  const read = call('read_file', { path: 'b.txt' })
  const { cp, summary } = await run([[first, read], [transition, read], [call('stage_message', { action: 'finish', message: 'Compared b.txt.' })]])
  assert.equal(summary.reason, 'completed', summary.message)
  assert.equal(cp.taskState.planRevision, 3)
  assert.deepEqual(cp.taskState.plan.map(s => [s.status, s.result]), [['completed','Read b.txt.'],['completed','Compared b.txt.']])
  assert.notEqual(cp.taskState.plan[0].obligations[0].callId, cp.taskState.plan[1].obligations[0].callId)
})

test('a phase report cannot complete a partial inspection or a command check', async t => {
  const run = await fixture(t)
  for (const [kind, target, args] of [
    ['research','b.txt',{ path: 'b.txt', column: 1, char_limit: 2 }],
    ['check','npm test',{ path: 'b.txt' }]
  ]) {
    const plan = call('update_plan', { expectedRevision: 0, operations: [{ op: 'add', id: 'a', text: 'Inspect', kind, targets: [target] }] })
    const { cp, summary } = await run([[plan, call('read_file', args)], [finish]])
    assert.equal(summary.reason, 'incomplete')
    assert.equal(cp.taskState.plan[0].status, 'in_progress')
  }
})

test('a later result in the rejected batch supplies fresh proof and prevents a stale pause', async t => {
  const run = await fixture(t)
  const complete = call('update_plan', { expectedRevision: 1, operations: [{ op: 'complete', id: 'a', result: 'Read.' }] })
  const { requests, summary } = await run([
    [call('update_plan', { expectedRevision: 0, operations: [{ op: 'add', id: 'a', kind: 'research', text: 'Read b.txt', targets: ['b.txt'] }] })],
    [complete],
    [complete, call('read_file', { path: 'b.txt' })],
    [complete]
  ])
  assert.equal(summary.reason, 'completed', summary.message)
  assert.ok(requests.every(r => r.tools.some(t => t.function.name === 'update_plan')))
})

test('inspection uses live operations while planning keeps a proposed checklist and cannot write', async t => {
  const run = await fixture(t)
  const prompt = 'Inspect b.txt and tell me what it contains. '.repeat(5)
  for (const planMode of [true, false]) {
    const { requests } = await run([], { planMode, accessMode: 'read-only' }, prompt)
    const { tools, messages } = requests[0]
    assert.ok(!tools.some(t => t.function.name === 'edit_file'))
    const definition = tools.find(t => t.function.name === 'update_plan').function
    assert.equal('steps' in definition.parameters.properties, planMode)
    assert.equal('operations' in definition.parameters.properties, !planMode)
    assert.doesNotMatch(JSON.stringify(messages), /FIRST before any reads/)
  }
})

test('required target ledger survives eviction, optional discovery and a forged legacy update', async () => {
  const { board, update, patch, observe } = planFixture()
  const first = { id: 'a', text: 'Read data', status: 'in_progress', targets: ['a.txt', 'b.txt'] }
  const complete = { op: 'complete', id: 'a', result: 'Both inspected.' }
  await update({ steps: [first] })
  observe('a.txt', 'failed', 'a1')
  for (let i = 0; i < 13; i++) observe('b.txt', 'ok', 'b' + i)
  assert.equal(board.getTaskState().plan[0].evidence.length, 8)
  await update({ steps: [{ ...first, targets: ['b.txt'], obligations: [], status: 'completed', result: 'fake' }] })
  const refused = await patch(complete)
  assert.match(refused.formattedContent, /a.txt \(failed\)/)
  assert.equal(board.getTaskState().plan[0].status, 'in_progress')
  observe('./a.txt', 'ok', 'a2')
  observe('optional', 'failed', 'grep', 'grep_files')
  observe('scratch.txt', 'failed', 'extra')
  await patch(complete)
  const step = board.getTaskState().plan[0]
  assert.equal(step.status, 'completed')
  assert.deepEqual(step.obligations.map(o => o.callId), ['a2', 'b12'])
})

test('revision edits reject stale, cyclic or unexplained cancellations atomically and preserve merged requirements', async () => {
  const { board, update, patch, observe } = planFixture()
  const add = id => ({ op: 'add', id, text: 'Read ' + id, targets: [id] })
  await patch(add('a'), add('b'), { ...add('c'), dependsOn: ['a'] })
  observe('a', 'failed', 'missing')
  const initial = board.getTaskState()
  const stale = await update({ operations: [{ op: 'activate', id: 'b' }], expectedRevision: 0 })
  assert.ok(stale.error)
  assert.ok((await update({ operations: [add('d')] })).error)
  assert.ok((await patch(add('d'), { op: 'supersede', id: 'a' })).error)
  assert.ok((await patch({ ...add('d'), dependsOn: ['e'] }, { ...add('e'), dependsOn: ['d'] })).error)
  assert.deepEqual(board.getTaskState(), initial)
  await patch({ op: 'mergeInto', id: 'a', into: 'b', reason: 'One source' })
  const merged = board.getTaskState()
  assert.deepEqual(merged.plan[1].dependsOn, ['b'])
  assert.equal(merged.retiredSteps[0].into, 'b')
  observe('b', 'ok', 'read-b')
  await patch({ op: 'complete', id: 'b', result: 'Read both.' })
  assert.equal(board.getTaskState().plan[0].status, 'in_progress')
  observe('a', 'ok', 'read-a')
  await patch({ op: 'complete', id: 'b', result: 'Read both.' }, { op: 'activate', id: 'c' })
  assert.equal(board.getTaskState().plan[0].status, 'completed')
  await patch({ op: 'block', id: 'c', reason: 'waiting' })
  assert.equal(board.getTaskState().plan[1].blocker, 'waiting')
  await patch({ op: 'supersede', id: 'c', reason: 'No longer requested' })
  assert.equal(board.getTaskState().plan.length, 1)
  assert.equal(board.getTaskState().retiredSteps[1].reason, 'No longer requested')
  assert.ok((await patch(add('c'))).error)
})

test('the 13th step can activate, survive a checkpoint, and resolve dependencies off the visible card', async () => {
  const { board, patch, observe } = planFixture()
  const additions = Array.from({ length: 14 }, (_, i) => ({ op: 'add', id: 's' + i, text: 'Read ' + i,
    ...(i === 13 && { dependsOn: ['s0'] }) }))
  const initial = await patch(...additions)
  assert.equal(initial.data.plan.length, 12)
  assert.deepEqual(initial.data.planTotals, { completed: 0, total: 14 })
  assert.equal(board.getTaskState().queuedSteps.length, 2)
  observe('s0', 'ok', 'first')
  const updated = await patch({ op: 'complete', id: 's0', result: 'Read s0.' }, { op: 'activate', id: 's13' })
  assert.deepEqual(updated.data.planTotals, { completed: 1, total: 14 })
  assert.equal(updated.data.plan.find(s => s.status === 'in_progress').id, 's13')
  const restored = bundle.exports.normalizeAgentTaskState(JSON.parse(JSON.stringify(board.getTaskState())))
  assert.deepEqual(restored.plan[0].dependsOn, ['s0'])
  assert.equal(restored.queuedSteps.find(s => s.id === 's0').status, 'completed')
  assert.equal(restored.nextStep, 'Read 13')
  await patch({ op: 'activate', id: 's12' })
  assert.equal(board.getTaskState().nextStep, 'Read 12')
})

test('plan_progress changes when only the queue grows and counts completions outside the visible card', async t => {
  const run = await fixture(t)
  const add = i => ({ op: 'add', id: 's' + i, text: 'Read ' + i })
  const update = (expectedRevision, operations) => [call('update_plan', { expectedRevision, operations })]
  const { events } = await run([
    update(0, Array.from({ length: 13 }, (_, i) => add(i))),
    update(1, [add(13)]),
    [call('read_file', { path: 'b.txt' })],
    update(2, [{ op: 'complete', id: 's0', result: 'Read b.txt.' }])
  ])
  const progress = events.filter(e => e.type === 'plan_progress')
  assert.deepEqual(progress.map(e => e.planTotals), [
    { completed: 0, total: 13 }, { completed: 0, total: 14 }, { completed: 1, total: 14 }
  ])
  assert.ok(progress.every(e => e.plan.length === 12))
})
