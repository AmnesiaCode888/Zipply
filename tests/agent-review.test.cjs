
// Scripted model, real tools and disposable workspaces.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const root = path.resolve(__dirname, '..')
const projectRequire = Module.createRequire(path.join(root, 'package.json'))
const file = path.join(root, 'agent-review-bundle.cjs')
const mod = new Module(file, module)
mod.filename = file
mod.paths = projectRequire.resolve.paths('esbuild')
const imports = ['../services/operationStatus', 'index', 'core/RunJournal', 'core/PlanProgress', 'core/ExplorationProgress', 'core/ContextCompactor', 'tools/TerminalTool', 'tools/VerifyTool', 'tools/WorkspaceDiffTool', 'services/TerminalSessionManager',
  'core/VisualContext', 'core/workspaceChangeIntent', 'core/VerificationEvidence', 'core/ProjectRulesLoader', '../services/changes/WorkspaceChangesService',
  '../services/AgentRunService', '../ipc/AgentInteractionBroker']
const output = projectRequire('esbuild').buildSync({
  stdin: { contents: imports.map(f => 'export * from "./src/main/agent/' + f + '.ts"').join('\n'), resolveDir: root },
  bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false
})
mod._compile(output.outputFiles[0].text, file)
const { AgentRunner, ZipplyAgent, ChatService, ToolExecutor, Blackboard,
  TerminalTool, VerifyTool, TerminalSessionManager, visualPrompt, requestsWorkspaceChange, WorkspaceDiffTool, WorkspaceChangesService } = mod.exports

async function fixture(t) {
  const temp = path.resolve(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(temp, 'zipply-agent-review-'))
  const agent = new ZipplyAgent()
  const board = new Blackboard()
  board.setArtifact('config', { workspacePath: dir, accessMode: 'automatic' })
  board.setTaskState({ goal: 'Пример', constraints: [], acceptanceCriteria: [], confirmedFacts: [], nextStep: '' })
  const cache = new Map()
  const originalChat = ChatService.chat
  t.after(async () => {
    ChatService.chat = originalChat
    assert.equal(path.dirname(dir), temp)
    assert.match(path.basename(dir), /^zipply-agent-review-/)
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const write = (name, body) => fs.writeFile(path.join(dir, name), body)
  async function tool(name, args) {
    const messages = []
    const calls = [{ name, argumentsJson: JSON.stringify(args), id: 'tool' }]
    let result
    await ToolExecutor.executeCalls(agent, calls, messages, board, event => {
      if (event.type === 'tool_result') result = event
    }, undefined, cache)
    return { ...result, text: messages[0].content }
  }
  async function run(goal, next, options = {}, observe = () => {}, expectedReason = 'completed') {
    const requests = [], results = []
    let summary, history
    ChatService.chat = async (_config, messages, tools) => {
      const turn = requests.push(structuredClone({ messages, tools }))
      const call = await next(turn, results)
      if (!call) return { content: 'Ответ.' }
      return { content: '', toolCalls: [call].flat().map(({ toolName = 'terminal', ...args }, i) => ({
        id: 'call-' + turn + '-' + i, name: toolName, argumentsJson: JSON.stringify(args)
      })) }
    }
    await AgentRunner.run(agent, [{ role: 'user', content: goal }], {
      workspacePath: dir, model: 'test', accessMode: 'automatic', runLimits: { rounds: 12 }, ...options
    }, event => {
      observe(event)
      if (event.type === 'history') history = event.messages
      if (event.type === 'run_summary') summary = event.summary
      if (event.type === 'tool_result') results.push(event)
    })
    assert.equal(summary?.reason, expectedReason, summary?.message)
    return { requests, results, summary, history }
  }
  return { dir, agent, run, tool, write, board }
}

test('a project rules failure reports the original error before the first model call', async t => {
  const { run } = await fixture(t)
  t.mock.method(mod.exports.ProjectRulesLoader, 'loadInitial', async () => { throw new Error('test rules unavailable') })
  const events = []
  const { summary, requests } = await run('Check project', () => null, {}, e => events.push(e), 'error')
  assert.equal(requests.length, 0)
  assert.equal(summary.rounds, 0)
  assert.equal(summary.usage.toolSchemaTokens, 0)
  assert.match(summary.message, /test rules unavailable/)
  assert.equal(events.filter(e => e.type === 'error').length, 1)
})

for (const stage of ['loadInitial', 'loadForPaths']) {
  test('stop interrupts stalled project rules at ' + stage + ' without starting an edit', {timeout:3000}, async t => {
    const { dir, agent } = await fixture(t)
    const controller = new AbortController()
    const events = []
    let turns = 0
    t.mock.method(mod.exports.ProjectRulesLoader, stage, () => {
      setImmediate(() => controller.abort())
      return new Promise(() => {})
    })
    ChatService.chat = async () => {
      turns++
      return {content:'',toolCalls:[{id:'edit',name:'write_file',argumentsJson:'{"path":"new.txt","content":"new"}'}]}
    }
    await AgentRunner.run(agent, [{role:'user', content:'Write a file'}], {
      workspacePath:dir, model:'test', accessMode:'automatic'
    }, e => events.push(e), controller.signal)
    assert.equal(turns, stage === 'loadInitial' ? 0 : 1)
    assert.equal(events.find(e => e.type === 'run_summary').summary.reason, 'cancelled')
    assert.equal(events.some(e => e.type === 'tool_start'), false)
    if (turns) {
      const history = events.findLast(e => e.type === 'history').messages
      assert.equal(history.at(-1).tool_call_id, 'edit')
    }
    await assert.rejects(fs.stat(path.join(dir, 'new.txt')), {code:'ENOENT'})
  })
}

test('unreadable personal instructions end with a run summary before model execution', async t => {
  const { dir, run } = await fixture(t)
  const { requests, summary } = await run('Check project', () => null, {userPromptPath:dir}, undefined, 'error')
  assert.equal(requests.length, 0)
  assert.match(summary.message, /пользовательские инструкции/)
})

test('repeating reads within a single tool batch cannot trip the multi-round loop guard', async t => {
  const { run, write } = await fixture(t)
  await write('a.txt', 'Alpha')
  await write('b.txt', 'Beta')
  const { requests } = await run('Read the configuration', n => n === 1
    ? Array.from({length: 8}, (_, i) => ({toolName:'read_file',path:i % 2 ? 'b.txt' : 'a.txt'}))
    : null)
  assert.equal(requests.length, 2)
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /Oscillating tool loop|Repeating a cycle/)
})

test('alternating failed actions are detected across rounds and a changed result breaks the cycle', async t => {
  const { run, write } = await fixture(t)
  const missing = n => ({toolName:'read_file', path:n % 2 ? 'first.txt' : 'second.txt'})
  const loop = await run('Read the configuration', missing, {}, undefined, 'no_progress')
  assert.equal(loop.requests.length, 6)
  assert.match(JSON.stringify(loop.requests[4].messages), /Repeating a cycle/)
  await write('fresh.txt', 'new information')
  const recovered = await run('Read the configuration', n => n === 6 ? {toolName:'read_file',path:'fresh.txt'} : n <= 8 ? missing(n) : null)
  assert.equal(recovered.requests.length, 9)
})

test('a changing diagnostic is new evidence even for identical failed calls', async t => {
  const { agent, run } = await fixture(t)
  let issue = 0
  agent.addTool({
    name: 'diagnose', description: 'Report the next diagnostic', parameters: {},
    validate: () => null,
    getExecutionPolicy: () => ({ mutates: false, cacheable: false, parallelSafe: false }),
    execute: async () => ({ formattedContent: 'Problem ' + ++issue, error: true })
  })
  const { requests } = await run('Check diagnostics', n => n <= 7 ? { toolName:'diagnose' } : null)
  assert.equal(requests.length, 8)
  const repeated = await run('Check a missing file', () => ({ toolName:'read_file', path:'missing.txt' }), {}, undefined, 'error')
  assert.equal(repeated.requests.length, 6)
})

test('stop while waiting for the team cannot publish a successful final answer', {timeout: 3000}, async t => {
  const { dir, agent } = await fixture(t)
  const controller = new AbortController()
  const events = []
  ChatService.chat = async () => ({content:'Preliminary result'})
  await AgentRunner.run(agent, [{role:'user', content:'Review this'}], {
    workspacePath:dir, model:'test',
    beforeTeamFinal: async () => {
      setImmediate(() => controller.abort())
      return new Promise(() => {})
    }
  }, e => events.push(e), controller.signal)
  assert.deepEqual(events.filter(e => e.type === 'run_summary').map(e => e.summary.reason), ['cancelled'])
  assert.ok(!events.some(e => e.type === 'done'))
})

test('a stuck editor preview cannot delay tools indefinitely or publish a stale baseline', {timeout: 4000}, async t => {
  const { dir, agent, write } = await fixture(t)
  const events = []
  const filename = path.join(dir,'preview.txt')
  await write('preview.txt', 'old')
  const original = fs.readFile
  let release
  const stalled = new Promise(resolve => { release = resolve })
  const slowRead = setTimeout(() => release('old'), 2000)
  t.after(() => clearTimeout(slowRead))
  let intercepted = false
  t.mock.method(fs, 'readFile', async (file, ...args) => {
    if (!intercepted && file === filename) { intercepted = true; return stalled }
    return original(file, ...args)
  })
  let turn = 0
  ChatService.chat = async (_, messages, tools, content, reasoning, onTool) => {
    if (++turn > 1) return {content:'Finished.'}
    const args = JSON.stringify({path:'preview.txt',content:'new'})
    onTool('late', 'write_file', args, args)
    return {content:'',toolCalls:[{id:'check', name:'read_file', argumentsJson:'{"path":"other.txt"}'}]}
  }
  await AgentRunner.run(agent, [{role:'user',content:'Read a file'}], {workspacePath:dir,model:'test'}, e => events.push(e))
  assert.equal(intercepted, true)
  assert.equal(turn, 2)
  assert.ok(events.some(e => e.type === 'done'))
  release('old')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(events.some(e => e.type === 'tool_baseline'), false)
})

test('step ids survive reorder, blocked dependencies are skipped and untrusted evidence is ignored', async t => {
  const { tool, board } = await fixture(t)
  const a = { id: 'a', text: 'Server', status: 'blocked', blocker: 'TOKEN=secret-value' }
  const b = { id: 'b', text: 'Deploy', status: 'pending', dependsOn: ['a'] }
  const c = { text: 'Inspect', status: 'pending' }
  await tool('update_plan', { steps: [a, b, c] })
  const state = board.getTaskState()
  assert.equal(state.nextStep, 'Inspect')
  assert.doesNotMatch(state.plan[0].blocker, /secret-value/)
  const id = state.plan[2].id
  await tool('update_plan', { steps: [c, b, a] })
  assert.equal(board.getTaskState().plan[0].id, id)
  await tool('update_plan', { steps: [{ ...c, status: 'completed', result: 'ok', evidence: [{ outcome: 'ok', kind: 'research' }] }] })
  assert.equal(board.getTaskState().plan[0].status, 'in_progress')
  assert.equal(board.getTaskState().plan[0].evidence, undefined)
  await tool('update_plan', { steps: [a, b] })
  assert.equal(board.getTaskState().nextStep, 'Inspect')
  assert.equal(board.getTaskState().plan[2].id, id)
  assert.ok((await tool('update_plan', { steps: [{ ...a, dependsOn: ['b'] }, b] })).error)
  await tool('update_plan', { steps: [c, c] })
  assert.notEqual(board.getTaskState().plan[0].id, board.getTaskState().plan[1].id)
})

test('a renamed step cannot lose evidence or transfer it to a new goal', async t => {
  const { tool, board } = await fixture(t)
  const step = { id: 'read', text: 'Read a', status: 'pending', kind: 'research' }
  await tool('update_plan', { steps: [step] })
  const revision = board.getTaskState().planRevision
  await tool('update_plan', { steps: [step] })
  const state = board.getTaskState()
  assert.equal(state.planRevision, revision)
  const evidence = { callId: 'call', tool: 'read_file', kind: 'research', outcome: 'ok' }
  assert.ok(mod.exports.recordEvidence(state, 'read', revision, evidence, 'a.ts'))
  board.setTaskState(state)
  const replacement = { ...step, text: 'Read b', status: 'completed', result: 'Read b.ts' }
  const rejected = await tool('update_plan', { steps: [replacement] })
  assert.ok(rejected.error)
  assert.match(rejected.text, /Read a/)
  assert.deepEqual(board.getTaskState(), state)
  await tool('update_plan', { steps: [{ ...step, status: 'completed', result: 'Read a.ts' }] })
  assert.equal(board.getTaskState().plan[0].status, 'completed')
  await tool('update_plan', { steps: [{ ...replacement, id: 'new-goal' }] })
  const next = board.getTaskState()
  assert.ok(next.planRevision > revision)
  assert.equal(next.plan[0].status, 'in_progress')
  assert.equal(next.plan[0].result, undefined)
  assert.equal(next.plan[0].evidence, undefined)
  assert.equal(next.plan[0].files, undefined)
  assert.equal(mod.exports.recordEvidence(next, 'read', revision, evidence), false)
})

test('phase fallback follows actual work, preserves explicit titles and records every batched read', async t => {
  const { run, write } = await fixture(t)
  for (const name of ['a.ts','b.ts','c.ts']) await write(name, 'const a = 1')
  const first = { id: 'a', text: 'Inspect pair', status: 'in_progress', kind: 'research' }
  const second = { id: 'b', text: 'Inspect third', status: 'pending', kind: 'research' }
  const done = { ...first, status: 'completed', result: 'Read a.ts and b.ts' }
  const seq = [
    { toolName: 'update_plan', steps: [first, second] },
    [{ toolName: 'stage_message', action: 'start', message: 'Reading two files' },
     { toolName: 'read_file', paths: ['a.ts', 'b.ts'] }],
    { toolName: 'update_plan', steps: [done, second] },
    { toolName: 'read_file', path: 'c.ts' },
    { toolName: 'update_plan', steps: [done, { ...second, status: 'completed', result: 'Read c.ts' }] }
  ]
  const titles = []
  let state
  const { requests } = await run('Study these modules. '.repeat(7), n => seq[n-1],
    { onRunCheckpoint: async cp => { state = cp.taskState } },
    e => { if (e.type === 'stage_start') titles.push(e.message) })
  assert.deepEqual(titles, ['Reading two files', 'Inspect third'])
  assert.deepEqual(state.plan.map(s => s.files), [['a.ts','b.ts'],['c.ts']])
  assert.match(requests[0].messages[0].content, /Work directly for a single objective/)
  assert.match(requests[0].messages[0].content, /Use update_plan for distinct deliverables/)
  assert.doesNotMatch(requests[0].messages.at(-1).content, /before any reads/)
  assert.match(requests[2].messages.at(-1).content, /Evidence recorded for a only/)
})

test('stale verification invalidates dependent work transitively and picks one ready owner', () => {
  const plan = ['a', 'b', 'c'].map((id, i) => ({
    id, text: id, status: 'completed', kind: i ? 'research' : 'check', result: 'ok',
    dependsOn: i ? [i === 1 ? 'a' : 'b'] : [],
    evidence: [{ callId: id, kind: i ? 'research' : 'check', outcome: 'ok', tool: 'test' }]
  })).reverse()
  const state = { plan, planRevision: 4 }
  assert.ok(mod.exports.syncPlanChecks(state, [], true))
  assert.equal(state.planRevision, 5)
  assert.deepEqual(plan.map(s => s.status), ['pending', 'pending', 'in_progress'])
  assert.equal(state.nextStep, 'a')
  assert.ok(plan.slice(0, 2).every(s => !s.evidence && !s.result))
  assert.equal(mod.exports.syncPlanChecks(state, [], true), false)
})

test('blocked plans preserve the final response and report why they are incomplete', async t => {
  const { run } = await fixture(t)
  const steps = [{ id: 'a', text: 'Inspect file', status: 'blocked', blocker: 'Missing file' }]
  const { summary, requests, history } = await run('Inspect file', n => n === 1 ? { toolName: 'update_plan', steps } : null,
    {}, undefined, 'incomplete')
  assert.equal(requests.length, 2)
  assert.equal(summary.taskOutcome, 'unverified')
  assert.match(history.at(-1).content, /Ответ.*Missing file/s)
})

test('early finals trigger another plan reminder only after a step was completed', async t => {
  const { run, write } = await fixture(t)
  await write('a.ts', 'first')
  await write('b.ts', 'second')
  const a = { id: 'a', text: 'Inspect a', kind: 'research', status: 'pending' }
  const b = { id: 'b', text: 'Inspect b', kind: 'research', status: 'pending', dependsOn: ['a'] }
  const done = { ...a, status: 'completed', result: 'Read a.ts' }
  const sequence = [
    { toolName: 'update_plan', steps: [a, b] },
    { toolName: 'read_file', path: 'a.ts' },
    null,
    { toolName: 'update_plan', steps: [done, b] },
    { toolName: 'read_file', path: 'b.ts' },
    null,
    { toolName: 'update_plan', steps: [done, { ...b, status: 'completed', result: 'Read b.ts' }] }
  ]
  let state
  const { requests } = await run('Inspect both files', n => sequence[n - 1],
    { onRunCheckpoint: async cp => { state = cp.taskState } })
  for (const index of [3, 6]) assert.match(requests[index].messages.at(-1).content, /plan has unfinished steps/)
  assert.deepEqual(state.plan.map(s => [s.status, s.files]), [['completed', ['a.ts']], ['completed', ['b.ts']]])
  assert.equal(requests.length, 8)
  const stalled = await run('Inspect both files', n => n === 1 ? sequence[0] : null, {}, undefined, 'incomplete')
  assert.equal(stalled.requests.length, 3)
})

test('a mid-task question keeps the active step and its evidence through a visible answer', async t => {
  const { run, write } = await fixture(t)
  await write('a.ts', 'first')
  await write('b.ts', 'second')
  const step = { id: 'inspect', kind: 'research', text: 'Inspect both files', status: 'in_progress' }
  const question = 'Расскажи, что уже выяснил'
  const reply = 'В a.ts записано first. Проверяю b.ts.'
  const sequence = [
    { toolName: 'update_plan', steps: [step] },
    { toolName: 'read_file', path: 'a.ts' },
    { toolName: 'stage_message', action: 'message', message: reply },
    { toolName: 'read_file', path: 'b.ts' },
    { toolName: 'update_plan', steps: [{ ...step, status: 'completed', result: 'Read both files' }] }
  ]
  const pending = [], events = []
  let applied, latest, revision
  const { requests } = await run('Inspect both files', n => sequence[n - 1], {
    consumeSteers: () => pending.splice(0),
    onRunCheckpoint: async cp => {
      latest = cp.taskState
      if (cp.appliedSteers?.includes(question)) applied = structuredClone(latest)
    }
  }, event => {
    if (event.type === 'tool_start' && event.toolName === 'read_file') {
      events.push('read')
    }
    if (event.type === 'tool_result' && events.length === 1 && !applied) {
      revision = latest.planRevision
      pending.push(question)
    }
    if (event.type === 'assistant_message') events.push(event.message)
  })
  assert.match(requests[0].messages[0].content, /stage_message with action="message"/)
  assert.match(requests[0].messages[0].content, /stage_message with action="start"/)
  assert.ok(requests[2].messages.some(m => m.role === 'user' && m.content === question))
  assert.equal(applied.planRevision, revision)
  assert.equal(applied.plan[0].status, 'in_progress')
  assert.deepEqual(applied.plan[0].files, ['a.ts'])
  assert.deepEqual(events, ['read', reply, 'read'])
  assert.deepEqual(latest.plan[0].files.sort(), ['a.ts', 'b.ts'])
})

test('summary separates phase intent, reported outcome and standalone messages', async () => {
  const history = ['start', 'finish', 'message'].flatMap(action => [
    { role: 'assistant', content: '', tool_calls: [{ id: action, type: 'function',
      function: { name: 'stage_message', arguments: JSON.stringify({ action, message: 'Session check' }) } }] },
    { role: 'tool', name: 'stage_message', tool_call_id: action, content: 'ok' }
  ])
  const summary = await mod.exports.summaryTranscript(history)
  assert.deepEqual(summary.map(m => m.content), [
    'Intent: Session check', 'Reported outcome: Session check', 'Message: Session check'
  ])
})

test('parallel reads are bound to their step and only confirmed current reads shrink during compaction', async t => {
  const { run, write } = await fixture(t)
  await write('a.ts', 'const found = 1\n'.repeat(250))
  await write('b.ts', 'const other = 2\n'.repeat(250))
  const step = { id: 'find', kind: 'research', text: 'Find cause', status: 'in_progress' }
  const sequence = [
    { toolName: 'update_plan', steps: [step] },
    ['a.ts','b.ts'].map(path => ({ toolName: 'read_file', path })),
    { toolName: 'stage_message', action: 'start', message: 'Next', previous_result: 'Found the cause in a.ts' },
    { toolName: 'update_plan', steps: [{ ...step, status: 'completed', result: 'Found the cause in a.ts' }] }
  ]
  let cp
  await run('Inspect code', n => sequence[n-1], { onRunCheckpoint: async x => { cp = x } })
  const saved = cp.taskState.plan[0]
  assert.equal(saved.status, 'completed')
  assert.deepEqual(saved.files.sort(), ['a.ts', 'b.ts'])
  const project = current => mod.exports.summaryTranscript(cp.history, cp.taskState, current)
  const full = await project(async () => false)
  const compact = await project(async p => p === 'a.ts')
  const text = JSON.stringify(compact)
  assert.match(JSON.stringify(full), /const found/)
  assert.match(JSON.stringify(full), /Intent: Next/)
  assert.equal(JSON.stringify(full).split('Found the cause in a.ts').length - 1, 1)
  assert.doesNotMatch(text, /const found/)
  assert.match(text, /const other/)
  assert.match(text, /Found the cause/)
  assert.match(JSON.stringify(cp.history), /const found/)
  assert.ok(text.length < JSON.stringify(full).length)
  t.diagnostic('Transcript characters: raw ' + JSON.stringify(cp.history).length + ', notes ' + JSON.stringify(full).length + ', notes + one verified read ' + text.length)
})

test('a later scan cannot evict the last edit outcome or turn a failed edit into success', () => {
  const { recordEvidence, canComplete } = mod.exports
  const step = { id: 'fix', text: 'Fix', kind: 'edit', status: 'in_progress' }
  const state = { plan: [step], planRevision: 1 }
  for (const outcome of ['ok', 'failed']) {
    const log = entry => recordEvidence(state, 'fix', 1, entry)
    log({ callId: outcome, tool: 'edit_file', kind: 'edit', outcome })
    for (let i=0; i<12; ++i) log({ callId: outcome+i, tool: 'read_file', kind: 'research', outcome: 'ok' })
    step.result = 'Fixed'
    assert.equal(step.evidence.length, 8)
    assert.equal(step.evidence[0].outcome, outcome)
    assert.equal(canComplete(step), outcome === 'ok')
  }
})

test('late and duplicate results do not affect a different plan, old checks cannot certify the next run', () => {
  const { recordEvidence, syncPlanChecks, mergePlan } = mod.exports
  const step = { id: 'test', text: 'Verify', kind: 'check', status: 'in_progress' }
  const state = { plan: [step], planRevision: 2 }
  const entry = { callId: 'v1', kind: 'check', outcome: 'ok', tool: 'verify' }
  assert.equal(recordEvidence(state, 'test', 1, entry), false)
  assert.equal(recordEvidence(state, 'test', 2, entry), true)
  assert.equal(recordEvidence(state, 'test', 2, entry), false)
  state.plan = mergePlan(state, [{ ...step, status: 'completed', result: 'Passed' }], false)
  assert.equal(state.plan[0].status, 'completed')
  syncPlanChecks(state, [], true)
  assert.equal(state.plan[0].status, 'in_progress')
  assert.equal(state.plan[0].result, undefined)
})

test('same search across restored checkpoints blocks, changed file and new ranges stay available', () => {
  const { ExplorationProgress } = mod.exports
  let progress = new ExplorationProgress()
  const read = version => [{ name: 'read_file', result: 'data', data: { range: { path: 'a', start: 1, end: 9, version } } },
    { name: 'update_plan', result: 'new heading' }]
  let action
  for (let i = 0; i < 7; i++) {
    action = progress.observe(read('a'))
    progress = new ExplorationProgress(JSON.parse(JSON.stringify(progress.snapshot())))
  }
  assert.equal(action, 'blocked')
  assert.notEqual(progress.observe(read('b')), 'blocked')
})

test('continue restores the unfinished plan only in the same workspace and a new task starts fresh', async t => {
  const { dir } = await fixture(t)
  const { AgentRunService, AgentInteractionBroker, RunJournalStore } = mod.exports
  const journal = new RunJournalStore(dir)
  const service = new AgentRunService(new AgentInteractionBroker(), { getChatConfig: () => ({ model: 'test' }) }, journal)
  const sender = { id: 8, isDestroyed: () => false, once() {}, removeListener() {}, send() {} }
  const requests = []
  ChatService.chat = async (_, messages) => {
    requests.push(JSON.stringify(messages))
    if (requests.length === 1) return { content: '', toolCalls: [{ id: 'p', name: 'update_plan',
      argumentsJson: JSON.stringify({ steps: [{ id: 'read', text: 'Inspect parser', status: 'in_progress' }] }) }] }
    return { content: 'ok' }
  }
  const history = [], firstRequests = []
  for (const goal of ['Inspect project', 'Продолжай', 'Tell me the time']) {
    const start = requests.length
    history.push({ role: 'user', content: goal })
    await service.execute(sender, { sessionId: 'chat', requestId: String(history.length), history: [...history],
      settings: { accessMode: 'automatic', workspacePath: dir } })
    firstRequests.push(requests[start])
    history.push({ role: 'assistant', content: 'ok' })
  }
  assert.match(firstRequests[1], /Inspect parser/)
  assert.match(firstRequests[1], /Inspect project/)
  assert.doesNotMatch(firstRequests[2], /Inspect parser/)
  assert.equal(requests.length, 6)
  assert.equal((await journal.load('chat')).taskState.plan, undefined)
})

test('three 512K compactions retain the goal, latest correction, active step and error', async () => {
  const { ContextCompactor: C, progressHint } = mod.exports
  const taskState = { goal: 'Repair export', constraints: ['No API changes'], confirmedFacts: [], acceptanceCriteria: [],
    plan: [{ id: 'check', text: 'Verify export', status: 'in_progress', attempts: ['E42 invalid CSV'] }],
    nextStep: 'Check delimiter', userCorrections: [] }
  let history = [{ role: 'system', content: 'sys' }, { role: 'user', content: taskState.goal }]
  let calls = 0
  for (const correction of ['Keep JSON', 'Drop JSON, only CSV', 'Use comma']) {
    taskState.userCorrections.push(correction)
    history.push({ role: 'assistant', content: 'x'.repeat(1_210_000) }, { role: 'user', content: correction })
    history = await C.compactAsync(history, { contextLength: 512000, taskState, summarize: async messages => {
      calls++
      const current = JSON.parse(messages.at(-1).content)
      assert.equal(current.corrections.at(-1), correction)
      return 'Prior summary'
    } })
    const state = history.find(m => m.name === C.RUNTIME_CONTEXT_NAME).content
    for (const text of ['No API changes', 'Repair export', 'E42 invalid CSV', 'Check delimiter', correction, 'in_progress']) {
      assert.ok(state.includes(text), text)
    }
    assert.equal(history.at(-1).content, correction)
    const restored = JSON.parse(state.split('<agent_task_state_json>')[1].split('</agent_task_state_json>')[0])
    assert.match(progressHint(restored, calls + 1, true), /Active id: check.*update_plan.*stage_message/)
    assert.equal(progressHint({ ...restored, planMode: true }, calls + 1, true), undefined)
  }
  assert.equal(calls, 3)
})

test('repeating reads despite stage messages switches to independent work and leaves dependencies pending', async t => {
  const { run, write } = await fixture(t)
  await write('a.ts', 'hello')
  const steps = [{ id: 'stuck', text: 'Study', status: 'in_progress' },
    { id: 'follow', text: 'Edit', status: 'pending', dependsOn: ['stuck'] },
    { id: 'free', text: 'Check config', status: 'pending' }]
  let state
  await run('Исправь ошибку в a.ts', n => {
    if (n === 1) return { toolName: 'update_plan', steps }
    if (n <= 8) return [{ toolName: 'read_file', path: 'a.ts' }, { toolName: 'stage_message', action: 'start', message: 'Inspect ' + n }]
    return null
  }, { onRunCheckpoint: async cp => { state = cp.taskState } }, undefined, 'incomplete')
  assert.deepEqual(state.plan.map(s => s.status), ['blocked', 'pending', 'in_progress'])
  assert.equal(state.nextStep, 'Check config')
})

test('interruption after writing but before publication prevents duplicate writes and uncertain external actions', async t => {
  const { dir } = await fixture(t)
  const store = new mod.exports.RunJournalStore(dir)
  const base = { sessionId: 'session', requestId: 'r', agentId: 'zipply', workspacePath: dir, history: [],
    taskState: { goal: 'write', plan: [{ text: 'Write', status: 'in_progress' }] } }
  await store.startRun({ ...base, runId: 'first' })
  const target = path.join(dir, 'result.txt')
  const write = { callId: 'w', toolName: 'write_file', argsJson: JSON.stringify({ path: 'result.txt', content: 'done' }), targetPaths: [target] }
  const external = { callId: 'x', toolName: 'remote_action', argsJson: '{"ref":"example"}', targetPaths: [] }
  await store.recordToolStart('session', write, 'first')
  await fs.writeFile(target, 'done')
  await store.recordToolStart('session', external, 'first')
  const rec = await store.reconcileDiskState(await store.load('session'))
  assert.equal(rec.recoveredWrites.length, 1)
  await store.startRun({ ...base, runId: 'second', continuePlanRunId: 'first', recoveredWrites: rec.recoveredWrites })
  assert.match(await store.recordToolStart('session', write, 'second'), /уже содержит/)
  assert.match(await store.recordToolStart('session', external, 'second'), /результат неизвестен/)
  assert.equal((await store.load('session')).tools.length, 2)
})

test('a premature multi-step completion names both the owner and the step without evidence', async t => {
  const { tool, board } = await fixture(t)
  const steps = ['code', 'tests'].map((id,i) => ({ id, text: id, kind: 'edit', status: i ? 'pending' : 'in_progress' }))
  await tool('update_plan', { steps })
  const state = board.getTaskState()
  mod.exports.recordEvidence(state, 'code', state.planRevision,
    { callId:'edit', kind:'edit', tool:'edit_file', outcome:'ok' }, 'a.ts')
  board.setTaskState(state)
  const result = await tool('update_plan', { steps: steps.map(s => ({ ...s, status:'completed', result:'Done' })) })
  assert.match(result.text, /tests: нет действия типа edit/)
  assert.match(result.text, /активен code/)
  assert.deepEqual(board.getTaskState().plan.map(s => s.status), ['completed','in_progress'])
})

test('a failed tool followed by a success claim cannot complete the step', async t => {
  const { run } = await fixture(t)
  let state
  const step = { id: 'check', kind: 'research', status: 'in_progress', text: 'Read configuration' }
  const turns = [
    { toolName: 'update_plan', steps: [step] },
    [{ toolName: 'read_file', path: 'absent.ts' }, { toolName: 'stage_message', action: 'finish', message: 'File is fine' }],
    { toolName: 'update_plan', steps: [{ ...step, status: 'completed', result: 'File is fine' }] }
  ]
  await run('Read configuration', n => turns[n - 1], { onRunCheckpoint: async cp => { state = cp.taskState } }, undefined, 'incomplete')
  assert.notEqual(state.plan[0].status, 'completed')
  assert.equal(state.plan[0].result, undefined)
  assert.equal(state.plan[0].attempts.length, 1)
})

test('A runnable terminal must be described as available', async t => {
  const { run, agent } = await fixture(t)
  agent.removeTool('verify')
  const { requests: [request] } = await run('Проверь проект', () => null)
  const terminal = request.tools.find(d => d.function.name === 'terminal')
  assert.ok(terminal.function.parameters.properties.action.enum.includes('run'))
  assert.match(request.messages[0].content, /Run the narrowest relevant check/)
  assert.doesNotMatch(request.messages[0].content, /You have no terminal|via verify/)
})

test('No workspace edit reminder for a correction to a chat answer', async t => {
  const { run } = await fixture(t)
  const { requests } = await run('Исправь текст в прошлом ответе', () => null)
  const reminder = requests.slice(1).flatMap(r => r.messages)
    .find(m => m.name === 'zipply_system_reminder' && /изменения файлов/.test(m.content))
  assert.equal(reminder?.content, undefined)
})

test('Polling a server and comparing version numbers do not require a visual', () => {
  const prompts = ['Почему не работает опрос сервера?', 'Сравни React 18 и React 19']
  assert.deepEqual(prompts.filter(q => visualPrompt(q)), [])
})

test('A long line anchor works for an unchanged file', async t => {
  const { tool, write } = await fixture(t)
  const file = 'sample.txt'
  await write(file, 'a'.repeat(2200) + '\nend')
  const read = await tool('read_file', { path: file, limit: 1 })
  const anchor = read.text.match(/\d+#\w\w/)[0]
  const fragment = await tool('read_file', { path: file, offset: 1, column: 2001, char_limit: 99 })
  assert.equal(fragment.data.nextColumn, 2100)
  assert.ok(fragment.text.includes(anchor + '|' + 'a'.repeat(99)))
  const edit = await tool('edit_file', {
    path: file, anchor_edits: [{ start_anchor: anchor, mode: 'insert_after', new_string: 'ok' }]
  })
  assert.equal(Boolean(edit.error), false, edit.text.slice(0, 110))
})

test('Paginating grep_files exposes every matching line exactly once', async t => {
  const { tool, write } = await fixture(t)
  for (let i = 1; i <= 5; i++) {
    await write('grep' + i + '.ts', Array.from({ length: 20 }, (_, j) =>
      '// needle ' + i + '-' + j + ' ' + 'x'.repeat(390)).join('\n'))
  }
  const lines = []
  let offset = 0
  for (let page = 0; page < 10; page++) {
    const result = await tool('grep_files', { pattern: 'needle', glob: 'grep*.ts', max_results: 80, offset })
    lines.push(...(result.text.match(/needle \d+-\d+/g) || []))
    if (result.data.nextOffset === undefined) break
    assert.ok(result.data.nextOffset > offset, 'No cursor progress')
    offset = result.data.nextOffset
  }
  assert.equal(new Set(lines).size, 100)
  assert.equal(lines.length, 100)
})

test('Directory grep notices a change inside an existing file', async t => {
  const { tool, write } = await fixture(t)
  const args = { pattern: 'BEACON_42', path: '.' }
  await write('a.ts', '// empty')
  assert.equal((await tool('grep_files', args)).data.totalMatches, 0)
  await write('a.ts', '// BEACON_42')
  assert.equal((await tool('grep_files', args)).data.totalMatches, 1)
})

for (const mode of ['foreground', 'background', 'reuse-after-failure']) {
  test('Terminal verification tracks the command itself — ' + mode, async t => {
    const { dir, agent, run, write } = await fixture(t)
    const shouldFail = mode === 'reuse-after-failure'
    const command = 'node --test --test-reporter=tap example.test.cjs'
    await write('example.test.cjs',
      "require('node:test')('example', async () => { await new Promise(r=>setTimeout(r,200)); " +
      (shouldFail ? "throw new Error('expected failure')" : '') + ' })')
    const manager = new TerminalSessionManager({ forceSpawnFallback: true })
    const owner = { senderId: 7, sessionId: 'audit', workspace: dir }
    agent.addTool(new TerminalTool(manager))
    try {
      const { results, summary } = await run('Проверь тест', async (turn, history) => {
        if (turn === 1) return { action: 'run', command, background: mode === 'background', yield_ms: shouldFail ? 10 : 5000 }
        if (mode === 'foreground') return null
        const id = history[0].data.terminalSessionId
        if (turn === 2) await delay(1200)
        if (shouldFail && history.some(e => e.result.includes('not ok 1'))) {
          if (history.at(-1).result.includes('done')) return null
          await delay(200)
          return { action: 'run', id, command: 'echo done' }
        }
        if (!shouldFail && history.at(-1).data.exitCode === 0) return null
        if (turn > 8) return null
        return { action: 'read', id, wait_ms: 500 }
      }, { accessMode: 'unrestricted', processOwner: owner })
      assert.ok(results.some(e => e.result.includes(shouldFail ? 'not ok 1' : 'ok 1')), 'Test did not finish')
      if (shouldFail) assert.match(results.at(-1).result, /done/)
      const check = summary.checks.find(c => c.command === command)
      assert.equal(check?.passed, !shouldFail, JSON.stringify({ status: summary.verificationStatus, check }))
    } finally {
      await manager.stopSession(owner.senderId, owner.sessionId)
    }
  })
}

test('Intent distinguishes corrections in chat and constraints on project edits', () => {
  assert.equal(requestsWorkspaceChange('Исправь баг и не меняй публичный API'), true)
  assert.equal(requestsWorkspaceChange('Fix the typo in your previous answer'), false)
  assert.equal(requestsWorkspaceChange('Поправь код из твоего ответа'), false)
  assert.equal(requestsWorkspaceChange('Просто проверь проект, без изменений'), false)
  assert.ok(visualPrompt('Построй график роста выручки по годам'))
})

test('code_intel returns real TS locations and rename previews never write', async t => {
  const { dir, write, tool } = await fixture(t)
  const content = 'export const value = 2\nexport const x: string = value\n'
  await write('a.ts', content)
  await write('b.ts', 'export const value = 42\nexport const other = value\n')
  const inspect = action => tool('code_intel', { action, path: 'a.ts', line: 2, column: 26 })
  assert.match((await inspect('symbols')).text, /value/)
  assert.match((await inspect('definition')).text, /a\.ts:1:14/)
  const refs = await inspect('references')
  assert.equal(refs.data.count, 2)
  assert.match(refs.text, /export const value = 2/)
  assert.doesNotMatch(refs.text, /b\.ts:/)
  assert.match((await inspect('diagnostics')).text, /2322/)
  const preview = await inspect('rename_preview')
  assert.equal(preview.data.count, 2)
  assert.match(preview.text, /length=5/)
  assert.equal(await fs.readFile(path.join(dir, 'a.ts'), 'utf8'), content)
})

test('workspace_diff compares real chat baseline and pages patches without losing lines', async t => {
  const { dir, agent, board, tool } = await fixture(t)
  const root = path.join(dir, 'project')
  await fs.mkdir(root)
  const file = path.join(root, 'a.ts')
  await fs.writeFile(file, 'before\n')
  const changes = new WorkspaceChangesService(path.join(dir, 'data'))
  await changes.ensureSessionBaseline('chat', root)
  await changes.capturePreEdit('chat', root, file, 'agent')
  await fs.writeFile(file, Array.from({ length: 205 }, (_, i) => 'row' + i).join('\n') + '\n')
  board.setArtifact('config', { workspacePath: root, accessMode: 'automatic' })
  board.setArtifact('mutatedPaths', new Set([file]))
  agent.addTool(new WorkspaceDiffTool(changes, 'chat', root))
  const list = await tool('workspace_diff', {})
  assert.match(list.text, /session .*a\.ts.*edited this run/)
  const args = { scope: 'session', path: 'a.ts' }
  const first = await tool('workspace_diff', args)
  assert.match(first.text, /-before/)
  assert.ok(first.data.nextOffset > 0)
  const last = await tool('workspace_diff', { ...args, offset: first.data.nextOffset })
  assert.equal(last.data.nextOffset, undefined)
  assert.equal((first.text + last.text).match(/\+row\d+/g).length, 205)
})

test('load_skill discovers project skills and returns the requested page', async t => {
  const { dir, tool } = await fixture(t)
  const name = 'zipply-temporary-test'
  const folder = path.join(dir, '.agents', 'skills', name)
  await fs.mkdir(folder, { recursive: true })
  // The result includes a random temporary path which can itself contain "END".
  const marker = '<end-of-test-skill>'
  await fs.writeFile(path.join(folder, 'SKILL.md'), '---\ndescription: Локальный тест\n---\n' + 'x'.repeat(12200) + marker)
  let list = await tool('load_skill', {})
  while (!list.text.includes(name) && list.data.nextOffset) list = await tool('load_skill', { offset: list.data.nextOffset })
  assert.match(list.text, /zipply-temporary-test \[project\] Локальный тест/)
  const first = await tool('load_skill', { name })
  assert.equal(first.text.includes(marker), false)
  assert.equal(first.data.nextOffset, 12000)
  const last = await tool('load_skill', { name, offset: first.data.nextOffset })
  assert.equal(last.text.includes(marker), true)
  assert.equal(last.data.nextOffset, undefined)
})

test('Plan mode limits tools, keeps a checkpoint and never demands writes', async t => {
  const { run, tool } = await fixture(t)
  const step = { text: 'Прочитать файл', status: 'in_progress' }
  assert.ok((await tool('update_plan', { steps: [step, step] })).error)
  const steps = [{ ...step, status: 'pending' }]
  let checkpoint
  const { requests, results, summary } = await run('Исправь ошибку', n => n === 1 ? { toolName: 'update_plan', steps } : null,
    { planMode: true, onRunCheckpoint: async cp => { checkpoint = cp } })
  assert.deepEqual(results[0].data.plan, steps)
  assert.deepEqual(checkpoint.taskState.plan, steps)
  assert.equal(checkpoint.taskState.planMode, true)
  assert.equal(requests.length, 2)
  const defs = new Map(requests[0].tools.map(t => [t.function.name, t.function.parameters.properties]))
  assert.equal(defs.has('edit_file'), false)
  assert.deepEqual(defs.get('terminal').action.enum, ['read', 'list'])
  assert.deepEqual(defs.get('verify').action.enum, ['status'])
  assert.equal(defs.get('update_plan').checks, undefined)
  assert.match(JSON.stringify(requests[0].messages), /<planning_mode>/)
  assert.doesNotMatch(requests[0].messages[0].content, /context_search|workspace_diff|via verify/)
  assert.equal(summary.verificationStatus, 'unverified')
})

test('Only a passing retry in the same directory clears a failed check', () => {
  const { VerificationTracker, isVerificationCommand } = mod.exports
  assert.equal(isVerificationCommand('npm test; npm run build'), false)
  const tracker = new VerificationTracker()
  const record = (command, passed, commandCwd = root) => tracker.recordAttempt({
    toolName: 'verify', sourceCallId: command, command, commandCwd, passed,
    workspaceScope: { root, paths: [] }, scopeHash: 'unchanged', result: String(passed)
  })
  record('npm test', false)
  record('npm run build', true)
  record('npm test', true, path.join(root, 'other'))
  assert.equal(tracker.computeStatus(), 'failed')
  record('npm test', true)
  assert.equal(tracker.computeStatus(), 'verified')
  assert.equal(tracker.toRunChecks().length, 4)
})

test('verify status sees checks in the same round and becomes stale after an edit', async t => {
  const { dir, agent, run, write } = await fixture(t)
  const command = 'node --test --test-reporter=tap example.test.cjs'
  await write('example.test.cjs', "require('node:test')('ok', () => {})")
  const manager = new TerminalSessionManager({ forceSpawnFallback: true })
  const terminal = new TerminalTool(manager)
  agent.addTool(terminal)
  agent.addTool(new VerifyTool(terminal))
  const owner = { senderId: 7, sessionId: 'verify', workspace: dir }
  const status = { toolName: 'verify', action: 'status' }
  try {
    const { results, summary, history } = await run('Проверь проект', n => {
      if (n === 1) return [
        { toolName: 'update_plan', steps: [{ text: 'Проверить', status: 'completed' }], checks: [command] },
        status, { toolName: 'verify', command }, status
      ]
      if (n === 2) return [{ toolName: 'write_file', path: 'next.ts', content: 'export const answer = 42' }, status]
      return null
    }, { accessMode: 'unrestricted', processOwner: owner }, undefined, 'incomplete')
    assert.deepEqual(results.filter(r => r.data?.checkStatus).map(r => r.data.checkStatus),
      ['unverified', 'verified', 'unverified'], results.map(r => r.result).join('\n'))
    assert.equal(summary.checks.length, 1)
    assert.equal(summary.checks[0].stale, true)
    assert.deepEqual(summary.filesTouched, ['next.ts'])
    assert.equal(history.some(m => m.role === 'user' && !m.name), false)
    assert.equal(history.filter(m => m.role === 'tool').length, 6)
  } finally { await manager.stopSession(owner.senderId, owner.sessionId) }
})

test('A check that exits between tool calls survives reuse without an explicit read', async t => {
  const { dir, agent, run, write } = await fixture(t)
  await write('failed.test.cjs', "require('node:test')('failure', () => { throw Error('failed') })")
  const command = 'node --test failed.test.cjs'
  const manager = new TerminalSessionManager({ forceSpawnFallback: true })
  const owner = { senderId: 7, sessionId: 'without-read', workspace: dir }
  agent.addTool(new TerminalTool(manager))
  try {
    const { summary, results } = await run('Проверь тест', async (turn, history) => {
      if (turn === 1) return { action: 'run', command, yield_ms: 0 }
      if (turn !== 2) return null
      const { terminalSessionId, commandId } = history[0].data
      for (let i = 0; i < 100 && manager.getCommandExitCode(owner, terminalSessionId, commandId) === undefined; i++) {
        await delay(100)
      }
      return { action: 'run', id: terminalSessionId, command: 'echo done' }
    }, { accessMode: 'unrestricted', processOwner: owner })
    assert.match(results[1].result, /done/)
    assert.equal(summary.verificationStatus, 'failed')
    assert.equal(summary.checks.length, 1)
    assert.equal(summary.checks[0].command, command)
    assert.equal(summary.checks[0].passed, false)
  } finally { await manager.stopSession(owner.senderId, owner.sessionId) }
})

test('Desktop run registers five tools and completes cleanly without code context', async t => {
  const { dir } = await fixture(t)
  const { AgentRunService, AgentInteractionBroker } = mod.exports
  const workspacePath = path.join(dir, 'workspace')
  await fs.mkdir(workspacePath)
  const changes = new WorkspaceChangesService(path.join(dir, 'data'))
  await changes.ensureSessionBaseline('chat', workspacePath)
  const service = new AgentRunService(new AgentInteractionBroker(), { getChatConfig: () => ({ model: 'test' }) },
    undefined, changes)
  const events = []
  const sender = { id: 8, isDestroyed: () => false, once() {}, removeListener() {}, send: (_, e) => events.push(e) }
  let tools
  let calls = 0
  ChatService.chat = async (_config, _messages, defs) => {
    tools = defs.map(t => t.function.name)
    if (++calls === 1) return { content: '', toolCalls: [{ id: 'a', name: 'write_file',
      argumentsJson: JSON.stringify({ path: 'report.txt', content: 'ok' }) }] }
    return { content: 'Записал отчёт в report.txt.' }
  }
  await service.execute(sender, { sessionId: 'chat', requestId: 'req', history: [{ role: 'user', content: 'Создай report.txt' }],
    settings: { accessMode: 'unrestricted', workspacePath } })
  assert.ok(events.some(e => e.type === 'done'), JSON.stringify(events.filter(e => e.type === 'error')))
  for (const name of ['verify', 'workspace_diff', 'load_skill', 'code_intel', 'update_plan']) assert.ok(tools.includes(name), name)
})

for (const [legacy,receipt] of [
  ['unsettled', {status:'released',charge_nano:0,next_action:'ask_before_retry'}],
  ['wait', {status:'released',charge_nano:0,settled:1,next_action:'wait'}],
  ['review', {status:'released',charge_nano:0,settled:1,next_action:'review'}],
  ['confirmed', {status:'confirmed',charge_nano:100,settled:1,next_action:'ask_before_retry'}],
  ['partialText', null]
]) {
  test('a legacy interruption with uncertain status pauses without a billing prompt for '+legacy, async t => {
    const { dir } = await fixture(t)
    const { AgentRunService, AgentInteractionBroker, RunJournalStore } = mod.exports
    const journal = new RunJournalStore(dir)
    const prompt = { role: 'user', content: 'Say hello' }
    const history = receipt ? [prompt, { role: 'assistant', content: 'Hel' }] : [prompt]
    await journal.startRun({ runId: 'old', requestId: 'old', sessionId: 'chat', agentId: 'zipply', workspacePath: dir,
      history, taskState: { goal: prompt.content, constraints: [], acceptanceCriteria: [], confirmedFacts: [], nextStep: '' } })
    const progress = receipt ? { pendingOperation: 'old' } : { partialText: 'Hel' }
    await journal.updateProgress('chat', progress, 'old')
    await journal.finishRun('chat', 'incomplete', undefined, undefined, 'old')
    const broker = new AgentInteractionBroker()
    const questions = [], calls = []
    const sender = { id: 8, isDestroyed: () => false, once() {}, removeListener() {}, send(_, event) {
      if (event.type !== 'question_request') return
      questions.push(event.question)
      broker.resolveQuestion(event.questionId, null)
    } }
    const service = new AgentRunService(broker, { getChatConfig: () => ({
      model: 'test', authMode: 'zipply', baseUrl: 'https://example.test',
      requestTransport: async (_, init) => {
        calls.push(init.method)
        return Response.json(receipt)
      }
    }) }, journal)
    await service.execute(sender, { sessionId: 'chat', requestId: 'repeat', history: [...history, prompt],
      settings: { workspacePath: dir } })
    assert.deepEqual(calls, receipt ? ['GET'] : [])
    assert.deepEqual(questions, [])
    const final = await journal.load('chat')
    assert.deepEqual(final.history, history)
    assert.equal(final.pendingOperation, progress.pendingOperation)
    assert.equal(final.partialText, progress.partialText)
    assert.notEqual(final.status, 'completed')
  })
}

test('manual stop preserves visible text, repeated pauses and one complete assistant reply', async t => {
  const { dir } = await fixture(t)
  const { AgentRunService, AgentInteractionBroker, RunJournalStore } = mod.exports
  const journal = new RunJournalStore(dir)
  const events = [], requests = [], checks = []
  const broker = new AgentInteractionBroker()
  const sender = { id: 8, isDestroyed: () => false, once() {}, removeListener() {}, send(_, event) {
    events.push(event)
    if (event.type === 'question_request') broker.resolveQuestion(event.questionId, null)
  } }
  const provider = { getChatConfig: () => ({
    model: 'test', authMode: 'zipply', baseUrl: 'https://example.test',
    requestTransport: async (_, options) => {
      const key = options.headers['Idempotency-Key']
      checks.push(key)
      return Response.json(key === 'first' ? { status: 'released', charge_nano: 0, settled: 1, next_action: 'ask_before_retry' } : { status: 'confirmed', answer: 'вет, мир!' })
    }
  }) }
  const service = new AgentRunService(broker, provider, journal)
  const execute = async (requestId, record) => service.execute(sender, {
    sessionId: 'chat', requestId, settings: { accessMode: 'automatic', workspacePath: dir },
    history: record?.history ?? [{ role: 'user', content: 'Say hello' }],
    resume: record && { record, reconciliation: await journal.reconcileDiskState(record) }
  })
  ChatService.chat = async (config, messages, _, onContent) => {
    requests.push(messages)
    const key = requests.length === 1 ? 'first' : 'second'
    await config.trackOperation(key)
    if (key === 'first') onContent('При')
    else {
      onContent('Пр')
      onContent('ивет, ')
    }
    service.cancel(sender.id, key, 'stop')
    throw new Error('Cancelled by user.')
  }
  await execute('first')
  const first = await journal.load('chat')
  assert.equal(first.manualStop, true, JSON.stringify(events))
  assert.equal(first.partialText, 'При')
  assert.equal(first.pendingOperation, 'first')
  await execute('second', first)
  const second = await journal.load('chat')
  assert.equal(requests[1].at(-2).content, 'При')
  assert.equal(second.partialText, 'Привет, ')
  assert.equal(second.pendingOperation, 'second')
  await execute('third', second)
  const final = await journal.load('chat')
  assert.deepEqual(checks, ['first', 'second'])
  assert.equal(requests.length, 2)
  assert.equal(events.some(e => e.type === 'question_request'), false)
  assert.equal(final.partialText, undefined)
  assert.equal(final.pendingOperation, undefined)
  assert.equal(journal.isResumable(final), false)
  assert.deepEqual(final.history, [...first.history, { role: 'assistant', content: 'Привет, мир!' }])
  assert.deepEqual(events.filter(e => e.type === 'token').map(e => e.content), ['При', 'вет, ', 'мир!'])
})

for (const failure of ['truncated stream', 'stream exception']) {
  test('resume appends only the missing answer after a ' + failure, async t => {
    let beforeLookup
    const { dir } = await fixture(t)
    const { AgentRunService, AgentInteractionBroker, RunJournalStore } = mod.exports
    const journal = new RunJournalStore(dir)
    const events = [], calls = []
    const sender = { id: 8, isDestroyed: () => false, once() {}, removeListener() {}, send(_, event) { events.push(event) } }
    const service = new AgentRunService(new AgentInteractionBroker(), { getChatConfig: () => ({
      model: 'test', authMode: 'zipply', baseUrl: 'https://example.test/api/code',
      requestTransport: async (_, init) => {
        calls.push([init.method, init.headers['Idempotency-Key']])
        if (init.method === 'POST') {
          const first = 'data: {"choices":[{"delta":{"content":"Привет"}}]}\n\n'
          return new Response(first + (failure === 'stream exception' ? 'data: {bad}\n\n' : ''))
        }
        if (calls.length === 2) {
          beforeLookup = await journal.load('chat')
          return new Response(null, {status:403})
        }
        return Response.json({status:'confirmed', answer:'Привет, мир!'})
      }
    }) }, journal)
    const history = [{role:'user', content:'Greet me'}]
    const base = { sessionId:'chat', settings:{workspacePath:dir}, history }
    await service.execute(sender, { ...base, requestId:'first' })
    const record = await journal.load('chat')
    assert.equal(beforeLookup.status, 'running')
    assert.equal(beforeLookup.pendingOperation, calls[0][1])
    assert.equal(beforeLookup.partialText, 'Привет')
    assert.deepEqual(beforeLookup.history, history)
    assert.equal(record.partialText, 'Привет')
    assert.deepEqual(record.history, history)
    assert.ok(record.pendingOperation)
    await service.execute(sender, { ...base, requestId:'second',
      resume:{record, reconciliation:await journal.reconcileDiskState(record)} })
    assert.deepEqual(calls, ['POST','GET','GET'].map(method => [method, record.pendingOperation]))
    assert.deepEqual(events.filter(e => e.type === 'token').map(e => e.content), ['Привет', ', мир!'])
    const final = await journal.load('chat')
    assert.deepEqual(final.history, [...history, {role:'assistant',content:'Привет, мир!'}])
    assert.equal(final.partialText, undefined)
    assert.equal(final.pendingOperation, undefined)
  })
}

test('manual stop before setup and during an unmanaged stream remains resumable', async t => {
  const { dir } = await fixture(t)
  const { AgentRunService, AgentInteractionBroker, RunJournalStore } = mod.exports
  const journal = new RunJournalStore(dir)
  const events = []
  const sender = { id: 8, isDestroyed: () => false, once() {}, removeListener() {}, send(_, event) { events.push(event) } }
  const service = new AgentRunService(new AgentInteractionBroker(), { getChatConfig: () => ({ model: 'test' }) }, journal)
  const base = { sessionId: 'chat', settings: { workspacePath: dir }, history: [{ role: 'user', content: 'Say hello' }] }
  let calls = 0
  ChatService.chat = async (_, messages, tools, onContent) => {
    if (++calls === 1) {
      onContent('Hello')
      service.cancel(sender.id, 'second', 'stop')
      return { content: 'Hello, world!' }
    }
    return { content: 'Hello, world!' }
  }
  const starting = service.execute(sender, { ...base, requestId: 'first' })
  service.cancel(sender.id, 'first', 'stop')
  await starting
  assert.equal(calls, 0)
  for (const requestId of ['second', 'third']) {
    const record = await journal.load('chat')
    assert.ok(journal.isResumable(record))
    assert.ok(record.manualStop)
    await service.execute(sender, { ...base, requestId, resume: { record, reconciliation: await journal.reconcileDiskState(record) } })
  }
  const final = await journal.load('chat')
  assert.equal(calls, 2)
  assert.equal(final.partialText, undefined)
  assert.deepEqual(final.history, [...base.history, { role: 'assistant', content: 'Hello, world!' }])
  assert.deepEqual(events.filter(e => e.type === 'token').map(e => e.content), ['Hello', ', world!'])
})

test('manual stop preserves completed writes and never runs a tool returned after cancellation', async t => {
  const { dir } = await fixture(t)
  const { AgentRunService, AgentInteractionBroker, RunJournalStore } = mod.exports
  const journal = new RunJournalStore(dir)
  const sender = { id: 8, isDestroyed: () => false, once() {}, removeListener() {}, send() {} }
  const service = new AgentRunService(new AgentInteractionBroker(), { getChatConfig: () => ({ model: 'test' }) }, journal)
  const base = { sessionId: 'chat', settings: { accessMode: 'unrestricted', workspacePath: dir } }
  const write = id => ({ content: '', toolCalls: [{ id, name: 'write_file',
    argumentsJson: JSON.stringify({ path: id + '.txt', content: 'ok' }) }] })
  const requests = []
  ChatService.chat = async (_, messages, tools, onContent) => {
    requests.push(messages)
    if (requests.length === 1) return write('saved')
    if (requests.length === 2) {
      onContent('Гото')
      service.cancel(sender.id, 'first', 'stop')
      return write('late')
    }
    return { content: 'во!' }
  }
  await service.execute(sender, { ...base, requestId: 'first', history: [{ role: 'user', content: 'Создай saved.txt' }] })
  const record = await journal.load('chat')
  assert.equal(record.partialText, 'Гото')
  assert.equal(await fs.readFile(path.join(dir, 'saved.txt'), 'utf8'), 'ok')
  await service.execute(sender, { ...base, requestId: 'second', history: record.history,
    resume: { record, reconciliation: await journal.reconcileDiskState(record) } })
  await assert.rejects(fs.stat(path.join(dir, 'late.txt')), { code: 'ENOENT' })
  assert.equal(requests[2].filter(m => m.role === 'tool' && m.tool_call_id === 'saved').length, 1)
  const final = await journal.load('chat')
  assert.equal(final.tools.length, 1)
  assert.equal(final.history.at(-1).content, 'Готово!')
})

test('resuming a legacy session drops obsolete spending limits without losing history', async t => {
  const { dir } = await fixture(t)
  const store = new mod.exports.RunJournalStore(dir)
  const base = { sessionId: 'legacy-budget', requestId:'req', agentId:'zipply', workspacePath:dir,
    history:[{role:'user',content:'go'}], taskState:{goal:'go'} }
  await store.startRun({...base,runId:'one'})
  await store.finishRun(base.sessionId,'interrupted',undefined,undefined,'one')
  const record = await store.startRun({...base,runId:'two',resumeRunId:'one'})
  assert.equal(record.budgetCap, undefined)
  assert.equal(record.budgetId, undefined)
  assert.equal(record.history[0].content,'go')
})

test('unsettled first operation survives interruption, failed reconciliation and stale writes', async t => {
  const { dir } = await fixture(t)
  const store = new mod.exports.RunJournalStore(dir)
  const base = { sessionId: 'session', requestId: 'req', agentId: 'zipply', workspacePath: dir,
    history: [{ role: 'user', content: 'Check tests' }], taskState: { goal: 'Check tests' } }
  await store.startRun({ ...base, runId: 'one' })
  await store.updateProgress('session', { pendingOperation: 'payment' }, 'one')
  let previous = 'one'
  for (const status of ['interrupted', 'error', 'cancelled']) {
    await store.finishRun('session', status, undefined, undefined, previous)
    assert.equal(store.isResumable(await store.load('session')), true)
    const resumed = await store.startRun({ ...base, runId: status, resumeRunId: previous })
    assert.equal(resumed.pendingOperation, 'payment')
    await assert.rejects(store.updateProgress('session', {pendingOperation: null}, previous))
    previous = status
  }
  await store.updateProgress('session', { history: [...base.history, {role:'assistant', content:'OK'}], pendingOperation: null }, previous)
  const record = await store.load('session')
  assert.equal(record.pendingOperation, undefined)
  assert.equal(record.history.at(-1).content, 'OK')
})

test('a summary may change reasoning effort only after an explicit parameter rejection', async t => {
  const { dir, agent } = await fixture(t)
  for (const status of [503,400]) {
    const calls = []
    await AgentRunner.run(agent, [
      {role:'user', content:'Earlier request'}, {role:'assistant', content:'Earlier answer'},
      {role:'user', content:'Continue the task'}
    ], {
      workspacePath:dir, model:'test', authMode:'zipply', billing:{id:'test',source:'balance'},
      reasoningEffort:'none', maxHistoryMessages:2, baseUrl:'https://example.test/api/code',
      requestTransport:async (_,init)=>{
        calls.push(init.method)
        if (init.method === 'GET') return Response.json({status:'confirmed'})
        return Response.json({error:{message:'Reasoning cannot be disabled'}},
          {status, headers:{'retry-after':'300'}})
      }
    }, ()=>{}, AbortSignal.timeout(3000))
    assert.deepEqual(calls, status===503 ? ['POST','GET'] : ['POST','POST'])
  }
})

test('a lost summary is recovered silently and the agent continues with the compacted history', async t => {
  const { dir, agent } = await fixture(t)
  t.mock.method(require('node:timers/promises'), 'setTimeout', async () => {})
  // Another chat already occupies the account's background queue.
  let release
  const blocker = new Promise(resolve => { release = resolve })
  const background = ChatService.chat({
    model:'other', authMode:'zipply', backgroundRequest:true,
    requestTransport: async () => {
      await blocker
      return Response.json({choices:[{message:{content:'ok'},finish_reason:'stop'}]})
    }
  }, [{role:'user', content:'background'}])
  t.after(async () => { release(); await background })
  const events = [], calls = [], tracked = []
  const summary = ['Objective','Requirements','Decisions','Work State','Next Move','Relevant Files','Important Context']
    .map(title => '## ' + title + '\nRecovered handoff').join('\n')
  await AgentRunner.run(agent, [
    {role:'user', content:'Earlier request'}, {role:'assistant', content:'Earlier answer'},
    {role:'user', content:'What was the conclusion?'}
  ], {
    workspacePath: dir, model: 'test', authMode: 'zipply', billing: {id:'test',source:'balance'},
    trackOperation: async key => tracked.push(key),
    maxHistoryMessages: 2, baseUrl: 'https://example.test/api/code',
    requestTransport: async (_, init) => {
      const body = init.body && JSON.parse(init.body)
      calls.push([init.method, init.headers['Idempotency-Key'], init.headers['X-Zipply-Recover'], body])
      if (init.method === 'GET') return Response.json(calls.length === 2
        ? {status:'pending'} : {status:'confirmed',answer:summary})
      if (!body.tools) return new Response(null, {status:502})
      return Response.json({choices:[{message:{content:'Finished.'},finish_reason:'stop'}]})
    }
  }, event => events.push(event), AbortSignal.timeout(3000))
  assert.deepEqual(events.filter(e => ['error', 'round_retry'].includes(e.type)), [])
  assert.deepEqual(calls.map(c => c[0]), ['POST','GET','GET','POST'])
  assert.equal(calls[0][2], 'text')
  assert.equal(calls[0][3].stream, true)
  assert.ok(calls[0][1])
  assert.equal(calls[1][1], calls[0][1])
  assert.equal(calls[2][1], calls[0][1])
  assert.notEqual(calls[3][1], calls[0][1])
  assert.deepEqual(tracked, [calls[3][1]])
  assert.match(JSON.stringify(calls[3][3].messages), /Recovered handoff/)
  assert.equal(events.find(e => e.type === 'run_summary')?.summary.reason, 'completed')
})

for (const restart of [false, true, 'follow-up']) {
test('a late summary stays private and uses one POST, restart=' + restart, async t => {
  const { dir } = await fixture(t)
  const { AgentRunService, AgentInteractionBroker, RunJournalStore } = mod.exports
  const journal = new RunJournalStore(dir)
  const calls = [], events = []
  const sender = { id: 8, isDestroyed: () => false, once() {}, removeListener() {}, send(_, event) { events.push(event) } }
  const summary = ['Objective','Requirements','Decisions','Work State','Next Move','Relevant Files','Important Context']
    .map(title => '## ' + title + '\nPrivate summary').join('\n')
  let now = 0
  t.mock.method(performance, 'now', () => now)
  t.mock.method(require('node:timers/promises'), 'setTimeout', async ms => { now += ms })
  const service = () => new AgentRunService(new AgentInteractionBroker(), { getChatConfig: () => ({
    model: 'test', authMode: 'zipply', baseUrl: 'https://example.test/api/code',
    requestTransport: async (_, init) => {
      const body = init.body && JSON.parse(init.body)
      calls.push({ method: init.method, key: init.headers['Idempotency-Key'], body })
      if (init.method === 'GET') {
        if (restart && now >= 15000 && now < 3600000) return new Response(null,{status:503})
        return Response.json(now >= 90000 ? {status:'confirmed',answer:summary} : {status:'reserved'})
      }
      if (!body.tools) return new Response('data: {"choices":[{"delta":{"content":"## Objective"}}]}\n\n')
      return Response.json({choices:[{message:{content:'Done.'},finish_reason:'stop'}]})
    }
  }) }, journal)
  const history = [{role:'user', content:'Old request'}, {role:'assistant', content:'Old response'},
    {role:'user', content:'Continue the task'}]
  const base = { sessionId:'summary', history, settings:{workspacePath:dir, maxHistoryMessages:2} }
  await service().execute(sender, {...base, requestId:'first'})
  assert.equal(calls[0].body.stream, true)
  if (restart) {
    const record = await journal.load('summary')
    assert.ok(record.pendingSummary)
    assert.ok(journal.isResumable(record))
    assert.deepEqual(record.history, history)
    assert.equal(record.pendingOperation, calls[0].key)
    assert.equal(calls.filter(c => c.method === 'POST').length, 1)
    assert.equal(events.filter(e => e.type === 'token').length, 0)
    assert.equal(events.find(e => e.type === 'error')?.pendingOperation, true)
    if (restart === 'follow-up') {
      await service().execute(sender, {...base, requestId:'new', history:[...history,{role:'user',content:'Write instructions'}]})
      assert.match(JSON.stringify(calls.at(-1).body.messages), /Write instructions/)
    } else {
      await service().execute(sender, {...base, requestId:'resume', history:record.history,
        settings:{...base.settings,taskState:record.taskState},
        resume:{record,reconciliation:await journal.reconcileDiskState(record)}})
    }
  } else assert.equal(events.filter(e => e.type === 'error').length, 0)
  assert.equal(calls.filter(c => c.method === 'POST').length, 2)
  assert.ok(calls.slice(1,-1).every(c => c.method === 'GET' && c.key === calls[0].key))
  assert.notEqual(calls.at(-1).key, calls[0].key)
  assert.match(JSON.stringify(calls.at(-1).body.messages), /Private summary/)
  assert.ok(events.some(e => e.type === 'operation_wait' && e.summary))
  assert.deepEqual(events.filter(e => e.type === 'token').map(e => e.content), ['Done.'])
  const final = await journal.load('summary')
  assert.equal(final.status, 'completed')
  assert.equal(final.pendingOperation, undefined)
  assert.equal(final.pendingSummary, undefined)
  assert.equal(final.compactionSummaries, undefined)
  assert.equal(final.compactionHistoryLength, undefined)
})
}

test('a follow-up keeps a matching unresolved summary without inheriting the old task or a final reply', async t => {
  const { dir } = await fixture(t)
  const journal = new mod.exports.RunJournalStore(dir)
  const base = { agentId:'zipply', workspacePath:dir, requestId:'first', runId:'one',
    history:[{role:'user', content:'Check logs'}], taskState:{goal:'Check logs'} }
  for (const sessionId of ['follow-up', 'unrelated', 'reply']) {
    await journal.startRun({...base, sessionId})
    await journal.updateProgress(sessionId, { pendingOperation:'original',
      pendingSummary:sessionId === 'reply' ? undefined : 'chunk', partialText:'private old text' }, 'one')
    await journal.finishRun(sessionId,'error',undefined,undefined,'one')
    const history = [...(sessionId === 'unrelated' ? [] : base.history), {role:'user',content:'Write instructions'}]
    const next = await journal.startRun({...base, sessionId, history, taskState:{goal:'Write instructions'},
      runId:'two', requestId:'new', recoverCompaction:true})
    assert.equal(next.pendingOperation, sessionId === 'follow-up' ? 'original' : undefined)
    assert.equal(next.pendingSummary, sessionId === 'follow-up' ? 'chunk' : undefined)
    assert.equal(next.partialText, undefined)
    assert.equal(next.taskState.goal, 'Write instructions')
    assert.deepEqual(next.history, history)
  }
})

test('operation polling only reads the same key and stops on settlement or cancellation', async () => {
  const {checkOperation} = mod.exports
  const controller = new AbortController()
  const responses = ['reserved','pending','confirmed']
  const transport = async (url, opts) => {
    assert.equal(url,'https://example.test/operation')
    assert.equal(opts.method,'GET')
    assert.equal(opts.headers['Idempotency-Key'],'original')
    return Response.json({status:responses.shift()})
  }
  const poll = fn => checkOperation(fn,'https://example.test/','original',controller.signal,[0,0,0])
  assert.equal((await poll(transport)).status,'confirmed')
  assert.equal((await poll(async()=>Response.json({status:'released'}))).status,'released')
  assert.equal(await poll(async()=>new Response(null,{status:404})),undefined)
  await assert.rejects(poll(async()=>Response.json({status:'reserved'})),/Проверка статуса остановлена/)
  await assert.rejects(poll(async()=>Response.json({status:'disputed'})),/Не удалось проверить запрос/)
  controller.abort()
  await assert.rejects(poll(transport),{name:'AbortError'})
})

for (const status of ['incomplete','truncated_stream']) {
  test('checkpoint on '+status+' with unfinished command never executes the command', async t => {
    const {dir,agent} = await fixture(t)
    const checkpoints=[], events=[]
    ChatService.chat = async () => ({status, incompleteReason:status==='incomplete'?'length':undefined,
      content: status==='incomplete'?'':'draft', toolCalls:[{id:'one',name:'write_file',argumentsJson:'{"path":"partial.txt","content":"bad"}'}]})
    await AgentRunner.run(agent,[{role:'user',content:'Review a sample'}],{
      workspacePath:dir,model:'test',trackOperation:async()=>{},onRunCheckpoint:async cp=>checkpoints.push(cp)
    }, event=>events.push(event))
    assert.ok(checkpoints.length)
    assert.equal(checkpoints.at(-1).pendingOperation,status==='incomplete'?null:undefined)
    assert.equal(events.some(e=>e.type==='tool_result'),false)
    await assert.rejects(fs.stat(path.join(dir,'partial.txt')),{code:'ENOENT'})
  })
}
