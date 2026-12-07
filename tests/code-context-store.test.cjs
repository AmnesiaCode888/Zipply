const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function loadBundle() {
  const filename = path.resolve('src/renderer/src/services/codeContextStore.ts')
  const code = buildSync({
    stdin: {
      contents: `
        export * from './src/renderer/src/services/codeContextStore';
        export * from './src/renderer/src/services/workspaceContext';
      `,
      resolveDir: process.cwd()
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false
  }).outputFiles[0].text
  const mod = new Module(filename, module)
  mod.filename = filename
  mod.paths = module.paths
  mod._compile(code, filename)
  return mod.exports
}

test('codeContextStore deduplicates activation, ignores non-project folders, and surfaces header vectorization only when active', async () => {
  const prevWindow = globalThis.window
  let statusHandler = null
  const activateCalls = []

  globalThis.window = {
    api: {
      codeContext: {
        activateWorkspace: async folder => {
          activateCalls.push(folder)
          await new Promise(r => setTimeout(r, 15))
          return {
            workspacePath: folder,
            state: 'ready',
            vectorState: 'ready',
            surfaceInHeader: false,
            fileCount: 2,
            chunkCount: 4,
            edgeCount: 1,
            embeddedChunkCount: 4,
            pendingEmbeddingCount: 0,
            dbSizeBytes: 4096,
            estimatedTotalBytes: 4096,
            compression: 'standard',
            embeddingMode: 'auto',
            lastIndexedAt: Date.now()
          }
        },
        getStatus: async folder => ({
          workspacePath: folder,
          state: 'ready',
          vectorState: 'ready',
          surfaceInHeader: false,
          fileCount: 2,
          chunkCount: 4,
          edgeCount: 1,
          embeddedChunkCount: 4,
          pendingEmbeddingCount: 0,
          dbSizeBytes: 4096,
          estimatedTotalBytes: 4096,
          compression: 'standard',
          embeddingMode: 'auto',
          lastIndexedAt: Date.now()
        }),
        onStatusChanged: cb => {
          statusHandler = cb
          return () => { statusHandler = null }
        }
      }
    }
  }

  try {
    const store = loadBundle()
    store.initCodeContextStore()

    const notifications = []
    const unsub = store.subscribeCodeContextStatus(st => notifications.push(st))

    // Scratch non-project folder does NOT trigger activation or header vectorization
    store.setActiveWorkspaceContext({
      sessionId: 's-scratch',
      folderPath: 'C:\\Users\\demo\\Zipply\\workspaces\\s-scratch',
      isProject: false
    })
    assert.equal(activateCalls.length, 0)

    // Parallel calls for same folder deduplicate
    const p1 = store.activateWorkspaceVectorization('D:\\Projects\\App')
    const p2 = store.activateWorkspaceVectorization('D:\\Projects\\App')
    const [r1, r2] = await Promise.all([p1, p2])

    assert.equal(activateCalls.length, 1)
    assert.equal(r1.vectorState, 'ready')
    assert.equal(r2.vectorState, 'ready')
    assert.equal(store.getWorkspaceVectorStatus('d:\\projects\\app').embeddedChunkCount, 4)

    // Header vectorization displays ONLY when surfaceInHeader === true && vectorState === 'vectorizing' && isProject !== false
    const headerStatus = {
      workspacePath: 'D:\\Projects\\App',
      state: 'indexing',
      vectorState: 'vectorizing',
      surfaceInHeader: true,
      fileCount: 20,
      chunkCount: 100,
      edgeCount: 10,
      embeddedChunkCount: 33,
      pendingEmbeddingCount: 67,
      dbSizeBytes: 5000,
      estimatedTotalBytes: 6000,
      compression: 'standard',
      embeddingMode: 'auto',
      lastIndexedAt: Date.now()
    }
    statusHandler(headerStatus)
    assert.equal(store.shouldShowHeaderVectorization(headerStatus, true), true)
    assert.equal(store.shouldShowHeaderVectorization(headerStatus, false), false)
    assert.equal(store.formatHeaderVectorizationText(headerStatus), 'Векторизация… 33%')

    // Silent background file edit must NEVER show header status
    const silentStatus = { ...headerStatus, surfaceInHeader: false }
    statusHandler(silentStatus)
    assert.equal(store.shouldShowHeaderVectorization(silentStatus, true), false)

    // Ready and disabled summaries must never leak BM25 jargon
    assert.equal(store.shouldShowHeaderVectorization({ ...headerStatus, vectorState: 'ready', surfaceInHeader: false }, true), false)
    assert.equal(store.formatVectorStatusSummary({ ...headerStatus, vectorState: 'ready', embeddingMode: 'disabled' }).includes('BM25'), false)
    assert.equal(store.formatVectorStatusSummary(headerStatus).includes('BM25'), false)
    assert.ok(notifications.length >= 2)
    unsub()
  } finally {
    globalThis.window = prevWindow
  }
})
