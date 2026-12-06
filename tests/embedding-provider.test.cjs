const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function loadBundled(entryFile) {
  const filename = path.resolve(entryFile)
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

test('EmbeddingProvider requires embeddingModel (no chat model fallback), exposes reasons, and streams batch progress', async () => {
  const { EmbeddingProvider } = loadBundled('src/main/services/context/EmbeddingProvider.ts')
  const { ChatService } = loadBundled('src/main/agent/services/ChatService.ts')

  const missingModel = new EmbeddingProvider(() => ({
    authMode: 'guest',
    baseUrl: 'http://localhost:11434/v1',
    apiKey: 'sk-test',
    model: 'zipply-1-pro',
    embeddingModel: ''
  }))
  assert.equal(missingModel.isAvailable('api'), false)
  assert.match(missingModel.getUnavailableReason('api') || '', /векторизац/i)

  const missingBaseUrl = new EmbeddingProvider(() => ({
    authMode: 'guest',
    baseUrl: '',
    apiKey: '',
    model: 'zipply-1-pro',
    embeddingModel: 'text-embedding-3-small'
  }))
  assert.equal(missingBaseUrl.isAvailable('api'), false)
  assert.match(missingBaseUrl.getUnavailableReason('api') || '', /Base URL/i)

  const zipplyOAuth = new EmbeddingProvider(() => ({
    authMode: 'zipply',
    baseUrl: 'https://api.zipply.my/api/code',
    apiKey: '',
    model: 'glm-5-3-flash-uncensored',
    embeddingModel: 'mongodb/voyage-code-4'
  }))
  assert.equal(zipplyOAuth.isAvailable('api'), true)
  assert.equal(zipplyOAuth.getUnavailableReason('api'), null)

  await assert.rejects(
    ChatService.embed({ model: 'zipply-1-pro', embeddingModel: '' }, 'hello'),
    /модель векторизации/i
  )

  let callIdx = 0
  const batchedCalls = []
  const provider = new EmbeddingProvider(() => ({
    router: 'custom',
    baseUrl: 'http://localhost:11434/v1',
    apiKey: 'sk-test',
    model: 'zipply-1-pro',
    embeddingModel: 'text-embedding-3-large',
    requestTransport: async (_url, init) => {
      callIdx++
      const body = JSON.parse(init.body)
      if (callIdx === 2) {
        return Response.json({ error: { message: 'Temporary rate limit' } }, { status: 429 })
      }
      return Response.json({
        data: body.input.map((_, i) => ({ embedding: [3 + i, 4] }))
      })
    }
  }))

  assert.equal(provider.isAvailable('api'), true)
  assert.equal(provider.getUnavailableReason('api'), null)
  assert.deepEqual(provider.getModelInfo(), {
    model: 'text-embedding-3-large',
    estimatedDimension: 3072
  })

  const res = await provider.embedWithProgress(['a', 'b', 'c'], 'api', {
    batchSize: 2,
    onBatch: (startIndex, vectors) => {
      batchedCalls.push({ startIndex, count: vectors.length })
    }
  })

  assert.deepEqual(batchedCalls, [{ startIndex: 0, count: 2 }])
  assert.equal(res.completedCount, 2)
  assert.equal(res.dimension, 2)
  assert.match(res.error || '', /Temporary rate limit/)
})
