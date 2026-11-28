const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const os = require('node:os')
const fs = require('node:fs/promises')

function load(file) {
  const source = path.resolve(file)
  const result = buildSync({ entryPoints: [source], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const mod = new Module(source, module)
  mod.filename = source
  mod.paths = module.paths
  mod._compile(result.outputFiles[0].text, source)
  return mod.exports
}

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

test('SubagentManager returns an id immediately and wait yields the final report', async () => {
  const { SubagentManager } = load('src/main/agent/services/SubagentManager.ts')
  const manager = new SubagentManager()
  const entered = deferred()
  const release = deferred()

  const child = manager.spawn({
    rootRunId: 'root-a',
    sessionId: 'chat-a',
    role: 'explorer',
    task: 'Inspect parser',
    run: async () => {
      entered.resolve()
      await release.promise
      return { summary: 'Parser uses a state machine.' }
    }
  })

  assert.equal(typeof child.id, 'string')
  assert.ok(['queued', 'running'].includes(child.status))
  await entered.promise
  assert.equal(manager.get({ rootRunId: 'root-a' }, child.id).status, 'running')

  const waiting = manager.wait({ rootRunId: 'root-a' }, child.id, 1000)
  release.resolve()
  const result = await waiting
  assert.equal(result.status, 'completed')
  assert.equal(result.summary, 'Parser uses a state machine.')
})

test('SubagentManager scopes listing by root and enforces the active concurrency limit', async () => {
  const { SubagentManager } = load('src/main/agent/services/SubagentManager.ts')
  const manager = new SubagentManager({ maxConcurrentPerRoot: 1 })
  const release = deferred()

  const first = manager.spawn({
    rootRunId: 'root-a',
    sessionId: 'chat-a',
    role: 'explorer',
    task: 'First task',
    run: async () => { await release.promise; return { summary: 'done' } }
  })
  assert.throws(() => manager.spawn({
    rootRunId: 'root-a',
    sessionId: 'chat-a',
    role: 'explorer',
    task: 'Over the limit',
    run: async () => ({ summary: 'never' })
  }), /лимит/i)

  const other = manager.spawn({
    rootRunId: 'root-b',
    sessionId: 'chat-b',
    role: 'reviewer',
    task: 'Independent task',
    run: async () => ({ summary: 'separate' })
  })
  assert.deepEqual(manager.list({ rootRunId: 'root-a' }).map(item => item.id), [first.id])
  assert.deepEqual(manager.list({ rootRunId: 'root-b' }).map(item => item.id), [other.id])
  release.resolve()
  await Promise.all([manager.wait({ rootRunId: 'root-a' }, first.id, 1000), manager.wait({ rootRunId: 'root-b' }, other.id, 1000)])
})

test('SubagentManager delivers steering at the child safe point and stops its descendant tree', async () => {
  const { SubagentManager } = load('src/main/agent/services/SubagentManager.ts')
  const manager = new SubagentManager()
  const childStarted = deferred()
  const childAborted = deferred()

  const parent = manager.spawn({
    rootRunId: 'root-a',
    sessionId: 'chat-a',
    role: 'explorer',
    task: 'Parent task',
    run: async () => ({ summary: 'parent done' })
  })
  await manager.wait({ rootRunId: 'root-a' }, parent.id, 1000)

  const child = manager.spawn({
    rootRunId: 'root-a',
    parentId: parent.id,
    sessionId: 'chat-a',
    role: 'worker',
    task: 'Child task',
    run: async ({ signal, consumeSteers }) => new Promise(resolve => {
      childStarted.resolve()
      signal.addEventListener('abort', () => {
        childAborted.resolve()
        resolve({ summary: `stopped:${consumeSteers().join('|')}` })
      }, { once: true })
    })
  })
  await childStarted.promise
  manager.steer({ rootRunId: 'root-a' }, child.id, 'Check the error path')
  assert.deepEqual(manager.consumeSteers(child.id), ['Check the error path'])
  assert.deepEqual(manager.consumeSteers(child.id), [])

  await manager.stop({ rootRunId: 'root-a' }, parent.id, { recursive: true })
  await childAborted.promise
  const stopped = await manager.wait({ rootRunId: 'root-a' }, child.id, 1000)
  assert.equal(stopped.status, 'cancelled')
})

test('SubagentManager can interrupt and resume a child while enforcing owner scope', async () => {
  const { SubagentManager } = load('src/main/agent/services/SubagentManager.ts')
  const manager = new SubagentManager()
  const firstRunStarted = deferred()
  let runs = 0
  const child = manager.spawn({
    rootRunId: 'root-a',
    senderId: 7,
    sessionId: 'chat-a',
    role: 'reviewer',
    task: 'Inspect a change',
    run: async ({ signal }) => {
      runs++
      if (runs > 1) return { summary: 'Review resumed and finished.' }
      return new Promise(resolve => {
        firstRunStarted.resolve()
        signal.addEventListener('abort', () => resolve({ summary: 'Review paused.' }), { once: true })
      })
    }
  })
  await firstRunStarted.promise
  await manager.interrupt({ senderId: 7, sessionId: 'chat-a' }, child.id)
  const interrupted = await manager.wait({ senderId: 7, sessionId: 'chat-a' }, child.id, 1000)
  assert.equal(interrupted.status, 'interrupted')
  assert.deepEqual(manager.listForOwner(8, 'chat-a'), [])
  assert.throws(() => manager.controlForOwner(8, 'chat-a', child.id, 'resume'), /не найден/i)

  manager.controlForOwner(7, 'chat-a', child.id, 'resume')
  const resumed = await manager.wait({ senderId: 7, sessionId: 'chat-a' }, child.id, 1000)
  assert.equal(resumed.status, 'completed')
  assert.equal(resumed.summary, 'Review resumed and finished.')
  assert.equal(runs, 2)
})

test('SubagentManager stops all work owned by a discarded chat without touching another owner', async () => {
  const { SubagentManager } = load('src/main/agent/services/SubagentManager.ts')
  const manager = new SubagentManager()
  const started = new Map()
  const makeRun = id => async ({ signal }) => new Promise(resolve => {
    started.set(id, resolve)
    signal.addEventListener('abort', () => resolve({ summary: 'stopped' }), { once: true })
  })
  const owned = manager.spawn({ rootRunId: 'root-a', senderId: 1, sessionId: 'chat-a', role: 'explorer', task: 'Owned', run: makeRun('owned') })
  const other = manager.spawn({ rootRunId: 'root-b', senderId: 2, sessionId: 'chat-b', role: 'explorer', task: 'Other', run: makeRun('other') })
  while (!started.has('owned') || !started.has('other')) await new Promise(resolve => setImmediate(resolve))

  await manager.stopForOwner(1, 'chat-a')
  assert.ok(['stopping', 'cancelled'].includes(manager.get({ senderId: 1, sessionId: 'chat-a' }, owned.id).status))
  assert.equal(manager.get({ senderId: 2, sessionId: 'chat-b' }, other.id).status, 'running')
  const stopped = await manager.wait({ senderId: 1, sessionId: 'chat-a' }, owned.id, 1000)
  assert.equal(stopped.status, 'cancelled')
  await manager.stopForOwner(2, 'chat-b')
  await manager.wait({ senderId: 2, sessionId: 'chat-b' }, other.id, 1000)
})

test('SubagentManager compacts and scopes recorded AgentEvents and emits live deltas', async () => {
  const { SubagentManager } = load('src/main/agent/services/SubagentManager.ts')
  const manager = new SubagentManager()
  const entered = deferred()
  const release = deferred()
  const liveEvents = []
  manager.on('agent_event', payload => liveEvents.push(payload))

  const child = manager.spawn({
    rootRunId: 'root-a',
    senderId: 42,
    sessionId: 'chat-a',
    role: 'explorer',
    task: 'Inspect tools',
    run: async ({ id }) => {
      entered.resolve(id)
      await release.promise
      return { summary: 'Done.' }
    }
  })
  await entered.promise

  manager.recordEvent(child.id, { type: 'reasoning', roundId: 'r1', content: 'Смотрю ' })
  manager.recordEvent(child.id, { type: 'reasoning', roundId: 'r1', content: 'файлы.' })
  manager.recordEvent(child.id, { type: 'tool_call_stream', roundId: 'r1', callId: 'c1', toolName: 'read_file', argsDelta: '{"path":' })
  manager.recordEvent(child.id, { type: 'tool_call_stream', roundId: 'r1', callId: 'c1', toolName: 'read_file', argsDelta: '"a.ts"}' })
  manager.recordEvent(child.id, { type: 'tool_start', roundId: 'r1', callId: 'c1', toolName: 'read_file', args: { path: 'a.ts' } })
  manager.recordEvent(child.id, { type: 'tool_result', callId: 'c1', result: 'ok' })
  manager.recordEvent(child.id, { type: 'history', messages: [{ role: 'user', content: 'secret' }] })
  manager.recordEvent(child.id, { type: 'token', roundId: 'r2', content: 'Привет' })
  manager.recordEvent(child.id, { type: 'token', roundId: 'r2', content: ', мир' })

  assert.equal(liveEvents.length, 8)
  const storedBeforeEnd = manager.getEventsForOwner(42, 'chat-a', child.id)
  assert.deepEqual(storedBeforeEnd.map(e => e.type), ['reasoning', 'tool_call_stream', 'tool_start', 'tool_result', 'token'])
  assert.equal(storedBeforeEnd[0].content, 'Смотрю файлы.')
  assert.equal(storedBeforeEnd[1].argsBuffer, '{"path":"a.ts"}')
  assert.equal(storedBeforeEnd[4].content, 'Привет, мир')
  assert.throws(() => manager.getEventsForOwner(99, 'chat-a', child.id), /не найден/i)

  release.resolve()
  await manager.wait({ senderId: 42, sessionId: 'chat-a' }, child.id, 1000)
  const storedAfterEnd = manager.getEventsForOwner(42, 'chat-a', child.id)
  assert.equal(storedAfterEnd.at(-1).type, 'done')
})

test('SubagentManager persists subagents and events across restarts and cleans up on deleteSession', async () => {
  const { SubagentManager } = load('src/main/agent/services/SubagentManager.ts')
  const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-subagent-store-'))

  try {
    const firstManager = new SubagentManager({ storageDir })
    const doneChild = firstManager.spawn({
      rootRunId: 'root-1',
      senderId: 10,
      sessionId: 'chat-persist',
      role: 'reviewer',
      task: 'Audit auth module',
      run: async ({ id }) => {
        firstManager.recordEvent(id, { type: 'tool_start', roundId: 'r1', callId: 'c1', toolName: 'read_file', args: { path: 'auth.ts' } })
        firstManager.recordEvent(id, { type: 'tool_result', callId: 'c1', result: 'ok' })
        firstManager.recordEvent(id, { type: 'token', roundId: 'r2', content: 'Все проверки пройдены.' })
        return { summary: 'Все проверки пройдены.', rounds: 2, toolCallsCount: 1 }
      }
    })
    await firstManager.wait({ senderId: 10, sessionId: 'chat-persist' }, doneChild.id, 1000)
    await firstManager.flushAll()

    // Simulate app restart with a fresh SubagentManager and a new window senderId (99).
    const restartedManager = new SubagentManager({ storageDir })
    const restoredList = restartedManager.listForOwner(99, 'chat-persist')
    assert.equal(restoredList.length, 1)
    assert.equal(restoredList[0].id, doneChild.id)
    assert.equal(restoredList[0].status, 'completed')
    assert.equal(restoredList[0].summary, 'Все проверки пройдены.')

    const restoredEvents = restartedManager.getEventsForOwner(99, 'chat-persist', doneChild.id)
    assert.deepEqual(restoredEvents.map(event => event.type), ['tool_start', 'tool_result', 'token', 'done'])

    await restartedManager.deleteSession('chat-persist')
    assert.deepEqual(restartedManager.listForOwner(99, 'chat-persist'), [])
    const afterDelete = new SubagentManager({ storageDir })
    assert.deepEqual(afterDelete.listForOwner(99, 'chat-persist'), [])
  } finally {
    await fs.rm(storageDir, { recursive: true, force: true })
  }
})
