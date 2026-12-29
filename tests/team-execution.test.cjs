const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

// Keep the service, real worker, runner, access policy and executor in one process.
// Only the model transport and the explicit effect counters are fake.
const files = ['agent/index', 'agent/core/RunAccess', 'agent/core/RunJournal', 'agent/core/RunVerification',
  'agent/core/TeamExecution', 'agent/core/fileMutationLock', 'agent/services/SubagentManager', 'services/AgentRunService']
const code = buildSync({ stdin: { contents: files.map(f => 'export * from "./src/main/' + f + '"').join('\n'),
  resolveDir: process.cwd() }, bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external' })
const bundle = new Module(path.resolve('team-test.cjs'), module)
bundle.filename = bundle.id
bundle.paths = module.paths
bundle._compile(code.outputFiles[0].text, bundle.filename)
const { AgentRunService, SubagentManager, AgentRunner, ZipplyAgent, ToolExecutor, TeamControlTool,
  RunJournalStore, Blackboard, RunVerification, collectWorkerChanges, restoreWorkerChanges,
  updateAccessMode, withFileMutationLock } = bundle.exports

const reply = (content, ...tool_calls) => Response.json({ choices: [{ message: { content, tool_calls } }] })
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
const write = file => call('write', 'write_file', { path: file, content: 'hello' })
const step = { id: 'edit', kind: 'edit', status: 'in_progress', text: 'Create result.txt' }
const state = () => ({ goal: 'Create result.txt', constraints: [], acceptanceCriteria: [], confirmedFacts: [],
  nextStep: step.text, plan: [step], planRevision: 7 })

async function setup(t, overrides = {}) {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-team-')))
  t.after(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 }))
  const root = path.join(tmp, 'workspace')
  await fs.mkdir(root)
  const store = new RunJournalStore(path.join(tmp, 'records'))
  const agent = new ZipplyAgent()
  const board = new Blackboard()
  const config = { model: 'test', stream: false, workspacePath: root, accessMode: 'automatic',
    requestTransport: async () => reply('ok'), ...overrides }
  board.setArtifact('config', config)
  board.setArtifact('parentAgentTools', agent.getTools())
  board.setTaskState(state())
  const service = new AgentRunService({})
  service.activeRunConfigs.set('x', { senderId: 5, config, scheduled: false })
  const team = new SubagentManager(() => {}, new AbortController().signal, { rootRunId: 'root' })
  t.after(() => team.close())
  const run = async (item, hooks) => {
    const messages = []
    await ToolExecutor.executeCalls(agent, [{ id: item.id, name: item.function.name, argumentsJson: item.function.arguments }],
      messages, board, () => {}, undefined, new Map(), hooks)
    return messages[0].content
  }
  return { root, store, team, config, agent, board, service, run }
}

test('revoking access during a worker model request blocks that write and refreshes role prompts and tools', async t => {
  const { root, team, config, board, service } = await setup(t)
  const bodies = []
  config.requestTransport = async (_, options) => {
    bodies.push(JSON.parse(options.body))
    if (bodies.length === 1) {
      service.setAccessMode(5, 'read-only')
      return reply(null, write('forbidden.txt'))
    }
    return reply('ok')
  }
  for (const role of ['worker', 'worker', 'auditor']) {
    const worker = team.spawn('Inspect data', role, board)
    const [result] = await team.wait(worker.id, 5000)
    assert.equal(result.status, 'completed')
  }
  assert.deepEqual(await fs.readdir(root), [])
  assert.ok(bodies[0].tools.some(t => t.function.name === 'write_file'))
  for (const body of bodies.slice(1)) {
    assert.ok(!body.tools.some(t => t.function.name === 'write_file'))
    assert.ok(body.tools.some(t => t.function.name === 'read_file'))
    assert.doesNotMatch(body.messages[0].content, /using edit_file|run non-mutating diagnostic commands|team_list/)
  }
  assert.deepEqual(bodies.at(-1).tools.find(t => t.function.name === 'terminal').function.parameters.properties.action.enum,
    ['read', 'list'])
})

test('a policy revision cancels pending confirmations even when the previous mode is immediately restored', async t => {
  const { agent, config, run, service } = await setup(t, { accessMode: 'confirm' })
  let effects = 0
  for (const domain of ['edit', 'shell', 'meta']) {
    agent.addTool({ name: 'probe', description: 'test',
      getExecutionPolicy: () => ({ domain, mutates: true, parallelSafe: false, cacheable: false }),
      validate: () => null,
      getApprovalRequest: () => ({ kind: domain === 'meta' ? 'mcp' : 'file', command: 'test' }),
      execute: async () => { effects++; return { formattedContent: 'unexpected' } } })
    let cancelled
    config.confirmAction = async (_, signal) => {
      service.setAccessMode(5, 'read-only')
      service.setAccessMode(5, 'confirm')
      cancelled = signal.aborted
      return true
    }
    assert.match(await run(call('a', 'probe', {})), /доступа изменился/)
    assert.equal(cancelled, true)
  }
  assert.equal(effects, 0)
})

test('a revocation after approval while recording a mutation discards its pending journal entry', async t => {
  const { config, root, run } = await setup(t, { accessMode: 'confirm', confirmAction: async () => true })
  let ended
  const msg = await run(write('blocked.txt'), {
    shouldYield: () => false,
    onMutationStart: async () => { updateAccessMode(config, 'read-only') },
    onMutationResult: async result => { ended = result }
  })
  assert.equal(ended.notStarted, true)
  assert.match(msg, /доступа изменился/)
  assert.deepEqual(await fs.readdir(root), [])
})

test('file mutation waiting on a canonical lock cannot run after revocation', async t => {
  const { config, board } = await setup(t)
  const held = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const first = withFileMutationLock(board, ['file'], () => { entered.resolve(); return held.promise })
  await entered.promise
  let enteredSecond = false
  const second = withFileMutationLock(board, ['file'], () => { enteredSecond = true; return { success: true } })
  updateAccessMode(config, 'read-only')
  held.resolve({ success: true })
  await first
  assert.equal((await second).error, true)
  assert.equal(enteredSecond, false)
})

test('solo and parallel-read deny worker creation, partitioned workers cannot overlap or use commands', async t => {
  const { team, board, config, root, run } = await setup(t)
  config.harnessExperiments = { team: 'solo' }
  assert.throws(() => team.spawn('Look', 'explorer', board), /одного агента/)
  config.harnessExperiments.team = 'parallel-read'
  assert.throws(() => team.spawn('Work', 'worker', board), /чтения/)
  const ctl = new TeamControlTool(team, false, false, 'parallel-read')
  assert.ok(!ctl.parameters.role.enum.includes('worker'))
  config.harnessExperiments.team = 'partitioned'
  const gate = Promise.withResolvers()
  const prompts = []
  config.requestTransport = async (_, opts) => {
    const body = JSON.parse(opts.body)
    prompts.push(body)
    await gate.promise
    if (body.messages.some(m => m.role === 'tool')) return reply('done')
    return reply(null, write(body.messages.some(m => m.content === 'First') ? 'a/result.txt' : 'a/other.txt'))
  }
  assert.equal(team.spawn('Outside', 'worker', board, { writePaths: ['../outside'] }).status, 'failed')
  assert.equal(team.spawn('First', 'worker', board, { writePaths: ['a'] }).status, 'running')
  assert.equal(team.spawn('Conflict', 'worker', board, { writePaths: ['a/sub'] }).status, 'failed')
  assert.equal(team.spawn('Second', 'worker', board, { writePaths: ['b'] }).status, 'running')
  const conflict = await run(write('a/from-parent.txt'))
  gate.resolve()
  assert.match(conflict, /занята/)
  await team.wait(undefined, 5000)
  assert.ok(prompts.length >= 2)
  assert.ok(prompts.every(b => b.tools.every(t => !['terminal', 'verify'].includes(t.function.name))))
  assert.deepEqual(await fs.readdir(path.join(root, 'a')), ['result.txt'])
  assert.equal(await fs.readFile(path.join(root, 'a/result.txt'), 'utf8'), 'hello')
})

test('one delegated edit is recorded with its owner, verified on disk, and restored without replaying it', async t => {
  const { config, team, agent, root, store } = await setup(t)
  const history = [{ role: 'user', content: 'Create result.txt' }]
  const start = { runId: 'root', sessionId: 'session', requestId: 'request', workspacePath: root,
    agentId: 'zipply', taskState: state(), history }
  await store.startRun(start)
  agent.addTool(new TeamControlTool(team))
  const sent = []
  let stepNo = 0, children = 0, summary, finalState
  Object.assign(config, {
    taskState: state(), runLimits: { rounds: 6 },
    consumeAgentMessages: () => team.consumeParentMessages(),
    beforeTeamFinal: () => team.beforeFinal(new AbortController().signal),
    onMutationStart: entry => store.recordToolStart('session', entry, 'root'),
    onMutationResult: entry => store.recordToolResult('session', entry, 'root'),
    onRunCheckpoint: async cp => { finalState = cp.taskState },
    requestTransport: async (_, opts) => {
      const body = JSON.parse(opts.body)
      if (body.messages[0].content.includes('Zipply Worker')) {
        return ++children === 1 ? reply(null, write('result.txt')) : reply('Worker finished.')
      }
      sent.push(opts.body)
      if (++stepNo === 1) return reply(null,
        call('s', 'manage_agents', { action: 'spawn', task: step.text, role: 'worker' }),
        call('w', 'manage_agents', { action: 'wait', timeout_ms: 5000 }))
      if (stepNo === 2) return reply(null, call('plan', 'update_plan', {
        steps: [{ ...step, status: 'completed', result: 'Created result.txt' }] }))
      return reply('Done.')
    }
  })
  await AgentRunner.run(agent, history, config, e => { if (e.type === 'run_summary') summary = e.summary })
  const stored = await store.load('session')
  assert.equal(stored.tools.length, 1)
  const [entry] = stored.tools
  assert.deepEqual(entry.worker, { workerId: team.list()[0].id, rootRunId: 'root', stepId: 'edit', planRevision: 7 })
  assert.equal(entry.status, 'completed')
  assert.equal(entry.targetPaths[0].beforeHash, '__MISSING__')
  assert.match(entry.targetPaths[0].afterHash, /^[a-f0-9]{64}$/)
  assert.deepEqual(stored.history, history)
  assert.equal((await store.reconcileDiskState(stored)).hasAppliedMutation, true)
  assert.equal(children, 2)
  assert.equal(finalState.plan[0].status, 'completed')
  assert.deepEqual(summary.filesTouched, ['result.txt'])
  assert.ok(!sent.some(s => s.includes('no workspace files were modified yet')))
  const restored = await store.startRun({ ...start, runId: 'next', resumeRunId: 'root' })
  const fresh = new Blackboard()
  fresh.setTaskState(state())
  const ctx = { config: { workspacePath: root }, blackboard: fresh, resultCache: new Map(),
    verification: new RunVerification(), mutatedPaths: new Set() }
  restoreWorkerChanges(ctx.config, restored.tools)
  assert.equal(await collectWorkerChanges(ctx), true)
  assert.equal(await collectWorkerChanges(ctx), false)
  assert.equal(fresh.getTaskState().plan[0].evidence[0].callId, entry.callId)
  fresh.setTaskState({ ...state(), planRevision: 8 })
  restoreWorkerChanges(ctx.config, restored.tools)
  assert.equal(await collectWorkerChanges(ctx), true)
  assert.equal(fresh.getTaskState().plan[0].evidence, undefined)
  await fs.writeFile(path.join(root, 'result.txt'), 'user edit')
  restoreWorkerChanges(ctx.config, restored.tools)
  assert.equal(await collectWorkerChanges(ctx), false)
  assert.equal((await store.reconcileDiskState(stored)).hasAppliedMutation, false)
})

test('a worker crash after writing is reconciled once before resuming the parent', async t => {
  const { root, store, config, board } = await setup(t)
  const file = path.join(root, 'result.txt')
  const start = { runId: 'root', sessionId: 'crash', requestId: 'request', workspacePath: root,
    agentId: 'zipply', taskState: state(), history: [{ role: 'user', content: step.text }] }
  const entry = { callId: 'worker-write', toolName: 'write_file', targetPaths: [file],
    argsJson: JSON.stringify({ path: 'result.txt', content: 'hello' }),
    worker: { rootRunId: 'root', workerId: 'worker', stepId: 'edit', planRevision: 7 } }
  await store.startRun(start)
  await store.recordToolStart('crash', entry, 'root')
  await fs.writeFile(file, 'hello')
  const { recoveredWrites } = await store.reconcileDiskState(await store.load('crash'))
  assert.equal(recoveredWrites.length, 1)
  const resumed = await store.startRun({ ...start, runId: 'resumed', resumeRunId: 'root', recoveredWrites })
  restoreWorkerChanges(config, resumed.tools)
  const input = { config, blackboard: board, resultCache: new Map(), verification: new RunVerification(), mutatedPaths: new Set() }
  assert.equal(await collectWorkerChanges(input), true)
  assert.equal(await collectWorkerChanges(input), false)
  assert.equal(board.getTaskState().plan[0].evidence[0].callId, entry.callId)
  assert.match(await store.recordToolStart('crash', { ...entry, callId: 'repeat' }, 'resumed'), /Повтор|запис|восстанов/i)
  assert.equal((await store.load('crash')).tools.length, 1)
})

test('a check immediately after wait sees the worker edit and is not invalidated by that same edit', async t => {
  const { config, team, agent, root } = await setup(t)
  agent.addTool(new TeamControlTool(team))
  const command = 'node --test case.test.cjs'
  agent.addTool({ name: 'verify', description: 'test',
    getExecutionPolicy: () => ({ domain: 'shell', mutates: true, parallelSafe: false, cacheable: false }),
    getCommandSpec: () => ({ command, cwd: '.' }),
    validate: () => null,
    execute: async () => ({ formattedContent: 'test',
      data: { status: 'exited', exitCode: (await fs.readFile(path.join(root, 'result.txt'), 'utf8')) === 'hello' ? 0 : 1 } })
  })
  let stepNo = 0, children = 0, summary, finalState
  Object.assign(config, {
    taskState: state(), runLimits: { rounds: 6 },
    consumeAgentMessages: () => team.consumeParentMessages(),
    beforeTeamFinal: () => team.beforeFinal(new AbortController().signal),
    onRunCheckpoint: async cp => { finalState = cp.taskState },
    requestTransport: async (_, opts) => {
      const body = JSON.parse(opts.body)
      if (body.messages[0].content.includes('Zipply Worker')) {
        return ++children === 1 ? reply(null, write('result.txt')) : reply('Worker finished.')
      }
      if (++stepNo === 1) return reply(null,
        call('s', 'manage_agents', { action: 'spawn', task: step.text, role: 'worker' }),
        call('w', 'manage_agents', { action: 'wait', timeout_ms: 5000 }),
        call('p', 'update_plan', { expectedRevision: 7, operations: [{ op: 'complete', id: 'edit', result: 'Created result.txt' }] }),
        call('v', 'verify', { command }))
      return reply('Done.')
    }
  })
  await AgentRunner.run(agent, [{ role: 'user', content: step.text }], config, e => {
    if (e.type === 'run_summary') summary = e.summary
  })
  assert.equal(finalState.plan[0].status, 'completed', JSON.stringify(finalState.plan))
  assert.equal(summary.verificationStatus, 'verified', JSON.stringify(summary))
  assert.equal(summary.checks.length, 1)
  assert.deepEqual(summary.filesTouched, ['result.txt'])
})
