const { test } = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { buildSync } = require('esbuild')

const root = path.resolve(__dirname, '..')
const bundle = new Module(path.join(root, 'plan-scope.cjs'), module)
bundle.filename = bundle.id
bundle.paths = module.paths
bundle._compile(buildSync({
  stdin: { contents: ['index', 'core/PlanScope', 'core/PlanProgress', 'core/PlanEdits']
    .map(name => 'export * from "./src/main/agent/' + name + '.ts"').join('\n'), resolveDir: root },
  write: false, platform: 'node', bundle: true, packages: 'external', format: 'cjs'
}).outputFiles[0].text, bundle.filename)
const { AgentRunner, ZipplyAgent, Blackboard, mergePlan, editPlan, recordEvidence, canComplete, expandPlanScope } = bundle.exports

async function fixture(t, files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-plan-scope-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  for (const file of files) {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true })
    await fs.writeFile(path.join(dir, file), 'first\nsecond')
  }
  const agent = new ZipplyAgent()
  const board = new Blackboard()
  board.setArtifact('config', { workspacePath: dir, accessMode: 'read-only' })
  const search = async args => {
    const result = await agent.getHandler('find_files').execute(JSON.stringify(args), board)
    assert.ok(result.success, result.formattedContent)
    return result.data
  }
  return { dir, agent, search }
}

const step = (targets, kind = 'research') => ({
  id: 'inspect', status: 'in_progress', text: 'Inspect the selected files', targets, kind
})
const plan = (targets, kind) => mergePlan({}, [step(targets, kind)], false)[0]
const call = (name, args, id = name) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
const read = file => call('read_file', { path: file }, file)
const find = pattern => call('find_files', { pattern })

async function run(t, files, targets, rounds) {
  const { dir, agent } = await fixture(t, files)
  const script = [
    [call('update_plan', { steps: [step(targets)] })],
    ...rounds,
    [call('update_plan', { expectedRevision: 1, operations: [{ op: 'complete', id: 'inspect', result: 'Inspected.' }] })]
  ]
  let checkpoint
  const events = []
  await AgentRunner.run(agent, [{ role: 'user', content: 'Inspect the selected files.' }], {
    workspacePath: dir, accessMode: 'automatic', model: 'test', stream: false, maxAttempts: 1, runLimits: { rounds: 10 },
    onRunCheckpoint: async cp => { checkpoint = cp },
    requestTransport: async () => {
      const tools = script.shift()
      return Response.json({ choices: [{ message: tools ? { tool_calls: tools } : { content: 'Finished.' } }] })
    }
  }, event => events.push(event))
  assert.equal(script.length, 0)
  assert.ok(checkpoint.taskState.plan?.length, events.filter(e => e.type === 'tool_result' && e.error).map(e => e.result).join('\n'))
  return { current: checkpoint.taskState.plan[0], reason: events.find(e => e.type === 'run_summary').summary.reason }
}

test('join: a complete workspace search and all reads discharge the original dot target', async t => {
  const files = ['accounts.csv', 'invoices.csv', 'records/refunds.csv', 'result.json']
  const { current, reason } = await run(t, files, ['.'], [
    [read(files[0])], [find('*')], [call('read_file', { paths: files.slice(1) })]
  ])
  assert.equal(reason, 'completed')
  assert.equal(current.status, 'completed')
  assert.deepEqual(current.targets, ['.'])
  assert.deepEqual(current.obligations.filter(o => o.proof !== 'scope').map(o => o.target).sort(), files.sort())
  assert.ok(current.obligations.every(o => o.outcome === 'ok'))
})

test('fleet: broad search selects only mask members, including earlier reads evicted from recent evidence', async t => {
  const files = Array.from({ length: 10 }, (_, i) => (i % 2 ? 'nested/' : '') + 'host-' + i + '.json')
  const { current, reason } = await run(t, [...files, 'unrelated.json', 'host-info.md'], ['host-*.json'], [
    files.slice(0, 5).map(read), files.slice(5).map(read), [find('*.json')]
  ])
  assert.equal(reason, 'completed')
  assert.equal(current.evidence.length, 8)
  assert.deepEqual(current.obligations.filter(o => o.proof !== 'scope').map(o => o.target).sort(), files.sort())
  assert.equal(canComplete(current), true)
})

test('one file or a partial page of another file does not complete a directory', async t => {
  const files = ['input/first.txt', 'input/second.txt', 'input/sub/third.txt']
  const { current, reason } = await run(t, files, ['input'], [
    [find('input/**/*')], [read(files[0]), call('read_file', { path: files[1], limit: 1 }, 'short')]
  ])
  assert.notEqual(reason, 'completed')
  assert.notEqual(current.status, 'completed')
  assert.deepEqual(Object.fromEntries(current.obligations.map(o => [o.target, o.outcome])), {
    input: 'ok', [files[0]]: 'ok', [files[1]]: 'partial', [files[2]]: 'pending'
  })
})

test('empty, fallback, partial and final cursor pages cannot establish inventory', async t => {
  const { search } = await fixture(t, ['a.txt', 'nested/more/data.txt'])
  const first = await search({ pattern: '**/*', limit: 1 })
  assert.ok(first.nextCursor)
  const last = await search({ pattern: '**/*', limit: 1, cursor: first.nextCursor })
  assert.equal(last.nextCursor, undefined)
  const data = await search({ pattern: '**/*' })
  const current = plan(['.'])
  for (const unsafe of [
    first, last, await search({ pattern: '*.md' }), await search({ pattern: 'more/*.txt' }),
    { ...data, partial: true }, { ...data, truncated: true }, { ...data, totalMatched: data.count + 1 },
    { ...data, planScope: { root: '.', files: ['a.txt', 'a.txt'] } },
    { ...data, planScope: { root: '.', files: ['a.txt', '../b.txt'] } }, { ...data, planScope: {} }
  ]) {
    assert.equal(expandPlanScope(current, 1, unsafe), false)
  }
  assert.equal(current.obligations[0].outcome, 'pending')
  assert.equal(expandPlanScope(current, 1, data), true)
  assert.equal(canComplete({ ...current, result: 'Only names seen.' }), false)
})

test('search root, depth and pattern must cover the declared scope, even when all observed names match', async t => {
  const { search } = await fixture(t, ['src/a.json', 'src/sub/b.json', 'src/sub/.hidden.txt', 'src-extra/a.json'])
  const all = await search({ pattern: '**/*' })
  const subtree = await search({ path: 'src', pattern: '*' })
  const shallow = await search({ pattern: 'src/*' })
  const byType = await search({ pattern: '*.json' })
  const narrower = await search({ path: 'src/sub', pattern: '*.json' })
  for (const [target, results] of [
    ['.', [subtree, shallow, byType]], ['*.json', [narrower, subtree]], ['src/', [byType, shallow, narrower]],
    ['src/**', [shallow]], ['src/{**,a.json}', [shallow]], ['src/*.json|src-extra/*.json', [subtree, shallow]],
    ['src/**/*.json', [shallow, narrower]], ['src-extra', [subtree]], ['*.md', [all]], ['../src', [all]]
  ]) {
    for (const data of results) assert.equal(expandPlanScope(plan([target]), 1, data), false, target)
  }
  for (const [target, data, members] of [
    ['.\\src\\', subtree, ['src/a.json', 'src/sub/.hidden.txt', 'src/sub/b.json']],
    ['src/*.json', subtree, ['src/a.json']], ['src/**/*.json', byType, ['src/a.json', 'src/sub/b.json']],
    ['src/**/*.{json,txt}', all, ['src/a.json', 'src/sub/.hidden.txt', 'src/sub/b.json']]
  ]) {
    const current = plan([target])
    assert.equal(expandPlanScope(current, 1, data), true, target)
    assert.deepEqual(current.obligations.slice(1).map(o => o.target).sort(), members)
  }
})

test('a matched file lost between walking and stat makes the result incomplete', async t => {
  const { search } = await fixture(t, ['seen.json', 'vanished.json'])
  const original = fs.stat
  t.mock.method(fs, 'stat', async (file, ...args) => {
    if (path.basename(file) === 'vanished.json') throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    return original(file, ...args)
  })
  const result = await search({ pattern: '*.json' })
  assert.equal(result.count, 1)
  assert.equal(result.partial, true)
  assert.equal(expandPlanScope(plan(['*.json']), 1, result), false)
})

test('edit scope preserves failures, deduplicates overlaps and requires newly discovered files', async t => {
  const files = ['pack/a.md', 'pack/b.md']
  const { search, dir } = await fixture(t, files)
  const current = plan(['pack/', 'pack/**/*.md', 'pack/a.md'], 'edit')
  const state = { plan: [current], planRevision: 1 }
  const edit = (file, outcome, callId) => assert.equal(recordEvidence(state, current.id, 1,
    { callId, kind: 'edit', tool: 'edit_file', outcome }, file), true)
  const discover = async () => assert.equal(expandPlanScope(current, 1, await search({ pattern: '**/*' })), true)
  const done = () => canComplete({ ...current, result: 'Edited.' })
  edit(files[0], 'ok', 'one')
  await discover()
  assert.equal(done(), false)
  edit(files[1], 'failed', 'two')
  await discover()
  assert.equal(current.obligations.length, 4)
  assert.equal(done(), false)
  edit(files[1], 'ok', 'retry')
  assert.equal(done(), true)
  await fs.writeFile(path.join(dir, 'pack/c.md'), 'new')
  await discover()
  assert.equal(done(), false)
  assert.equal(current.obligations.length, 5)
})

test('file readback scope expands independently from mandatory command checks', async t => {
  const { search } = await fixture(t, ['data/a.json', 'data/b.json'])
  const current = plan(['data/*.json', 'npm test'], 'check')
  const result = await search({ path: 'data', pattern: '*.json' })
  assert.equal(expandPlanScope(current, 1, result), true)
  assert.deepEqual(current.obligations.filter(o => o.proof === 'readback').map(o => o.target).sort(),
    ['data/a.json', 'data/b.json'])
  assert.equal(current.obligations.find(o => o.target === 'npm test').proof, undefined)
  const state = { plan: [current], planRevision: 1 }
  const paths = ['data/a.json', 'data/b.json']
  recordEvidence(state, current.id, 1, { callId: 'batch', kind: 'research', tool: 'read_file', outcome: 'ok' }, paths,
    paths.map(path => ({ path, start: 1, end: 2, complete: true, version: 'a'.repeat(64) })))
  assert.deepEqual(current.obligations.filter(o => o.outcome !== 'ok').map(o => o.target), ['npm test'])
  assert.equal(canComplete({ ...current, result: 'Read files only.' }), false)
})

// A file and an executable can legitimately have the same name. Feed actual
// find_files inventory and independent observations into the plan journal.
async function checkFixture(t, targets, extra = [], files = ['pytest']) {
  const { search } = await fixture(t, files)
  const inventory = await search({ pattern: '**/*' })
  const state = { plan: mergePlan({}, [step(targets, 'check'), ...extra], false), planRevision: 1 }
  const current = () => state.plan[0]
  const discover = () => assert.equal(expandPlanScope(current(), state.planRevision, inventory), true)
  const done = () => canComplete({ ...current(), result: 'Checked.' })
  const observe = (file, command = false) => assert.equal(recordEvidence(state, current().id, state.planRevision, {
    callId: (command ? 'command-' : 'file-') + file, kind: command ? 'check' : 'research',
    tool: command ? 'verify' : 'read_file', outcome: 'ok'
  }, file, command ? undefined : [{ path: file, complete: true, version: 'a'.repeat(64) }]), true)
  const update = request => {
    const change = editPlan(state, { expectedRevision: state.planRevision, ...request }, false)
    assert.ok(change.plan, change.reason)
    state.plan = change.plan
    state.planRevision++
  }
  return { current, discover, done, observe, update }
}

for (const commandFirst of [true, false]) {
  test('a command and same-named scope member require both actions, command first=' + commandFirst, async t => {
    const { current, discover, done, observe } = await checkFixture(t, commandFirst ? ['pytest', '.'] : ['.', 'pytest'])
    if (commandFirst) observe('pytest', true)
    discover()
    discover()
    if (!commandFirst) observe('pytest')
    const both = current().obligations.filter(o => o.target === 'pytest')
    assert.equal(both.length, 2)
    assert.equal(both.find(o => !o.proof).outcome, commandFirst ? 'ok' : 'pending')
    assert.equal(both.find(o => o.proof === 'readback').outcome, commandFirst ? 'pending' : 'ok')
    assert.equal(done(), false)
    observe('pytest', !commandFirst)
    assert.equal(done(), true)
  })
}

test('a legacy snapshot adding a command cannot reuse the same-named file read', async t => {
  const { current, discover, done, observe, update } = await checkFixture(t, ['.'])
  discover()
  observe('pytest')
  assert.equal(done(), true)
  assert.equal(canComplete({ ...current(), targets: ['.', 'pytest'], result: 'Read only.' }), false)
  assert.equal(canComplete({ ...current(), text: 'pytest', result: 'Read only.' }), false)
  update({ steps: [{ ...step(['pytest'], 'check'), id: undefined, status: 'completed', result: 'Read only.' }] })
  assert.equal(current().id, 'inspect')
  assert.notEqual(current().status, 'completed')
  assert.equal(current().obligations.find(o => !o.proof).outcome, 'pending')
  assert.equal(done(), false)
  observe('pytest', true)
  assert.equal(done(), true)
})

const merge = (id, into) => ({ op: 'mergeInto', id, into, reason: 'One final verification.' })
for (const intoFiles of [true, false]) {
  test('a literal command and a file keep distinct proofs on merge, into files=' + intoFiles, async t => {
    const { current, discover, done, observe, update } = await checkFixture(t, ['.'], [
      { id: 'command', kind: 'check', text: 'pytest', status: 'pending' }
    ])
    discover()
    observe('pytest')
    update({ operations: [intoFiles ? merge('command', 'inspect') : merge('inspect', 'command')] })
    assert.equal(current().obligations.find(o => !o.proof).outcome, 'pending')
    assert.equal(current().obligations.find(o => o.proof === 'readback').outcome, 'ok')
    assert.equal(done(), false)
    observe('pytest', true)
    assert.equal(done(), true)
  })
}

for (const explicit of [true, false]) {
  test('a chain of new receivers retains discovered files, explicit command=' + explicit, async t => {
    const targets = explicit ? ['.', 'pytest'] : ['.']
    const { current, discover, done, observe, update } = await checkFixture(t, targets, [], ['pytest', 'one.json', 'two.json'])
    discover()
    observe('pytest')
    const add = id => ({ op: 'add', id, text: 'Inspect ' + id, kind: 'check', targets: ['one.json'] })
    update({ operations: [add('middle'), merge('inspect', 'middle'), add('last'), merge('middle', 'last')] })
    assert.equal(current().id, 'last')
    assert.deepEqual(current().targets, ['one.json', ...targets])
    assert.equal(current().obligations.length, explicit ? 5 : 4)
    assert.equal(current().obligations.find(o => !o.proof)?.outcome, explicit ? 'pending' : undefined)
    assert.equal(current().obligations.find(o => o.target === 'pytest' && o.proof === 'readback').callId, 'file-pytest')
    observe('one.json')
    assert.equal(done(), false)
    observe('two.json')
    if (explicit) {
      assert.equal(done(), false)
      observe('pytest', true)
    }
    assert.equal(done(), true)
  })
}

test('expanded requirements beyond the declaration limit survive plan updates and checkpoint normalization', async t => {
  const files = Array.from({ length: 75 }, (_, i) => 'input/' + i + '.log')
  const { search } = await fixture(t, files)
  const current = plan(['input/**/*.log'])
  assert.equal(expandPlanScope(current, 1, await search({ pattern: '**/*' })), true)
  const board = new Blackboard()
  board.setTaskState({ plan: [current], planRevision: 1 })
  const [restored] = mergePlan(board.getTaskState(), [{ ...step([]), status: 'completed', result: 'No reads.' }], false)
  assert.notEqual(restored.status, 'completed')
  assert.deepEqual(restored.targets, current.targets)
  assert.deepEqual(restored.obligations.filter(o => o.outcome === 'pending').map(o => o.target).sort(), files.sort())
})
