const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const { buildSync } = require('esbuild')

const filename = path.resolve('tests/code-context-retriever.bundle.cjs')
const bundle = buildSync({
  stdin: {
    contents: `
      export { CodeContextService } from './src/main/services/context/CodeContextService';
      export { normalizeVector } from './src/main/services/context/VectorIndex';
      export { ContextSearchTool } from './src/main/agent/tools/context/ContextSearchTool';
      export { Blackboard } from './src/main/agent/core/Blackboard';
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
  write: false
}).outputFiles[0].text
const bundled = new Module(filename, module)
bundled.filename = filename
bundled.paths = module.paths
bundled._compile(bundle, filename)
const { CodeContextService, normalizeVector, ContextSearchTool, Blackboard } = bundled.exports

function makeMockEmbedder() {
  return {
    isAvailable: mode => mode !== 'bm25-only',
    async embed(texts) {
      return texts.map(text => {
        const lower = text.toLowerCase()
        const v = [
          lower.includes('auth') || lower.includes('token') || lower.includes('login') ? 1 : 0.05,
          lower.includes('database') || lower.includes('sqlite') || lower.includes('query') ? 1 : 0.05,
          lower.includes('render') || lower.includes('button') ? 1 : 0.05
        ]
        return normalizeVector(v)
      })
    }
  }
}

test('CodeContextService indexes, runs hybrid RRF + graph expansion, compresses, expands, and tracks savings', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-ctx-'))
  const userData = path.join(tmp, 'userData')
  const workspace = path.join(tmp, 'workspace')
  await fs.mkdir(path.join(workspace, 'src'), { recursive: true })
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))

  await fs.writeFile(path.join(workspace, 'src', 'cryptoUtils.ts'), `
/** Computes a deterministic token signature */
export function signSessionToken(userId: string): string {
  return 'sig_' + userId
}
`)
  await fs.writeFile(path.join(workspace, 'src', 'authHandler.ts'), `
import { signSessionToken } from './cryptoUtils'

/** Authenticates user and returns signed token */
export function authenticateUserAccount(userId: string): string {
  const line1 = 1
  const line2 = 2
  const line3 = 3
  const line4 = 4
  const line5 = 5
  const line6 = 6
  const line7 = 7
  const line8 = 8
  const line9 = 9
  return signSessionToken(userId) + line1 + line2 + line3 + line4 + line5 + line6 + line7 + line8 + line9
}
`)
  await fs.writeFile(path.join(workspace, 'src', 'uiButton.ts'), `
export function renderPrimaryButton(label: string): string {
  return '<button>' + label + '</button>'
}
`)

  const service = new CodeContextService({
    userDataDir: userData,
    embeddingClient: makeMockEmbedder()
  })
  t.after(() => service.dispose())

  const status = await service.ensureIndexed(workspace)
  assert.equal(status.state, 'ready')
  assert.equal(status.fileCount, 3)
  assert.ok(status.chunkCount >= 3)
  assert.ok(status.edgeCount >= 1)
  assert.equal(status.embeddedChunkCount, status.chunkCount)

  // Search with semantic + camelCase query
  const searchRes = await service.search(workspace, { query: 'authenticate user login', limit: 3, compression: 'standard' }, 'sess-1')
  assert.equal(searchRes.usedVectors, true)
  assert.ok(searchRes.hits.length >= 2)
  assert.equal(searchRes.hits[0].chunk.symbolName, 'authenticateUserAccount')
  // Graph expansion should pull in signSessionToken from cryptoUtils.ts
  assert.ok(searchRes.hits.some(h => h.chunk.symbolName === 'signSessionToken'))
  assert.ok(searchRes.formatted.includes('context_search(action="expand"'))

  // Expand chunk returns full source via unified ContextSearchTool
  const expanded = await service.expandChunk(workspace, [searchRes.hits[0].chunk.id])
  assert.ok(expanded.includes('const line9 = 9'))
  const toolExpand = await new ContextSearchTool(service, workspace, 'sess-1').execute(
    JSON.stringify({ action: 'expand', chunk_id: searchRes.hits[0].chunk.id }),
    new Blackboard()
  )
  assert.equal(toolExpand.success, true)
  assert.ok(toolExpand.formattedContent.includes('const line9 = 9'))

  // Compression level 'max' is shorter than 'off'
  const maxRes = await service.search(workspace, { query: 'authenticateUserAccount', limit: 2, compression: 'max', includeGraph: false }, 'sess-1')
  const offRes = await service.search(workspace, { query: 'authenticateUserAccount', limit: 2, compression: 'off', includeGraph: false }, 'sess-1')
  assert.ok(maxRes.formatted.length < offRes.formatted.length)

  // Token savings recorded
  const savings = await service.getSavings(workspace, 'sess-1')
  assert.ok(savings.totalCalls >= 3)
  assert.ok(savings.baselineTokens > 0)
})
