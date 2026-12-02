const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const { buildSync } = require('esbuild')

function load(file) {
  const built = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external',
    loader: { '.svg': 'dataurl' }
  })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('WorkspaceChangesService creates, previews, and restores multi-turn checkpoints', async () => {
  const { WorkspaceChangesService } = load('src/main/services/changes/WorkspaceChangesService.ts')
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-checkpoints-'))
  const userData = path.join(tmpRoot, 'userdata')
  const workspace = path.join(tmpRoot, 'workspace')
  await fs.mkdir(workspace, { recursive: true })

  const aPath = path.join(workspace, 'a.txt')
  const bPath = path.join(workspace, 'b.txt')
  const cPath = path.join(workspace, 'c.txt')
  const dPath = path.join(workspace, 'd.txt')
  await fs.writeFile(aPath, 'a-initial\n', 'utf8')
  await fs.writeFile(dPath, 'd-initial\n', 'utf8')

  const service = new WorkspaceChangesService(userData, async (absPath) => {
    await fs.rm(absPath, { force: true })
  })
  const sessionId = 'checkpoint-session-1'

  try {
    // Turn 1
    await service.createCheckpoint(sessionId, workspace, 'turn-1')
    await service.capturePreEdit(sessionId, workspace, aPath, 'agent', 'turn-1')
    await fs.writeFile(aPath, 'a-turn-1\n', 'utf8')
    await service.capturePreEdit(sessionId, workspace, bPath, 'agent', 'turn-1')
    await fs.writeFile(bPath, 'b-turn-1\n', 'utf8')

    // Turn 2
    await service.createCheckpoint(sessionId, workspace, 'turn-2')
    await service.capturePreEdit(sessionId, workspace, aPath, 'agent', 'turn-2')
    await fs.writeFile(aPath, 'a-turn-2\n', 'utf8')
    await service.capturePreEdit(sessionId, workspace, cPath, 'agent', 'turn-2')
    await fs.writeFile(cPath, 'c-turn-2\n', 'utf8')
    await service.capturePreEdit(sessionId, workspace, dPath, 'agent', 'turn-2')
    await fs.rm(dPath, { force: true })

    // Preview reverting to turn-2
    const preview2 = await service.previewCheckpoint(sessionId, workspace, 'turn-2')
    assert.equal(preview2.available, true)
    assert.deepEqual(preview2.changedFiles, [
      { path: 'a.txt', action: 'restore' },
      { path: 'c.txt', action: 'delete' },
      { path: 'd.txt', action: 'recreate' }
    ])

    // Restore turn-2
    const result2 = await service.restoreCheckpoint(sessionId, workspace, 'turn-2')
    assert.deepEqual(result2, { restored: 1, deleted: 1, recreated: 1 })

    assert.equal(await fs.readFile(aPath, 'utf8'), 'a-turn-1\n')
    assert.equal(await fs.readFile(bPath, 'utf8'), 'b-turn-1\n')
    await assert.rejects(() => fs.stat(cPath), { code: 'ENOENT' })
    assert.equal(await fs.readFile(dPath, 'utf8'), 'd-initial\n')

    // turn-2 checkpoint should be trimmed after restore, while turn-1 remains
    const afterRestore2 = await service.previewCheckpoint(sessionId, workspace, 'turn-2')
    assert.equal(afterRestore2.available, false)

    const preview1 = await service.previewCheckpoint(sessionId, workspace, 'turn-1')
    assert.equal(preview1.available, true)
    assert.deepEqual(preview1.changedFiles, [
      { path: 'a.txt', action: 'restore' },
      { path: 'b.txt', action: 'delete' }
    ])

    // Delete session cleans up checkpoints
    await service.deleteSession(sessionId)
    const afterDelete = await service.previewCheckpoint(sessionId, workspace, 'turn-1')
    assert.equal(afterDelete.available, false)
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true })
  }
})
