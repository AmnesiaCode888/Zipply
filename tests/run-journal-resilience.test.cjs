const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const Module = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { buildSync } = require('esbuild')

const mod = new Module(path.resolve(__dirname, 'run-journal-fixture.cjs'), module)
mod.filename = mod.id
mod.paths = module.paths
mod._compile(buildSync({
  entryPoints: [path.resolve(__dirname, '../src/main/agent/core/RunJournal.ts')],
  platform: 'node', bundle: true, format: 'cjs', packages: 'external', write: false
}).outputFiles[0].text, mod.filename)
const { RunJournalStore } = mod.exports

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-journal-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const journal = new RunJournalStore(dir)
  const run = { runId: 'original', sessionId: 'chat', requestId: 'first', workspacePath: dir,
    agentId: 'zipply', taskState: { goal: 'check' }, history: [{ role: 'user', content: 'check' }] }
  await journal.startRun(run)
  return { journal, run, dir, file: path.join(dir, 'chat.json') }
}

const ioError = code => Object.assign(new Error(code), { code })

test('busy reads and a transient short read cannot discard progress, steers or the operation key', async t => {
  const { journal, dir, file } = await fixture(t)
  await journal.updateProgress('chat', { pendingOperation: 'payment' }, 'original')
  const read = fs.readFile
  let attempts = 0
  t.mock.method(fs, 'readFile', async (name, ...args) => {
    if (name === file) {
      attempts++
      if (attempts === 1) throw ioError('EBUSY')
      if (attempts === 2) return '{"runId":'
      if (attempts === 3) throw ioError('ENOENT')
    }
    return read(name, ...args)
  })
  await Promise.all([
    journal.updateProgress('chat', { partialText: 'prefix' }, 'original'),
    new RunJournalStore(dir).appendSteer('chat', 'follow-up', 'original'),
    journal.finishRun('chat', 'interrupted', undefined, undefined, 'original')
  ])
  const saved = await new RunJournalStore(dir).load('chat')
  assert.equal(saved.pendingOperation, 'payment')
  assert.equal(saved.partialText, 'prefix')
  assert.equal(saved.status, 'interrupted')
  assert.deepEqual(saved.pendingSteers.map(item => item.content), ['follow-up'])
})

test('retrying failed sync and rename preserves the order of queued writes without repeating a mutation', async t => {
  const { journal, dir } = await fixture(t)
  const open = fs.open
  let failSync = true
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args)
    if (failSync) {
      failSync = false
      handle.sync = async () => { throw ioError('EIO') }
    }
    return handle
  })
  const rename = fs.rename
  let renames = 0
  t.mock.method(fs, 'rename', async (...args) => {
    if (++renames === 1) throw ioError('EPERM')
    return rename(...args)
  })
  await Promise.all([
    journal.recordToolStart('chat', { callId: 'one', toolName: 'terminal', argsJson: '{}' }, 'original'),
    journal.recordToolResult('chat', { callId: 'one', error: false, result: 'ok' }, 'original'),
    journal.updateProgress('chat', { pendingOperation: 'next' }, 'original')
  ])
  const saved = await new RunJournalStore(dir).load('chat')
  assert.equal(renames, 4)
  assert.equal(saved.pendingOperation, 'next')
  assert.deepEqual(saved.tools.map(tool => [tool.callId, tool.status, tool.result]), [['one', 'completed', 'ok']])
  assert.deepEqual(await fs.readdir(dir), ['chat.json'])
})

test('only a live run can repair a missing file from its last durable snapshot', async t => {
  const { journal, run, dir, file } = await fixture(t)
  await journal.updateProgress('chat', { pendingOperation: 'payment', operationOwner: 'owner' }, 'original')
  await journal.appendSteer('chat', 'follow-up', 'original')
  run.history[0].content = 'caller mutated the input'
  await fs.unlink(file)
  assert.equal(await new RunJournalStore(dir).load('chat'), null)
  await journal.updateProgress('chat', { partialText: 'prefix' }, 'original')
  const saved = await new RunJournalStore(dir).load('chat')
  assert.equal(saved.pendingOperation, 'payment')
  assert.equal(saved.operationOwner, 'owner')
  assert.equal(saved.history[0].content, 'check')
  assert.equal(saved.partialText, 'prefix')
  assert.equal(saved.pendingSteers[0].content, 'follow-up')
  await journal.finishRun('chat', 'cancelled', undefined, undefined, 'original')
  await fs.unlink(file)
  assert.equal(await journal.load('chat'), null)
})

test('persistent I/O failures remain retryable and never acknowledge an unsaved operation key', async t => {
  const { journal, run, file, dir } = await fixture(t)
  await journal.updateProgress('chat', { pendingOperation: 'payment' }, 'original')
  const before = await fs.readFile(file, 'utf8')
  const read = t.mock.method(fs, 'readFile', async () => { throw ioError('EACCES') })
  await assert.rejects(journal.startRun({ ...run, runId: 'replacement' }),
    e => e.code === 'EACCES' && !e.permanent)
  read.mock.restore()
  const rename = t.mock.method(fs, 'rename', async () => { throw ioError('ENOSPC') })
  await assert.rejects(journal.updateProgress('chat', { pendingOperation: null }, 'original'),
    e => e.code === 'ENOSPC' && !e.permanent)
  rename.mock.restore()
  assert.equal(await fs.readFile(file, 'utf8'), before)
  assert.deepEqual(await fs.readdir(dir), ['chat.json'])
  await journal.updateProgress('chat', { pendingOperation: null }, 'original')
  assert.equal((await journal.load('chat')).pendingOperation, undefined)
})

test('stale runs, mismatched steers and corrupt files cannot overwrite the journal during reconnect', async t => {
  const { journal, run, file } = await fixture(t)
  await journal.startRun({ ...run, runId: 'replacement' })
  await journal.updateProgress('chat', { pendingOperation: 'payment' }, 'replacement')
  await assert.rejects(journal.updateProgress('chat', { pendingOperation: null }, 'original'), { permanent: true })
  await assert.rejects(journal.updateProgress('chat', { appliedSteerIds: ['stale'] }, 'replacement'), { permanent: true })
  await assert.rejects(journal.updateProgress('chat', {
    pendingOperation: null, history: [{ role: 'invalid' }]
  }, 'replacement'), { permanent: true })
  assert.equal((await journal.load('chat')).pendingOperation, 'payment')
  await fs.writeFile(file, '{"broken":')
  await assert.rejects(journal.startRun(run), { permanent: true })
  assert.equal(await fs.readFile(file, 'utf8'), '{"broken":')
})
