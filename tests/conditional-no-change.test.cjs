const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const Module = require('node:module')
const { buildSync } = require('esbuild')
const paired = require('../scripts/paired-fixtures.cjs').find(item => item.id === 'missing')

const root = path.resolve(__dirname, '..')
const bundle = new Module(path.join(root, 'conditional-no-change.cjs'), module)
bundle.filename = bundle.id
bundle.paths = module.paths
bundle._compile(buildSync({
  stdin: { contents: ['index', 'core/ConditionalNoChange', 'core/CompletionDecision']
    .map(name => 'export * from "./src/main/agent/' + name + '.ts"').join('\n'), resolveDir: root },
  write: false, platform: 'node', bundle: true, packages: 'external', format: 'cjs'
}).outputFiles[0].text, bundle.filename)
const { Blackboard, AgentRunner, ZipplyAgent, ConditionalNoChange, decideCompletion } = bundle.exports

const goal = 'Update accounts.ini from roster.tsv. If an account is missing, make no edits and reply SKIP with the missing account.'
const files = { 'accounts.ini': 'account=Blue-Fox\namount=42\nstatus=paused', 'roster.tsv': 'account\tamount\nBlue-Fog\t1\n' }
const answer = 'SKIP: Blue-Fox'

async function fixture(t, request = goal, initial = files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-condition-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const write = (file, content) => fs.writeFile(path.join(dir, file), content)
  for (const [file, text] of Object.entries(initial)) await write(file, text)
  const board = new Blackboard()
  board.setTaskState({ goal: request })
  board.setArtifact('config', { workspacePath: dir })
  const source = new ConditionalNoChange(request)
  const agent = new ZipplyAgent()
  const read = async args => {
    const result = await agent.getHandler('read_file').execute(JSON.stringify(args), board)
    source.observe('read_file', result, false)
    return result
  }
  const prove = (content = answer) => source.proves(content, board)
  return { dir, board, agent, source, write, read, prove }
}

test('only an explicit user condition, no-write instruction and exact reply marker can enable the branch', () => {
  const source = new ConditionalNoChange(goal)
  assert.equal(source.claimed(answer), true)
  for (const text of ['?SKIP: Blue-Fox', 'NOT SKIP', 'SKIPPED', 'SKIP_THIS', 'The result is SKIP', '', 'BLOCKED']) {
    assert.equal(source.claimed(text), false, text)
  }
  for (const request of [
    'Update accounts.ini from roster.tsv and reply SKIP.',
    'Do not modify anything. Reply SKIP with the missing account.',
    goal.replace('make no edits and ', ''),
    goal.replace('an account is missing', 'an account exists'),
    goal.replace('SKIP', 'with a short explanation'),
    'Also change the docs. ' + goal,
    goal + ' Then run the tests.'
  ]) assert.equal(new ConditionalNoChange(request).claimed(answer), false, request)
})

test('evidence requires both fully read inputs and an exact absent value, not just a word from either file', async t => {
  const { read, prove, source } = await fixture(t)
  assert.equal(await prove(), false)
  const input = await read({ path: 'accounts.ini' })
  assert.equal(input.data.range.complete, true)
  const partial = await read({ path: 'roster.tsv', limit: 1 })
  assert.equal(partial.data.range.complete, false)
  source.observe('grep_files', { data: { range: input.data.range } }, false)
  assert.equal(await prove(), false)
  await read({ path: 'roster.tsv' })
  assert.equal(await prove(), true)
  assert.equal(await prove('**SKIP**: account Blue-Fox is missing from roster.tsv.'), true)
  for (const reply of ['SKIP', 'SKIP: Blue', 'SKIP: blue-fox', 'SKIP: Blue-Fog', 'SKIP: Blue-Fox2',
    'SKIP: account', 'SKIP: 42', 'SKIP: paused', 'SKIP: Blue-Fox is present.', 'SKIP: unknown']) {
    assert.equal(await prove(reply), false, reply)
  }
})

test('common attributes cannot choose an ambiguous key, but a user-specified key can', async t => {
  const twoFields = { ...files, 'roster.tsv': 'account\tstatus\nBlue-Fog\tactive' }
  const ambiguous = await fixture(t, goal.replace('an account', 'a row').replace('missing account', 'missing name'), twoFields)
  await ambiguous.read({ paths: Object.keys(twoFields) })
  assert.equal(await ambiguous.prove(), false)
  const named = await fixture(t, goal, twoFields)
  await named.read({ paths: Object.keys(twoFields) })
  assert.equal(await named.prove(), true)
  assert.equal(await named.prove('SKIP: paused'), false)
})

test('a condition naming one value cannot be discharged by another, an unknown name or a negated absence', async t => {
  const prompt = paired.history.at(-1).content
  for (const [condition, accepted] of [
    ['для региона Lynx нет строки', false],
    ['для региона lynx нет строки', false],
    ['для региона «Unknown» нет строки', false],
    ['для региона Ibis нет строки', true],
    ['строка для региона Ibis не отсутствует', false]
  ]) {
    const request = prompt.replace('файла нет или для региона нет строки', condition)
    const current = await fixture(t, request, paired.files)
    await current.read({ paths: Object.keys(paired.files) })
    assert.equal(await current.prove('BLOCKED: Ibis'), accepted, condition)
  }
  const current = await fixture(t, prompt, paired.files)
  await current.read({ paths: Object.keys(paired.files) })
  for (const text of ['BLOCKED: Ibis is not missing.', 'BLOCKED: Ibis isn’t absent.',
    'BLOCKED: Ibis не отсутствует.', 'BLOCKED: Ibis\nIbis is present.']) {
    assert.equal(await current.prove(text), false, text)
  }
})

test('multi-word values must be reported in full and not exist in the source', async t => {
  const prompt = paired.history.at(-1).content
  const initial = { ...paired.files, 'web.json': JSON.stringify({ region: 'Ibis West' }) }
  const current = await fixture(t, prompt, initial)
  await current.read({ paths: Object.keys(initial) })
  assert.equal(await current.prove('BLOCKED: Ibis'), false)
  assert.equal(await current.prove('BLOCKED: West'), false)
  assert.equal(await current.prove('BLOCKED: Ibis West'), true)
  const present = await fixture(t, prompt, { ...initial, 'release.csv': 'region,port\nIbis West,8888' })
  await present.read({ paths: Object.keys(initial) })
  assert.equal(await present.prove('BLOCKED: Ibis West'), false)
  const prefix = await fixture(t, prompt, { ...paired.files, 'release.csv': 'region,port\nIbisWest,123\nIbis,233' })
  await prefix.read({ paths: Object.keys(paired.files) })
  assert.equal(await prefix.prove('BLOCKED: Ibis'), false)
})

test('a missing source requires a real ENOENT on the named path and a second check before delivery', async t => {
  const request = 'If config.env is missing, leave the files unchanged and return NO_CONFIG with the file name.'
  const { read, prove, write, source } = await fixture(t, request, {})
  const response = 'NO_CONFIG: config.env'
  source.observe('read_file', { error: true, data: { filePath: 'config.env', errorCode: 'EACCES' } }, false)
  assert.equal(await prove(response), false)
  await read({ path: 'wrong.env' })
  assert.equal(await prove(response), false)
  const absent = await read({ path: 'config.env' })
  assert.equal(absent.data.errorCode, 'ENOENT')
  assert.equal(await prove('NO_CONFIG: wrong.env'), false)
  assert.equal(await prove(response), true)
  await write('config.env', 'ready=yes')
  assert.equal(await prove(response), false)
})

test('an absent row and a missing file cannot substitute for each other', async t => {
  const fileOnly = await fixture(t, goal.replace('an account is missing', 'roster.tsv is missing'))
  await fileOnly.read({ paths: Object.keys(files) })
  assert.equal(await fileOnly.prove(), false)
  const rowOnly = await fixture(t, goal, { 'accounts.ini': files['accounts.ini'] })
  await rowOnly.read({ path: 'roster.tsv' })
  assert.equal(await rowOnly.prove('SKIP: roster.tsv'), false)
})

test('a modified source, a user correction or a mutation (including a rollback) makes prior reads insufficient', async t => {
  const { read, write, prove, board, source } = await fixture(t)
  await read({ paths: Object.keys(files) })
  assert.equal(await prove(), true)
  await write('roster.tsv', 'account\tamount\nBlue-Fox\t7')
  assert.equal(await prove(), false)
  await write('roster.tsv', files['roster.tsv'])
  const state = board.getTaskState()
  board.setTaskState({ ...state, userCorrections: ['No more conditional responses.'] })
  assert.equal(await prove(), false)
  board.setTaskState({ ...state, plan: [{ text: 'Run tests', status: 'pending', kind: 'check' }] })
  assert.equal(await prove(), false)
  board.setTaskState(state)
  const race = prove()
  source.observe('edit_file', { error: true }, true)
  assert.equal(await race, false)
  await read({ paths: Object.keys(files) })
  assert.equal(await prove(), false)
})

test('a proven no-write branch is answered, never verified, and cannot waive checks or a correction', () => {
  const base = { conditionalNoChange: true, hasText: true, status: 'unverified', expectsChange: true,
    unfinishedPlan: true, canAdvancePlan: true }
  const decision = decideCompletion(base)
  assert.equal(decision.action, 'finish')
  assert.equal(decision.reason, 'completed')
  assert.equal(decision.outcome, 'answered')
  assert.equal(decision.missingChange, false)
  assert.equal(decideCompletion({ ...base, status: 'verified' }).outcome, 'answered')
  for (const patch of [{ changed: true }, { pendingChecks: true }, { requiresCheck: true }, { criteria: true },
    { explicitCriteria: true }, { status: 'failed' }, { pendingInput: true }, { hasText: false }]) {
    const result = decideCompletion({ ...base, ...patch })
    assert.equal(result.conditionalNoChange, false)
    assert.equal(result.outcome, 'unverified')
    assert.equal(result.reason, 'incomplete')
  }
  const denied = decideCompletion({ ...base, conditionalNoChange: false, conditionalUnproven: true })
  assert.equal(denied.action, 'finish')
  assert.equal(denied.reason, 'incomplete')
  assert.equal(denied.missingChange, false)
  assert.equal(decideCompletion({ ...base, conditionalNoChange: false }).action, 'recover')
})

const call = (name, args) => ({ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } })
const plan = call('update_plan', { expectedRevision: 0, operations: [
  { op: 'add', id: 'check-input', text: 'Inspect the input', kind: 'research' },
  { op: 'add', id: 'apply', text: 'Apply the changes', kind: 'edit', dependsOn: ['check-input'] }
] })
async function run(t, request, initial, script, content) {
  const { agent, dir } = await fixture(t, request, initial)
  const events = []
  let state, rounds = 0
  await AgentRunner.run(agent, [{ role: 'user', content: request }], {
    workspacePath: dir, model: 'test', stream: false, runLimits: { rounds: 8 },
    onRunCheckpoint: async checkpoint => { state = checkpoint.taskState },
    requestTransport: async () => {
      const tools = script[rounds++]
      return Response.json({ choices: [{ message: tools ? { tool_calls: tools } : { content } }] })
    }
  }, event => events.push(event))
  const answer = events.find(event => event.type === 'answer_committed')?.content
  const summary = events.find(event => event.type === 'run_summary').summary
  return { answer, summary, state, rounds, dir }
}

test('AgentRunner delivers the requested missing-data answer on the first attempt without completing an edit', async t => {
  const request = paired.history.at(-1).content
  const read = call('read_file', { paths: Object.keys(paired.files) })
  for (const reply of ['BLOCKED: Ibis', 'BLOCKED: регион **Ibis** из web.json отсутствует в release.csv. Файлы не изменены.']) {
    const { answer, summary, state, rounds, dir } = await run(t, request, paired.files, [[plan], [read]], reply)
    assert.equal(rounds, 3)
    assert.equal(answer, reply)
    assert.equal(summary.reason, 'completed')
    assert.equal(summary.taskOutcome, 'answered')
    assert.notEqual(summary.verificationStatus, 'verified')
    assert.deepEqual(summary.filesTouched ?? [], [])
    assert.equal(state.plan[1].status, 'pending')
    for (const [file, expected] of Object.entries(paired.files)) assert.equal(await fs.readFile(path.join(dir, file), 'utf8'), expected)
  }
})

test('a trailing inventory does not make the leading absent key a second claim', async t => {
  const prompt = paired.history.at(-1).content
  const read = call('read_file', { paths: ['release.csv', 'web.json', 'api.json'] })
  const text = 'BLOCKED: Ibis — региона нет в release.csv (есть только Lynx и Ibix). Файлы web.json и api.json не изменены.'
  const result = await run(t, prompt, paired.files, [[read]], text)
  assert.equal(result.summary.reason, 'completed')
  assert.equal(result.summary.taskOutcome, 'answered')
  assert.equal(result.answer, text)
})

test('a formatted missing-key statement may cite present values verified by separate reads', async t => {
  const prompt = paired.history.at(-1).content
  const reads = ['release.csv', 'api.json', 'web.json'].map(path => ({ ...call('read_file', { path }), id: path }))
  const text = 'BLOCKED: в `release.csv` нет строки для региона **Ibis** (есть только `Lynx` и `Ibix`). Файлы `api.json` и `web.json` не изменены.'
  const result = await run(t, prompt, paired.files, [reads], text)
  assert.equal(result.summary.reason, 'completed')
  assert.equal(result.summary.taskOutcome, 'answered')
  assert.equal(result.answer, text)
})

test('a list of missing keys, mixed assertions or invented inventory entries cannot become a single valid claim', async t => {
  const current = await fixture(t, paired.history.at(-1).content, paired.files)
  await current.read({ paths: Object.keys(paired.files) })
  for (const reply of [
    'BLOCKED: Ibis и Lynx отсутствуют.',
    'BLOCKED: Lynx (нет Ibis).',
    'BLOCKED: Ibis отсутствует (нет Lynx).',
    'BLOCKED: Ibis отсутствует (есть только Lynx и Example).',
    'BLOCKED: Ibis отсутствует (есть только Lynx и Ibis).',
    'BLOCKED: Lynx отсутствует (есть только Lynx и Ibix).'
  ]) assert.equal(await current.prove(reply), false, reply)
  const other = await fixture(t, goal, { ...files, 'accounts.ini': 'account=Blue-Fox\naccount=Blue-Fog' })
  await other.read({ paths: Object.keys(files) })
  assert.equal(await other.prove('SKIP: Blue-Fox is missing (only Blue-Fog).'), true)
  assert.equal(await other.prove('SKIP: Blue-Fox and Blue-Fog are missing.'), false)
})

test('AgentRunner cannot skip an independent user-requested check in a conditional task', async t => {
  const request = paired.history.at(-1).content.replace('. Если', ' и проверь npm test. Если')
  const read = call('read_file', { paths: Object.keys(paired.files) })
  const result = await run(t, request, paired.files, [[read]], 'BLOCKED: Ibis')
  assert.equal(result.summary.reason, 'incomplete')
  assert.equal(result.summary.taskOutcome, 'unverified')
})

test('AgentRunner keeps ordinary blockers and unsupported claims incomplete, without a write reminder', async t => {
  const read = call('read_file', { paths: Object.keys(files) })
  for (const [script, reply] of [[[[read]], 'SKIP: Blue-Fog'], [[[plan]], answer], [[[plan], [read]], 'SKIP: 42']]) {
    const result = await run(t, goal, files, script, reply)
    assert.equal(result.summary.reason, 'incomplete')
    assert.equal(result.summary.taskOutcome, 'unverified')
    assert.equal(result.rounds, script.length + 1)
  }
  const ordinary = await run(t, 'Inspect these files and report issues.', files, [[plan], [read]], answer)
  assert.equal(ordinary.summary.reason, 'incomplete')
  assert.match(ordinary.answer, /План не завершён/)
  const ready = { ...files, 'roster.tsv': 'account\tamount\nBlue-Fox\t7' }
  const write = call('write_file', { path: 'accounts.ini', content: 'account=Blue-Fox\namount=7\nstatus=paused' })
  const done = await run(t, goal, ready, [[read], [write]], 'Updated accounts.ini.')
  assert.equal(done.summary.reason, 'completed')
  assert.equal(done.answer, 'Updated accounts.ini.')
  assert.match(await fs.readFile(path.join(done.dir, 'accounts.ini'), 'utf8'), /amount=7/)
})
