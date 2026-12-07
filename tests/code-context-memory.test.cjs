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
      export { ProjectMemoryTool } from './src/main/agent/tools/context/SessionMemoryTools';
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
  ProjectMemoryTool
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

  const memoryTool1 = new ProjectMemoryTool(svc1, workspace, 'sess-A')
  const decRes = await memoryTool1.execute(JSON.stringify({
    action: 'record_decision',
    title: 'Use sql.js for context index',
    summary: 'Avoid native C++ addon rebuilds across Windows and Linux',
    tags: ['sqlite', 'architecture']
  }), board)
  assert.equal(decRes.success, true)

  const areaRes = await memoryTool1.execute(JSON.stringify({
    action: 'record_area',
    title: 'context-engine',
    paths: ['src/main/services/context/'],
    summary: 'AST chunking, BM25, vector index, and memory'
  }), board)
  assert.equal(areaRes.success, true)

  await svc1.recordSessionEvent(workspace, 'sess-A', 1, 'Implemented CodeContextService core', ['main.ts'])
  await svc1.dispose()

  const svc2 = new CodeContextService({ userDataDir: userData })
  t.after(() => svc2.dispose())

  const memoryTool2 = new ProjectMemoryTool(svc2, workspace, 'sess-B')
  const recallRes = await memoryTool2.execute(JSON.stringify({ action: 'recall', query: 'sql.js context' }), board)
  assert.equal(recallRes.success, true)
  assert.ok(recallRes.formattedContent.includes('Use sql.js for context index'))
  assert.ok(recallRes.formattedContent.includes('context-engine'))

  // Empty query returns latest timeline + decisions
  const timelineRes = await memoryTool2.execute(JSON.stringify({ action: 'recall', limit: 5 }), board)
  assert.ok(timelineRes.formattedContent.includes('Implemented CodeContextService core'))

  // Read-only guard blocks record_* actions
  const roBoard = new Blackboard()
  roBoard.setArtifact('config', { accessMode: 'read-only' }, false)
  const blockedRes = await memoryTool2.execute(JSON.stringify({
    action: 'record_decision',
    title: 'Blocked',
    summary: 'Should fail in read-only'
  }), roBoard)
  assert.equal(blockedRes.success, false)
  assert.equal(blockedRes.error, true)

  const searchTool = new ContextSearchTool(svc2, workspace, 'sess-B')
  const searchRes = await searchTool.execute(JSON.stringify({ query: 'boot' }), board)
  assert.equal(searchRes.success, true)
  assert.ok(searchRes.formattedContent.includes('boot'))

  const relatedRes = await searchTool.execute(JSON.stringify({ action: 'related', target: 'main.ts' }), board)
  assert.equal(relatedRes.success, true)
})
