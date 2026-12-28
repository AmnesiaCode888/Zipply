const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

function load(file) {
  const code = buildSync({
    entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external'
  }).outputFiles[0].text
  const filename = path.resolve(file)
  const mod = new Module(filename, module)
  mod.filename = filename
  mod.paths = module.paths
  mod._compile(code, filename)
  return mod.exports
}

test('storage reports actual settings and chat bytes independently, without scanning workspace files', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-usage-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const { readStorageUsage } = load('src/main/services/StorageUsage.ts')
  assert.deepEqual(await readStorageUsage(root), { settingsBytes: 0, sessionBytes: 0 })
  await fs.mkdir(path.join(root, 'storage'))
  await fs.mkdir(path.join(root, 'sessions', 'index'), { recursive: true })
  await fs.writeFile(path.join(root, 'storage', 'zipply_settings.json'), 'аб')
  await fs.writeFile(path.join(root, 'storage', 'zipply_chat_sessions_v1.json'), '[]')
  await fs.writeFile(path.join(root, 'sessions', 'id.json'), '12345')
  await fs.writeFile(path.join(root, 'sessions', 'index', 'id.json'), 'abc')
  await fs.writeFile(path.join(root, 'sessions', 'tmp.bin'), 'ignored')
  assert.deepEqual(await readStorageUsage(root), { settingsBytes: 4, sessionBytes: 10 })
})

function chat(id, updatedAt) {
  return {
    id, title: id, createdAt: 1, updatedAt,
    messages: [{ id: 'message', role: 'user', content: id }]
  }
}

test('chat migration is repeatable, keeps the newest copy and respects deletion across origins', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-storage-test-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const { AppStorage } = load('src/main/services/AppStorage.ts')
  const { SessionStore } = load('src/main/services/SessionStore.ts')
  const disk = new AppStorage(root)
  const original = JSON.stringify([{ ...chat('disk', 1), agentId: 'retired-profile' }, chat('same', 2)])
  disk.set('zipply_chat_sessions_v1', original)
  assert.throws(() => disk.get('../escape'))

  const store = new SessionStore(root)
  await store.save(chat('same', 3))
  const result = await store.initialize('desktop', JSON.stringify([chat('local', 4), chat('same', 1)]))
  assert.deepEqual(result, { sessions: [chat('local', 4), chat('same', 3), chat('disk', 1)], errors: [] })

  const samePath = path.join(root, 'sessions', 'same.json')
  const sameBefore = await fs.readFile(samePath, 'utf8')
  await store.save(chat('disk', 5))
  assert.equal(await fs.readFile(samePath, 'utf8'), sameBefore)
  await store.remove('disk')
  await assert.rejects(store.save(chat('disk', 6)), /уже удалён/)
  await store.flush()

  assert.equal(disk.get('zipply_chat_sessions_v1').value, original)
  const restarted = new SessionStore(root)
  assert.deepEqual((await restarted.initialize('desktop', JSON.stringify([chat('local', 100)]))).sessions,
    [chat('local', 4), chat('same', 3)])
  assert.deepEqual((await restarted.initialize('development', JSON.stringify([chat('disk', 100), chat('dev', 7)]))).sessions,
    [chat('dev', 7), chat('local', 4), chat('same', 3)])
})

test('a failed migration preserves healthy data and retries after the source is repaired', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-storage-retry-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const { AppStorage } = load('src/main/services/AppStorage.ts')
  const { SessionStore } = load('src/main/services/SessionStore.ts')
  const disk = new AppStorage(root)
  const store = new SessionStore(root)
  disk.set('zipply_chat_sessions_v1', '{')
  await store.save(chat('healthy', 1))

  const failed = await store.initialize('desktop', null)
  assert.deepEqual(failed.sessions, [chat('healthy', 1)])
  assert.equal(failed.errors.length, 1)
  disk.set('zipply_chat_sessions_v1', JSON.stringify([chat('recovered', 2)]))
  assert.deepEqual(await store.initialize('desktop', null), {
    sessions: [chat('recovered', 2), chat('healthy', 1)], errors: []
  })
})

test('slow disk retains only the latest waiting snapshot, flush waits and deletion is a barrier', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-backpressure-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const { SessionStore } = load('src/main/services/SessionStore.ts')
  const store = new SessionStore(root)
  await store.initialize('desktop')
  assert.equal(await store.initialization, undefined)
  const writing = Promise.withResolvers()
  const gate = Promise.withResolvers()
  const writes = []
  const write = store.write.bind(store)
  store.write = async session => {
    writes.push(session.updatedAt)
    writing.resolve()
    await gate.promise
    return write(session)
  }
  const first = store.save(chat('busy', 1))
  await writing.promise
  const rest = Array.from({length: 100}, (_, i) => store.save(chat('busy', i + 2)))
  assert.equal(new Set(rest).size, 1)
  let flushed = false
  const flush = store.flush().then(() => { flushed = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(flushed, false)
  gate.resolve()
  await flush
  assert.deepEqual(writes, [1, 101])
  assert.equal((await store.read('busy')).updatedAt, 101)
  await Promise.all([first, ...rest])
  await Promise.all([store.save(chat('busy', 102)), store.remove('busy'),
    assert.rejects(store.save(chat('busy', 103)), /уже удалён/)])
  assert.equal((await store.read('busy')).deleted, true)
})

test('coalesced save errors propagate to every waiter and allow a fresh attempt', async () => {
  const { SessionStore } = load('src/main/services/SessionStore.ts')
  const store = new SessionStore('unused')
  store.read = async () => undefined
  store.write = async () => { throw new Error('disk full') }
  await Promise.all([1, 2].map(n => assert.rejects(store.save(chat('x', n)), /disk full/)))
  store.write = async session => assert.equal(session.updatedAt, 3)
  await store.save(chat('x', 3))
})

test('renderer backpressure snapshots only the latest dirty state and flushes before close', async () => {
  const { createFeedSaves } = load('src/renderer/src/services/feedSaves.ts')
  const seen = []
  const gate = Promise.withResolvers()
  const done = Promise.withResolvers()
  const item = { n: 0 }
  const queue = createFeedSaves(async x => { seen.push(x.n); await gate.promise }, assert.fail, done.resolve)
  for (let i=0; i<100; i++) { item.n=i; queue.request(item) }
  assert.deepEqual(seen,[0])
  queue.flush()
  gate.resolve()
  await done.promise
  assert.deepEqual(seen,[0,99])
  assert.equal(queue.busy(item),false)
})

test('preview reader deduplicates reads and limits parallel buffers, cache evicts oldest', async () => {
  const { PreviewCache, PreviewReader } = load('src/renderer/src/services/previewCache.ts')
  const cache = new PreviewCache(2)
  cache.set('a','1').set('b','2')
  cache.get('a')
  cache.set('c','3')
  assert.deepEqual([...cache.keys()],['a','c'])
  const reader = new PreviewReader()
  let calls=0, active=0, peak=0
  await Promise.all(Array.from({length:60},(_,i)=>reader.read(String(i%20),async()=>{
    calls++
    peak=Math.max(peak,++active)
    await new Promise(resolve=>setImmediate(resolve))
    active--
    return 'preview'
  })))
  assert.equal(calls,20)
  assert.equal(peak,3)
})
