const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function loadStore() {
  const filename = path.resolve('src/renderer/src/services/codeContextStore.ts')
  const code = buildSync({
    entryPoints: [filename],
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

test('codeContextStore deduplicates activation, tracks statusChanged updates, and exposes control helpers', async () => {
  const prevWindow = globalThis.window
  let statusHandler = null
  const activateCalls = []
  const startCalls = []
  const pauseCalls = []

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
            fileCount: 2,
            chunkCount: 4,
            edgeCount: 1,
            embeddedChunkCount: 4,
            pendingEmbeddingCount: 0,
            dbSizeBytes: 4096,
            estimatedTotalBytes: 4096,
            compression: 'standard',
            embeddingMode: 'api',
            lastIndexedAt: Date.now()
          }
        },
        startVectorization: async folder => {
          startCalls.push(folder)
          return {
            workspacePath: folder,
            state: 'indexing',
            vectorState: 'vectorizing',
            fileCount: 2,
            chunkCount: 4,
            edgeCount: 1,
            embeddedChunkCount: 2,
            pendingEmbeddingCount: 2,
            dbSizeBytes: 4096,
            estimatedTotalBytes: 8192,
            compression: 'standard',
            embeddingMode: 'api',
            lastIndexedAt: Date.now()
          }
        },
        pauseVectorization: async folder => {
          pauseCalls.push(folder)
          return {
            workspacePath: folder,
            state: 'ready',
            vectorState: 'paused',
            fileCount: 2,
            chunkCount: 4,
            edgeCount: 1,
            embeddedChunkCount: 2,
            pendingEmbeddingCount: 2,
            dbSizeBytes: 4096,
            estimatedTotalBytes: 8192,
            compression: 'standard',
            embeddingMode: 'api',
            lastIndexedAt: Date.now(),
            canResume: true
          }
        },
        onStatusChanged: cb => {
          statusHandler = cb
          return () => { statusHandler = null }
        }
      }
    }
  }

  try {
    const store = loadStore()
    store.initCodeContextStore()

    const notifications = []
    const unsub = store.subscribeCodeContextStatus(st => notifications.push(st))

    const p1 = store.activateWorkspaceVectorization('D:\\Projects\\App')
    const p2 = store.activateWorkspaceVectorization('D:\\Projects\\App')
    const [r1, r2] = await Promise.all([p1, p2])

    assert.equal(activateCalls.length, 1)
    assert.equal(r1.vectorState, 'ready')
    assert.equal(r2.vectorState, 'ready')
    assert.equal(store.getWorkspaceVectorStatus('d:\\projects\\app').embeddedChunkCount, 4)

    statusHandler({
      workspacePath: 'D:\\Projects\\App',
      state: 'indexing',
      vectorState: 'vectorizing',
      fileCount: 2,
      chunkCount: 4,
      edgeCount: 1,
      embeddedChunkCount: 3,
      pendingEmbeddingCount: 1,
      dbSizeBytes: 5000,
      estimatedTotalBytes: 6000,
      compression: 'standard',
      embeddingMode: 'api',
      lastIndexedAt: Date.now()
    })
    assert.equal(store.getWorkspaceVectorStatus('D:\\Projects\\App').vectorState, 'vectorizing')

    await store.startWorkspaceVectorization('D:\\Projects\\App')
    await store.pauseWorkspaceVectorization('D:\\Projects\\App')
    assert.deepEqual(startCalls, ['D:\\Projects\\App'])
    assert.deepEqual(pauseCalls, ['D:\\Projects\\App'])
    assert.equal(store.getWorkspaceVectorStatus('D:\\Projects\\App').vectorState, 'paused')
    assert.ok(notifications.length >= 3)
    unsub()
  } finally {
    globalThis.window = prevWindow
  }
})
