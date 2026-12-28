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
  assert.equal(ZIPPLY_CODE_API_BASE_URL, 'https://zipply.my/api/code')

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

  const googleProfile = mapUserDtoToProfile({
    id: 'usr_2',
    email: 'g@zipply.my',
    hasTelegramLinked: false,
    hasGoogleLinked: true,
    googleProfile: {
      displayName: 'Google User',
      avatarUrl: 'https://lh3.googleusercontent.com/a/avatar'
    }
  })
  assert.equal(googleProfile?.avatarUrl, 'https://lh3.googleusercontent.com/a/avatar')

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

  const budgetLimits = mapUsageLimitsDtoToSnapshot({
    fiveHours: { spent: 0, reserved: 0, limit: 0, resetsAt: null, remainingApprox: null },
    week: { spent: 20, reserved: 0, limit: 100, resetsAt: '2026-12-13T00:00:00Z', remainingApprox: 80 },
    cycle: { spent: 10, reserved: 0, limit: 100, resetsAt: '2026-12-20T00:00:00Z', remainingApprox: 90 },
    subscription: {
      planId: 'plus-14',
      planName: 'Plus 14d',
      expiresAt: '2026-12-20T00:00:00Z',
      isBudgetPlan: true,
      windows: [
        { window: 'cycle', status: 'active', remainingPercent: 90, usedPercent: 10, resetsAt: '2026-12-20T00:00:00Z' },
        { window: 'week', status: 'active', remainingPercent: 80, usedPercent: 20, resetsAt: '2026-12-13T00:00:00Z' }
      ]
    },
    wallet: { balance: 3.6508784, available: 3.5, reserved: 0.1508784 },
    requiresTelegramLink: false
  })
  assert.equal(budgetLimits.subscription?.isBudgetPlan, true)
  assert.equal(budgetLimits.subscription?.planName, 'Plus 14d')
  assert.equal(budgetLimits.subscription?.windows[1].remainingPercent, 80)
  assert.equal(budgetLimits.wallet?.available, 3.5)
  assert.equal(budgetLimits.wallet?.balance, 3.6508784)

  const models = normalizeCodeModelsResponse({
    object: 'list',
    data: [
      {
        id: 'glm-5-3-flash-uncensored',
        display_name: 'Zipply Lite',
        description: 'Fast model',
        avg_ttft_ms: 1200,
        avg_tokens_per_second: 84.5,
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
  assert.equal(models.length, 1)
  assert.equal(models[0].display_name, 'Zipply Lite')
  assert.equal(models[0].avg_ttft_ms, 1200)
  assert.equal(models[0].avg_tokens_per_second, 84.5)
  assert.equal(models[0].is_default, true)
  assert.deepEqual(models[0].reasoning_levels, ['off', 'low', 'high'])
  assert.equal(models[0].category, 'chat')

  const importedFromRouter = normalizeCodeModelsResponse({
    object: 'list',
    data: [
      {
        id: 'deepseek-v4-1-flash-1017-uncensored',
        display_name: 'DeepSeek: DeepSeek V4.1 Flash 1017 Uncensored',
        description: 'Abliterated cybersecurity model',
        category: 'chat',
        context_length: 128000,
        reasoning_efforts: ['off', 'low', 'high', 'max'],
        default_reasoning_effort: 'low'
      }
    ]
  })
  assert.equal(importedFromRouter.length, 1)
  assert.equal(importedFromRouter[0].display_name, 'DeepSeek V4.1 Flash 1017 Uncensored')
  assert.equal(importedFromRouter[0].context_length, 128000)
  assert.deepEqual(importedFromRouter[0].reasoning_levels, ['off', 'low', 'high', 'max'])
  assert.equal(importedFromRouter[0].description, 'Abliterated cybersecurity model')

  const noCtxNormalized = normalizeCodeModelsResponse({
    object: 'list',
    data: [
      {
        id: 'openai-gpt-62-astra',
        category: 'chat'
      },
      {
        id: 'anthropic-claude-sonnet-5.5',
        display_name: 'Anthropic: Claude Sonnet 5.5',
        category: 'chat',
        context_length: null
      },
      {
        id: 'openai-gpt-62-sol',
        display_name: 'GPT-6.2 Sol',
        category: 'chat',
        is_allowed: false,
        is_locked: true,
        required_plan_id: 'pro',
        required_plan_name: 'Pro',
        lock_reason: 'Доступно на тарифе Pro и выше'
      }
    ]
  })
  assert.equal(noCtxNormalized[0].context_length, 0)
  assert.equal(noCtxNormalized[0].display_name, 'openai-gpt-62-astra')
  assert.equal(noCtxNormalized[1].context_length, 0)
  assert.equal(noCtxNormalized[1].display_name, 'Claude Sonnet 5.5')
  assert.equal(noCtxNormalized[2].is_locked, true)
  assert.equal(noCtxNormalized[2].is_allowed, false)
  assert.equal(noCtxNormalized[2].required_plan_id, 'pro')
  assert.equal(noCtxNormalized[2].required_plan_name, 'Pro')
  assert.equal(noCtxNormalized[2].lock_reason, 'Доступно на тарифе Pro и выше')

  const { isModelLocked, formatModelLockMessage } = load('src/shared/auth.ts')
  assert.equal(isModelLocked(noCtxNormalized[2]), true)
  assert.equal(isModelLocked(noCtxNormalized[1]), false)
  assert.equal(formatModelLockMessage(noCtxNormalized[2]), 'Доступно на тарифе Pro и выше')
  assert.equal(formatModelLockMessage({ is_locked: true, required_plan_name: 'Ultra' }), 'Доступно на тарифе Ultra и выше')
  assert.equal(formatModelLockMessage({ is_locked: true }), 'Недоступно на текущем тарифе')
  assert.equal(formatModelLockMessage(noCtxNormalized[1]), '')
})

test('model brand resolution, local-only STT protocol, and Zipply update endpoint constants', () => {
  const {
    resolveModelBrand,
    formatReasoningLabel,
    formatModelDisplayName,
    formatModelContextCompact,
    getModelContextLength,
    MODEL_CONTEXT_LENGTHS,
    DEFAULT_GUEST_MODELS,
    DEFAULT_ZIPPLY_MODELS,
    REAL_ZIPPLY_FALLBACK_MODELS
  } = load('src/shared/models.ts')
  const { ZIPPLY_UPDATE_API_URL } = load('src/shared/updates.ts')
  const wakeWord = load('src/shared/wakeWord.ts')

  assert.equal(resolveModelBrand('claude-sonnet-5-5', 'anthropic'), 'claude')
  assert.equal(resolveModelBrand('openai-gpt-62-astra', null), 'openai')
  assert.equal(resolveModelBrand('deepseek-v4-1-flash-1017-uncensored'), 'deepseek')
  assert.equal(resolveModelBrand('deepseek-v4-1-flash-1017-uncensored', 'zipply'), 'deepseek')
  assert.equal(resolveModelBrand('glm-5-3-flash-uncensored', 'zipply'), 'zai')
  assert.equal(resolveModelBrand('some-custom-model'), 'other')
  assert.equal(resolveModelBrand('unknown-model', 'zipply'), 'zipply')

  assert.equal(formatModelDisplayName('anthropic-claude-haiku-5.5', 'Anthropic: Claude Haiku 5.5'), 'Claude Haiku 5.5')
  assert.equal(formatModelDisplayName('liquid/d1.3-ultra', 'LiquidAI: d1.3-ultra'), 'd1.3-ultra')
  assert.equal(formatModelDisplayName('deepseek-v4-1-flash-1017-uncensored', 'Zipply Pro'), 'Zipply Pro')
  assert.equal(formatModelDisplayName('custom-e2e-model'), 'custom-e2e-model')

  assert.equal(formatReasoningLabel('off'), 'Выкл')
  assert.equal(formatReasoningLabel('high'), 'High')
  assert.equal(DEFAULT_GUEST_MODELS.voiceModel, 'gigaam-v4')
  assert.equal(DEFAULT_GUEST_MODELS.model, 'z-ai-glm-5.3-flash')
  assert.equal(DEFAULT_GUEST_MODELS.fastModel, 'z-ai-glm-5.3-flash')
  assert.equal(DEFAULT_ZIPPLY_MODELS.model, 'z-ai-glm-5.3-flash')
  assert.equal(DEFAULT_ZIPPLY_MODELS.fastModel, 'z-ai-glm-5.3-flash')
  assert.ok(REAL_ZIPPLY_FALLBACK_MODELS.some(m => m.id === 'z-ai-glm-5.3-flash' && m.is_default === true))
  assert.equal(formatReasoningLabel('xhigh'), 'XHigh')
  assert.equal(formatModelContextCompact(1048576), '1M ctx')
  assert.equal(formatModelContextCompact(65536), '64K ctx')
  assert.equal(formatModelContextCompact(200000), '200K ctx')
  assert.equal(formatModelContextCompact(128000), '128K ctx')
  assert.equal(getModelContextLength('openai-gpt-62-astra', 0), 1050000)
  assert.equal(getModelContextLength('deepseek-deepseek-v4.1-flash-1017', 0), 1048576)
  assert.equal(getModelContextLength('deepseek-deepseek-v4.2-preview', 0), 1000000)
  assert.equal(MODEL_CONTEXT_LENGTHS['zipply-pro'], undefined)
  assert.equal(MODEL_CONTEXT_LENGTHS['zipply-lite'], undefined)
  assert.ok(REAL_ZIPPLY_FALLBACK_MODELS.some(m => m.id === 'glm-5-3-flash-uncensored'))
  assert.ok(!REAL_ZIPPLY_FALLBACK_MODELS.some(m => m.category !== 'chat'))
  assert.ok(!REAL_ZIPPLY_FALLBACK_MODELS.some(m => /^zipply-/.test(m.id)))
  assert.ok(!REAL_ZIPPLY_FALLBACK_MODELS.some(m => /^zipply-1-|^hy-4$/.test(m.id)))
  assert.equal(ZIPPLY_UPDATE_API_URL, 'https://zipply.my/api/oauth/apps/zipply-code/update')
  assert.ok(wakeWord.VOICE_TRANSCRIBE_CHANNEL)
})
