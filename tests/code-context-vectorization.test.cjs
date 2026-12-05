const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const { buildSync } = require('esbuild')

function loadContextService() {
  const filename = path.resolve('src/main/services/context/CodeContextService.ts')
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

function loadNormalizer() {
  const filename = path.resolve('src/main/services/context/VectorIndex.ts')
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
  return mod.exports.normalizeVector
}

const normalizeVector = loadNormalizer()

async function createSampleWorkspace(root, fileCount = 4) {
  await fs.mkdir(path.join(root, 'src'), { recursive: true })
  for (let i = 0; i < fileCount; i++) {
    await fs.writeFile(
      path.join(root, 'src', `mod${i}.ts`),
      `export function featureAlpha${i}(x: number): number {\n  return x + ${i};\n}\nexport function helperBeta${i}(): string {\n  return 'ok-${i}';\n}\n`
    )
  }
}

test('CodeContextService streams batch progress, preserves partial vectors on pause/resume, and reports storage stats', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-vec-prog-'))
  const userData = path.join(tmp, 'userData')
  const workspace = path.join(tmp, 'MyProject')
  await createSampleWorkspace(workspace, 4)
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))

  const { CodeContextService } = loadContextService()

  let batchCalls = 0
  let serviceRef
  const mockEmbedder = {
    isAvailable: mode => mode !== 'bm25-only',
    getUnavailableReason: () => null,
    getModelInfo: () => ({ model: 'text-embedding-3-small', estimatedDimension: 4 }),
    async embed(texts, mode) {
      if (mode === 'bm25-only') return null
      return texts.map(() => normalizeVector([1, 0, 0, 0]))
    },
    async embedWithProgress(texts, mode, options = {}) {
      if (mode === 'bm25-only') return { completedCount: 0, dimension: 0 }
      const batchSize = options.batchSize || 2
      let completedCount = 0
      for (let i = 0; i < texts.length; i += batchSize) {
        if (options.signal?.aborted) return { completedCount, dimension: 4, aborted: true }
        batchCalls++
        const slice = texts.slice(i, i + batchSize).map((_, idx) => normalizeVector([1, idx + 1, 0, 0]))
        await options.onBatch?.(i, slice)
        completedCount += slice.length
        if (batchCalls === 1 && serviceRef) {
          // Trigger pause after the first batch completes
          void serviceRef.pauseVectorization(workspace)
          await new Promise(r => setTimeout(r, 15))
        }
      }
      return { completedCount, dimension: 4 }
    }
  }

  const service = new CodeContextService({
    userDataDir: userData,
    embeddingClient: mockEmbedder,
    embeddingBatchSize: 2
  })
  serviceRef = service
  t.after(() => service.dispose())

  const seenStates = []
  service.onStatusChanged(st => seenStates.push({
    state: st.state,
    vectorState: st.vectorState,
    embedded: st.embeddedChunkCount,
    pending: st.pendingEmbeddingCount
  }))

  const pausedStatus = await service.activateWorkspace(workspace)
  assert.equal(pausedStatus.vectorState, 'paused')
  assert.equal(pausedStatus.embeddedChunkCount, 2)
  assert.ok(pausedStatus.pendingEmbeddingCount > 0)
  assert.ok(pausedStatus.dbSizeBytes > 0)
  assert.ok(pausedStatus.estimatedTotalBytes >= pausedStatus.dbSizeBytes)
  assert.ok(seenStates.some(s => s.vectorState === 'vectorizing'))

  // Resume should embed ONLY remaining pending chunks
  const resumedStatus = await service.startVectorization(workspace)
  assert.equal(resumedStatus.vectorState, 'ready')
  assert.equal(resumedStatus.pendingEmbeddingCount, 0)
  assert.equal(resumedStatus.embeddedChunkCount, resumedStatus.chunkCount)

  const stats = await service.getStorageStats()
  assert.equal(stats.workspaceCount, 1)
  assert.ok(stats.totalBytes > 0)
  assert.equal(stats.workspaces[0].workspacePath, path.resolve(workspace))
  assert.equal(stats.workspaces[0].projectName, 'MyProject')
  assert.equal(stats.workspaces[0].embeddedChunkCount, resumedStatus.chunkCount)
})

test('CodeContextService backfills BM25-only project, guards large projects, detects model change, and surfaces API errors', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-vec-guard-'))
  const userData = path.join(tmp, 'userData')
  const workspace = path.join(tmp, 'LargeProject')
  await createSampleWorkspace(workspace, 4)
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))

  const { CodeContextService } = loadContextService()

  // 1. Index while API key is missing in default 'api' mode -> surfaces error while keeping BM25 chunks
  let hasKey = false
  let failNext = false
  let modelName = 'text-embedding-3-small'
  const dynamicEmbedder = {
    isAvailable: mode => mode !== 'bm25-only' && hasKey,
    getUnavailableReason: mode => (mode === 'bm25-only' || hasKey ? null : 'Укажите API-ключ роутера'),
    getModelInfo: () => ({ model: modelName, estimatedDimension: modelName === 'text-embedding-3-large' ? 8 : 4 }),
    async embed(texts) {
      const dim = modelName === 'text-embedding-3-large' ? 8 : 4
      return texts.map(() => normalizeVector(Array.from({ length: dim }, (_, i) => (i === 0 ? 1 : 0))))
    },
    async embedWithProgress(texts, mode, options = {}) {
      if (!hasKey || mode === 'bm25-only') return { completedCount: 0, dimension: 0, error: 'Укажите API-ключ роутера' }
      if (failNext) return { completedCount: 0, dimension: 0, error: 'HTTP 429 limit' }
      const dim = modelName === 'text-embedding-3-large' ? 8 : 4
      const vecs = texts.map(() => normalizeVector(Array.from({ length: dim }, (_, i) => (i === 0 ? 1 : 0))))
      await options.onBatch?.(0, vecs)
      return { completedCount: vecs.length, dimension: dim }
    }
  }

  const service = new CodeContextService({
    userDataDir: userData,
    embeddingClient: dynamicEmbedder,
    autoVectorizeMaxChunks: 3
  })
  t.after(() => service.dispose())

  const noKeyStatus = await service.activateWorkspace(workspace)
  assert.equal(noKeyStatus.state, 'ready')
  assert.equal(noKeyStatus.vectorState, 'error')
  assert.match(noKeyStatus.lastError || '', /API-ключ/)
  assert.ok(noKeyStatus.chunkCount > 3)
  assert.equal(noKeyStatus.embeddedChunkCount, 0)

  // 2. Now key becomes available, but chunkCount > autoVectorizeMaxChunks -> awaiting_confirmation with size estimate
  hasKey = true
  const confirmStatus = await service.activateWorkspace(workspace)
  assert.equal(confirmStatus.vectorState, 'awaiting_confirmation')
  assert.ok(confirmStatus.estimatedTotalBytes > 0)
  assert.equal(confirmStatus.pendingEmbeddingCount, confirmStatus.chunkCount)

  // 3. API error during startVectorization -> vectorState 'error' with message
  failNext = true
  const errStatus = await service.startVectorization(workspace)
  assert.equal(errStatus.vectorState, 'error')
  assert.match(errStatus.lastError || '', /429/)

  // 4. Retry succeeds
  failNext = false
  const okStatus = await service.startVectorization(workspace)
  assert.equal(okStatus.vectorState, 'ready')
  assert.equal(okStatus.embeddedChunkCount, okStatus.chunkCount)
  assert.equal(okStatus.embeddingModel, 'text-embedding-3-small')

  // 5. Switch embedding model -> invalidates old vectors and re-vectorizes
  modelName = 'text-embedding-3-large'
  const reembeddedStatus = await service.activateWorkspace(workspace)
  assert.equal(reembeddedStatus.vectorState, 'ready')
  assert.equal(reembeddedStatus.embeddingModel, 'text-embedding-3-large')
  assert.equal(reembeddedStatus.embeddingDim, 8)
  assert.equal(reembeddedStatus.embeddedChunkCount, reembeddedStatus.chunkCount)
})
