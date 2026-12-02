const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file) {
  const built = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external', loader: { '.svg': 'dataurl' } })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('access settings persist for the next request without changing other settings', () => {
  const { loadSettings, saveSettings, toChatConfig } = load('src/renderer/src/services/settingsService.ts')
  const previousWindow = global.window
  const previousStorage = global.localStorage
  const data = new Map()
  const secrets = new Map()
  global.localStorage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) }
  global.window = { api: { secrets: { get: key => ({ value: secrets.get(key) || '' }), set: (key, value) => { secrets.set(key, value); return { ok: true } } } } }
  try {
    const initial = { ...loadSettings(), systemPrompt: 'Custom instruction', autoTitle: false, terminalShell: 'bash' }
    assert.equal(saveSettings(initial), true)
    assert.equal(saveSettings({ ...loadSettings(), accessMode: 'read-only' }), true)
    const config = toChatConfig(loadSettings())
    assert.equal(config.accessMode, 'read-only')
    assert.equal(config.systemPrompt, 'Custom instruction')
    assert.equal(config.terminalShell, 'bash')
    assert.equal(loadSettings().autoTitle, false)
  } finally { global.window = previousWindow; global.localStorage = previousStorage }
})
