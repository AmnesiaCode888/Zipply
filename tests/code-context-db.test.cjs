const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const { buildSync } = require('esbuild')

function loadDbMod() {
  const filename = path.resolve('src/main/services/context/WorkspaceContextDb.ts')
  const code = buildSync({
    entryPoints: [filename],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    write: false
  }).outputFiles[0].text
  const mod = new Module(filename, module)
  mod.filename = filename
  mod.paths = module.paths
  mod._compile(code, filename)
  return mod.exports
}

test('WorkspaceContextDb supports pending embeddings query, batch updates, clearAllEmbeddings, and closed file inspection', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-db-test-'))
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))

  const dbMod = loadDbMod()
  const dbPath = path.join(tmp, 'test.db')
  const workspacePath = path.join(tmp, 'MyRepo')
  const db = new dbMod.WorkspaceContextDb(dbPath)
  await db.open()
  db.setMeta('workspace_path', workspacePath)
  db.setMeta('last_indexed_at', '123456')
  db.upsertFileAndChunks(
    {
      path: 'a.ts',
      sha256: 'abc',
      mtimeMs: 1,
      sizeBytes: 100,
      language: 'typescript',
      indexedAt: 1000
    },
    [
      {
        id: 'c1',
        filePath: 'a.ts',
        symbolName: 'fn1',
        parentSymbol: null,
        kind: 'function',
        startLine: 1,
        endLine: 3,
        content: 'function fn1() {}',
        signature: 'function fn1()',
        docstring: '',
        contentHash: 'h1',
        tokenCount: 10
      },
      {
        id: 'c2',
        filePath: 'a.ts',
        symbolName: 'fn2',
        parentSymbol: null,
        kind: 'function',
        startLine: 5,
        endLine: 8,
        content: 'function fn2() {}',
        signature: 'function fn2()',
        docstring: '',
        contentHash: 'h2',
        tokenCount: 12
      }
    ]
  )

  assert.equal(typeof db.getPendingEmbeddingChunks, 'function')
  assert.equal(typeof db.getEmbeddingCounts, 'function')
  assert.equal(typeof db.updateChunkEmbeddingsBatch, 'function')
  assert.equal(typeof db.clearAllEmbeddings, 'function')
  assert.equal(typeof db.getDbFileSizeBytes, 'function')

  assert.equal(db.getPendingEmbeddingChunks().length, 2)
  assert.deepEqual(db.getEmbeddingCounts(), { totalChunks: 2, embeddedChunks: 0 })

  const vec1 = new Float32Array([0.6, 0.8])
  db.updateChunkEmbeddingsBatch([{ id: 'c1', embedding: vec1 }])
  assert.equal(db.getPendingEmbeddingChunks().length, 1)
  assert.equal(db.getPendingEmbeddingChunks()[0].id, 'c2')
  assert.deepEqual(db.getEmbeddingCounts(), { totalChunks: 2, embeddedChunks: 1 })

  await db.flush()
  const sizeBytes = await db.getDbFileSizeBytes()
  assert.ok(sizeBytes > 0)
  await db.close()

  const inspected = await dbMod.inspectWorkspaceContextDb(dbPath)
  assert.ok(inspected)
  assert.equal(inspected.workspacePath, workspacePath)
  assert.equal(inspected.projectName, 'MyRepo')
  assert.equal(inspected.chunkCount, 2)
  assert.equal(inspected.embeddedChunkCount, 1)
  assert.equal(inspected.lastIndexedAt, 123456)
  assert.equal(inspected.sizeBytes, sizeBytes)

  const db2 = new dbMod.WorkspaceContextDb(dbPath)
  await db2.open()
  db2.clearAllEmbeddings()
  assert.deepEqual(db2.getEmbeddingCounts(), { totalChunks: 2, embeddedChunks: 0 })
  await db2.close()
})
