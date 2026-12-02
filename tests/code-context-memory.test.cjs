const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const { buildSync } = require('esbuild')

const filename = path.resolve('tests/code-context-memory.bundle.cjs')
const bundle = buildSync({
  stdin: {
    contents: `
      export { CodeContextService } from './src/main/services/context/CodeContextService';
      export { Blackboard } from './src/main/agent/core/Blackboard';
      export { ContextSearchTool } from './src/main/agent/tools/context/ContextSearchTool';
      export { ExpandChunkTool } from './src/main/agent/tools/context/ExpandChunkTool';
      export { RecordMemoryTool, SessionRecallTool } from './src/main/agent/tools/context/SessionMemoryTools';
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
const {
  CodeContextService,
  Blackboard,
  ContextSearchTool,
  RecordMemoryTool,
  SessionRecallTool
} = bundled.exports

test('Cross-session memory persists across service restarts and works via unified tools', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-mem-'))
  const userData = path.join(tmp, 'userData')
  const workspace = path.join(tmp, 'workspace')
  await fs.mkdir(workspace, { recursive: true })
  await fs.writeFile(path.join(workspace, 'main.ts'), 'export function boot() { return true }\n')
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))

  const board = new Blackboard()
  const svc1 = new CodeContextService({ userDataDir: userData })

  const recordTool = new RecordMemoryTool(svc1, workspace, 'sess-A')
  const decRes = await recordTool.execute(JSON.stringify({
    kind: 'decision',
    title: 'Use sql.js for context index',
    summary: 'Avoid native C++ addon rebuilds across Windows and Linux',
    tags: ['sqlite', 'architecture']
  }), board)
  assert.equal(decRes.success, true)

  const areaRes = await recordTool.execute(JSON.stringify({
    kind: 'code_area',
    title: 'context-engine',
    paths: ['src/main/services/context/'],
    summary: 'AST chunking, BM25, vector index, and memory'
  }), board)
  assert.equal(areaRes.success, true)

  await svc1.recordSessionEvent(workspace, 'sess-A', 1, 'Implemented CodeContextService core', ['main.ts'])
  await svc1.dispose()

  const svc2 = new CodeContextService({ userDataDir: userData })
  t.after(() => svc2.dispose())

  const recallTool = new SessionRecallTool(svc2, workspace)
  const recallRes = await recallTool.execute(JSON.stringify({ query: 'sql.js context' }), board)
  assert.equal(recallRes.success, true)
  assert.ok(recallRes.formattedContent.includes('Use sql.js for context index'))
  assert.ok(recallRes.formattedContent.includes('context-engine'))

  // Empty query returns latest timeline + decisions
  const timelineRes = await recallTool.execute(JSON.stringify({ limit: 5 }), board)
  assert.ok(timelineRes.formattedContent.includes('Implemented CodeContextService core'))

  const searchTool = new ContextSearchTool(svc2, workspace, 'sess-B')
  const searchRes = await searchTool.execute(JSON.stringify({ query: 'boot' }), board)
  assert.equal(searchRes.success, true)
  assert.ok(searchRes.formattedContent.includes('boot'))
})
