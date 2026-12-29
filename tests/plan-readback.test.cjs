const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const { createHash } = require('node:crypto')
const { buildSync } = require('esbuild')

const root = path.resolve(__dirname, '..')
const bundle = new Module(path.join(root, 'readback.cjs'), module)
bundle.filename = bundle.id
bundle.paths = module.paths
bundle._compile(buildSync({
  stdin: { contents: ['index', 'core/PlanProgress', 'core/ChangedFileReadback']
    .map(name => 'export * from "./src/main/agent/' + name + '"').join('\n'), resolveDir: root },
  write: false, platform: 'node', bundle: true, packages: 'external', format: 'cjs'
}).outputFiles[0].text, bundle.filename)
const { AgentRunner, ZipplyAgent, Blackboard, canComplete, hasCompletionEvidence, isReadbackStep,
  mergePlan, recordEvidence, invalidatePlanReadbacks, recheckPlanReadbacks, planForModel, syncPlanChecks } = bundle.exports

const hash = text => createHash('sha256').update(text).digest('hex')
const range = (file, text) => ({ path: file, version: hash(text), start: 1, end: 1, complete: true })
const check = targets => ({ id: 'see', text: '内容を確認', kind: 'check', targets, status: 'in_progress' })
function fixture(targets) {
  const state = { goal: 'Confirm files', planRevision: 1 }
  state.plan = mergePlan(state, [check(targets)], false)
  return state
}
const observe = (state, callId, targets, ranges, outcome = 'ok') =>
  recordEvidence(state, 'see', state.planRevision, { callId, kind: 'research', tool: 'read_file', outcome }, targets, ranges)

async function workspace(t, files) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-readback-')))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  for (const [file, text] of Object.entries(files)) await fs.writeFile(path.join(dir, file), text)
  const board = new Blackboard()
  board.setArtifact('config', { workspacePath: dir })
  return { dir, board }
}

for (const mode of ['explicit', 'dynamic', 'research']) test('one completion closes a real batch readback, mode=' + mode, async t => {
  const dynamic = mode !== 'explicit'
  const targets = ['left.txt', 'right.txt', 'unchanged.txt']
  const { dir } = await workspace(t, { 'left.txt': 'before', 'right.txt': 'before', 'unchanged.txt': 'source' })
  const agent = new ZipplyAgent()
  for (const tool of agent.getTools()) {
    if (!['update_plan', 'stage_message', 'read_file', 'edit_file'].includes(tool.name)) agent.removeTool(tool.name)
  }
  let seq = 0
  const call = (name, args) => ({ id: 'c' + ++seq, type: 'function', function: { name, arguments: JSON.stringify(args) } })
  const update = (expectedRevision, ...operations) => [call('update_plan', { expectedRevision, operations })]
  const done = (expectedRevision, id) => update(expectedRevision, { op: 'complete', id, result: 'Finished ' + id })
  const script = [
    update(0,
      { op: 'add', id: 'look', kind: 'research', text: 'Inspect', targets },
      { op: 'add', id: 'change', kind: 'edit', text: 'Update two', targets: targets.slice(0, 2), dependsOn: ['look'] },
      { op: 'add', id: 'see', kind: mode === 'research' ? 'research' : 'check', text: dynamic ? 'Перечитать все изменённые файлы и проверить значения' : '内容を確認',
        targets: dynamic ? undefined : targets, dependsOn: ['change'] }),
    [call('read_file', { paths: targets })],
    done(1, 'look'),
    targets.slice(0, 2).map((file, i) => call('edit_file', { path: file, old_string: 'before', new_string: 'after' + i })),
    done(2, 'change'),
    [call('read_file', { paths: targets })],
    done(3, 'see')
  ]
  const events = [], states = []
  let turn = 0
  await AgentRunner.run(agent, [{ role: 'user', content: 'Edit the pair and read back all three files.' }], {
    workspacePath: dir, model: 'test', accessMode: 'automatic', maxAttempts: 1, stream: false,
    harnessExperiments: { autoStages: true }, runLimits: { rounds: 10 },
    onRunCheckpoint: async cp => { if (cp.taskState?.plan) states.push(structuredClone(cp.taskState)) },
    requestTransport: async () => {
      const calls = script[turn++]
      return Response.json({ choices: [{ message: calls ? { tool_calls: calls } : { content: 'Finished.' } }] })
    }
  }, e => events.push(e))
  const results = events.filter(e => e.type === 'tool_result')
  assert.deepEqual(results.filter(e => e.error).map(e => e.result), [])
  assert.equal(events.find(e => e.type === 'run_summary').summary.reason, 'completed')
  assert.equal(turn, script.length + 1)
  assert.ok(states.some(s => s.planRevision === 3 && s.plan[2].obligations.every(o => o.outcome === 'pending')))
  const last = states.at(-1)
  assert.deepEqual(last.plan.map(s => s.status), ['completed', 'completed', 'completed'])
  assert.equal(last.planRevision, 4)
  assert.equal(last.plan[2].kind, 'check')
  assert.equal(last.retiredSteps, undefined)
  const expected = dynamic ? ['after0', 'after1'] : ['after0', 'after1', 'source']
  assert.deepEqual(last.plan[2].obligations.map(o => o.version), expected.map(hash))
  assert.ok(last.plan[2].evidence.every(e => e.kind === 'research'))
  assert.deepEqual(last.acceptanceCriteria, [])
})

test('dynamic file checks use every edited path, including prior checkpoint edits, before accepting a result', () => {
  const { bindChangedFileReadback } = bundle.exports
  const state = fixture()
  const step = state.plan[0]
  step.text = 'Re-read all modified files and compare values'
  const changed = new Set([path.join(root, 'second.json')])
  assert.equal(bindChangedFileReadback(state, root, changed), false, 'no completed edit step')
  state.plan.push({ id: 'change', text: 'Edit', kind: 'edit', status: 'completed', obligations: [
    { target:'first.json', kind:'edit', outcome:'ok', callId:'edit-call', source:'action', revision:1 }
  ] })
  assert.equal(bindChangedFileReadback(state, root, changed), true)
  assert.equal(bindChangedFileReadback(state, root, changed), false)
  assert.deepEqual(step.obligations.map(o=>o.target), ['first.json', 'second.json'])
  observe(state, 'r1', 'first.json', [range('first.json','a')])
  assert.equal(hasCompletionEvidence(step), false)
  observe(state, 'r2', 'second.json', [range('second.json','b')])
  assert.equal(hasCompletionEvidence(step), true)
  invalidatePlanReadbacks(state, ['second.json'])
  assert.equal(hasCompletionEvidence(step), false)
})

test('unscoped commands, mixed checks, nonlocal paths or missing edits cannot opt into a dynamic readback', () => {
  const { bindChangedFileReadback } = bundle.exports
  for (const [label, extra] of [
    ['Verify the results'], ['Run tests then reread all changed files'],
    ['Reread all changed files and eslint .'], ['Reread all changed files and mocha'],
    ['Reread all changed files and mvn verify'], ['Перечитать изменённые файлы и сделать py -m unittest'],
    ['Перечитать изменённые файлы и прогнать тесты'], ['Перечитать изменённые файлы и запустить сборку'],
    ['Reread all edited files', path.resolve(root, '../elsewhere.json')]
  ]) {
    const state = fixture()
    state.plan[0].text = label
    state.plan.push({ id:'edit', text:'Edit', kind:'edit', status:'completed', obligations:[
      { target:'a.json', kind:'edit', outcome:'ok', callId:'change', source:'action', revision:1 }
    ] })
    assert.equal(bindChangedFileReadback(state, root, new Set(extra ? [extra] : [])), false, label)
    observe(state, 'read', 'a.json', [range('a.json','sample')])
    assert.equal(hasCompletionEvidence(state.plan[0]), false, label)
  }
})

test('a compound readback with a missing or different command refuses the whole plan edit', async () => {
  const board = new Blackboard()
  board.setTaskState({ goal: 'Review changes' })
  const before = board.getTaskState()
  const update = new ZipplyAgent().getHandler('update_plan')
  for (const [text, targets] of [
    ['Reread all changed files and npm test', ['a.json']],
    ['Reread all changed files and eslint .', ['a.json', 'eslint']],
    ['Перечитать все изменённые файлы и запустить `in api: npm test`.', ['a.json', 'npm test']],
    ['Reread a.json and mocha', ['mocha']]
  ]) {
    const step = { ...check(targets), text }
    for (const request of [{ steps: [step] }, { expectedRevision: 0, operations: [
      { op: 'add', id: 'other', text: 'Inspect' }, { ...step, op: 'add' }
    ] }]) {
      const result = await update.execute(JSON.stringify(request), board)
      assert.equal(result.error, true, text)
      assert.equal(result.data.rejected[0].code, 'mixed_readback')
      assert.deepEqual(result.data.applied, [])
      assert.deepEqual(board.getTaskState(), before)
    }
    // Older plans can still reach the completion gate without a new add.
    const legacy = fixture(targets)
    Object.assign(legacy.plan[0], { text, status: 'completed', result: 'Read it' })
    observe(legacy, 'read', 'a.json', [range('a.json', 'value')])
    assert.equal(hasCompletionEvidence(legacy.plan[0]), false)
    syncPlanChecks(legacy, [], true)
    assert.notEqual(legacy.plan[0].status, 'completed')
  }
})

test('a restored compound research label cannot drop its command through completion or merge', async () => {
  const state = fixture(['a.json'])
  const text = 'Reread all changed files and npm test'
  Object.assign(state.plan[0], { text, kind: 'research', status: 'completed', result: 'Read it' })
  state.plan.push({ ...check(['b.json']), id: 'later', status: 'pending' })
  assert.equal(syncPlanChecks(state, [], true), true)
  assert.equal(state.plan[0].kind, 'check')
  assert.equal(state.plan[0].status, 'in_progress')
  const board = new Blackboard()
  board.setTaskState(state, false)
  const update = request => new ZipplyAgent().getHandler('update_plan').execute(JSON.stringify(request), board)
  for (const edit of [{ op: 'complete', result: 'Read' }, { op: 'mergeInto', into: 'later', reason: 'Same' }]) {
    const result = await update({ expectedRevision: state.planRevision, operations: [{ ...edit, id: 'see' }] })
    assert.equal(result.data.rejected[0].code, 'mixed_readback')
    assert.equal(board.getTaskState().planRevision, state.planRevision)
  }
  const fixed = await update({ expectedRevision: state.planRevision, steps: [{ ...check(['a.json', 'npm test']), text }] })
  assert.equal(fixed.success, true, fixed.formattedContent)
  assert.deepEqual(board.getTaskState().plan[0].obligations.map(o => o.target).sort(), ['a.json', 'npm test'])
})

test('a compound readback with both targets needs the exact command and the file', async () => {
  const board = new Blackboard()
  board.setTaskState({ goal: 'Check the API' })
  const step = { ...check(['a.json', 'in "web": npm test']), text: 'Reread a.json and in web: npm test' }
  const result = await new ZipplyAgent().getHandler('update_plan').execute(JSON.stringify({ steps: [step] }), board)
  assert.equal(result.success, true, result.formattedContent)
  const state = board.getTaskState()
  observe(state, 'read', 'a.json', [range('a.json', 'value')])
  assert.equal(hasCompletionEvidence(state.plan[0]), false)
  for (const command of ['npm test', 'in api: npm test', 'in web: npm test']) {
    recordEvidence(state, 'see', state.planRevision, { callId: command, kind: 'check', tool: 'verify', outcome: 'ok' }, command)
    assert.equal(hasCompletionEvidence(state.plan[0]), command === 'in web: npm test')
  }
})

test('a command observed during a dynamic readback cannot hide a later write or certify a same-named file', () => {
  const { bindChangedFileReadback } = bundle.exports
  for (const [command, file] of [['npm test', 'b.json'], ['pytest', 'pytest']]) {
    const state = fixture()
    const step = state.plan[0]
    step.text = 'Reread all changed files'
    state.plan.push({ id: 'edit', kind: 'edit', text: 'Edit', status: 'completed', result: 'Edited', obligations: [
      { target: 'a.json', kind: 'edit', outcome: 'ok', callId: 'edit', source: 'action', revision: 1 }
    ] })
    const changed = new Set([path.join(root, 'a.json')])
    assert.equal(bindChangedFileReadback(state, root, changed), true)
    observe(state, 'first', 'a.json', [range('a.json', 'value')])
    const run = callId => recordEvidence(state, 'see', state.planRevision, { callId, kind: 'check', tool: 'verify', outcome: 'ok' }, command)
    run('prior')
    assert.equal(hasCompletionEvidence(step), true)
    changed.add(path.join(root, file))
    recordEvidence(state, 'see', state.planRevision, { callId: 'write', kind: 'edit', tool: 'edit_file', outcome: 'ok' }, file)
    invalidatePlanReadbacks(state, [file])
    assert.equal(bindChangedFileReadback(state, root, changed), true)
    syncPlanChecks(state, [{ sourceCallId: 'prior', passed: true, stale: true }])
    run('again')
    assert.equal(hasCompletionEvidence(step), false)
    observe(state, 'last', file, [range(file, 'changed')])
    assert.equal(hasCompletionEvidence(step), true)
    syncPlanChecks(state, [{ sourceCallId: 'again', passed: false }])
    assert.equal(hasCompletionEvidence(step), false)
  }
})

test('a late edit before complete extends the readback to extensionless files, scripts and spaced names', async t => {
  const { dir, board } = await workspace(t, { 'data.json':'{}', README:'abc', 'a b.txt':'value', 'tests.check.sh':'echo ok' })
  const state = fixture()
  state.plan[0].text = 'Reread all changed files'
  state.plan.push({ id:'edit', kind:'edit', text:'Edit data', status:'completed', result:'wrote', targets:['data.json'], obligations:[
    {target:'data.json', kind:'edit', outcome:'ok', callId:'write', source:'declared', revision:1}
  ] })
  const changed = new Set([path.join(dir, 'data.json')])
  board.setArtifact('mutatedPaths', changed)
  bundle.exports.bindChangedFileReadback(state, dir, changed)
  observe(state, 'read', 'data.json', [range('data.json','{}')])
  assert.equal(hasCompletionEvidence(state.plan[0]), true)
  board.setTaskState(state, false)
  for (const file of ['README', 'a b.txt', 'tests.check.sh']) changed.add(path.join(dir, file))
  const update = new ZipplyAgent().getHandler('update_plan')
  const result = await update.execute(JSON.stringify({expectedRevision: 1, operations:[{op:'complete', id:'see', result:'Done'}]}), board)
  assert.equal(result.error, true)
  assert.match(result.formattedContent, /README.*a b\.txt.*tests\.check\.sh/)
  assert.notEqual(board.getTaskState().plan[0].status, 'completed')
})

test('an edit outside initially declared targets is retained across restoration', () => {
  const state = { goal:'Edit data', planRevision:1 }
  state.plan = mergePlan(state, [{id:'edit', kind:'edit', text:'Edit data', status:'in_progress', targets:['a.json']}], false)
  for (const file of ['a.json','b.json']) {
    recordEvidence(state, 'edit', 1, {callId:file, tool:'edit_file', kind:'edit', outcome:'ok'}, file)
  }
  const edited = { ...state.plan[0], status:'completed', result:'done' }
  const readback = { id:'read', kind:'check', text:'Reread all changed files', status:'in_progress' }
  state.plan = mergePlan(state, [edited, readback], false)
  const board = new Blackboard()
  board.setTaskState(JSON.parse(JSON.stringify(state)), false)
  const restored = board.getTaskState()
  assert.equal(bundle.exports.bindChangedFileReadback(restored, root, new Set()), true)
  assert.deepEqual(restored.plan[1].obligations.map(o => o.target), ['a.json', 'b.json'])
})

test('read_file cannot certify a command, script, unnamed check or the command half of a mixed step', () => {
  for (const target of ['npm test', 'in api: npm test', 'node --test suite.cjs', 'pytest', './test.sh',
    'scripts/validate.py', 'run.cmd', './bin/check', 'tests/data.test.js', 'src/unit.spec.ts', undefined]) {
    const state = fixture(target ? [target] : undefined)
    const file = target ?? 'data.txt'
    assert.equal(isReadbackStep(state.plan[0]), false, file)
    observe(state, 'r', file, [range(file, 'contents')])
    assert.equal(hasCompletionEvidence(state.plan[0]), false, file)
  }
  const state = fixture(['data.txt', 'in web: npm test'])
  const step = state.plan[0]
  observe(state, 'read', 'data.txt', [range('data.txt', 'current')])
  assert.equal(hasCompletionEvidence(step), false)
  const run = (callId, command, outcome) =>
    recordEvidence(state, 'see', state.planRevision, { callId, kind: 'check', tool: 'verify', outcome }, command)
  run('wrong', 'npm test', 'ok')
  assert.equal(hasCompletionEvidence(step), false)
  run('job', 'in "web": npm test', 'running')
  assert.equal(hasCompletionEvidence(step), false)
  syncPlanChecks(state, [{ sourceCallId: 'job', passed: false }])
  assert.equal(hasCompletionEvidence(step), false)
  run('pass', 'in web: npm test', 'ok')
  assert.equal(hasCompletionEvidence(step), true)
  syncPlanChecks(state, [{ sourceCallId: 'pass', passed: true, stale: true }])
  assert.equal(hasCompletionEvidence(step), false)
  assert.deepEqual(step.obligations.map(o => o.outcome), ['ok', 'stale'])
})

test('a resumed legacy command label loses research proof and requires its own test', () => {
  const state = { planRevision: 7, plan: [{ id:'old', kind:'research', text:'npm test', result:'Read package.json',
    status:'completed', evidence:[{ tool:'read_file', kind:'research', callId:'old-read', outcome:'ok' }] }] }
  assert.equal(syncPlanChecks(state, [], true), true)
  assert.equal(state.planRevision, 8)
  const [step] = state.plan
  assert.equal(step.kind, 'check')
  assert.equal(step.status, 'in_progress')
  assert.deepEqual(step.obligations.map(o => [o.target, o.outcome]), [['npm test', 'pending']])
  assert.equal(syncPlanChecks(state, [], true), false)
  assert.equal(hasCompletionEvidence(step), false)
})

test('a completed file step cannot verify an outstanding checkSpec', async t => {
  const { dir } = await workspace(t, { 'data.txt': 'current' })
  const actions = [
    ['update_plan', { steps: [check(['data.txt'])], checkSpecs: [{ command: 'npm test' }] }],
    ['read_file', { path: 'data.txt' }],
    ['update_plan', { expectedRevision: 1, operations: [{ op: 'complete', id: 'see', result: 'Read data.' }] }]
  ]
  let state, summary, count = 0
  await AgentRunner.run(new ZipplyAgent(), [{ role: 'user', content: 'Inspect the file and verify the project.' }], {
    workspacePath: dir, model: 'test', accessMode: 'automatic', maxAttempts: 1, stream: false, runLimits: { rounds: 6 },
    onRunCheckpoint: async cp => { state = cp.taskState },
    requestTransport: async () => {
      const action = actions[count++]
      const message = action ? { tool_calls: [{ id: 'c' + count, type: 'function',
        function: { name: action[0], arguments: JSON.stringify(action[1]) } }] } : { content: 'Finished.' }
      return Response.json({ choices: [{ message }] })
    }
  }, e => { if (e.type === 'run_summary') summary = e.summary })
  assert.equal(state.plan[0].status, 'completed')
  assert.deepEqual(state.acceptanceCriteria, ['npm test'])
  assert.equal(summary.taskOutcome, 'unverified')
})

test('a range must be a complete, matching, versioned read_file result', async t => {
  const files = { 'lines.txt': 'a\nb', 'wide.txt': 'z'.repeat(2200), 'empty.txt': '' }
  const { board } = await workspace(t, files)
  const read = new ZipplyAgent().getHandler('read_file')
  const state = fixture(Object.keys(files))
  const step = state.plan[0]
  for (const [i, args] of [
    { path: 'lines.txt', limit: 1 }, { path: 'lines.txt', offset: 2 },
    { path: 'lines.txt', column: 1 }, { path: 'wide.txt' }
  ].entries()) {
    const result = await read.execute(JSON.stringify(args), board)
    assert.equal(result.data.range.complete, false)
    observe(state, 'page' + i, args.path, [result.data.range])
    assert.equal(step.obligations.find(o => o.target === args.path).outcome, 'partial')
  }
  const result = await read.execute(JSON.stringify({ paths: Object.keys(files) }), board)
  assert.deepEqual(result.data.ranges.map(r => r.complete), [true, false, true])
  observe(state, 'batch', Object.keys(files), result.data.ranges)
  assert.deepEqual(step.obligations.map(o => o.outcome), ['ok', 'partial', 'ok'])
  assert.equal(step.obligations[2].version, hash(''))
  const file = 'wide.txt'
  const full = range(file, files[file])
  for (const [i, ranges] of [[], [range('misdirected.txt', 'different')], [{ ...full, version: '' }]].entries()) {
    observe(state, 'missing' + i, file, ranges)
    assert.equal(hasCompletionEvidence(step), false)
  }
  recordEvidence(state, 'see', 1, { callId: 'search', tool: 'grep_files', kind: 'research', outcome: 'ok' }, file, [full])
  assert.equal(hasCompletionEvidence(step), false)
  observe(state, 'failed', file, [full], 'failed')
  assert.equal(step.obligations[1].outcome, 'failed')
  assert.equal(hasCompletionEvidence(step), false)
})

test('a write invalidates only the affected proof, even for identical bytes or evicted observations', () => {
  const targets = Array.from({ length: 10 }, (_, i) => 'dir/file-' + i + '.txt')
  const state = fixture(targets)
  const step = state.plan[0]
  for (const file of targets) observe(state, file, file, [range(file, file)])
  assert.equal(step.evidence.length, 8)
  assert.equal(hasCompletionEvidence(step), true)
  assert.equal(canComplete(step), false)
  Object.assign(step, { status: 'completed', result: 'Read.' })
  assert.equal(canComplete(step), true)
  assert.equal(invalidatePlanReadbacks(state, ['unrelated.txt']), false)
  assert.equal(invalidatePlanReadbacks(state, ['.\\dir\\file-0.txt']), true)
  assert.equal(step.status, 'in_progress')
  assert.equal(step.result, undefined)
  assert.equal(state.planRevision, 2)
  assert.equal(hasCompletionEvidence(step), false)
  const model = planForModel(state.plan)[0]
  assert.deepEqual(model.unresolved, [{ target: targets[0], outcome: 'stale' }])
  assert.ok(!JSON.stringify(model).includes(hash(targets[0])))
  assert.equal(recordEvidence(state, 'see', 1, { callId: 'late', kind: 'research', tool: 'read_file', outcome: 'ok' },
    targets[0], [range(targets[0], targets[0])]), false)
  observe(state, 'after-edit', targets[0], [range(targets[0], targets[0])])
  assert.equal(hasCompletionEvidence(step), true)
})

test('completion and restore check live bytes, preserve current files and reopen dependent work on deletion', async t => {
  const { dir, board } = await workspace(t, { 'one.txt': 'alpha', 'two.txt': 'beta' })
  const state = fixture(['./one.txt', 'two.txt'])
  observe(state, 'batch', ['one.txt', 'two.txt'], [range('one.txt', 'alpha'), range('two.txt', 'beta')])
  board.setTaskState(state)
  const update = new ZipplyAgent().getHandler('update_plan')
  const complete = expectedRevision => update.execute(JSON.stringify({
    expectedRevision, operations: [{ op: 'complete', id: 'see', result: 'Read both.' }]
  }), board)
  await fs.writeFile(path.join(dir, 'one.txt'), 'gamma')
  const stale = await complete(1)
  assert.equal(stale.error, true)
  assert.equal(stale.data.rejected[0].code, 'stale_readback')
  const current = board.getTaskState()
  assert.equal(current.planRevision, 2)
  assert.deepEqual(current.plan[0].obligations.map(o => o.outcome), ['stale', 'ok'])
  observe(current, 'again', 'one.txt', [range('one.txt', 'gamma')])
  board.setTaskState(current)
  assert.equal((await complete(2)).success, true)
  const restored = JSON.parse(JSON.stringify(board.getTaskState()))
  assert.equal(syncPlanChecks(restored, [], true), false)
  assert.equal(await recheckPlanReadbacks(restored, board), false)
  assert.equal(canComplete(restored.plan[0]), true)
  restored.plan.push({ id: 'later', text: 'Follow-up', status: 'completed', kind: 'research',
    result: 'Done.', dependsOn: ['see'], evidence: [{ callId: 'old', kind: 'research', tool: 'read_file', outcome: 'ok' }] })
  await fs.unlink(path.join(dir, 'two.txt'))
  assert.equal(await recheckPlanReadbacks(restored, board), true)
  assert.deepEqual(restored.plan.map(s => s.status), ['in_progress', 'pending'])
  assert.deepEqual(restored.plan[0].obligations.map(o => o.outcome), ['ok', 'stale'])
  assert.equal(restored.plan[1].evidence, undefined)
  assert.equal(restored.plan[1].result, undefined)
  assert.equal(await recheckPlanReadbacks(restored, board), false)
})
