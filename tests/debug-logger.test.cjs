const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

function load(file) {
  const code = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  }).outputFiles[0].text
  const filename = path.resolve(file)
  const mod = new Module(filename, module)
  mod.filename = filename
  mod.paths = module.paths
  mod._compile(code, filename)
  return mod.exports
}

test('DebugLogger is disabled by default and writes nothing', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-debug-disabled-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))

  const { DebugLogger } = load('src/main/services/DebugLogger.ts')
  const logger = new DebugLogger()
  logger.init(root, null, { argv: [], env: {} })

  assert.equal(logger.isEnabled(), false)
  logger.log('agent', 'test_event', { hello: 'world' })

  const status = logger.getStatus()
  assert.equal(status.enabled, false)
  assert.equal(status.forcedByFlag, false)
  assert.equal(status.fileCount, 0)
  assert.equal(status.totalBytes, 0)
})

test('DebugLogger enables from AppStorage developerMode, redacts secrets, truncates long values, and clears logs', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-debug-enabled-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))

  const { AppStorage } = load('src/main/services/AppStorage.ts')
  const { DebugLogger } = load('src/main/services/DebugLogger.ts')

  const storage = new AppStorage(root)
  storage.set('zipply_app_settings_v1', JSON.stringify({ developerMode: true }))

  const logger = new DebugLogger()
  logger.init(root, storage, { argv: [], env: {} })
  assert.equal(logger.isEnabled(), true)

  const longText = 'x'.repeat(12000)
  logger.log('llm', 'request', {
    model: 'test/model',
    apiKey: 'sk-secret-12345',
    headers: { Authorization: 'Bearer super-secret-token' },
    nested: { secret: 'hidden', payload: longText }
  }, { sessionId: 'sess-1', runId: 'run-1', level: 'info' })

  const status = logger.getStatus()
  assert.equal(status.enabled, true)
  assert.equal(status.fileCount, 1)
  assert.ok(status.totalBytes > 0)

  const raw = await fs.readFile(status.currentLogFile, 'utf8')
  const lines = raw.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(lines.length, 1)
  assert.equal(lines[0].category, 'llm')
  assert.equal(lines[0].event, 'request')
  assert.equal(lines[0].sessionId, 'sess-1')
  assert.equal(lines[0].runId, 'run-1')
  assert.equal(lines[0].data.apiKey, '[REDACTED]')
  assert.equal(lines[0].data.headers.Authorization, '[REDACTED]')
  assert.equal(lines[0].data.nested.secret, '[REDACTED]')
  assert.ok(lines[0].data.nested.payload.length < 9000)
  assert.ok(lines[0].data.nested.payload.includes('truncated'))

  const cleared = logger.clearLogs()
  assert.equal(cleared.ok, true)
  assert.equal(logger.getStatus().fileCount, 0)
  assert.equal(logger.getStatus().totalBytes, 0)
})

test('DebugLogger respects --debug flag and ZIPPLY_DEBUG env', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-debug-flag-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))

  const { DebugLogger } = load('src/main/services/DebugLogger.ts')

  const loggerFlag = new DebugLogger()
  loggerFlag.init(root, null, { argv: ['zipply.exe', '--debug'], env: {} })
  assert.equal(loggerFlag.isEnabled(), true)
  assert.equal(loggerFlag.getStatus().forcedByFlag, true)

  // Cannot be disabled via setEnabled(false) when forced by CLI flag
  loggerFlag.setEnabled(false)
  assert.equal(loggerFlag.isEnabled(), true)

  const loggerEnv = new DebugLogger()
  loggerEnv.init(root, null, { argv: [], env: { ZIPPLY_DEBUG: '1' } })
  assert.equal(loggerEnv.isEnabled(), true)
  assert.equal(loggerEnv.getStatus().forcedByFlag, true)
})
