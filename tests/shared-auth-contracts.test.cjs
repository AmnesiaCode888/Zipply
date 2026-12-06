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

test('auth DTO mappers normalize /api/auth/me, /api/auth/me/limits, and /api/code/models', () => {
  const {
    ZIPPLY_OAUTH_CLIENT_ID,
    ZIPPLY_CODE_API_BASE_URL,
    mapUserDtoToProfile,
    mapUsageLimitsDtoToSnapshot,
    normalizeCodeModelsResponse
  } = load('src/shared/auth.ts')

  assert.equal(ZIPPLY_OAUTH_CLIENT_ID, 'zipply-code')
  assert.equal(ZIPPLY_CODE_API_BASE_URL, 'https://api.zipply.my/api/code')

  const profile = mapUserDtoToProfile({
    id: 'usr_1',
    email: 'user@zipply.my',
    hasTelegramLinked: true,
    hasGoogleLinked: false,
    telegramProfile: {
      username: 'zipply_dev',
      displayName: 'Zipply Dev',
      avatarUrl: '/api/auth/me/avatar'
    }
  })
  assert.deepEqual(profile, {
    id: 'usr_1',
    displayName: 'Zipply Dev',
    username: 'zipply_dev',
    email: 'user@zipply.my',
    hasTelegramLinked: true,
    hasGoogleLinked: false,
    avatarUrl: '/api/auth/me/avatar'
  })

  const limits = mapUsageLimitsDtoToSnapshot({
    fiveHours: { spent: 0.4, reserved: 0.1, limit: 2.0, resetsAt: '2026-12-06T22:00:00Z', remainingApprox: 120 },
    week: { spent: 1.5, reserved: 0, limit: 10.0, resetsAt: '2026-12-13T00:00:00Z' },
    active: { planId: 'pro', expiresAt: '2027-01-01T00:00:00Z' },
    averageCostPerRequest: 0.012,
    requiresTelegramLink: false
  })
  assert.equal(limits.fiveHours.spent, 0.4)
  assert.equal(limits.week.limit, 10)
  assert.equal(limits.activePlanId, 'pro')
  assert.equal(limits.requiresTelegramLink, false)

  const models = normalizeCodeModelsResponse({
    object: 'list',
    data: [
      {
        id: 'glm-5-3-flash-uncensored',
        display_name: 'Zipply Lite',
        description: 'Fast model',
        category: 'chat',
        context_length: 65536,
        is_cybersecurity: false,
        icon_key: 'zipply',
        icon_url: null,
        is_default: true,
        reasoning_levels: ['off', 'low', 'high'],
        default_reasoning_effort: 'low'
      },
      {
        id: 'liquid/d1.3-ultra',
        display_name: 'Liquid Classifier',
        category: 'classifier',
        context_length: 65536,
        is_default: true
      },
      {
        id: 'mongodb/voyage-code-4',
        display_name: 'Voyage Code 4',
        category: 'embeddings',
        context_length: 32000,
        is_default: true
      }
    ]
  })
  assert.equal(models.length, 3)
  assert.equal(models[0].is_default, true)
  assert.deepEqual(models[0].reasoning_levels, ['off', 'low', 'high'])
  assert.equal(models[1].category, 'classifier')
  assert.equal(models[2].category, 'embeddings')

  const importedFromRouter = normalizeCodeModelsResponse({
    object: 'list',
    data: [
      {
        id: 'deepseek-v4-1-flash-1017-uncensored',
        display_name: 'DeepSeek V4.1 Flash 1017 Uncensored',
        description: 'Abliterated cybersecurity model',
        category: 'chat',
        is_cybersecurity: true,
        context_length: 1000000,
        reasoning_efforts: ['off', 'low', 'high', 'max'],
        default_reasoning_effort: 'low'
      }
    ]
  })
  assert.equal(importedFromRouter[0].is_cybersecurity, true)
  assert.deepEqual(importedFromRouter[0].reasoning_levels, ['off', 'low', 'high', 'max'])
  assert.equal(importedFromRouter[0].description, 'Abliterated cybersecurity model')
})

test('model brand resolution, local-only STT protocol, and Zipply update endpoint constants', () => {
  const { resolveModelBrand, formatReasoningLabel, DEFAULT_GUEST_MODELS } = load('src/shared/models.ts')
  const { ZIPPLY_UPDATE_API_URL } = load('src/shared/updates.ts')
  const wakeWord = load('src/shared/wakeWord.ts')

  assert.equal(resolveModelBrand('claude-sonnet-5-5', 'anthropic'), 'claude')
  assert.equal(resolveModelBrand('openai-gpt-62-astra', null), 'openai')
  assert.equal(resolveModelBrand('unknown-model', 'zipply'), 'zipply')
  assert.equal(formatReasoningLabel('off'), 'Выкл')
  assert.equal(formatReasoningLabel('high'), 'High')
  assert.equal(DEFAULT_GUEST_MODELS.voiceModel, 'faster-whisper-large-v3-turbo')
  const {
    GUEST_CLASSIFIER_MODEL_PRESETS,
    DEFAULT_ZIPPLY_MODELS,
    REAL_ZIPPLY_FALLBACK_MODELS,
    formatModelContextCompact
  } = load('src/shared/models.ts')
  assert.equal(DEFAULT_GUEST_MODELS.classifierModel, 'typesafe/jev-1.14')
  assert.equal(DEFAULT_ZIPPLY_MODELS.classifierModel, 'liquid/d1.3-ultra')
  assert.deepEqual(GUEST_CLASSIFIER_MODEL_PRESETS, ['typesafe/jev-1.14', 'liquid/d1.3-ultra'])
  assert.equal(formatReasoningLabel('xhigh'), 'XHigh')
  assert.equal(formatModelContextCompact(1048576), '1M ctx')
  assert.equal(formatModelContextCompact(65536), '64K ctx')
  assert.ok(REAL_ZIPPLY_FALLBACK_MODELS.some(m => m.id === 'glm-5-3-flash-uncensored' && m.is_cybersecurity === true))
  assert.ok(REAL_ZIPPLY_FALLBACK_MODELS.some(m => m.id === 'liquid/d1.3-ultra' && m.category === 'classifier'))
  assert.ok(!REAL_ZIPPLY_FALLBACK_MODELS.some(m => /^zipply-1-|^hy-4$/.test(m.id)))
  assert.equal(ZIPPLY_UPDATE_API_URL, 'https://api.zipply.my/api/oauth/apps/zipply-code/update')
  assert.ok(wakeWord.VOICE_TRANSCRIBE_CHANNEL)
})
