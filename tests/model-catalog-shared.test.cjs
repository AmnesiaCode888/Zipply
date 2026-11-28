const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file) {
  const built = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file); mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('normalizeOAuthModelsCatalog separates uncensored Zipply models from censored company models', () => {
  const {
    normalizeOAuthModelsCatalog,
    groupCensoredModelsByCompany,
    ZIPPLY_FALLBACK_MODELS
  } = load('src/shared/models.ts')

  const apiItems = [
    {
      id: 'glm-5-3-flash-uncensored',
      display_name: 'Zipply Lite',
      description: 'Быстрая · цензура снята ~на 80%',
      is_default: true,
      reasoning_levels: ['off', 'low', 'high', 'max'],
      default_reasoning_effort: 'low'
    },
    {
      id: 'deepseek-v4-1-flash-1017-uncensored',
      display_name: 'Zipply Pro',
      description: 'Без цензуры (100%)',
      is_default: false,
      reasoning_levels: ['off', 'low', 'high', 'max'],
      default_reasoning_effort: 'low'
    },
    { id: 'openai-gpt-62-astra', display_name: 'OpenAI GPT-6.2 Astra', description: 'Astra', is_default: false, reasoning_levels: ['low', 'medium', 'high'], default_reasoning_effort: 'high' },
    { id: 'openai-gpt-62-sol', display_name: 'GPT-6.2 Sol', description: 'Sol', is_default: false, reasoning_levels: [], default_reasoning_effort: null },
    { id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5', description: 'Sonnet', is_default: false, reasoning_levels: ['off', 'low', 'high', 'max'], default_reasoning_effort: 'high' },
    { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', description: 'Opus', is_default: false, reasoning_levels: ['low', 'high', 'max'], default_reasoning_effort: 'high' },
    { id: 'claude-fable-5-2', display_name: 'Claude Fable 5.2', description: 'Fable', is_default: false, reasoning_levels: [], default_reasoning_effort: null },
    { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon', description: 'Neon', is_default: false, reasoning_levels: ['low', 'medium', 'high', 'xhigh'], default_reasoning_effort: 'high' },
    { id: 'gemini-4-hydrogen', display_name: 'Gemini 4 Hydrogen', description: 'Hydrogen', is_default: false, reasoning_levels: ['low', 'high'], default_reasoning_effort: 'low' },
    { id: 'gemini-4-carbon', display_name: 'Gemini 4 Carbon', description: 'Carbon', is_default: false, reasoning_levels: [], default_reasoning_effort: null },
    { id: 'kimi-k3-1-pro', display_name: 'Kimi K3.1 Pro', description: 'Kimi', is_default: false, reasoning_levels: ['none', 'low', 'high', 'max'], default_reasoning_effort: 'max' },
    { id: 'z-ai-glm-5-3', display_name: 'GLM 5.3', description: 'GLM', is_default: false, reasoning_levels: [], default_reasoning_effort: null },
    { id: 'z-ai-glm-5-3-flash', display_name: 'Z.ai GLM 5.3 Flash', description: 'GLM Flash', is_default: false, reasoning_levels: ['off', 'low', 'high'], default_reasoning_effort: 'low' }
  ]

  const catalog = normalizeOAuthModelsCatalog(apiItems)
  assert.ok(ZIPPLY_FALLBACK_MODELS.every(m => m.censorship === 'uncensored'))

  const uncensored = catalog.filter(m => m.censorship === 'uncensored')
  assert.deepEqual(uncensored.map(m => m.id), [
    'deepseek-v4-1-flash-1017-uncensored',
    'glm-5-3-flash-uncensored',
    'zipply-ultra'
  ])
  assert.equal(uncensored[2].isAvailable, false)

  const groups = groupCensoredModelsByCompany(catalog)
  assert.deepEqual(groups.map(g => g.companyId), ['openai', 'anthropic', 'google', 'moonshot', 'zai'])
  assert.deepEqual(groups.find(g => g.companyId === 'openai').models.map(m => m.id), ['openai-gpt-62-astra', 'openai-gpt-62-sol'])
  assert.deepEqual(groups.find(g => g.companyId === 'anthropic').models.map(m => m.id), ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-2'])
  assert.deepEqual(groups.find(g => g.companyId === 'google').models.map(m => m.id), ['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-carbon'])
  assert.deepEqual(groups.find(g => g.companyId === 'moonshot').models.map(m => m.id), ['kimi-k3-1-pro'])
  assert.deepEqual(groups.find(g => g.companyId === 'zai').models.map(m => m.id), ['z-ai-glm-5-3', 'z-ai-glm-5-3-flash'])

  const kimi = catalog.find(m => m.id === 'kimi-k3-1-pro')
  assert.deepEqual(kimi.reasoningLevels, ['off', 'low', 'high', 'max'])
  const astra = catalog.find(m => m.id === 'openai-gpt-62-astra')
  assert.equal(astra.shortName, 'GPT-6.2 Astra')
  const sonnet = catalog.find(m => m.id === 'claude-sonnet-5-5')
  assert.equal(sonnet.shortName, 'Sonnet 5.5')
  const glmFlash = catalog.find(m => m.id === 'z-ai-glm-5-3-flash')
  assert.equal(glmFlash.shortName, 'GLM 5.3 Flash')
})

test('resolveSupportedReasoningEffort prevents sending unsupported levels and handles empty levels', () => {
  const { resolveSupportedReasoningEffort } = load('src/shared/models.ts')

  assert.equal(
    resolveSupportedReasoningEffort({ reasoningLevels: [], defaultReasoningEffort: null }, 'high'),
    null
  )
  assert.equal(
    resolveSupportedReasoningEffort({ reasoningLevels: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'high' }, 'xhigh'),
    'xhigh'
  )
  assert.equal(
    resolveSupportedReasoningEffort({ reasoningLevels: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'high' }, 'max'),
    'xhigh'
  )
  assert.equal(
    resolveSupportedReasoningEffort({ reasoningLevels: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium' }, 'off'),
    'low'
  )
  assert.equal(
    resolveSupportedReasoningEffort({ reasoningLevels: ['off', 'low', 'high', 'max'], defaultReasoningEffort: 'low' }, 'none'),
    'off'
  )
})

test('getModelContextLength resolves context sizes for OAuth catalog models', () => {
  const { getModelContextLength } = load('src/shared/models.ts')

  assert.equal(getModelContextLength('gemini-4-neon'), 1000000)
  assert.equal(getModelContextLength('gemini-4-hydrogen'), 1000000)
  assert.equal(getModelContextLength('gemini-4-carbon'), 1000000)
  assert.equal(getModelContextLength('claude-sonnet-5-5'), 200000)
  assert.equal(getModelContextLength('claude-opus-5-5'), 200000)
  assert.equal(getModelContextLength('claude-fable-5-2'), 200000)
  assert.equal(getModelContextLength('openai-gpt-62-astra'), 200000)
  assert.equal(getModelContextLength('kimi-k3-1-pro'), 200000)
  assert.equal(getModelContextLength('z-ai-glm-5-3'), 200000)
  assert.equal(getModelContextLength('deepseek-v4-1-flash-1017-uncensored'), 500000)
  assert.equal(getModelContextLength('glm-5-3-flash-uncensored'), 500000)
})

test('resolveCatalogModel maps legacy aliases and falls back safely for unavailable models', () => {
  const { resolveCatalogModel, ZIPPLY_FALLBACK_MODELS } = load('src/shared/models.ts')

  assert.equal(resolveCatalogModel(ZIPPLY_FALLBACK_MODELS, 'pro').id, 'deepseek-v4-1-flash-1017-uncensored')
  assert.equal(resolveCatalogModel(ZIPPLY_FALLBACK_MODELS, 'low').id, 'glm-5-3-flash-uncensored')
  assert.equal(resolveCatalogModel(ZIPPLY_FALLBACK_MODELS, 'zipply-lite').id, 'glm-5-3-flash-uncensored')
  assert.equal(resolveCatalogModel(ZIPPLY_FALLBACK_MODELS, 'zipply-ultra').id, 'deepseek-v4-1-flash-1017-uncensored')
  assert.equal(resolveCatalogModel(ZIPPLY_FALLBACK_MODELS, 'missing-model').id, 'deepseek-v4-1-flash-1017-uncensored')
})
