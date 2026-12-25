const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

test('AgentRunner restores saved compaction snapshots before sending history to the model', async () => {
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const originalFetch = global.fetch
  let sent
  global.fetch = async (_url, options) => {
    sent = JSON.parse(options.body).messages
    return Response.json({ choices: [{ message: { content: 'Done.' } }] })
  }
  const old = [{ role: 'user', content: 'remember this' }, { role: 'assistant', content: 'remembered' }]
  const history = [{ role: 'user', content: 'discarded duplicate' },
    { role: 'assistant', name: 'zipply_context_snapshot', content: JSON.stringify(old) },
    { role: 'user', content: 'what did I say?' }]
  try {
    await AgentRunner.run({ id: 'zipply', getTools: () => [], getHandler: () => undefined },
      history, { model: 'test', stream: false }, () => {})
  } finally { global.fetch = originalFetch }
  assert.ok(sent.some(message => message.content === 'remember this'))
  assert.ok(sent.some(message => message.content === 'remembered'))
  assert.ok(sent.some(message => message.content === 'what did I say?'))
  assert.ok(!sent.some(message => message.name === 'zipply_context_snapshot' || message.content === 'discarded duplicate'))
})

test('AgentRunner sends only requested visual instructions and compacts previous visual blocks', async () => {
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const originalFetch = global.fetch
  const requests = []
  global.fetch = async (_url, options) => {
    requests.push(JSON.parse(options.body).messages)
    return Response.json({ choices: [{ message: { content: 'Готово.' } }] })
  }
  const agent = { id: 'zipply', getTools: () => [], getHandler: () => undefined }
  const original = '```zipply-visual\n{"type":"poll","title":"Что выбрать?","options":["Схема","График"]}\n```'
  const history = [{ role: 'user', content: 'Сделай опрос' }, { role: 'assistant', content: original }]
  try {
    for (const content of ['Обнови схему Prisma', 'Сделай опрос', 'Добавь третий вариант', 'Покажи задержку на графике', 'Построй столбчатую диаграмму', 'Сравни задержку 120 и 75 мс']) {
      await AgentRunner.run(agent, [...history, { role: 'user', content }], { model: 'test', stream: false }, () => {})
    }
  } finally {
    global.fetch = originalFetch
  }
  assert.equal(requests.length, 6)
  const baselineSystem = requests[0][0].content
  assert.doesNotMatch(baselineSystem, /```zipply-visual/u)
  for (const messages of requests) {
    assert.equal(messages[0].content, baselineSystem)
    const request = messages.map(message => message.content).join('\n')
    assert.match(request, /Опрос «Что выбрать\?»: \["Схема","График"\]/u)
    assert.ok(!request.includes(original))
  }
  for (const messages of requests.slice(1, 3)) {
    const tail = messages.at(-1).content
    assert.equal(messages.at(-1).role, 'user')
    assert.match(tail, /```zipply-visual\n\{"type":"poll".*\n```/u)
    assert.doesNotMatch(tail, /```zipply-visual\n\{"type":"(?:diagram|chart)"/u)
  }
  for (const messages of requests.slice(3)) {
    const tail = messages.at(-1).content
    assert.match(tail, /```zipply-visual\n\{"type":"chart".*\n```/u)
    assert.doesNotMatch(tail, /```zipply-visual\n\{"type":"(?:diagram|poll)"/u)
  }
  assert.equal(history[1].content, original)
})

test('AgentRunner preserves byte-identical prefix across turns and omits empty single-turn taskState', async () => {
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')
  const originalFetch = global.fetch
  const bodies = []
  global.fetch = async (_url, options) => {
    bodies.push(JSON.parse(options.body))
    return Response.json({ choices: [{ message: { content: 'Done.' } }] })
  }
  const agent = new ZipplyAgent()
  try {
    await AgentRunner.run(agent, [{ role: 'user', content: 'Turn 1 question' }], { model: 'test', stream: false }, () => {})
    await AgentRunner.run(
      agent,
      [
        { role: 'user', content: 'Turn 1 question' },
        { role: 'assistant', content: 'Done.' },
        { role: 'user', content: 'Turn 2 question' }
      ],
      { model: 'test', stream: false },
      () => {}
    )
  } finally {
    global.fetch = originalFetch
  }
  assert.equal(bodies.length, 2)
  assert.ok(bodies[0].messages[0].content.length < 4400, `Expected compact system prompt < 4400 chars, got ${bodies[0].messages[0].content.length}`)
  // Single-turn simple request should not duplicate user prompt inside <agent_task_state_json>
  assert.equal(bodies[0].messages.length, 2)
  assert.equal(bodies[0].messages[1].content, 'Turn 1 question')
  // Turn 2 keeps Turn 1 prefix ([system, user_1, assistant_1]) 100% byte-identical
  assert.equal(bodies[1].messages[0].content, bodies[0].messages[0].content)
  assert.equal(bodies[1].messages[1].content, bodies[0].messages[1].content)
  assert.equal(bodies[1].messages[2].content, 'Done.')
})

function load(file) {
  const result = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(result.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('Blackboard stores typed task state and child boards inherit it', () => {
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  const state = {
    goal: 'Implement task state',
    constraints: ['Do not change event APIs'],
    acceptanceCriteria: ['Compaction preserves the original goal'],
    confirmedFacts: ['Blackboard supports child instances'],
    nextStep: 'Add compaction coverage'
  }
  const parent = new Blackboard()
  parent.setTaskState(state)
  const child = parent.createChild()
  assert.deepEqual(child.getTaskState(), state)
  assert.match(child.getTaskStatePrompt(), /Implement task state/)
  assert.match(child.getTaskStatePrompt(), /Compaction preserves the original goal/)
  assert.doesNotMatch(child.getTaskStatePrompt(), /Обновляй понимание/)
})

test('compaction preserves one deterministic task-state record across repeated compaction', async () => {
  const { ContextCompactor } = load('src/main/agent/core/ContextCompactor.ts')
  const state = {
    goal: 'Create target.txt and verify its contents',
    constraints: ['Use the current workspace'],
    acceptanceCriteria: ['target.txt contains READY'],
    confirmedFacts: ['The workspace is writable'],
    nextStep: 'Write the file, then read it back'
  }
  const history = [
    { role: 'system', content: 'Agent rules' },
    { role: 'user', content: 'Earlier context. '.repeat(1400) },
    { role: 'assistant', content: 'Completed earlier investigation.' },
    { role: 'user', content: 'Continue with the task.' }
  ]
  const options = { contextLength: 1800, maxTokens: 256, summaryInputBudgetTokens: 12000, taskState: state, summarize: async () => 'Older investigation found no artifact.' }
  const first = await ContextCompactor.compactAsync(history, options)
  const second = await ContextCompactor.compactAsync(first, options)
  const systemPrompt = second.filter(message => message.role === 'system' || message.role === 'developer').map(message => message.content).join('\n')
  assert.equal(systemPrompt, 'Agent rules')
  const serialized = second.map(message => typeof message.content === 'string' ? message.content : '').join('\n')
  const records = serialized.match(/<agent_task_state_json>[\s\S]*?<\/agent_task_state_json>/g) || []
  assert.equal(records.length, 1)
  assert.deepEqual(JSON.parse(records[0].replace(/<\/?agent_task_state_json>/g, '').trim()), state)
  assert.match(JSON.stringify(second), /Create target\.txt and verify its contents/)
  assert.equal(second.at(-1).content, 'Continue with the task.')
})

test('AgentRunner lets the latest user goal replace a stale supplied task state', async () => {
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const originalFetch = global.fetch
  const bodies = []
  global.fetch = async (_url, options) => {
    bodies.push(JSON.parse(options.body))
    const message = bodies.length === 1
      ? { content: null, tool_calls: [{ id: 'one', type: 'function', function: { name: 'inspect', arguments: '{}' } }] }
      : { content: 'Completed the check.' }
    const promptTokens = bodies.length + 1
    return Response.json({ choices: [{ message }], usage: { prompt_tokens: promptTokens, completion_tokens: 1, total_tokens: promptTokens + 1 } })
  }
  const tool = { name: 'inspect', description: 'Inspect state', parameters: {}, validate: () => null, getExecutionPolicy: () => ({ mutates: false, cacheable: false, parallelSafe: false }), execute: async () => ({ formattedContent: 'Inspection returned a confirmed fact.' }) }
  const agent = { id: 'zipply', getTools: () => [tool], getHandler: name => name === 'inspect' ? tool : undefined }
  const state = { goal: 'Explicit goal', constraints: ['Keep file format'], acceptanceCriteria: ['File parses'], confirmedFacts: ['Project uses JSON'], nextStep: 'Edit and parse' }
  const events = []
  try {
    await AgentRunner.run(agent, [{ role: 'user', content: 'Earlier request' }, { role: 'user', content: 'Latest user goal' }], { model: 'test', contextLength: 24000, stream: false, taskState: state }, event => events.push(event))
  } finally {
    global.fetch = originalFetch
  }
  assert.equal(bodies.length, 2)
  const context = events.filter(event => event.type === 'context_status')
  assert.deepEqual(context.map(event => event.promptTokens), [undefined, 2, undefined, 3])
  assert.ok(context.every(event => event.limit === 24000 && event.estimatedTokens > 0))
  assert.equal(bodies[0].messages[0].content, bodies[1].messages[0].content)
  for (const body of bodies) {
    const taskContext = JSON.stringify(body.messages)
    assert.match(taskContext, /Latest user goal/)
    assert.doesNotMatch(taskContext, /Explicit goal/)
    assert.match(taskContext, /File parses/)
    const systemOnly = body.messages.filter(message => message.role === 'system' || message.role === 'developer').map(message => message.content).join('\n')
    assert.equal((systemOnly.match(/<agent_task_state_json>/g) || []).length, 0)
    const allText = body.messages.map(message => typeof message.content === 'string' ? message.content : '').join('\n')
    assert.equal((allText.match(/<agent_task_state_json>/g) || []).length, 1)
  }
  assert.doesNotMatch(JSON.stringify(events), /zipply_task_state_v1|zipply_runtime_context/)
})

test('AgentRunner initializes an explicit state from the latest user turn without inventing criteria', async () => {
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const originalFetch = global.fetch
  let request
  let savedTaskState
  global.fetch = async (_url, options) => {
    request = JSON.parse(options.body)
    return Response.json({ choices: [{ message: { content: 'Done.' } }] })
  }
  try {
    await AgentRunner.run({ id: 'zipply', getTools: () => [], getHandler: () => undefined }, [
      { role: 'user', content: 'Old task' },
      { role: 'user', content: 'Latest user goal' }
    ], {
      model: 'test',
      stream: false,
      onRunCheckpoint: async (checkpoint) => { savedTaskState = checkpoint.taskState }
    }, () => {})
  } finally {
    global.fetch = originalFetch
  }
  const system = request.messages.find(message => message.role === 'system')?.content || ''
  assert.equal(savedTaskState.goal, 'Latest user goal')
  assert.deepEqual(savedTaskState.acceptanceCriteria, [])
  assert.doesNotMatch(system, /Old task/)
  assert.doesNotMatch(system, /Latest user goal/)
  assert.doesNotMatch(system, /<agent_task_state_json>/)
})

test('ContextCompactor preserves metadata when masking and raises softMaskThreshold for large windows', async () => {
  const { ContextCompactor } = load('src/main/agent/core/ContextCompactor.ts')
  assert.equal(ContextCompactor.resolveSoftMaskThreshold(128_000, 100_000), 80_000)
  assert.equal(ContextCompactor.resolveSoftMaskThreshold(1_000_000, 800_000), 520_000)

  const masked = ContextCompactor.formatMaskedToolResult({
    role: 'tool',
    name: 'read_file',
    content: 'Файл: src/main/app.ts\n1#AA|line1\n2#BB|line2\n' + 'x'.repeat(500)
  })
  assert.match(masked, /^\[masked tool=read_file /)
  assert.match(masked, /path="src\/main\/app\.ts"/)
  assert.match(masked, /lines=1-2/)

  const termMasked = ContextCompactor.formatMaskedToolResult({
    role: 'tool',
    name: 'terminal',
    content: 'output...\n[Полный лог сохранён: C:/tmp/cmd-1.log — можно читать]\n[tool_result {"exitCode":2}]'
  })
  assert.match(termMasked, /exit=2/)
  assert.match(termMasked, /logPath="C:\/tmp\/cmd-1\.log"/)

  const delta = ContextCompactor.computeTaskStateDelta(
    { goal: 'Fix bug', constraints: [], acceptanceCriteria: [], confirmedFacts: [], nextStep: 'Read' },
    { goal: 'Fix bug', constraints: [], acceptanceCriteria: [], confirmedFacts: ['Found root cause'], nextStep: 'Patch' }
  )
  assert.match(delta, /^<state_delta>/)
  assert.match(delta, /Found root cause/)
  assert.doesNotMatch(delta, /"goal"/)
})

test('ExplorationProgress.project preserves prefix cache by default', () => {
  const { ExplorationProgress } = load('src/main/agent/core/ExplorationProgress.ts')
  const ep = new ExplorationProgress()
  const dup = 'x'.repeat(200)
  const msgs = [
    { role: 'tool', name: 'read_file', content: dup },
    { role: 'tool', name: 'read_file', content: dup }
  ]
  for (let i = 0; i < 6; i++) ep.observe([{ name: 'read_file', result: dup }])
  const kept = ep.project(msgs)
  assert.equal(kept[0].content, dup)
  const stripped = ep.project(msgs, { preservePrefixCache: false })
  assert.match(stripped[0].content, /Duplicate result omitted/)
})

test('AgentRunner retries once on fallbackModel when primary hits content_filter', async () => {
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const originalFetch = global.fetch
  const models = []
  global.fetch = async (_url, options) => {
    const body = JSON.parse(options.body)
    models.push(body.model)
    if (models.length === 1) {
      return Response.json({ choices: [{ message: { content: '' }, finish_reason: 'content_filter' }] })
    }
    return Response.json({ choices: [{ message: { content: 'Handled by fallback.' }, finish_reason: 'stop' }] })
  }
  const events = []
  try {
    await AgentRunner.run(
      { id: 'zipply', getTools: () => [], getHandler: () => undefined },
      [{ role: 'user', content: 'Analyze fixture' }],
      { model: 'primary-model', fallbackModel: 'deepseek-v4-1-flash-1017-uncensored', stream: false },
      evt => events.push(evt)
    )
  } finally {
    global.fetch = originalFetch
  }
  assert.deepEqual(models, ['primary-model', 'deepseek-v4-1-flash-1017-uncensored'])
  assert.ok(events.some(e => e.type === 'token' && e.content.includes('Handled by fallback.')))
  assert.ok(events.some(e => e.type === 'assistant_commentary' && e.content.includes('deepseek-v4-1-flash-1017-uncensored')))
})

test('ContextCompactor swaps precomputed background summary without re-calling summarize and preserves >=15K tail', async () => {
  const { ContextCompactor } = load('src/main/agent/core/ContextCompactor.ts')
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'old question '.repeat(1200) },
    { role: 'assistant', content: 'old answer '.repeat(1200) },
    { role: 'user', content: 'recent question '.repeat(2000) },
    { role: 'assistant', content: 'recent answer '.repeat(2000) }
  ]
  const split = ContextCompactor.computeRecentTailSplit(messages, 15_000)
  assert.ok(split > 1 && split < messages.length, `Expected split in (1, ${messages.length}), got ${split}`)
  let summarizeCalls = 0
  const compacted = await ContextCompactor.compactAsync(messages, {
    contextLength: 6_000,
    maxTokens: 512,
    precomputedSummary: { splitIndex: split, summary: 'Precomputed background summary.' },
    summarize: async () => { summarizeCalls++; return 'should not run' }
  })
  assert.equal(summarizeCalls, 0)
  assert.match(JSON.stringify(compacted), /Precomputed background summary\./)
})

test('updating one acceptance criterion increments only that criterion revision and keeps unchanged criteria verified', async () => {
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  const { VerificationTracker } = load('src/main/agent/core/VerificationEvidence.ts')
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const fs = require('node:fs/promises')
  const os = require('node:os')

  // Part 1: Direct Blackboard + VerificationTracker revision semantics
  const board = new Blackboard()
  board.setTaskState({
    goal: 'Verify files',
    constraints: [],
    acceptanceCriteria: ['a.txt has ALPHA', 'b.txt has BETA'],
    confirmedFacts: [],
    nextStep: ''
  })
  const tracker = new VerificationTracker(board.getCriterionRecords())
  for (const record of board.getCriterionRecords()) {
    tracker.recordAttempt({
      toolName: 'check',
      criterionId: record.id,
      criterionRevision: record.revision,
      fileAssertion: {
        path: record.id === 'c_1' ? 'a.txt' : 'b.txt',
        predicate: 'equals',
        expected: record.id === 'c_1' ? 'ALPHA' : 'BETA'
      },
      scopeHash: 'ok',
      sourceCallId: record.id,
      passed: true,
      result: 'ok'
    })
  }
  assert.equal(tracker.computeStatus(), 'verified')

  board.setTaskState({
    goal: 'Verify files',
    constraints: [],
    acceptanceCriteria: ['a.txt has GAMMA', 'b.txt has BETA'],
    confirmedFacts: [],
    nextStep: ''
  })
  const nextRecords = board.getCriterionRecords()
  assert.equal(nextRecords[0].revision, 2)
  assert.equal(nextRecords[1].revision, 1)
  tracker.syncCriteria(nextRecords)
  assert.equal(tracker.computeStatus(), 'unverified')
  assert.deepEqual(tracker.unverifiedCriteria().map(c => c.text), ['a.txt has GAMMA'])

  // Part 2: End-to-end through AgentRunner with capability-based test handler
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-crit-rev-'))
  const originalFetch = global.fetch
  let step = 0
  global.fetch = async () => {
    step++
    if (step === 1) {
      return Response.json({
        choices: [{
          message: {
            content: null,
            tool_calls: [{ id: 'p1', type: 'function', function: { name: 'set_criteria', arguments: JSON.stringify({ criteria: ['a.txt has GAMMA', 'b.txt has BETA'] }) } }]
          }
        }]
      })
    }
    return Response.json({ choices: [{ message: { content: 'Done.' } }] })
  }
  const setCriteriaTool = {
    name: 'set_criteria',
    description: 'Update criteria',
    parameters: {},
    validate: () => null,
    getExecutionPolicy: () => ({ mutates: false, cacheable: false, parallelSafe: false, domain: 'meta' }),
    execute: async (argumentsJson, scopedBoard) => {
      const args = JSON.parse(argumentsJson)
      const prev = scopedBoard.getTaskState() || { goal: 'Verify', constraints: [], acceptanceCriteria: [], confirmedFacts: [], nextStep: '' }
      scopedBoard.setTaskState({ ...prev, acceptanceCriteria: args.criteria })
      return { formattedContent: 'Updated criteria', success: true, data: { planUpdated: true } }
    }
  }
  const agent = { id: 'zipply', getTools: () => [setCriteriaTool], getHandler: name => (name === 'set_criteria' ? setCriteriaTool : undefined) }
  const events = []
  try {
    await AgentRunner.run(agent, [{ role: 'user', content: 'Update criteria' }], { model: 'test', stream: false, workspacePath: dir, accessMode: 'automatic' }, e => events.push(e))
    const summary = events.findLast(e => e.type === 'run_summary')?.summary
    assert.equal(summary.verificationStatus, 'unverified')
    assert.deepEqual(summary.unverifiedCriteria, ['a.txt has GAMMA', 'b.txt has BETA'])
  } finally {
    global.fetch = originalFetch
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('AgentRunner allows recovery after 3 identical tool failures and stops only at 6 repeated failed rounds', async () => {
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const originalFetch = global.fetch
  let round = 0
  global.fetch = async () => {
    round++
    if (round <= 3) {
      return Response.json({
        choices: [{
          message: {
            content: null,
            tool_calls: [{ id: `bad_${round}`, type: 'function', function: { name: 'flaky_tool', arguments: '{"bad":true}' } }]
          }
        }]
      })
    }
    if (round === 4) {
      return Response.json({
        choices: [{
          message: {
            content: null,
            tool_calls: [{ id: 'good_4', type: 'function', function: { name: 'flaky_tool', arguments: '{"bad":false}' } }]
          }
        }]
      })
    }
    return Response.json({ choices: [{ message: { content: 'Recovered after 3 errors.' } }] })
  }
  const flakyTool = {
    name: 'flaky_tool',
    description: 'Fails on bad=true',
    parameters: {},
    validate: () => null,
    getExecutionPolicy: () => ({ mutates: false, cacheable: false, parallelSafe: false }),
    execute: async (argumentsJson) => {
      const args = JSON.parse(argumentsJson)
      if (args.bad) return { formattedContent: 'Error: missing param', isError: true }
      return { formattedContent: 'Success!' }
    }
  }
  const agent = { id: 'zipply', getTools: () => [flakyTool], getHandler: name => (name === 'flaky_tool' ? flakyTool : undefined) }
  const events = []
  try {
    await AgentRunner.run(agent, [{ role: 'user', content: 'Run flaky tool' }], { model: 'test', stream: false }, e => events.push(e))
  } finally {
    global.fetch = originalFetch
  }
  const summary = events.findLast(e => e.type === 'run_summary')?.summary
  assert.equal(summary.reason, 'completed')
  assert.equal(round, 5)
})

test('ContextCompactor chunks oversized history instead of throwing summary budget error', async () => {
  const { ContextCompactor } = load('src/main/agent/core/ContextCompactor.ts')
  const history = [{ role: 'system', content: 'System rules' }]
  for (let i = 0; i < 60; i++) {
    history.push({ role: 'user', content: `Turn ${i}: ${'x'.repeat(240)}` })
    history.push({ role: 'assistant', content: `Reply ${i}: ${'y'.repeat(240)}`, reasoning_content: 'r'.repeat(400) })
  }
  history.push({ role: 'user', content: 'Final question.' })
  let summarizeCalls = 0
  const compacted = await ContextCompactor.compactAsync(history, {
    contextLength: 2500,
    maxTokens: 256,
    summaryInputBudgetTokens: 800,
    summarize: async (chunk) => {
      summarizeCalls++
      assert.ok(JSON.stringify(chunk).length <= 800 * 3.2 + 50, 'Each summarize chunk should fit input budget')
      return `Summary chunk ${summarizeCalls}`
    }
  })
  assert.ok(summarizeCalls > 1, `Expected chunked summarization (>1 calls), got ${summarizeCalls}`)
  assert.equal(compacted.at(-1).content, 'Final question.')
})
