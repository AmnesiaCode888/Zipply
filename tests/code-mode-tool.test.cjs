const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const fs = require('node:fs/promises')
const os = require('node:os')

function load(file) {
  const result = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(result.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('CodeModeTool batches read-only tool calls in one execution and enforces sandbox isolation', async () => {
  const { CodeModeTool } = load('src/main/agent/tools/CodeModeTool.ts')
  const { ReadFileTool } = load('src/main/agent/tools/ReadFileTool.ts')
  const { GrepFilesTool } = load('src/main/agent/tools/GrepFilesTool.ts')
  const { WriteFileTool } = load('src/main/agent/tools/WriteFileTool.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-codemode-'))
  try {
    await fs.writeFile(path.join(dir, 'a.ts'), 'export const alpha = 10\n')
    await fs.writeFile(path.join(dir, 'b.ts'), 'export const beta = 20\n')

    const board = new Blackboard()
    board.setArtifact('config', { workspacePath: dir, accessMode: 'confirm' }, false)
    board.setArtifact('readFileHashes', new Map(), false)
    board.setArtifact('parentAgentTools', [new ReadFileTool(), new GrepFilesTool(), new WriteFileTool()], false)

    const tool = new CodeModeTool()

    // 1. Batch multiple read/grep calls inside one round
    const batchRes = await tool.execute(JSON.stringify({
      code: `
        const hits = await tools.grep_files({ pattern: 'export const' });
        const a = await tools.read_file({ path: 'a.ts' });
        const b = await tools.read_file({ path: 'b.ts' });
        return { hitsFound: hits.includes('alpha') && hits.includes('beta'), hasA: a.includes('10'), hasB: b.includes('20') };
      `
    }), board)
    assert.equal(batchRes.success, true)
    const parsed = JSON.parse(batchRes.formattedContent)
    assert.deepEqual(parsed, { hitsFound: true, hasA: true, hasB: true })
    assert.equal(batchRes.data.calls, 3)

    // 2. Host globals and escape vectors are blocked
    const escapeRes = await tool.execute(JSON.stringify({
      code: `return typeof process + ':' + typeof require + ':' + typeof fetch;`
    }), board)
    assert.equal(escapeRes.success, true)
    assert.equal(escapeRes.formattedContent, 'undefined:undefined:undefined')

    // 3. Mutating tools are never exposed on the bridge
    const mutRes = await tool.execute(JSON.stringify({
      code: `return typeof tools.write_file;`
    }), board)
    assert.equal(mutRes.success, true)
    assert.equal(mutRes.formattedContent, 'undefined')

    // 4. Loops terminate at the step budget or the wall-clock timeout, whichever comes first
    const loopRes = await tool.execute(JSON.stringify({
      code: `while (true) {}`,
      timeout_ms: 150
    }), board)
    assert.equal(loopRes.error, true)
    assert.match(loopRes.formattedContent, /timed out|exceeded max steps/i)

    const asyncLoopRes = await tool.execute(JSON.stringify({
      code: `while (true) { await Promise.resolve(); }`,
      timeout_ms: 150
    }), board)
    assert.equal(asyncLoopRes.error, true)
    assert.match(asyncLoopRes.formattedContent, /timed out|exceeded max steps/i)

    // 5. Prototype/constructor escapes and host-realm codegen are strictly blocked
    const ctorEscapeRes = await tool.execute(JSON.stringify({
      code: `return tools.read_file.constructor.constructor("return process.version")();`
    }), board)
    assert.equal(ctorEscapeRes.error, true)
    assert.match(ctorEscapeRes.formattedContent, /blocked|constructor/i)

    const promiseCtorRes = await tool.execute(JSON.stringify({
      code: `return Promise.resolve().constructor.constructor("return process.version")();`
    }), board)
    assert.equal(promiseCtorRes.error, true)
    assert.match(promiseCtorRes.formattedContent, /blocked|constructor/i)

    // 6. Circular objects, BigInt, Promise.all, and try/finally rethrow behave safely
    const safeUtilRes = await tool.execute(JSON.stringify({
      code: `
        const c = {};
        c.self = c;
        console.log(c, 42n);
        const [ra, rb] = await Promise.all([
          tools.read_file({ path: 'a.ts' }),
          tools.read_file({ path: 'b.ts' })
        ]);
        let caught = '';
        try {
          try { throw 'boom'; } finally { console.log('fin'); }
        } catch (e) {
          caught = e;
        }
        return { ra: ra.includes('10'), rb: rb.includes('20'), caught };
      `
    }), board)
    assert.equal(safeUtilRes.success, true)
    assert.ok(safeUtilRes.formattedContent.includes('[Circular]'))
    assert.ok(safeUtilRes.formattedContent.includes('42'))
    assert.ok(safeUtilRes.formattedContent.includes('fin'))
    assert.ok(safeUtilRes.formattedContent.includes('boom'))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
