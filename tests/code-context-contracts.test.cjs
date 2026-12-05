const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function loadShared() {
  const filename = path.resolve('src/shared/codeContext.ts')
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

test('DEFAULT_CODE_CONTEXT_SETTINGS defaults embeddingMode to api and formatByteSize supports GB', () => {
  const shared = loadShared()
  assert.equal(shared.DEFAULT_CODE_CONTEXT_SETTINGS.embeddingMode, 'api')
  assert.equal(shared.normalizeCodeContextSettings({}).embeddingMode, 'api')

  assert.equal(typeof shared.formatByteSize, 'function')
  assert.equal(shared.formatByteSize(0), '0 Б')
  assert.equal(shared.formatByteSize(512), '512 Б')
  assert.equal(shared.formatByteSize(1536), '1.5 КБ')
  assert.equal(shared.formatByteSize(2 * 1024 * 1024), '2 МБ')
  assert.equal(shared.formatByteSize(1.5 * 1024 * 1024 * 1024), '1.5 ГБ')
  assert.equal(shared.formatByteSize(2.345 * 1024 * 1024 * 1024), '2.35 ГБ')
})
