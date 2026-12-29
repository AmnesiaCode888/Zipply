const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs/promises')
const os = require('node:os')
const Module = require('node:module')
const { buildSync } = require('esbuild')

const root = path.resolve(__dirname, '..')
const bundle = new Module(path.join(root, 'plan-contract.cjs'), module)
bundle.filename = bundle.id
bundle.paths = module.paths
bundle._compile(buildSync({
  stdin: { contents: ['core/Blackboard', 'core/ToolExecutor', 'core/PlanProgress', 'tools/UpdatePlanTool']
    .map(name => 'export * from "./src/main/agent/' + name + '.ts"').join('\n'), resolveDir: root },
  write: false, platform: 'node', bundle: true, packages: 'external', format: 'cjs'
}).outputFiles[0].text, bundle.filename)
const { Blackboard, ToolExecutor, UpdatePlanTool, activeStep, recordEvidence } = bundle.exports

const add = (id, kind = 'research', targets, dependsOn) => ({ op: 'add', id, text: id, kind, targets, dependsOn })
const complete = id => ({ op: 'complete', id, result: 'Done' })
const activate = id => ({ op: 'activate', id })
const block = id => ({ op: 'block', id, reason: 'Missing permission' })

function fixture(tools = ['read_file', 'find_files', 'edit_file']) {
  const board = new Blackboard()
  board.setTaskState({ goal: 'Inspect the project' })
  board.setArtifact('availableTools', new Set(tools))
  const tool = new UpdatePlanTool()
  const state = () => board.getTaskState()
  const update = args => tool.execute(JSON.stringify(args), board)
  const patch = (...operations) => update({ expectedRevision: state().planRevision ?? 0, operations })
  const observe = (file, outcome = 'ok') => {
    const task = state()
    const step = activeStep(task)
    assert.ok(recordEvidence(task, step.id, task.planRevision, {
      callId: 'private-' + file, kind: step.kind, tool: step.kind === 'edit' ? 'edit_file' : 'read_file', outcome
    }, file))
    board.setTaskState(task, false)
  }
  return { board, state, tool, patch, update, observe }
}

function refused(result, revision, code) {
  assert.equal(result.success, false, result.formattedContent)
  assert.equal(result.error, true)
  assert.equal(result.data.planUpdated, false)
  assert.equal(result.data.currentRevision, revision)
  assert.equal(result.data.planRevision, revision)
  assert.deepEqual(result.data.applied, [])
  assert.equal(result.data.rejected[0].code, code)
  assert.ok(result.data.rejected.every(action => action.reason && action.id && action.op))
  assert.ok(result.formattedContent.includes('currentRevision=' + revision))
  assert.doesNotMatch(result.formattedContent, /План обновлён|private-/)
}

async function workspaceFixture(t, goal = 'Inspect the inputs') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-plan-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const f = fixture()
  f.board.setTaskState({ goal })
  f.board.setArtifact('config', { workspacePath: dir })
  return { ...f, dir }
}

test('a missing workspace label is rejected atomically before committing the plan or commands', async t => {
  const { patch, update, state } = await workspaceFixture(t)
  await patch(add('known', 'research', ['input.json']))
  const saved = state()
  const response = await update({ expectedRevision: 1, checks: ['npm test'],
    operations: [add('inspect', 'research', ['workspace']), add('edit', 'edit', ['output.json'])] })
  refused(response, 1, 'ambiguous_root')
  assert.match(response.formattedContent, /workspace.*targets=\["\."\].*find_files.*опусти/)
  assert.deepEqual(state(), saved)
  assert.equal((await patch(add('inspect', 'research', ['.']))).success, true)
  assert.equal(state().plan[1].obligations[0].outcome, 'pending')
  const fresh = await workspaceFixture(t)
  const step = { text: 'Read inputs', kind: 'research', status: 'pending', targets: ['project'] }
  refused(await fresh.update({ steps: [step] }), 0, 'ambiguous_root')
  fresh.board.setArtifact('config', { workspacePath: fresh.dir, planMode: true })
  assert.equal((await fresh.update({ steps: [step] })).success, true)
})

test('root advice requires both inventory and reading tools', async t => {
  for (const available of [['find_files'], ['read_file'], []]) {
    const { board, patch } = await workspaceFixture(t)
    board.setArtifact('availableTools', new Set(available))
    const result = await patch(add('inspect', 'research', ['workspace']))
    if (!available.length) {
      assert.equal(result.success, true)
      continue
    }
    refused(result, 0, 'ambiguous_root')
    assert.doesNotMatch(result.formattedContent, /find_files|targets=\["\."\]/)
    await patch(add('root', 'research', ['.']))
    const denied = await patch(complete('root'))
    refused(denied, 1, 'evidence_pending')
    assert.match(denied.formattedContent, /block/)
    assert.doesNotMatch(denied.formattedContent, /find_files/)
  }
})

test('real workspace files and directories stay literal even if they disappear after planning', async t => {
  const { dir, state, patch } = await workspaceFixture(t)
  await fs.mkdir(path.join(dir, 'workspace'))
  await fs.writeFile(path.join(dir, 'project'), 'file')
  const result = await patch(add('folder', 'research', ['workspace']), add('file', 'research', ['project']))
  assert.equal(result.success, true)
  assert.deepEqual(state().plan.map(s => s.targets), [['workspace'], ['project']])
  await fs.rmdir(path.join(dir, 'workspace'))
  refused(await patch(complete('folder')), 1, 'evidence_pending')
  assert.deepEqual(state().plan[0].targets, ['workspace'])
})

test('explicit paths, corrections, multi-target steps and future edits keep their literal targets', async t => {
  const { board, state, patch } = await workspaceFixture(t)
  assert.equal((await patch(add('edit', 'edit', ['workspace']), add('path', 'research', ['./workspace']),
    add('many', 'research', ['workspace', 'other']))).success, true)
  assert.deepEqual(state().plan.map(s => s.targets), [['workspace'], ['./workspace'], ['workspace', 'other']])
  board.setTaskState({ goal: 'Inspect the inputs', userCorrections: ['Check "project" first'] })
  assert.equal((await patch(add('actual', 'research', ['project']))).success, true)
  board.setTaskState({ goal: 'Find the file WORKSPACE' })
  assert.equal((await patch(add('actual', 'research', ['workspace']))).success, true)
  refused(await patch(complete('actual')), 1, 'evidence_pending')
})

test('misspelled add fields cannot silently strip the dependencies or kind of a readback', async () => {
  const { state, patch, observe } = fixture()
  const research = add('research', 'research', ['api.json'])
  const edit = add('edit', 'edit', ['api.json'], ['research'])
  const check = { ...add('check', 'check', ['api.json'], ['edit']), text: 'Перечитать изменённый файл' }
  const initial = state()
  for (const [field, typo] of [['kind', 'kind resuscitation'], ['dependsOn', 'dependsOn '],
    ['dependsOn', 'dependentOn'], ['targets', 'target'], ['targets', 'private-untrusted-input']]) {
    const broken = { ...check, [typo]: check[field] }
    delete broken[field]
    const result = await patch(research, edit, broken, activate('research'))
    refused(result, 0, 'invalid_request')
    assert.match(result.formattedContent, /operations\[2\].*kind.*targets.*dependsOn/)
    assert.equal(result.data.rejected.length, 4)
    assert.deepEqual(state(), initial)
  }
  const nested = await patch({ ...research, checkSpecs: [{ command: 'npm test' }] })
  refused(nested, 0, 'invalid_request')
  assert.match(nested.formattedContent, /checkSpecs.*верхнем уровне/)
  const ok = await patch({ ...research, reason: 'Inspect first' }, edit, check, activate('research'))
  assert.equal(ok.success, true)
  assert.equal(state().plan[2].kind, 'check')
  assert.deepEqual(state().plan[2].dependsOn, ['edit'])
  observe('api.json')
  assert.equal((await patch(complete('research'))).success, true)
  observe('api.json')
  assert.equal((await patch(complete('edit'))).success, true)
  refused(await patch(complete('check')), 3, 'evidence_pending')
})

test('a rejected complete and a dependent activation preserve the owner and revision, then one complete advances', async () => {
  const { board, patch, state, observe } = fixture()
  const initial = await patch(add('inspect', 'research', ['a.json']), add('edit', 'edit', ['a.json'], ['inspect']))
  assert.equal(initial.success, true)
  assert.equal(initial.data.activeStep, 'inspect')
  assert.deepEqual(initial.data.applied, [{ op: 'add', id: 'inspect' }, { op: 'add', id: 'edit' }])
  assert.deepEqual(initial.data.rejected, [])
  const snapshot = state()
  let commits = 0
  board.on('task_state_set', () => commits++)
  const denied = await patch(complete('inspect'), activate('edit'))
  refused(denied, 1, 'evidence_pending')
  assert.deepEqual(denied.data.rejected.map(r => [r.id, r.code]), [['inspect', 'evidence_pending'], ['edit', 'dependency_pending']])
  assert.match(denied.formattedContent, /a\.json \(pending\).*read_file/)
  assert.doesNotMatch(denied.formattedContent, /mergeInto|verify|terminal/)
  refused(await patch(activate('inspect')), 1, 'unchanged')
  assert.equal(commits, 0)
  assert.deepEqual(state(), snapshot)
  observe('a.json')
  const updated = await patch(complete('inspect'))
  assert.equal(updated.success, true)
  assert.equal(updated.data.currentRevision, 2)
  assert.equal(updated.data.activeStep, 'edit')
  assert.deepEqual(updated.data.applied, [{ op: 'complete', id: 'inspect' }])
  assert.deepEqual(state().plan.map(s => s.status), ['completed', 'in_progress'])
  refused(await patch(complete('inspect')), 2, 'unchanged')
})

test('a mixed batch reports the actual completed step, not the attempted completion of the next step', async () => {
  const { patch, state, observe } = fixture()
  await patch(add('edit', 'edit', ['settings.json']), add('readback', 'check', ['settings.json'], ['edit']))
  observe('settings.json')
  const result = await patch(complete('edit'), complete('readback'))
  assert.equal(result.success, false)
  assert.equal(result.error, true)
  assert.equal(result.data.planUpdated, true)
  assert.equal(result.data.currentRevision, 2)
  assert.deepEqual(result.data.applied, [{ op: 'complete', id: 'edit' }])
  assert.deepEqual(result.data.rejected.map(r => [r.op, r.id, r.code]), [['complete', 'readback', 'evidence_pending']])
  assert.equal(result.data.activeStep, 'readback')
  assert.match(result.formattedContent, /applied=.*edit.*rejected=.*readback.*read_file/)
  assert.doesNotMatch(result.formattedContent, /mergeInto|private-|activate/)
  assert.deepEqual(state().plan.map(s => s.status), ['completed', 'in_progress'])
  assert.equal(state().plan[1].result, undefined)
})

test('a failed completion cannot steal ownership from a later active row or unblock another step', async () => {
  const { patch, state } = fixture()
  await patch(add('first'), add('second'), add('locked'), block('locked'), activate('second'))
  const snapshot = state()
  refused(await patch(complete('second')), 1, 'evidence_missing')
  refused(await patch(complete('locked')), 1, 'evidence_missing')
  assert.deepEqual(state(), snapshot)
})

test('command checks never recommend file reads or unavailable runners, even with shell glob arguments', async () => {
  for (const [tools, readOnly, expected] of [
    [['read_file', 'find_files'], false, /block/],
    [['verify', 'terminal', 'read_file', 'find_files'], false, /через verify/],
    [['terminal'], false, /через terminal/],
    [['verify', 'terminal', 'discover_tools'], true, /block/]
  ]) {
    const { board, patch } = fixture(tools)
    board.setArtifact('readOnlyMode', readOnly)
    await patch(add('tests', 'check', ['node --test *.test.cjs']))
    const result = await patch(complete('tests'))
    refused(result, 1, 'evidence_pending')
    assert.match(result.formattedContent, expected)
    assert.doesNotMatch(result.formattedContent, /read_file|find_files|mergeInto/)
    if (readOnly) assert.doesNotMatch(result.formattedContent, /verify|terminal|discover_tools/)
  }
})

test('superseding a check cannot bypass a command or a readback, even within a batch', async () => {
  for (const targets of [['npm test'], ['app.json'], undefined]) {
    const { state, patch } = fixture()
    await patch(add('check', 'check', targets))
    const before = state()
    const remove = { op: 'supersede', id: 'check', reason: 'Probably unnecessary' }
    refused(await patch(complete('check'), remove), 1, 'check_required')
    assert.deepEqual(state(), before)
    assert.equal((await patch(block('check'))).success, true)
    assert.equal(state().plan[0].status, 'blocked')
  }
})

test('literal filenames in a dependent readback label become separate obligations before any reads', async () => {
  for (const [kind, text] of [
    ['check', 'Перечитать api.json и web.json и проверить изменения'],
    ['other', 'Re-read api.json, web.json and compare values.'],
    ['research', 'Read back files api.json and web.json.']
  ]) {
    const { state, patch } = fixture()
    const result = await patch(add('edit', 'edit'), { ...add('see', kind, undefined, ['edit']), text })
    assert.equal(result.success, true)
    const step = state().plan[1]
    assert.equal(step.kind, 'check', text)
    assert.deepEqual(step.obligations.map(o => [o.target, o.proof, o.outcome]),
      [['api.json','readback','pending'],['web.json','readback','pending']])
  }
})

test('a command in a label survives a merge into a file check and still requires its exact command', async t => {
  const { board, state, patch } = fixture()
  const fs = require('node:fs/promises')
  const dir = await fs.realpath(await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'zipply-plan-')))
  t.after(() => fs.rm(dir, { recursive:true, force:true, maxRetries:3 }))
  await fs.writeFile(path.join(dir, 'app.json'), '{}')
  const version = require('node:crypto').createHash('sha256').update('{}').digest('hex')
  board.setArtifact('config', { workspacePath: dir })
  await patch({ op: 'add', id: 'test', text: 'in web: npm test' }, add('files', 'check', ['app.json']))
  assert.deepEqual(state().plan[0].targets, ['in web: npm test'])
  const merged = await patch({ op: 'mergeInto', id: 'test', into: 'files', reason: 'Same final check' })
  assert.equal(merged.success, true)
  const task = state()
  assert.equal(recordEvidence(task, 'files', 2, { callId:'r', kind:'research', tool:'read_file', outcome:'ok' }, 'app.json',
    [{ path:'app.json', complete:true, version }]), true)
  assert.equal(recordEvidence(task, 'files', 2, { callId:'t', kind:'check', tool:'verify', outcome:'ok' }, 'npm test'), true)
  board.setTaskState(task, false)
  refused(await patch(complete('files')), 2, 'evidence_pending')
  assert.deepEqual(state().plan[0].obligations.map(o => [o.target, o.outcome]), [['app.json', 'ok'], ['in web: npm test', 'pending']])
  assert.equal(recordEvidence(task, 'files', 2, { callId:'u', kind:'check', tool:'verify', outcome:'ok' }, 'in web: npm test'), true)
  board.setTaskState(task, false)
  assert.equal((await patch(complete('files'))).success, true)
})

test('a legacy snapshot cannot downgrade a check by omitting the id or removing its earlier obligations', async () => {
  const { board, state, patch, update } = fixture()
  refused(await patch({ ...add('t'), text:'npm test' }), 0, 'kind_mismatch')
  await patch(add('verify', 'check'), add('inspect'))
  const task = state()
  recordEvidence(task, 'verify', 1, { callId:'failed', kind:'check', tool:'verify', outcome:'failed' }, 'npm test')
  board.setTaskState(task, false)
  refused(await update({ steps:[{ text:'verify', kind:'research', status:'pending' }] }), 1, 'goal_changed')
  await update({ steps:[
    { id:'verify', text:'verify', kind:'check', status:'pending', dependsOn:['inspect'], targets:['data.json'] },
    { id:'inspect', text:'inspect', kind:'research', status:'in_progress' }
  ] })
  assert.deepEqual(state().plan[0].obligations.map(o => [o.target, o.outcome]), [['npm test', 'pending'], ['data.json', 'pending']])
})

test('literal command labels keep repeated whitespace in arguments and working directories', async () => {
  const { patch, state, board } = fixture()
  const text = 'in "web  app": npm test -- "two  blanks"'
  await patch({ op:'add', id:'verify', text })
  const task = state()
  assert.equal(task.plan[0].text, text)
  recordEvidence(task, 'verify', 1, { callId:'wrong', kind:'check', tool:'verify', outcome:'ok' }, text.replaceAll('  ',' '))
  board.setTaskState(task, false)
  refused(await patch(complete('verify')), 1, 'evidence_pending')
  recordEvidence(task, 'verify', 1, { callId:'right', kind:'check', tool:'verify', outcome:'ok' }, text)
  board.setTaskState(task, false)
  assert.equal((await patch(complete('verify'))).success, true)
})

test('a later failing command survives chained merges in the same request', async () => {
  const { board, state, patch } = fixture()
  await patch(add('a','check',['npm test']), add('b','check',['npm run lint']), add('c','check',['npm test']))
  for (const [id, command, outcome] of [['a','npm test','ok'],['b','npm run lint','ok'],['c','npm test','failed']]) {
    if (id !== 'a') await patch(activate(id))
    const task = state()
    assert.ok(recordEvidence(task, id, task.planRevision, { callId:id, kind:'check', tool:'verify', outcome }, command))
    board.setTaskState(task, false)
  }
  const merge = (id, into) => ({ op:'mergeInto', id, into, reason:'Combine tests' })
  assert.equal((await patch(merge('c','b'), merge('b','a'))).success, true)
  assert.equal(state().plan[0].obligations.find(o => o.target === 'npm test').outcome, 'failed')
  refused(await patch(complete('a')), 4, 'evidence_failed')
})

test('a generic verification step cannot disappear into a scoped check', async () => {
  for (const [id, into] of [['verify','files'], ['files','verify']]) {
    const { patch } = fixture()
    await patch(add('verify', 'check'), add('files', 'check', ['app.json']))
    refused(await patch({op:'mergeInto', id, into, reason:'Combine'}), 1, 'unscoped_check')
  }
})

test('a filtered edit must not turn a discovery glob into permission to edit every file', async () => {
  for (const goal of ['Обнови *.json только для prod с active=true', 'Migrate only files where active=true']) {
    const { state, patch, board } = fixture()
    board.setTaskState({goal})
    const inspect = add('inspect','research',['*.json'])
    const edit = add('change','edit',['*.json'],['inspect'])
    const check = { ...add('see','check',['*.json'],['change']), text:'Reread all changed files' }
    const first = await patch(inspect, edit, check)
    refused(first, 0, 'ambiguous_scope')
    assert.match(first.formattedContent, /Не меняй неподходящие/)
    assert.equal(state().plan, undefined)
    refused(await patch(inspect, { ...edit, targets:undefined }, check), 0, 'ambiguous_scope')
    assert.equal((await patch(inspect, { ...edit, targets:undefined }, { ...check, targets:undefined })).success, true)
  }
})

test('an unconditional edit glob still requires every member, with no advice to force edits', async () => {
  const { patch, board } = fixture()
  board.setTaskState({goal:'Во всех *.json измени только поле name.'})
  assert.ok((await patch(add('all','edit',['*.json']))).success)
  const rejected = await patch(complete('all'))
  refused(rejected, 1, 'evidence_pending')
  assert.match(rejected.formattedContent, /Не меняй файл ради плана/)
  assert.doesNotMatch(rejected.formattedContent, /внеси через edit_file/)
})

test('a scope calls for a full inventory and a failed individual edit calls for a targeted correction', async () => {
  const { patch, observe } = fixture()
  await patch(add('area', 'research', ['.']), add('fix', 'edit', ['a.json', 'b.json']))
  const area = await patch(complete('area'))
  refused(area, 1, 'evidence_pending')
  assert.match(area.formattedContent, /find_files/)
  await patch(activate('fix'))
  observe('a.json')
  observe('b.json', 'failed')
  const fix = await patch(complete('fix'))
  refused(fix, 2, 'evidence_failed')
  assert.match(fix.formattedContent, /b\.json \(failed\).*edit_file/)
  assert.doesNotMatch(fix.formattedContent, /a\.json|mergeInto/)
})

test('empty optional checks are inert, malformed checks reach the model and executor with the current revision', async () => {
  const { board, state, update, tool } = fixture()
  const initial = await update({ expectedRevision: 0, operations: [add('inspect')], checks: [], checkSpecs: [] })
  assert.equal(initial.success, true)
  assert.equal(board.getArtifact('planUpdatedCriteriaInRun'), undefined)
  const snapshot = state()
  const malformed = { expectedRevision: 1, operations: [add('change')], checkSpecs: [{ command: 'npm test' }, { command: 'read_file TOKEN=secret' }] }
  const direct = await update(malformed)
  refused(direct, 1, 'invalid_checks')
  assert.match(direct.formattedContent, /checkSpecs\[1\].*опусти checks и checkSpecs/)
  assert.doesNotMatch(JSON.stringify(direct), /TOKEN=secret/)
  const events = [], messages = []
  await ToolExecutor.executeCalls({ getHandler: () => tool }, [
    { id: 'bad', name: 'update_plan', argumentsJson: JSON.stringify(malformed) }
  ], messages, board, event => events.push(event))
  const failure = events.find(event => event.type === 'tool_result')
  assert.equal(failure.error, true)
  assert.deepEqual(failure.data, direct.data)
  assert.ok(messages[0].content.includes(direct.formattedContent))
  const stale = await update({ ...malformed, expectedRevision: 2 })
  refused(stale, 1, 'stale_revision')
  assert.match(stale.formattedContent, /expectedRevision=1.*checkSpecs\[1\]/)
  assert.deepEqual(state(), snapshot)
})

test('revision, identity, graph and check replacement errors reject an entire batch without publishing changes', async () => {
  const { board, state, patch, update } = fixture(['verify'])
  await patch(add('a'), add('b', 'edit'))
  const snapshot = state()
  const bad = await patch(add('first'), { op: 'mergeInto', id: 'b', into: 'a', reason: 'Together' })
  refused(bad, 1, 'kind_mismatch')
  assert.deepEqual(bad.data.rejected.map(r => r.id), ['first', 'b'])
  refused(await patch(add('a')), 1, 'duplicate_id')
  refused(await patch(add('cycle', 'research', [], ['missing'])), 1, 'invalid_graph')
  refused(await update({ expectedRevision: 8, operations: [block('a')] }), 1, 'stale_revision')
  refused(await update({ operations: [block('a')] }), 1, 'invalid_request')
  refused(await update({ expectedRevision: 1, operations: [add('new')], checkSpecs: [
    { command: 'npm test' }, { command: 'pytest', replaces: 'unused', reason: 'New test suite' }
  ] }), 1, 'invalid_replacement')
  assert.deepEqual(state(), snapshot)
  assert.equal(board.getArtifact('planUpdatedCriteriaInRun'), undefined)
  assert.deepEqual(board.getCriterionRecords(), [])
})

test('legacy snapshots preserve explicit rejections and plan-only mode never starts work', async () => {
  const { board, state, update } = fixture()
  const step = { id: 'task', text: 'Read project', kind: 'research', status: 'pending' }
  board.setArtifact('config', { planMode: true })
  assert.equal((await update({ steps: [step] })).success, true)
  assert.equal(state().plan[0].status, 'pending')
  refused(await update({ steps: [step] }), 1, 'unchanged')
  refused(await update({ steps: [{ ...step, status: 'completed' }] }), 1, 'plan_mode')
  refused(await update({ steps: [step], checks: ['npm test'] }), 1, 'checks_unavailable')
  assert.deepEqual(state().acceptanceCriteria, [])
})
