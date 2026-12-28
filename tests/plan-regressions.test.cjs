const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const { buildSync } = require('esbuild')
const { verifyUploaded } = require('../scripts/release-gate.cjs')
const { selectInstaller } = require('../scripts/verify-installed-upgrade.cjs')

function load(file) {
  const built = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('release gate blocks partial, duplicate, in-progress or altered assets', () => {
  const assets = ['linux', 'windows', 'mac'].map(name => ({ name, state: 'uploaded', digest: 'sha256:' + name, size: 10 }))
  const expected = new Map(assets.map(file => [file.name, file]))
  assert.throws(() => verifyUploaded(expected, assets.slice(0, 2)))
  assert.throws(() => verifyUploaded(expected, [assets[0], assets[1], assets[0]]))
  assert.throws(() => verifyUploaded(expected, [...assets.slice(0, 2), { ...assets[2], state: 'pending' }]))
  assert.throws(() => verifyUploaded(expected, [...assets.slice(0, 2), { ...assets[2], digest: 'changed' }]))
  verifyUploaded(expected, assets)
})

test('upgrade smoke selects an unambiguous installer for each runner', () => {
  const names = ['Zipply-Setup-1-x64.exe', 'Zipply-1-x86_64.AppImage', 'Zipply-mac-1-universal.zip']
  for (const [index, os] of ['win32', 'linux', 'darwin'].entries()) {
    assert.equal(selectInstaller(names, os), names[index])
    assert.equal(selectInstaller([], os), undefined)
    assert.throws(() => selectInstaller([...names, names[index]], os))
  }
})

test('independent drafts survive restart and clearing one does not remove another', () => {
  const { createPersistedComposerDrafts } = load('src/renderer/src/services/composerDrafts.ts')
  const saved = new Map()
  const storage = { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) }
  const store = createPersistedComposerDrafts(storage)
  for (const id of ['one', 'two']) {
    store.save({ id, isDraft: id === 'two' }, { items: [], segments: [{ type: 'text', text: id }] })
  }
  const reopened = createPersistedComposerDrafts(storage)
  assert.equal(reopened.get('one').segments[0].text, 'one')
  assert.equal(reopened.unsentChats()[0].id, 'two')
  reopened.remove('one')
  const final = createPersistedComposerDrafts(storage)
  assert.equal(final.get('one'), undefined)
  assert.equal(final.get('two').segments[0].text, 'two')
})

test('startup summaries omit message bodies and opening one chat loads its complete history', async t => {
  const { SessionStore } = load('src/main/services/SessionStore.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'summary-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const store = new SessionStore(dir)
  await store.initialize('desktop')
  for (let i = 0; i < 100; i++) {
    await store.save({ id: 's' + i, title: 'T', createdAt: 1, updatedAt: i + 1,
      messages: [{ id: 'm', role: 'user', content: 'hello'.repeat(500) }] })
  }
  const fresh = new SessionStore(dir)
  const { sessions, errors } = await fresh.initializeSummaries('desktop')
  assert.deepEqual(errors, [])
  assert.equal(sessions.length, 100)
  assert.ok(sessions.every(session => !('messages' in session)))
  assert.equal((await fresh.loadSession('s33')).messages[0].content.length, 2500)
  assert.ok(JSON.stringify(sessions).length < 25000)
})
