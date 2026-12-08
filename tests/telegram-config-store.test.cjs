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

const mockCodec = {
  isEncryptionAvailable: () => true,
  encryptString: (v) => Buffer.from(v, 'utf8'),
  decryptString: (b) => b.toString('utf8')
}

test('TelegramConfigStore stores token in SecretStore and paired users in AppStorage', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-tg-store-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const { AppStorage } = load('src/main/services/AppStorage.ts')
  const { SecretStore } = load('src/main/services/SecretStore.ts')
  const { TelegramConfigStore } = load('src/main/services/telegram/TelegramConfigStore.ts')

  const storage = new AppStorage(root)
  const secrets = new SecretStore(root, mockCodec)
  const store = new TelegramConfigStore(storage, secrets)

  assert.equal(store.hasToken(), false)
  store.setToken('123456:ABC-DEF')
  assert.equal(store.hasToken(), true)
  assert.equal(store.getToken(), '123456:ABC-DEF')

  const pair = store.generatePairingCode(60_000)
  assert.equal(pair.code.length, 6)
  assert.equal(store.consumePairingCode('WRONG', { userId: 42, chatId: 42 }), false)
  assert.equal(store.consumePairingCode(pair.code, { userId: 42, chatId: 42, username: 'alice' }), true)
  // One-time use
  assert.equal(store.consumePairingCode(pair.code, { userId: 99, chatId: 99 }), false)
  assert.equal(store.isPaired(42), true)

  store.setUserActiveSession(42, 'sess_1', '/proj/a')
  const reloaded = new TelegramConfigStore(storage, secrets)
  assert.equal(reloaded.getPairedUser(42)?.activeSessionId, 'sess_1')
  assert.equal(reloaded.getPairedUser(42)?.activeFolderPath, '/proj/a')

  reloaded.unlinkUser(42)
  assert.equal(reloaded.isPaired(42), false)
})
