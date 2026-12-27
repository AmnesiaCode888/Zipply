const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const Module = require('node:module')
const root = path.resolve(__dirname, '..')
const file = path.join(root, 'verification-test-bundle.cjs')
const mod = new Module(file, module)
mod.filename = file
mod.paths = Module.createRequire(path.join(root, 'package.json')).resolve.paths('esbuild')
const output = require('esbuild').buildSync({ stdin: { contents: `export * from './src/main/agent/core/VerificationEvidence.ts'; export * from './src/main/agent/core/RunVerification.ts'; export * from './src/main/agent/core/PlanProgress.ts'`, resolveDir: root }, bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false })
mod._compile(output.outputFiles[0].text, file)
const { computeWorkspaceSnapshotHash, RunVerification, syncPlanChecks } = mod.exports
const sha = data => crypto.createHash('sha256').update(data).digest('hex')
async function dir(t) {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-verification-'))
  t.after(() => fs.rm(d, { recursive: true, force: true, maxRetries: 3 }))
  return d
}
test('snapshot preserves hash and detects changed dependencies', async t => {
  const d = await dir(t)
  await fs.writeFile(path.join(d, 'a'), 'one')
  await fs.writeFile(path.join(d, 'b'), 'two')
  const hash = await computeWorkspaceSnapshotHash(d)
  assert.equal(hash, 'ws:' + sha(JSON.stringify(['a', sha('one')]) + JSON.stringify(['b', sha('two')])))
  const check = new RunVerification()
  check.observe('terminal', 'call', 'shell', { command: 'npm test', commandCwd: d, scopeHash: hash, workspaceScope: { root: d, paths: [] } }, { result: 'ok', data: { status: 'completed', exitCode: 0 } })
  assert.equal(check.computeStatus(), 'verified')
  await fs.writeFile(path.join(d, 'b'), 'new')
  await check.recheckLiveFiles()
  assert.equal(check.computeStatus(), 'unverified')
  assert.equal(check.toRunChecks()[0].staleReason, 'workspace_changed_after_verify')
  const state = { plan: [{ id: 's', status: 'completed', kind: 'check', evidence: [{ kind: 'check', callId: 'call', outcome: 'ok' }] }] }
  syncPlanChecks(state, check.toRunChecks())
  assert.equal(state.plan[0].status, 'in_progress')
})
test('unavailable snapshots keep command outcome but cannot confirm it', async t => {
  const d = await dir(t)
  for (const [code, status] of [[0, 'unverified'], [1, 'failed']]) {
    const check = new RunVerification()
    const accepted = check.observe('terminal', 'call', 'shell', { command: 'npm test', commandCwd: d, scopeHash: 'ws:unavailable:byte_limit', workspaceScope: { root: d, paths: [] } }, { result: 'exit ' + code, data: { status: 'completed', exitCode: code } })
    assert.equal(accepted, false)
    assert.equal(check.computeStatus(), status)
    assert.equal(check.toRunChecks()[0].passed, code === 0)
    assert.equal(check.toRunChecks()[0].staleReason, 'workspace_snapshot_byte_limit')
  }
})
test('snapshot reports cancellation and reading errors', async t => {
  const d = await dir(t)
  const controller = new AbortController(); controller.abort()
  assert.equal(await computeWorkspaceSnapshotHash(d, [], controller.signal), 'ws:unavailable:cancelled')
  assert.equal(await computeWorkspaceSnapshotHash(path.join(d, 'missing')), 'ws:unavailable:read_error')
})
test('snapshot checks byte limit before hashing file contents', async t => {
  const d = await dir(t)
  const big = path.join(d, 'large')
  const handle = await fs.open(big, 'w'); await handle.truncate(64 * 1024 * 1024 + 1); await handle.close()
  const original = fs.readFile
  let readLarge = false
  fs.readFile = async (...args) => { if (args[0] === big) readLarge = true; return original(...args) }
  try { assert.equal(await computeWorkspaceSnapshotHash(d), 'ws:unavailable:byte_limit'); assert.equal(readLarge, false) }
  finally { fs.readFile = original }
})
test('snapshot reports file count above the limit', async t => {
  const d = await dir(t)
  const paths = Array.from({ length: 5001 }, (_, i) => `missing-${i}`)
  assert.equal(await computeWorkspaceSnapshotHash(d, paths), 'ws:unavailable:file_limit')
})

test('snapshot accepts the exact file and byte limits', async t => {
  const d = await dir(t)
  const big = path.join(d, 'large')
  const handle = await fs.open(big, 'w'); await handle.truncate(64 * 1024 * 1024); await handle.close()
  const paths = Array.from({ length: 4999 }, (_, i) => `missing-${i}`)
  const hash = await computeWorkspaceSnapshotHash(d, paths)
  assert.match(hash, /^ws:[0-9a-f]{64}$/)
  const expected = crypto.createHash('sha256')
  const names = ['large', ...paths].sort((a, b) => a.localeCompare(b))
  const largeHash = sha(Buffer.alloc(64 * 1024 * 1024))
  for (const name of names) expected.update(JSON.stringify([name, name === 'large' ? largeHash : '__MISSING__']))
  assert.equal(hash, 'ws:' + expected.digest('hex'))
})

test('walk reports a file limit when the project itself contains too many files', async t => {
  const d = await dir(t)
  for (let i = 0; i < 5001; i += 100) {
    await Promise.all(Array.from({ length: Math.min(100, 5001 - i) }, (_, n) => fs.writeFile(path.join(d, String(i + n)), '')))
  }
  assert.equal(await computeWorkspaceSnapshotHash(d), 'ws:unavailable:file_limit')
})
