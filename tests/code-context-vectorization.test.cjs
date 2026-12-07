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

test('CodeContextService vectorizes on project open, stays silent on repeat open and incremental file edits, and reports storage stats', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-vec-prog-'))
  const userData = path.join(tmp, 'userData')
  const workspace = path.join(tmp, 'MyProject')
  await createSampleWorkspace(workspace, 4)
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))

  const { CodeContextService } = loadContextService()

  const mockEmbedder = {
    isAvailable: mode => mode !== 'disabled',
    getUnavailableReason: () => null,
    getModelInfo: () => ({ model: 'text-embedding-3-small', estimatedDimension: 4 }),
    async embed(texts, mode) {
      if (mode === 'disabled') return null
      return texts.map(() => normalizeVector([1, 0, 0, 0]))
    },
    async embedWithProgress(texts, mode, options = {}) {
      if (mode === 'disabled') return { completedCount: 0, dimension: 0 }
      const batchSize = options.batchSize || 2
      let completedCount = 0
      for (let i = 0; i < texts.length; i += batchSize) {
        if (options.signal?.aborted) return { completedCount, dimension: 4, aborted: true }
        const slice = texts.slice(i, i + batchSize).map((_, idx) => normalizeVector([1, idx + 1, 0, 0]))
        await options.onBatch?.(i, slice)
        completedCount += slice.length
      }
      return { completedCount, dimension: 4 }
    }
  }

  const service = new CodeContextService({
    userDataDir: userData,
    embeddingClient: mockEmbedder,
    embeddingBatchSize: 2
  })
  t.after(() => service.dispose())

  // 1. Opening a brand-new project emits vectorizing with surfaceInHeader: true and finishes cleanly
  const openEvents = []
  const unsubOpen = service.onStatusChanged(st => openEvents.push({
    vectorState: st.vectorState,
    surfaceInHeader: st.surfaceInHeader,
    embedded: st.embeddedChunkCount
  }))
  const initialStatus = await service.activateWorkspace(workspace)
  unsubOpen()

  assert.equal(initialStatus.state, 'ready')
  assert.equal(initialStatus.vectorState, 'ready')
  assert.equal(initialStatus.surfaceInHeader, false)
  assert.equal(initialStatus.pendingEmbeddingCount, 0)
  assert.equal(initialStatus.embeddedChunkCount, initialStatus.chunkCount)
  assert.ok(openEvents.some(e => e.vectorState === 'vectorizing' && e.surfaceInHeader === true))

  // 2. Re-opening an already-vectorized project checks without emitting vectorizing or header status
  const repeatEvents = []
  const unsubRepeat = service.onStatusChanged(st => repeatEvents.push({
    vectorState: st.vectorState,
    surfaceInHeader: st.surfaceInHeader
  }))
  const repeatStatus = await service.activateWorkspace(workspace)
  unsubRepeat()
  assert.equal(repeatStatus.vectorState, 'ready')
  assert.equal(repeatStatus.surfaceInHeader, false)
  assert.deepEqual(repeatEvents, [])

  // 3. Adding a new file via targeted watcher update vectorizes in background with surfaceInHeader: false
  await fs.writeFile(
    path.join(workspace, 'src', 'added.ts'),
    'export function newlyAddedFeature(): number {\n  return 42;\n}\n'
  )
  const fileEditEvents = []
  const unsubEdit = service.onStatusChanged(st => fileEditEvents.push({
    vectorState: st.vectorState,
    surfaceInHeader: st.surfaceInHeader
  }))
  const silentStatus = await service.reindex(workspace, { targetRelPaths: ['src/added.ts'], silent: true })
  unsubEdit()

  assert.equal(silentStatus.vectorState, 'ready')
  assert.equal(silentStatus.surfaceInHeader, false)
  assert.equal(silentStatus.fileCount, 5)
  assert.equal(silentStatus.embeddedChunkCount, silentStatus.chunkCount)
  assert.ok(fileEditEvents.every(e => e.surfaceInHeader === false))

  // 4. Adding a file while outside project and returning via activateWorkspace surfaces header vectorization again
  await fs.writeFile(
    path.join(workspace, 'src', 'external.ts'),
    'export function externalChange(): string {\n  return "updated";\n}\n'
  )
  const returnEvents = []
  const unsubReturn = service.onStatusChanged(st => returnEvents.push({
    vectorState: st.vectorState,
    surfaceInHeader: st.surfaceInHeader
  }))
  const returnStatus = await service.activateWorkspace(workspace)
  unsubReturn()

  assert.equal(returnStatus.vectorState, 'ready')
  assert.equal(returnStatus.fileCount, 6)
  assert.ok(returnEvents.some(e => e.vectorState === 'vectorizing' && e.surfaceInHeader === true))

  const stats = await service.getStorageStats()
  assert.equal(stats.workspaceCount, 1)
  assert.ok(stats.totalBytes > 0)
  assert.equal(stats.workspaces[0].workspacePath, path.resolve(workspace))
  assert.equal(stats.workspaces[0].projectName, 'MyProject')
  assert.equal(stats.workspaces[0].embeddedChunkCount, returnStatus.chunkCount)

  // Per-item deletion by dbFileName removes only that database
  const dbName = stats.workspaces[0].dbFileName
  const clearOne = await service.clearCache(undefined, dbName)
  assert.equal(clearOne.ok, true)
  assert.equal(clearOne.removedFiles, 1)
  const afterClear = await service.getStorageStats()
  assert.equal(afterClear.workspaceCount, 0)
  await assert.rejects(service.clearCache(undefined, '../evil.db'), /Некорректное имя файла/)
})

test('CodeContextService degrades gracefully without API key in auto mode, never blocks on awaiting_confirmation, and detects model changes', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-vec-auto-'))
  const userData = path.join(tmp, 'userData')
  const workspace = path.join(tmp, 'LargeProject')
  await createSampleWorkspace(workspace, 4)
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))

  const { CodeContextService } = loadContextService()

  let hasKey = false
  let failNext = false
  let modelName = 'text-embedding-3-small'
  const dynamicEmbedder = {
    isAvailable: mode => mode !== 'disabled' && hasKey,
    getUnavailableReason: mode => (mode === 'disabled' || hasKey ? null : 'Укажите API-ключ роутера'),
    getModelInfo: () => ({ model: modelName, estimatedDimension: modelName === 'text-embedding-3-large' ? 8 : 4 }),
    async embed(texts) {
      const dim = modelName === 'text-embedding-3-large' ? 8 : 4
      return texts.map(() => normalizeVector(Array.from({ length: dim }, (_, i) => (i === 0 ? 1 : 0))))
    },
    async embedWithProgress(texts, mode, options = {}) {
      if (!hasKey || mode === 'disabled') return { completedCount: 0, dimension: 0 }
      if (failNext) return { completedCount: 0, dimension: 0, error: 'HTTP 429 limit' }
      const dim = modelName === 'text-embedding-3-large' ? 8 : 4
      const vecs = texts.map(() => normalizeVector(Array.from({ length: dim }, (_, i) => (i === 0 ? 1 : 0))))
      await options.onBatch?.(0, vecs)
      return { completedCount: vecs.length, dimension: dim }
    }
  }

  const service = new CodeContextService({
    userDataDir: userData,
    embeddingClient: dynamicEmbedder
  })
  t.after(() => service.dispose())

  // 1. Missing key in default 'auto' mode finishes quietly as 'ready' (no error state, no awaiting_confirmation)
  const noKeyStatus = await service.activateWorkspace(workspace)
  assert.equal(noKeyStatus.state, 'ready')
  assert.equal(noKeyStatus.vectorState, 'ready')
  assert.equal(noKeyStatus.surfaceInHeader, false)
  assert.ok(noKeyStatus.chunkCount > 3)
  assert.equal(noKeyStatus.embeddedChunkCount, 0)

  // 2. Key becomes available, API returns 429 during batch -> surfaces diagnostic error without header popup
  hasKey = true
  failNext = true
  const errStatus = await service.activateWorkspace(workspace)
  assert.equal(errStatus.vectorState, 'error')
  assert.equal(errStatus.surfaceInHeader, false)
  assert.match(errStatus.lastError || '', /429/)

  // 3. Re-entering project when API recovers auto-vectorizes automatically without confirmation buttons
  failNext = false
  const okStatus = await service.activateWorkspace(workspace)
  assert.equal(okStatus.vectorState, 'ready')
  assert.equal(okStatus.surfaceInHeader, false)
  assert.equal(okStatus.embeddedChunkCount, okStatus.chunkCount)
  assert.equal(okStatus.embeddingModel, 'text-embedding-3-small')

  // 4. Switch embedding model -> invalidates stale vectors and re-vectorizes cleanly
  modelName = 'text-embedding-3-large'
  const reembeddedStatus = await service.activateWorkspace(workspace)
  assert.equal(reembeddedStatus.vectorState, 'ready')
  assert.equal(reembeddedStatus.embeddingModel, 'text-embedding-3-large')
  assert.equal(reembeddedStatus.embeddingDim, 8)
  assert.equal(reembeddedStatus.embeddedChunkCount, reembeddedStatus.chunkCount)
})

test('EmbeddingProvider reports unavailable without HTTP calls for presets without embeddings support', () => {
  const filename = path.resolve('src/main/services/context/EmbeddingProvider.ts')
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
  const { EmbeddingProvider } = mod.exports

  const antEmbedder = new EmbeddingProvider(() => ({
    authMode: 'guest',
    presetId: 'anthropic',
    apiMode: 'anthropic_messages',
    baseUrl: 'https://api.anthropic.com/v1',
    embeddingModel: ''
  }))
  assert.equal(antEmbedder.isAvailable('enabled'), false)
  assert.match(antEmbedder.getUnavailableReason('enabled') || '', /Anthropic|эмбеддинг/i)

  const groqEmbedder = new EmbeddingProvider(() => ({
    authMode: 'guest',
    presetId: 'groq',
    apiMode: 'chat_completions',
    baseUrl: 'https://api.groq.com/openai/v1',
    embeddingModel: 'nomic'
  }))
  assert.equal(groqEmbedder.isAvailable('enabled'), false)
  assert.match(groqEmbedder.getUnavailableReason('enabled') || '', /Groq/i)
})
