const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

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

test('resolveNewChatFolder inherits active project folder and ignores standalone or auto-created workspace folders', () => {
  const { resolveNewChatFolder } = load('src/shared/chatProject.ts')
  assert.equal(typeof resolveNewChatFolder, 'function')

  const projects = new Set(['d:\\projects\\alpha'])
  const hasProjectFolder = folderPath => projects.has(folderPath.toLowerCase())

  assert.equal(resolveNewChatFolder('D:\\Projects\\Alpha', hasProjectFolder), 'D:\\Projects\\Alpha')
  assert.equal(resolveNewChatFolder('C:\\Users\\demo\\Zipply\\workspaces\\chat-1', hasProjectFolder), undefined)
  assert.equal(resolveNewChatFolder(undefined, hasProjectFolder), undefined)
  assert.equal(resolveNewChatFolder('D:\\Projects\\Alpha', undefined), undefined)
})
