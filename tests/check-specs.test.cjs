const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

const files = ['index', 'tools/UpdatePlanTool', 'tools/VerifyTool', 'tools/TerminalTool',
  'services/TerminalSessionManager', 'core/VerificationEvidence', 'core/RunVerification', 'core/CheckSpec']
const code = buildSync({ stdin: { contents: files.map(f => 'export * from "./src/main/agent/' + f + '"').join('\n'),
  resolveDir: process.cwd() }, bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external' })
const bundle = new Module(path.resolve('check-spec-test.cjs'), module)
bundle.filename = bundle.id
bundle.paths = module.paths
bundle._compile(code.outputFiles[0].text, bundle.filename)
const { AgentRunner, ZipplyAgent, Blackboard, RunVerification, TerminalTool, TerminalSessionManager, VerifyTool, UpdatePlanTool,
  createCheckScope, computeCheckSnapshotHash, parseCheckSpec, isVerificationCommand } = bundle.exports

async function workspace(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-checks-')))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }))
  for (const dir of ['web', 'api']) {
    await fs.mkdir(path.join(root, dir))
    await fs.writeFile(path.join(root, dir, 'case.test.cjs'), "require('node:test')('ok', () => {})")
  }
  await fs.writeFile(path.join(root, 'shared.config.json'), '{}')
  return root
}
const steps = [{ id: 'check', text: 'Run tests', kind: 'check', status: 'in_progress' }]
const plan = args => JSON.stringify({ steps, ...args })
const boardFor = () => {
  const board = new Blackboard()
  board.setTaskState({ goal: 'check', constraints: [], acceptanceCriteria: [], confirmedFacts: [], nextStep: '' })
  return board
}

test('only actual test commands can earn evidence, even when generic terminal reports exit code 0', () => {
  const invalid = ['pytest --version', 'pytest "--help"', 'pytest --collect-only', 'vitest --version', 'npx jest --listTests',
    'tsc --showConfig', 'node --test --help', 'cargo test --no-run', 'pytest && npm test --help', 'pytest "oops',
    'dotnet test --list-tests', 'go test -list .', 'pytest --version ; npm test', 'flutter test --help']
  for (const command of invalid) {
    assert.equal(isVerificationCommand(command), false, command)
    const tracker = new RunVerification()
    tracker.recordAttempt({ toolName: 'terminal', command, commandCwd: process.cwd(), sourceCallId: 'x',
      workspaceScope: { root: process.cwd(), paths: [] }, scopeHash: 'ws:unchanged', passed: true, result: 'ok' })
    assert.equal(tracker.computeStatus(), 'unverified', command)
    assert.equal(tracker.issues()[0].code, 'unsupported_command')
  }
  assert.equal(isVerificationCommand('flutter test'), true)
  assert.deepEqual(parseCheckSpec('in "ui tests": node --test "hello world.test.cjs"', 'c1', 3), {
    id: 'c1', revision: 3, kind: 'test', argv: ['node', '--test', 'hello world.test.cjs'],
    cwd: 'ui tests', scope: 'package', expected: 'exit_code_0'
  })
})

test('replace an obsolete plan command with a reason, preserve unrelated criteria and invalidate old proof', async () => {
  const board = boardFor()
  const tool = new UpdatePlanTool()
  board.setTaskState({ ...board.getTaskState(), acceptanceCriteria: ['npm test'] })
  const add = await tool.execute(plan({ checks: ['in web: npm test'], checkSpecs: [{ command: 'npm test', cwd: 'api' }] }), board)
  assert.equal(add.success, true, add.formattedContent)
  const before = board.getCriterionRecords()
  assert.deepEqual(before.map(c => c.checkSpec.cwd), ['.', 'web', 'api'])
  const tracker = new RunVerification(before)
  tracker.recordAttempt({ toolName: 'verify', command: 'npm test', commandCwd: path.resolve('web'), sourceCallId: 'a',
    workspaceScope: { root: process.cwd(), paths: [] }, scopeHash: 'ws:unchanged', passed: true, result: 'ok' })
  const change = { replaces: 'in web: npm test', command: 'npm run test:ci', cwd: 'web' }
  assert.equal((await tool.execute(plan({ checkSpecs: [change] }), board)).error, true)
  assert.equal((await tool.execute(plan({ checkSpecs: [{ ...change, reason: 'ci', replaces: 'npm test' }] }), board)).error, true)
  assert.equal((await tool.execute(plan({ checkSpecs: [{ ...change, reason: 'ci' }] }), board)).success, true)
  const after = board.getCriterionRecords()
  assert.equal(after[1].id, before[1].id)
  assert.equal(after[1].revision, 2)
  assert.equal(after[2].revision, 1)
  tracker.syncCriteria(after)
  assert.equal(tracker.toRunChecks()[0].staleReason, 'criterion_updated')
  const restored = new Blackboard()
  restored.setTaskState(JSON.parse(JSON.stringify(board.getTaskState())))
  assert.equal(restored.getTaskState().checkReplacements[0].reason, 'ci')
  assert.deepEqual(restored.getCriterionRecords(), after)
})

test('package-only evidence cannot certify the workspace, untracked and shared edits invalidate snapshots', async t => {
  const root = await workspace(t)
  const command = 'npm test'
  const tracker = new RunVerification()
  const verify = async name => {
    const commandCwd = path.join(root, name)
    const workspaceScope = await createCheckScope(root, commandCwd, [], command)
    const scopeHash = await computeCheckSnapshotHash(workspaceScope)
    tracker.observe('verify', name, 'shell', { command, commandCwd, workspaceScope, scopeHash },
      { result: 'ok', data: { status: 'completed', exitCode: 0 } })
  }
  await verify('web')
  assert.equal(tracker.computeStatus(), 'unverified')
  assert.equal(tracker.issues()[0].code, 'package_only')
  await fs.writeFile(path.join(root, 'web', 'new.txt'), 'untracked')
  await tracker.recheckLiveFiles()
  assert.equal(tracker.toRunChecks()[0].stale, true)
  await verify('web')
  await verify('api')
  await fs.writeFile(path.join(root, 'shared.config.json'), '{"changed":true}')
  await tracker.recheckLiveFiles()
  assert.ok(tracker.toRunChecks().every(c => c.stale && c.staleReason === 'workspace_changed_after_verify'))
  assert.equal(tracker.issues()[0].processPassed, true)
  assert.equal(await computeCheckSnapshotHash(await createCheckScope(root, path.dirname(root), [], command)), 'ws:unavailable:unknown_cwd')
})

test('AgentRunner separates two real node test runs by cwd and marks both stale after shared file changes', async t => {
  const agent = new ZipplyAgent()
  const manager = new TerminalSessionManager({ forceSpawnFallback: true })
  t.after(() => manager.stopSession(7, 'scoped'))
  const root = await workspace(t)
  const terminal = new TerminalTool(manager)
  agent.addTool(terminal)
  agent.addTool(new VerifyTool(terminal))
  const owner = { senderId: 7, sessionId: 'scoped', workspace: root }
  const command = 'node --test case.test.cjs'
  let count = 0
  const tool = (name, args) => ({ id: 'call-' + count++, type: 'function', function: { name, arguments: JSON.stringify(args) } })
  const status = () => tool('verify', { action: 'status' })
  const tools = [
    tool('update_plan', {
      expectedRevision: 0,
      operations: [{ op: 'add', id: 'check', text: 'Run tests', kind: 'check', targets: ['in web: ' + command, 'in api: ' + command] }],
      checkSpecs: [{ cwd: 'web', command }, { cwd: 'api', command }]
    }),
    tool('verify', { command, cwd: 'web' }), status(), tool('verify', { command, cwd: 'api' }), status()
  ]
  let round = 0
  const events = []
  const states = []
  await AgentRunner.run(agent, [{ role: 'user', content: 'Проверь пакеты' }], {
    model: 'test', stream: false, workspacePath: root, accessMode: 'unrestricted', processOwner: owner,
    onRunCheckpoint: async checkpoint => { if (checkpoint.taskState?.plan) states.push(structuredClone(checkpoint.taskState)) },
    requestTransport: async () => {
      const reply = (...tool_calls) => Response.json({ choices: [{ message: { content: tool_calls.length ? null : 'Done', tool_calls } }] })
      if (++round === 1) return reply(...tools)
      if (round === 2) {
        await fs.writeFile(path.join(root, 'shared.config.json'), '{"test":1}')
        return reply(status())
      }
      return reply()
    }
  }, e => events.push(e))
  const results = events.filter(e => e.type === 'tool_result')
  const statuses = results.filter(e => e.data?.checkStatus).map(e => JSON.parse(e.result))
  assert.deepEqual(statuses.map(s => s.status), ['unverified', 'verified', 'unverified'], results.map(r => r.result).join('\n'))
  assert.deepEqual(statuses[1].checks.map(c => c.cwd), ['web', 'api'])
  assert.ok(states.some(state => state.plan[0].obligations?.length === 2 &&
    state.plan[0].obligations.every(o => o.outcome === 'ok')), JSON.stringify(states.at(-1)?.plan))
  assert.ok(statuses[2].checks.every(c => c.passed && c.stale))
  assert.ok(statuses[2].issues.some(i => i.code === 'workspace_changed_after_verify'))
})
