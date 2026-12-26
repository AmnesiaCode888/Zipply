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
    const result2 = await service.restoreCheckpoint(sessionId, workspace, 'turn-2', preview2.token)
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

    const result1 = await service.restoreCheckpoint(sessionId, workspace, 'turn-1', preview1.token)
    assert.deepEqual(result1, { restored: 1, deleted: 1, recreated: 0 })
    assert.equal(await fs.readFile(aPath, 'utf8'), 'a-initial\n')
    await assert.rejects(() => fs.stat(bPath), { code: 'ENOENT' })

    // Delete session cleans up checkpoints
    await service.deleteSession(sessionId)
    const afterDelete = await service.previewCheckpoint(sessionId, workspace, 'turn-1')
    assert.equal(afterDelete.available, false)
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true })
  }
})

test('checkpoint confirmation rejects new paths and changed bytes even with identical metadata', async () => {
  const { WorkspaceChangesService } = load('src/main/services/changes/WorkspaceChangesService.ts')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'checkpoint-confirm-'))
  const workspace = path.join(root, 'workspace')
  await fs.mkdir(workspace)
  const a = path.join(workspace, 'a.txt')
  const deleted = []
  const service = new WorkspaceChangesService(path.join(root, 'data'), async p => { deleted.push(p); await fs.rm(p) })
  try {
    await fs.writeFile(a, 'original')
    await service.createCheckpoint('s', workspace, 'c')
    await fs.writeFile(a, 'changed1')
    let preview = await service.previewCheckpoint('s', workspace, 'c')
    await fs.writeFile(path.join(workspace, 'after.txt'), 'new')
    await assert.rejects(() => service.restoreCheckpoint('s', workspace, 'c', preview.token), /предпросмотра/)
    assert.deepEqual(deleted, [])
    preview = await service.previewCheckpoint('s', workspace, 'c')
    const st = await fs.stat(a)
    await fs.writeFile(a, 'changed2')
    await fs.utimes(a, st.atime, st.mtime)
    await assert.rejects(() => service.restoreCheckpoint('s', workspace, 'c', preview.token), /предпросмотра/)
    assert.equal(await fs.readFile(a, 'utf8'), 'changed2')
    assert.deepEqual(deleted, [])
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})

test('unreadable snapshot entries and directories do not cause deletes', async () => {
  const { WorkspaceChangesService } = load('src/main/services/changes/WorkspaceChangesService.ts')
  for (const failure of ['file', 'directory']) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'checkpoint-incomplete-'))
    const workspace = path.join(root, 'workspace')
    const dir = path.join(workspace, 'sub')
    await fs.mkdir(dir, { recursive: true })
    const a = path.join(dir, 'a.txt')
    await fs.writeFile(a, 'original')
    const deleted = []
    const service = new WorkspaceChangesService(path.join(root, 'data'), async p => { deleted.push(p) })
    const originalRead = fs.readFile
    const originalReaddir = fs.readdir
    try {
      fs.readFile = async (...args) => {
        if (failure === 'file' && String(args[0]) === a) throw Object.assign(new Error('EIO'), { code: 'EIO' })
        return originalRead(...args)
      }
      fs.readdir = async (...args) => {
        if (failure === 'directory' && String(args[0]) === dir) throw Object.assign(new Error('EIO'), { code: 'EIO' })
        return originalReaddir(...args)
      }
      await service.createCheckpoint('s', workspace, 'c')
      fs.readFile = originalRead
      fs.readdir = originalReaddir
      const preview = await service.previewCheckpoint('s', workspace, 'c')
      assert.equal(preview.truncated, true)
      assert.deepEqual(preview.changedFiles, [])
      assert.deepEqual(deleted, [])
    } finally {
      fs.readFile = originalRead
      fs.readdir = originalReaddir
      await fs.rm(root, { recursive: true, force: true })
    }
  }
})

test('missing checkpoint blob is reported and checkpoint remains retryable', async () => {
  const { WorkspaceChangesService } = load('src/main/services/changes/WorkspaceChangesService.ts')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'checkpoint-missing-'))
  const workspace = path.join(root, 'workspace')
  await fs.mkdir(workspace)
  const a = path.join(workspace, 'a.txt')
  const service = new WorkspaceChangesService(path.join(root, 'data'), async p => fs.rm(p))
  try {
    await fs.writeFile(a, 'before')
    await service.createCheckpoint('s', workspace, 'c')
    await fs.writeFile(a, 'after')
    const preview = await service.previewCheckpoint('s', workspace, 'c')
    const sessionDir = path.join(root, 'data', 'changes-sessions', 's')
    const store = JSON.parse(await fs.readFile(path.join(sessionDir, 'checkpoints.json'), 'utf8'))
    const hash = store.checkpoints[0].files['a.txt'].blobHash
    const all = await fs.readdir(sessionDir, { recursive: true })
    const blob = all.find(p => p.includes(hash))
    assert.ok(blob)
    await fs.rm(path.join(sessionDir, blob))
    const result = await service.restoreCheckpoint('s', workspace, 'c', preview.token)
    assert.deepEqual(result.skipped, ['a.txt'])
    assert.equal(await fs.readFile(a, 'utf8'), 'after')
    assert.equal((await service.previewCheckpoint('s', workspace, 'c')).available, true)
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})

test('each path is checked again after earlier operations and skipped paths can be retried', async () => {
  const { WorkspaceChangesService } = load('src/main/services/changes/WorkspaceChangesService.ts')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'checkpoint-race-'))
  const workspace = path.join(root, 'workspace')
  await fs.mkdir(workspace)
  const a = path.join(workspace, 'a.txt')
  const b = path.join(workspace, 'b.txt')
  let first = true
  const service = new WorkspaceChangesService(path.join(root, 'data'), async p => {
    await fs.rm(p)
    if (first) { first = false; await fs.writeFile(b, 'external') }
  })
  try {
    await service.createCheckpoint('s', workspace, 'c')
    await fs.writeFile(a, 'a')
    await fs.writeFile(b, 'b')
    const preview = await service.previewCheckpoint('s', workspace, 'c')
    const result = await service.restoreCheckpoint('s', workspace, 'c', preview.token)
    assert.deepEqual(result.skipped, ['b.txt'])
    assert.equal(await fs.readFile(b, 'utf8'), 'external')
    const retry = await service.previewCheckpoint('s', workspace, 'c')
    assert.deepEqual(retry.changedFiles, [{ path: 'b.txt', action: 'delete' }])
    await service.restoreCheckpoint('s', workspace, 'c', retry.token)
    await assert.rejects(() => fs.stat(b), { code: 'ENOENT' })
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})
