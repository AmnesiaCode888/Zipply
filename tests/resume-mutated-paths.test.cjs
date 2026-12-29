const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const { buildSync } = require('esbuild')

const mod = new Module(path.resolve('resume-mutated-paths.cjs'), module)
mod.filename = mod.id
mod.paths = module.paths
mod._compile(buildSync({
  stdin: { contents: ['index', 'core/RunJournal', 'services/SubagentManager', '../services/AgentRunService', '../ipc/AgentInteractionBroker']
    .map(name => 'export * from "./src/main/agent/' + name + '.ts"').join('\n'), resolveDir: process.cwd() },
  write: false, platform: 'node', bundle: true, packages: 'external', format: 'cjs'
}).outputFiles[0].text, mod.filename)
const { AgentRunService, AgentInteractionBroker, ChatService, RunJournalStore, SubagentManager, Blackboard, ZipplyAgent } = mod.exports
const hash = text => createHash('sha256').update(text).digest('hex')

async function fixture(t) {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-resume-paths-')))
  t.after(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 }))
  const root = path.join(tmp, 'workspace')
  await fs.mkdir(path.join(root, 'src'), { recursive: true })
  const store = new RunJournalStore(path.join(tmp, 'journal'))
  const base = { runId: 'original', sessionId: 'session', requestId: 'first', agentId: 'zipply', workspacePath: root,
    taskState: { goal: 'Update the files.' }, history: [{ role: 'user', content: 'Update the files.' }] }
  const start = (callId, file, content, toolName = 'write_file') => store.recordToolStart(base.sessionId, {
    callId, toolName, targetPaths: [path.resolve(root, file)], argsJson: JSON.stringify({ path: file, content })
  }, base.runId)
  const finish = (callId, extra) => store.recordToolResult(base.sessionId, { callId, result: 'ok', error: false, ...extra }, base.runId)
  const reconcile = async () => store.reconcileDiskState(await store.load(base.sessionId))
  return { root, tmp, store, base, start, finish, reconcile }
}

test('real parent writes reach the resumed run, never an unrelated turn or renderer-supplied list', async t => {
  const { root, store, base, reconcile } = await fixture(t)
  const sender = { id: 1, isDestroyed: () => false, once() {}, removeListener() {}, send() {} }
  const service = new AgentRunService(new AgentInteractionBroker(), { getChatConfig: () => ({ model: 'test' }) }, store)
  const controller = new AbortController()
  const seen = []
  t.mock.method(ChatService, 'chat', async config => {
    seen.push([config.resumeHasAppliedMutation, config.resumeMutatedPaths])
    if (seen.length === 1) return { content: '', toolCalls: [{ id: 'write', name: 'write_file',
      argumentsJson: JSON.stringify({ path: 'src/created.txt', content: 'committed' }) }] }
    if (seen.length === 2) controller.abort()
    return { content: 'Done.', toolCalls: [] }
  })
  const settings = { workspacePath: root, accessMode: 'automatic', resumeMutatedPaths: ['untrusted.txt'] }
  const sessionId = base.sessionId
  await service.execute(sender, { requestId: 'one', sessionId, history: base.history, settings }, controller)
  const record = await store.load(sessionId)
  assert.equal(record.tools.length, 1)
  assert.equal(record.tools[0].worker, undefined)
  assert.equal(record.tools[0].targetPaths[0].afterHash, hash('committed'))
  const reconciliation = await reconcile()
  assert.deepEqual(reconciliation.mutatedPaths, ['src/created.txt'])
  assert.equal(reconciliation.hasAppliedMutation, true)
  await service.execute(sender, { requestId: 'two', sessionId, history: record.history,
    settings: { ...settings, taskState: record.taskState }, resume: { record, reconciliation } })
  assert.deepEqual(seen[0], [undefined, undefined])
  assert.deepEqual(seen[2], [true, ['src/created.txt']])
  await service.execute(sender, { requestId: 'three', sessionId, settings, history: [{ role: 'user', content: 'New question.' }] })
  assert.deepEqual(seen.at(-1), [undefined, undefined])
})

test('a later no-op cannot hide a prior edit, but a user change before or after journaling invalidates it', async t => {
  const { root, base, store, start, finish, reconcile } = await fixture(t)
  await store.startRun(base)
  const file = path.join(root, 'src/edit.txt')
  await fs.writeFile(file, 'initial')
  await start('changed', file, undefined, 'edit_file')
  await fs.writeFile(file, 'changed')
  await finish('changed', { writtenVersion: hash('changed') })
  await start('noop', file, 'changed')
  await finish('noop')
  assert.deepEqual((await reconcile()).mutatedPaths, ['src/edit.txt'])
  await fs.writeFile(file, 'manual')
  assert.deepEqual((await reconcile()).mutatedPaths, [])
  await start('raced', file, 'committed')
  await fs.writeFile(file, 'committed')
  await fs.writeFile(file, 'manual again')
  await finish('raced', { writtenVersion: hash('committed') })
  const result = await reconcile()
  assert.equal(result.hasAppliedMutation, false)
  assert.deepEqual(result.mutatedPaths, [])
  assert.match(result.reconciliationNote, /src[\\/]edit\.txt/)
})

test('only a matching interrupted write with a distinct known baseline survives another restart', async t => {
  const { root, base, store, start, finish, reconcile } = await fixture(t)
  await store.startRun(base)
  for (const [file, initial, actual] of [
    ['expected.txt', null, 'committed'], ['diverged.txt', null, 'user edit'], ['same.txt', 'committed', 'committed']
  ]) {
    const target = path.join(root, file)
    if (initial) await fs.writeFile(target, initial)
    await start(file, file, 'committed')
    await fs.writeFile(target, actual)
  }
  await start('error', 'failed.txt', 'committed')
  await fs.writeFile(path.join(root, 'failed.txt'), 'committed')
  await finish('error', { error: true })
  const result = await reconcile()
  assert.equal(result.hasAppliedMutation, true)
  assert.deepEqual(result.mutatedPaths, ['expected.txt'])
  const uncertain = await store.load(base.sessionId)
  uncertain.tools[0].targetPaths[0].beforeHash = '__UNKNOWN__'
  assert.deepEqual((await store.reconcileDiskState(uncertain)).mutatedPaths, [])
  await store.startRun({ ...base, runId: 'next', resumeRunId: base.runId, recoveredWrites: result.recoveredWrites })
  assert.deepEqual((await reconcile()).mutatedPaths, ['expected.txt'])
})

test('outside targets and an escaping directory link never become workspace mutations', async t => {
  const { root, tmp, base, store, start, finish, reconcile } = await fixture(t)
  const outside = path.join(tmp, 'outside')
  await fs.mkdir(outside)
  await fs.symlink(outside, path.join(root, 'link'), 'junction')
  await store.startRun(base)
  for (const [i, file] of ['../outside/direct.txt', 'link/alias.txt', 'link/recovered.txt'].entries()) {
    await start(String(i), file, 'committed')
    await fs.writeFile(path.resolve(root, file), 'committed')
    if (i !== 2) await finish(String(i), { writtenVersion: hash('committed') })
  }
  const result = await reconcile()
  assert.equal(result.hasAppliedMutation, false)
  assert.deepEqual(result.mutatedPaths, [])
})

test('a content argument of an interrupted patch is not a receipt for the resulting file, including old journals', async t => {
  const { root, base, store, start, reconcile } = await fixture(t)
  await store.startRun(base)
  await start('patch', 'src/item.txt', 'fragment', 'edit_file')
  await fs.writeFile(path.join(root, 'src/item.txt'), 'fragment')
  assert.deepEqual((await reconcile()).mutatedPaths, [])
  const old = await store.load(base.sessionId)
  const target = old.tools[0].targetPaths[0]
  assert.equal(target.expectedHashes, undefined)
  target.expectedHashes = [hash('fragment')]
  const result = await store.reconcileDiskState(old)
  assert.equal(result.hasAppliedMutation, false)
  assert.deepEqual(result.recoveredWrites, [])
  assert.deepEqual(result.mutatedPaths, [])
})

test('a later divergent write takes precedence over an old interrupted write with matching bytes', async t => {
  const { root, base, store, start, finish, reconcile } = await fixture(t)
  await store.startRun(base)
  const file = path.join(root, 'shared.txt')
  await start('first', file, 'old')
  await fs.writeFile(file, 'old')
  await start('second', file, 'new')
  await fs.writeFile(file, 'new')
  await finish('second', { writtenVersion: hash('new') })
  assert.deepEqual((await reconcile()).mutatedPaths, ['shared.txt'])
  await fs.writeFile(file, 'old')
  const result = await reconcile()
  assert.equal(result.hasAppliedMutation, false)
  assert.deepEqual(result.mutatedPaths, [])
  assert.deepEqual(result.recoveredWrites, [])
})

test('a confirmed deletion is a mutation without a file to reread', async t => {
  const { root, base, store, start, finish, reconcile } = await fixture(t)
  await store.startRun(base)
  const file = path.join(root, 'gone.txt')
  await fs.writeFile(file, 'before')
  await start('delete', file, undefined, 'delete_file')
  await fs.unlink(file)
  await finish('delete')
  const result = await reconcile()
  assert.equal(result.hasAppliedMutation, true)
  assert.deepEqual(result.mutatedPaths, [])
})

test('a resumed parent does not hand its mutation paths to a worker or read-only child', async t => {
  const { root } = await fixture(t)
  const board = new Blackboard()
  board.setArtifact('config', { model: 'test', workspacePath: root, accessMode: 'automatic',
    resumeContext: 'parent', resumeHasAppliedMutation: true, resumeMutatedPaths: ['src/parent.txt'] })
  board.setArtifact('parentAgentTools', new ZipplyAgent().getTools())
  board.setTaskState({ goal: 'Parent task' })
  const children = []
  t.mock.method(ChatService, 'chat', async config => {
    children.push([config.resumeContext, config.resumeHasAppliedMutation, config.resumeMutatedPaths])
    return { content: 'Done.', toolCalls: [] }
  })
  const team = new SubagentManager(() => {}, new AbortController().signal, { rootRunId: 'original' })
  t.after(() => team.close())
  for (const role of ['worker', 'reviewer']) {
    const child = team.spawn('Inspect the project.', role, board)
    const [result] = await team.wait(child.id, 5000)
    assert.equal(result.status, 'completed')
  }
  assert.deepEqual(children, Array.from({ length: 2 }, () => [undefined, undefined, undefined]))
  assert.deepEqual(board.getArtifact('config').resumeMutatedPaths, ['src/parent.txt'])
})
