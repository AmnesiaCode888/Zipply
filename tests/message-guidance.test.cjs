const { test } = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const path = require('node:path')
const os = require('node:os')
const fs = require('node:fs/promises')
const { buildSync } = require('esbuild')

const root = path.resolve(__dirname, '..')
const bundle = new Module(path.join(root, 'message-guidance.cjs'), module)
bundle.filename = bundle.id
bundle.paths = module.paths
bundle._compile(buildSync({
  stdin: { contents: ['index', 'core/RunStages', 'core/TurnMessages']
    .map(name => 'export * from "./src/main/agent/' + name + '.ts"').join('\n'), resolveDir: root },
  write: false, platform: 'node', bundle: true, packages: 'external', format: 'cjs'
}).outputFiles[0].text, bundle.filename)
const { AgentRunner, ZipplyAgent, RunStages, TurnMessages } = bundle.exports
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
const read = n => call('r' + n, 'read_file', { path: 'input' + n + '.txt' })
const note = (id, message) => call(id, 'stage_message', { action: 'message', message })
const hint = request => request.messages.some(m => m.role === 'user' && typeof m.content === 'string' &&
  m.content.includes('<system_reminder>') && m.content.includes('action="message"'))
const eventsOf = (events, name) => events.filter(event => event.type === name)
const fact = 'В первых трёх файлах указана группа A. Сверю оставшиеся.'
const answer = 'Группа B указана только в четвёртом файле.'

async function run(t, decide, options = {}, { goal = 'Сверь группы во всех четырёх файлах.', prepare } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-message-guidance-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  for (let n = 1; n <= 12; n++) await fs.writeFile(path.join(dir, 'input' + n + '.txt'), n + '. group=' + (n === 4 ? 'B' : 'A'))
  await prepare?.(dir)
  const requests = [], events = []
  let checkpoint
  const config = {
    workspacePath: dir, accessMode: 'automatic', model: 'test', apiMode: 'chat_completions',
    stream: false, maxAttempts: 1, runLimits: { rounds: 13 }, ...options,
    onRunCheckpoint: async cp => { checkpoint = cp },
    requestTransport: async (_, init) => {
      const request = JSON.parse(init.body)
      const n = requests.push(request)
      const result = decide(request, n)
      if (result instanceof Response) return result
      const message = Array.isArray(result) ? { tool_calls: result } : { content: result }
      return Response.json({ choices: [{ message }] })
    }
  }
  await AgentRunner.run(new ZipplyAgent(), [{ role: 'user', content: goal }],
    config, event => events.push(event))
  return { requests, events, checkpoint, summary: eventsOf(events, 'run_summary').at(-1).summary }
}

for (const autoStages of [false, true]) {
  test('twelve reads need no reporting rounds even when the model stays silent or repeats every update, autoStages=' + autoStages, async t => {
    const later = 'Проверено восемь файлов. Пока только четвёртый в группе B.'
    for (const strategy of ['silent', 'follow', 'repeat']) {
      const { events, requests, summary, checkpoint } = await run(t, (request, n) => {
        const reports = []
        if (n === 13) return strategy === 'repeat' ? [fact, later, answer].join('\n\n') : answer
        if (hint(request) && strategy !== 'silent') {
          const text = n === 4 ? fact : later
          reports.push(note('m' + n, text))
          if (strategy === 'repeat') reports.push(note('echo' + n, text))
        }
        return [...reports, read(n)]
      }, { harnessExperiments: { autoStages }, runLimits: { rounds: 16 } },
      { goal: 'Сверь все двенадцать файлов и назови файлы с группой B.' })
      assert.equal(summary.reason, 'completed', summary.message)
      assert.equal(requests.length, 13)
      assert.deepEqual(requests.flatMap((request, i) => hint(request) ? [i + 1] : []), [4, 9])
      assert.equal(eventsOf(events, 'tool_start').filter(e => e.toolName === 'read_file').length, 12)
      assert.deepEqual(eventsOf(events, 'assistant_message').map(m => m.message), strategy === 'silent' ? [] : [fact, later])
      assert.deepEqual(eventsOf(events, 'answer_committed').map(m => m.content), [answer])
      assert.equal(checkpoint.history.filter(m => m.publication?.delivery === 'duplicate').length, strategy === 'repeat' ? 2 : 0)
    }
  })

  test('a model following the reminder reports a finding in the next work batch without an extra request, autoStages=' + autoStages, async t => {
    const { requests, events, checkpoint, summary } = await run(t, (request, n) => {
      if (n <= 3) return [read(n)]
      if (n === 4) {
        const observed = request.messages.filter(m => m.role === 'tool' && m.content.includes('group=A'))
        return hint(request) && observed.length === 3 ? [note('finding', fact), read(4)] : [read(4)]
      }
      return answer
    }, { harnessExperiments: { autoStages } })
    assert.deepEqual(requests.map(hint), [false, false, false, true, false])
    assert.equal(summary.reason, 'completed')
    assert.equal(summary.rounds, 5)
    assert.equal(eventsOf(events, 'tool_start').length, 4)
    assert.deepEqual(eventsOf(events, 'assistant_message').map(e => e.message), [fact])
    assert.deepEqual(eventsOf(events, 'answer_committed').map(e => e.content), [answer])
    const notice = eventsOf(events, 'assistant_message')[0]
    const work = eventsOf(events, 'tool_start').at(-1)
    assert.equal(notice.roundId, work.roundId)
    assert.ok(events.indexOf(notice) < events.indexOf(work))
    if (autoStages) assert.ok(work.stageId)
    assert.equal(checkpoint.history.filter(m => m.publication?.delivery === 'published').length, 1)
    assert.doesNotMatch(JSON.stringify(checkpoint.history), /status-only round/)
  })

  test('the first checked plan step can prompt a report while the next step still has its own stage, autoStages=' + autoStages, async t => {
    const plan = (revision, ...operations) => call('plan' + revision, 'update_plan', { expectedRevision: revision, operations })
    const group = (id, files) => ({ op: 'add', id, kind: 'research', text: 'Проверить ' + files.join(', '),
      targets: files.map(n => 'input' + n + '.txt') })
    const complete = (id, result) => ({ op: 'complete', id, result })
    const { requests, events, checkpoint, summary } = await run(t, (request, n) => {
      if (n === 1) return [
        plan(0, group('first', [1, 2, 3]), { ...group('second', [4]), dependsOn: ['first'] }), read(1), read(2)
      ]
      if (n === 2) return [read(3)]
      if (n === 3) return [
        ...(hint(request) ? [note('finding', fact)] : []), plan(1, complete('first', 'Три файла в группе A.')), read(4)
      ]
      if (n === 4) return [plan(2, complete('second', 'Файл 4 в группе B.'))]
      return answer
    }, { harnessExperiments: { autoStages } })
    assert.deepEqual(requests.map(hint), [false, false, true, false, false])
    assert.match(requests[2].messages.at(-1).content, /Evidence recorded for first only/)
    assert.equal(summary.reason, 'completed', summary.message)
    assert.deepEqual(checkpoint.taskState.plan.map(step => step.status), ['completed', 'completed'])
    assert.deepEqual(eventsOf(events, 'assistant_message').map(m => m.message), [fact])
    const reads = eventsOf(events, 'tool_start').filter(e => e.toolName === 'read_file')
    assert.equal(reads.length, 4)
    assert.ok(reads[0].stageId && reads[3].stageId)
    assert.notEqual(reads[0].stageId, reads[3].stageId)
    assert.deepEqual(eventsOf(events, 'answer_committed').map(e => e.content), [answer])
  })
}

test('tight context includes a single task-state block without replaying local delivery receipts', async () => {
  const { ContextCompactor: C } = bundle.exports
  const taskState = { goal: 'Проверь данные.', constraints: [], acceptanceCriteria: [], confirmedFacts: [], nextStep: '',
    stageSnapshot: { lastItems: ['item-1'], failures: [], actions: [], reports: [{ text: fact }] } }
  const messages = [
    { role: 'system', content: 'Keep this prefix unchanged.' },
    { role: 'user', name: C.RUNTIME_CONTEXT_NAME, content: 'Runtime.' },
    { role: 'user', content: taskState.goal },
    { role: 'assistant', content: null, tool_calls: [read(1)] },
    { role: 'tool', name: 'read_file', tool_call_id: 'r1', content: 'start ' + 'x'.repeat(24000) + ' end' }
  ]
  const original = structuredClone(messages)
  for (const preserveExistingPrefix of [false, true]) {
    const options = { contextLength: 6000, taskState, preserveExistingPrefix, toolSchemaTokens: 1000 }
    const output = await C.compactAsync(messages, options)
    assert.ok(C._estimateTokens(output) <= C.inputBudget(options.contextLength, options))
    assert.deepEqual(output.slice(0, 1), original.slice(0, 1))
    assert.equal(JSON.stringify(output).split('<agent_task_state_json>').length, 2)
    assert.doesNotMatch(JSON.stringify(output), /stageSnapshot|item-1|В первых трёх файлах/)
    assert.match(output.at(-1).content, /^start .*усечён.* end$/s)
    assert.deepEqual(messages, original)
  }
})

test('a chat update stays delivered even when mid-turn compaction forgets the entire publication', async t => {
  const summaries = [], work = []
  const { events, checkpoint, summary } = await run(t, request => {
    if (request.messages[0].content.includes('## Objective')) {
      summaries.push(request.messages)
      // Intentionally omit the original text to exercise local delivery state.
      return ['Objective', 'Requirements', 'Decisions', 'Work State', 'Next Move',
        'Relevant Files', 'Important Context'].map(h => '## ' + h + '\nПроверка групп.').join('\n')
    }
    const n = work.push(request.messages)
    if (n === 1) return [read(1), read(2), read(3)]
    if (n === 2) return [note('first', fact), read(4)]
    if (n === 3) return [read(5)]
    if (n === 4) return [note('repeated', fact), read(6)]
    return fact + '\n\n' + answer
  }, { contextLength: 16000 }, {
    goal: 'Сверь группы в шести файлах.',
    prepare: dir => fs.writeFile(path.join(dir, 'input5.txt'), ('A '.repeat(146) + '\n').repeat(100))
  })
  assert.equal(summary.reason, 'completed', summary.message)
  assert.equal(work.length, 5)
  assert.equal(JSON.stringify(summaries).split(fact).length, 2, 'one public message in the summary input')
  assert.ok(!JSON.stringify(work[3]).includes(fact), 'the provider has lost the original message')
  assert.deepEqual(eventsOf(events, 'assistant_message').map(m => m.message), [fact])
  assert.deepEqual(eventsOf(events, 'answer_committed').map(m => m.content), [answer])
  assert.equal(checkpoint.taskState.stageSnapshot.reports.filter(entry => entry.text === fact).length, 1)
})

test('a joint preamble with two standalone updates retains the distinct extra paragraph', async t => {
  const second = 'У четвёртого файла другая группа.'
  for (const extra of ['', '\n\nПроверю ещё одну деталь.']) {
    const text = fact + '\n\n' + second + extra
    const result = await run(t, (_, n) => n === 1
      ? Response.json({ choices: [{ message: { content: text, tool_calls: [note('a', fact), note('b', second)] } }] })
      : answer)
    assert.deepEqual(eventsOf(result.events, 'assistant_message').map(m => m.message), [fact, second])
    assert.deepEqual(eventsOf(result.events, 'assistant_commentary').map(m => m.content), extra ? [extra.trim()] : [])
    assert.equal(result.checkpoint.history.find(m => m.tool_calls).content || '', extra.trim())
  }
})

test('a fragmented name and early tool arguments never expose a hidden stage proposal', async t => {
  const args = JSON.stringify({ action: 'message', message: 'Проверено. token=FAKE1234' })
  for (const [firstName, lastName] of [['', 'stage_message'], ['stage_', 'message']]) {
    const frames = [
      { index: 0, id: 'hidden', function: { name: firstName, arguments: args.slice(0, -2) } },
      { index: 0, function: { name: lastName, arguments: args.slice(-2) } }
    ].map(tool => ({ choices: [{ delta: { tool_calls: [tool] } }] }))
    frames.push({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
    const stream = new Response(frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } })
    const result = await run(t, (_, n) => n === 1 ? stream : answer, { stream: true })
    assert.deepEqual(eventsOf(result.events, 'tool_call_stream'), [])
    assert.deepEqual(eventsOf(result.events, 'assistant_message').map(m => m.message), ['Проверено. token=[скрыто]'])
    assert.doesNotMatch(JSON.stringify(result), /FAKE1234/)
  }
})

test('the reminder creates no notification for a silent model and never defers a ready answer', async t => {
  const result = await run(t, (_, n) => n <= 3 ? [read(n)] : 'В первых трёх файлах группа A.')
  assert.deepEqual(result.requests.map(hint), [false, false, false, true])
  assert.equal(result.summary.rounds, 4)
  assert.equal(eventsOf(result.events, 'assistant_message').length, 0)
  assert.equal(eventsOf(result.events, 'answer_committed').length, 1)
})

test('short, parallel, background, planning and already-reported work receive no extra prompt', async t => {
  for (const [options, work] of [
    [{}, [[read(1), read(2), read(3), read(4)]]],
    [{}, [[read(1)], [read(2)], [note('earlier', 'Два первых файла совпадают.'), read(3)], [read(4)]]],
    [{ runLimits: { rounds: 4 } }, [[read(1)], [read(2)], [read(3)]]],
    [{ backgroundRequest: true }, [[read(1)], [read(2)], [read(3)], [read(4)]]],
    [{ planMode: true }, [[read(1)], [read(2)], [read(3)], [read(4)]]]
  ]) {
    const result = await run(t, (_, n) => work[n - 1] ?? answer, options)
    assert.equal(result.requests.some(hint), false)
    assert.equal(result.requests.length, work.length + 1)
    if (options.planMode || options.backgroundRequest) {
      assert.doesNotMatch(result.requests[0].messages[0].content, /stage_message|titles stages automatically/)
    }
  }
})

test('cadence counts distinct observations once per batch, ignores empty polls and resets for the next turn', () => {
  const reports = new TurnMessages()
  for (let i = 0; i < 10; i++) {
    reports.observe(['a', 'b'])
    reports.observe([])
  }
  reports.observe(['c'])
  assert.equal(reports.hint(), undefined)
  reports.observe(['d'])
  const deferred = reports.hint()
  assert.match(deferred, /stage_message/)
  assert.equal(reports.hint(), deferred, 'an omitted hint remains due until it fits in the request')
  reports.hintIncluded()
  assert.equal(reports.hint(), undefined)
  reports.remember(fact)
  for (let i = 0; i < 4; i++) reports.observe([String(i)])
  assert.equal(reports.hint(), undefined)
  reports.observe(['4'])
  assert.match(reports.hint(), /stage_message/)
  reports.restore()
  assert.equal(reports.has(fact), false)
  assert.equal(reports.hint(), undefined)
})

const item = (id, phase, text) => ({
  type: 'message', id, role: 'assistant', phase, content: [{ type: 'output_text', text }]
})
const responseCall = ({ id, function: fn }) => ({ type: 'function_call', id: 'fc_' + id, call_id: id, ...fn })

function anthropicResponse(blocks, stream) {
  const stop_reason = blocks.some(block => block.type === 'tool_use') ? 'tool_use' : 'end_turn'
  if (!stream) return Response.json({ role: 'assistant', content: blocks, stop_reason })
  const frames = [{ type: 'message_start', message: { role: 'assistant' } }]
  for (const [index, block] of blocks.entries()) {
    const tool = block.type === 'tool_use'
    const text = tool ? JSON.stringify(block.input) : block.text
    frames.push({ type: 'content_block_start', index, content_block: tool ? { ...block, input: {} } : { type: 'text', text: '' } })
    for (const part of [text.slice(0, 7), text.slice(7)]) {
      frames.push({ type: 'content_block_delta', index, delta: tool
        ? { type: 'input_json_delta', partial_json: part }
        : { type: 'text_delta', text: part } })
    }
    frames.push({ type: 'content_block_stop', index })
  }
  frames.push({ type: 'message_delta', delta: { stop_reason } }, { type: 'message_stop' })
  return new Response(frames.map(f => 'event: ' + f.type + '\ndata: ' + JSON.stringify(f) + '\n\n').join(''),
    { headers: { 'content-type': 'text/event-stream' } })
}

for (const stream of [false, true]) {
  test('Anthropic preserves delivered messages and wire pairs while suppressing a retry and a repeated final opening, stream=' + stream, async t => {
    const use = ({ id, function: fn }) => ({ type: 'tool_use', id, name: fn.name, input: JSON.parse(fn.arguments) })
    const text = text => ({ type: 'text', text })
    const other = 'У четвёртого файла другая группа.'
    const task = [
      [use(read(1)), use(read(2)), use(read(3))],
      [text(fact), use(note('a', fact)), use(read(4))],
      [use(note('b', other)), use(note('repeat', fact))],
      [text([fact, other, answer].join('\n\n'))]
    ]
    const { events, requests, checkpoint, summary } = await run(t, (_, n) => anthropicResponse(task[n - 1], stream),
      { stream, apiMode: 'anthropic_messages' })
    assert.equal(summary.reason, 'completed', summary.message)
    assert.equal(requests.length, 4)
    assert.deepEqual(eventsOf(events, 'assistant_message').map(m => m.message), [fact, other])
    assert.deepEqual(eventsOf(events, 'assistant_commentary'), [])
    assert.deepEqual(eventsOf(events, 'answer_committed').map(m => m.content), [answer])
    const replay = requests.at(-1).messages.flatMap(m => m.content)
    assert.deepEqual(replay.filter(b => b.type === 'tool_use' && b.name === 'stage_message').map(b => b.input.message),
      [fact, other, undefined])
    assert.deepEqual(replay.filter(b => b.type === 'tool_result').map(b => b.tool_use_id),
      ['r1', 'r2', 'r3', 'a', 'r4', 'b', 'repeat'])
    assert.equal(checkpoint.history.filter(m => m.publication?.delivery === 'duplicate').length, 1)
  })

  const respond = output => {
    const response = { status: 'completed', output }
    if (!stream) return Response.json(response)
    const events = output.flatMap((message, output_index) => [
      { type: 'response.output_item.added', output_index, item: { ...message, content: [] } },
      ...(message.type === 'message'
        ? [{ type: 'response.output_text.delta', output_index, delta: message.content[0].text }] : []),
      { type: 'response.output_item.done', output_index, item: message }
    ])
    events.push({ type: 'response.completed', response })
    return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''),
      { headers: { 'content-type': 'text/event-stream' } })
  }
  test('Responses exposes an explicit partial answer once before new work and drops echoes in other channels, stream=' + stream, async t => {
    const task = [
      [responseCall(read(1)), responseCall(read(2)), responseCall(read(3))],
      [item('c', 'commentary', 'Смотрю следующую строку.'), item('call_0', 'partial_answer', fact),
        item('p2', 'partial_answer', fact), responseCall(read(4))],
      [item('c3', 'commentary', fact), item('f', 'final_answer', fact + '\n\n' + answer)]
    ]
    const { events, checkpoint, requests, summary } = await run(t, (_, n) => respond(task[n - 1]), { stream, apiMode: 'responses' })
    assert.equal(summary.reason, 'completed')
    assert.equal(requests.length, 3)
    const [report] = eventsOf(events, 'assistant_message')
    assert.deepEqual(eventsOf(events, 'assistant_message').map(m => m.message), [fact])
    assert.deepEqual(eventsOf(events, 'assistant_commentary').map(m => m.content), ['Смотрю следующую строку.'])
    assert.deepEqual(eventsOf(events, 'answer_committed').map(m => m.content), [answer])
    const action = eventsOf(events, 'tool_start').at(-1)
    assert.ok(events.indexOf(report) < events.indexOf(action))
    assert.notEqual(report.itemId, action.callId)
    assert.deepEqual(requests[2].input.filter(m => m.phase === 'partial_answer').map(m => m.content), [fact])
    assert.deepEqual(checkpoint.history.filter(m => m.phase === 'partial_answer').map(m => m.itemId), [report.itemId])
    assert.equal(checkpoint.history.at(-1).content, answer)
    assert.equal(checkpoint.history.some(m => m.name === 'stage_message'), false)
  })

  test('the accepted tool has priority over a duplicate native phase item, stream=' + stream, async t => {
    const task = [
      [item('p', 'partial_answer', fact), responseCall(note('n', fact)), responseCall(read(4))],
      [item('same', 'partial_answer', answer), item('f', 'final_answer', answer)]
    ]
    const { events, checkpoint, requests } = await run(t, (_, n) => respond(task[n - 1]), { stream, apiMode: 'responses' })
    assert.deepEqual(eventsOf(events, 'assistant_message').map(m => m.message), [fact])
    assert.deepEqual(eventsOf(events, 'assistant_commentary'), [])
    assert.deepEqual(eventsOf(events, 'answer_committed').map(m => m.content), [answer])
    assert.equal(checkpoint.history.find(m => m.tool_call_id === 'n').publication.delivery, 'published')
    assert.equal(requests[1].input.some(m => m.phase === 'partial_answer'), false)
  })
}

test('nonconsecutive reports survive checkpoint replay, never close new stages on duplicates and allow a fresh user turn', () => {
  const events = []
  const old = new RunStages('a', event => events.push(event))
  const report = { action: 'message', message: fact, previousResult: fact }
  old.publish({ action: 'start', message: 'Сверяю группы' }, 'a:1', 'r1')
  old.publish(report, 'a:2', 'r1')
  assert.equal(eventsOf(events, 'stage_rewrite')[0].message, undefined)
  old.publish({ action: 'message', message: 'Четвёртый файл отличается.' }, 'a:3', 'r2')
  old.publish({ action: 'start', message: 'Проверяю отличие' }, 'a:4', 'r2')
  const resumed = new RunStages('b', event => events.push(event))
  resumed.restore(JSON.parse(JSON.stringify(old.snapshot())))
  assert.equal(resumed.publish(report, 'b:1', 'r3').publication.delivery, 'duplicate')
  assert.equal(resumed.activeId, old.activeId)
  resumed.endTurn()
  assert.equal(resumed.publish(report, 'b:2', 'r4').publication.delivery, 'published')
  assert.equal(eventsOf(events, 'assistant_message').length, 3)
})

test('re-importing identical attachments only suppresses exact repeats, including after a checkpoint', () => {
  const events = []
  let stages = new RunStages('a', event => events.push(event))
  const send = (id, version, message = fact) => {
    const control = { action: 'message', message, attachments: [{ id, path: id + '.txt' }] }
    Object.defineProperty(control, 'attachmentVersions', { value: [version] })
    return stages.publish(control, 'local:' + id, 'round:' + id)
  }
  const first = send('one', 'source-v1')
  assert.ok(!JSON.stringify(first).includes('source-v1'))
  const saved = stages.snapshot()
  stages = new RunStages('b', event => events.push(event))
  stages.restore(saved)
  assert.equal(send('two', 'source-v1').publication.delivery, 'duplicate')
  assert.equal(send('three', 'source-v2').publication.delivery, 'published')
  assert.equal(send('four', 'source-v2', 'Описание изменилось.').publication.delivery, 'published')
  assert.deepEqual(eventsOf(events, 'assistant_message').map(e => e.attachments[0].id), ['one', 'three', 'four'])
  assert.ok(!JSON.stringify(events).includes('source-v'))
})

test('attachment receipts belong to one stage or reply and a repeated close does not manufacture a new stage', () => {
  const events = []
  const stages = new RunStages('a', event => events.push(event))
  const send = (id, action, message, target, files) => stages.publish({
    action, message, target, attachments: files?.map(name => ({ id: id + name, path: name })), attachmentVersions: files
  }, id, id).publication
  send('a', 'start', 'Первый этап', 'stage', ['A'])
  assert.equal(send('b', 'attach', '', 'stage', ['A']).delivery, 'duplicate')
  assert.deepEqual(send('c', 'attach', '', 'stage', ['A', 'B']).attachmentRefs, ['cB'])
  assert.deepEqual(send('d', 'attach', '', 'reply', ['A']).attachmentRefs, ['dA'])
  assert.equal(send('e', 'finish', 'Выполнено').delivery, 'published')
  assert.equal(send('f', 'finish', 'Выполнено').delivery, 'duplicate')
  assert.deepEqual(send('g', 'start', 'Второй этап', 'stage', ['A']).attachmentRefs, ['gA'])
  assert.deepEqual(eventsOf(events, 'stage_start').map(s => s.message), ['Первый этап', 'Второй этап'])
  assert.deepEqual(eventsOf(events, 'stage_rewrite').flatMap(s => s.attachments?.map(a => a.id) || []), ['cB'])
})

test('adding a file to an unchanged title or outcome updates the original card without repeating a file-only chat', () => {
  const events = []
  let stages = new RunStages('a', event => events.push(event))
  const receipts = new Map()
  const send = (id, action, target, version) => {
    const result = stages.publish({
      action, message: action === 'start' ? 'Готовлю таблицы' : 'Таблицы готовы', target,
      ...(action === 'start' && { previousResult: 'Сверил данные' }),
      attachments: [{ id, path: version + '.csv' }], attachmentVersions: [version]
    }, id, id)
    receipts.set(id, result.accepted)
    return result.publication
  }
  const original = send('a', 'start', 'stage', 'A')
  stages.observe('read-action', undefined, 'read', 'input.csv', 'ok')
  assert.equal(send('b', 'start', 'stage', 'B').stageId, original.stageId)
  assert.equal(receipts.get('b').action, 'attach')
  assert.equal(receipts.get('b').previousResult, undefined)
  const closed = send('c', 'finish', 'stage', 'C')
  assert.equal(closed.stageId, original.stageId)
  assert.deepEqual(closed.relatedActionIds, ['read-action'])
  assert.equal(send('d', 'finish', 'stage', 'D').stageId, original.stageId)
  assert.equal(send('e', 'finish', 'new_message', 'E').stageId, original.stageId)
  const saved = stages.snapshot()
  stages = new RunStages('b', event => events.push(event))
  stages.restore(saved)
  assert.equal(send('f', 'finish', 'new_message', 'E').delivery, 'duplicate')
  assert.equal(send('g', 'finish', 'new_message', 'F').stageId, original.stageId)
  assert.deepEqual(eventsOf(events, 'stage_start').map(e => e.stageId), [original.stageId])
  assert.deepEqual(eventsOf(events, 'stage_rewrite').map(e => [e.stageId, e.state, e.attachments?.[0]?.id]), [
    [original.stageId, 'working', 'b'], [original.stageId, 'done', 'c'], [original.stageId, 'done', 'd']
  ])
  assert.deepEqual(eventsOf(events, 'assistant_message').map(e => e.attachments[0].id), ['e', 'g'])
})

test('streamed prefix decisions are invariant at every chunk boundary, including CRLF, code, indentation and corrections', () => {
  const reports = new TurnMessages()
  reports.remember(fact)
  reports.remember('Проверил таблицу.')
  reports.remember('1. Важный пункт')
  reports.remember('# Заголовок')
  for (const [raw, wanted = raw] of [
    [fact, ''], [fact + '\r\n \r\n' + answer, answer], [fact + '\n\nПроверил таблицу.\n\n' + answer, answer],
    [fact + '\n\n    return 42', '    return 42'], [fact + '\n\n' + fact.slice(0, -2), fact.slice(0, -2)],
    [fact + ' Вижу ещё одно отличие.'], [fact + '\nДругая строка.'], ['1. Важный пункт\n\n2. Вывод'],
    ['# Заголовок\n\nИтог'], ['    ' + fact + '\n\nДалее.'], ['Текст\n\n' + fact]
  ]) {
    assert.equal(reports.visibleReply(raw), wanted)
    for (let i = 1; i <= raw.length; i++) {
      const prefix = reports.visibleReply(raw.slice(0, i), true)
      if (prefix) assert.equal(prefix + raw.slice(i), wanted, 'unsafe early release at ' + i)
    }
  }
})
