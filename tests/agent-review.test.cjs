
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
  'core/VisualContext', 'core/workspaceChangeIntent', 'core/VerificationEvidence', '../services/changes/WorkspaceChangesService',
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
  assert.equal(board.getTaskState().nextStep, '')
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
  assert.match(requests[0].messages.at(-1).content, /before any reads/)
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

test('pending steps collect evidence in sequence and an early final triggers plan reconciliation', async t => {
  const { run, write } = await fixture(t)
  await write('a.ts', 'first')
  await write('b.ts', 'second')
  const a = { id: 'a', text: 'Inspect a', kind: 'research', status: 'pending' }
  const b = { id: 'b', text: 'Inspect b', kind: 'research', status: 'pending', dependsOn: ['a'] }
  const done = { ...a, status: 'completed', result: 'Read a.ts' }
  const sequence = [
    { toolName: 'update_plan', steps: [a, b] },
    { toolName: 'read_file', path: 'a.ts' },
    { toolName: 'update_plan', steps: [done, b] },
    { toolName: 'read_file', path: 'b.ts' },
    null,
    { toolName: 'update_plan', steps: [done, { ...b, status: 'completed', result: 'Read b.ts' }] }
  ]
  let state
  const { requests } = await run('Inspect both files', n => sequence[n - 1],
    { onRunCheckpoint: async cp => { state = cp.taskState } })
  assert.match(JSON.stringify(requests[5].messages), /plan has unfinished steps/)
  assert.deepEqual(state.plan.map(s => [s.status, s.files]), [['completed', ['a.ts']], ['completed', ['b.ts']]])
  assert.equal(requests.length, 7)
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
  await fs.writeFile(path.join(folder, 'SKILL.md'), '---\ndescription: Локальный тест\n---\n' + 'x'.repeat(12200) + 'END')
  let list = await tool('load_skill', {})
  while (!list.text.includes(name) && list.data.nextOffset) list = await tool('load_skill', { offset: list.data.nextOffset })
  assert.match(list.text, /zipply-temporary-test \[project\] Локальный тест/)
  const first = await tool('load_skill', { name })
  assert.doesNotMatch(first.text, /END/)
  assert.equal(first.data.nextOffset, 12000)
  const last = await tool('load_skill', { name, offset: first.data.nextOffset })
  assert.match(last.text, /END/)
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

test('manual stop preserves visible text, repeated pauses and one complete assistant reply', async t => {
  const { dir } = await fixture(t)
  const { AgentRunService, AgentInteractionBroker, RunJournalStore } = mod.exports
  const journal = new RunJournalStore(dir)
  const events = [], requests = [], checks = []
  const sender = { id: 8, isDestroyed: () => false, once() {}, removeListener() {}, send(_, event) { events.push(event) } }
  const provider = { getChatConfig: () => ({
    model: 'test', authMode: 'zipply', baseUrl: 'https://example.test',
    requestTransport: async (_, options) => {
      const key = options.headers['Idempotency-Key']
      checks.push(key)
      return Response.json(key === 'first' ? { status: 'released' } : { status: 'confirmed', answer: 'вет, мир!' })
    }
  }) }
  const service = new AgentRunService(new AgentInteractionBroker(), provider, journal)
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
  assert.equal(final.partialText, undefined)
  assert.equal(final.pendingOperation, undefined)
  assert.equal(journal.isResumable(final), false)
  assert.deepEqual(final.history, [...first.history, { role: 'assistant', content: 'Привет, мир!' }])
  assert.deepEqual(events.filter(e => e.type === 'token').map(e => e.content), ['При', 'вет, ', 'мир!'])
})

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
  await assert.rejects(poll(async()=>Response.json({status:'disputed'})),/сверки/)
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
