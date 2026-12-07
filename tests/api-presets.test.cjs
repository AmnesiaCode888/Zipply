const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file) {
  const built = buildSync({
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
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('API_PRESETS exposes 15 unique providers/routers plus custom without OpenCode Zen', () => {
  const {
    API_PRESETS,
    getApiPreset,
    matchApiPresetByBaseUrl,
    resolvePresetAuthScheme
  } = load('src/shared/apiPresets.ts')

  const named = API_PRESETS.filter(p => p.id !== 'custom')
  assert.equal(named.length, 15)
  assert.equal(API_PRESETS.length, 16)
  assert.equal(new Set(API_PRESETS.map(p => p.id)).size, 16)
  assert.equal(new Set(named.map(p => p.baseUrl)).size, 15)
  assert.equal(API_PRESETS.some(p => /opencode/i.test(p.id) || /opencode/i.test(p.label)), false)

  const anthropic = getApiPreset('anthropic')
  assert.equal(anthropic.baseUrl, 'https://api.anthropic.com/v1')
  assert.equal(anthropic.defaultApiMode, 'anthropic_messages')
  assert.deepEqual(anthropic.supportedApiModes, ['anthropic_messages'])
  assert.equal(anthropic.supportsEmbeddings, false)
  assert.equal(resolvePresetAuthScheme('anthropic', 'anthropic_messages'), 'anthropic_x_api_key')
  assert.equal(resolvePresetAuthScheme('custom', 'anthropic_messages'), 'anthropic_x_api_key')
  assert.equal(resolvePresetAuthScheme('openrouter', 'chat_completions'), 'bearer')

  assert.equal(matchApiPresetByBaseUrl('https://openrouter.ai/api/v1/'), 'openrouter')
  assert.equal(matchApiPresetByBaseUrl('https://API.ANTHROPIC.COM/v1/'), 'anthropic')
  assert.equal(matchApiPresetByBaseUrl('http://localhost:11434/v1'), 'ollama')
  assert.equal(matchApiPresetByBaseUrl('https://proxy.example.com/v1'), 'custom')
  assert.equal(matchApiPresetByBaseUrl(''), 'custom')
})
