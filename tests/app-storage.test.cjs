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
