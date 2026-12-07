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
    packages: 'external',
    loader: { '.svg': 'dataurl' }
  })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('ProviderSettings migrates legacy openrouter_settings_v1 into guest custom mode and syncs unselected auth bridge', () => {
  const { ProviderSettings } = load('src/main/services/ProviderSettings.ts')
  const emptyValues = new Map()
  const emptyStore = new ProviderSettings({
    get: key => emptyValues.get(key) || '',
    set: (key, value) => emptyValues.set(key, value)
  })
  assert.equal(emptyStore.getStatus().authMode, 'unselected')
  assert.throws(() => emptyStore.getChatConfig(), /Войдите|Свой API/i)

  const legacyValues = new Map()
  legacyValues.set('openrouter_settings_v1', JSON.stringify({
    router: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiMode: 'chat_completions',
    model: 'openai/gpt-4o',
    fastModel: 'openai/gpt-4o-mini',
    classifierModel: 'typesafe/jev-1.14',
    embeddingModel: 'openai/text-embedding-3-small',
    voiceProvider: 'router',
    voiceModel: 'gigaam-v3',
    apiKey: 'legacy-secret'
  }))
  let syncedMode = 'unselected'
  const migrated = new ProviderSettings(
    {
      get: key => legacyValues.get(key) || '',
      set: (key, value) => legacyValues.set(key, value)
    },
    {
      hasTokens: () => false,
      createAuthorizedFetch: () => fetch,
      getState: () => ({ authMode: syncedMode, models: [] }),
      setAuthMode: mode => { syncedMode = mode }
    }
  )
  const status = migrated.getStatus()
  assert.equal(syncedMode, 'guest')
  assert.equal(status.authMode, 'guest')
  assert.equal(status.baseUrl, 'https://openrouter.ai/api/v1')
  assert.equal(status.model, 'openai/gpt-4o')
  assert.equal(status.hasKey, true)
  assert.equal(migrated.getSpeechConfig().voiceModel, 'gigaam-v3')
})

test('ProviderSettings resolves zipply models from /api/code/models cache and preserves guest config separately', async () => {
  const { ProviderSettings } = load('src/main/services/ProviderSettings.ts')
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  const values = new Map()
  const chatCalls = []
  const fakeTransport = async (url, init) => {
    chatCalls.push({ url: String(url), auth: new Headers(init.headers).get('Authorization'), body: JSON.parse(init.body) })
    return Response.json({ choices: [{ message: { content: 'zipply ok' }, finish_reason: 'stop' }] })
  }
  let currentAuthMode = 'zipply'
  const authMock = {
    hasTokens: () => true,
    createAuthorizedFetch: () => async (url, init) => {
      const headers = new Headers(init?.headers)
      headers.set('Authorization', 'Bearer oauth-token-1')
      return fakeTransport(url, { ...init, headers })
    },
    setAuthMode: mode => { currentAuthMode = mode },
    getState: () => ({
      authMode: currentAuthMode,
      sessionStatus: 'authenticated',
      models: [
        {
          id: 'glm-5-3-flash-uncensored',
          display_name: 'Zipply Lite',
          category: 'chat',
          context_length: 65536,
          is_default: true,
          reasoning_levels: ['off', 'low', 'high'],
          default_reasoning_effort: 'low'
        },
        {
          id: 'deepseek-v4-1-flash-1017-uncensored',
          display_name: 'Zipply Pro',
          category: 'chat',
          context_length: 131072,
          reasoning_levels: ['low', 'high', 'max'],
          default_reasoning_effort: 'high'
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
  }

  const store = new ProviderSettings(
    { get: k => values.get(k) || '', set: (k, v) => values.set(k, v) },
    authMock
  )

  const initialZipply = store.getChatConfig()
  assert.equal(initialZipply.authMode, 'zipply')
  assert.equal(initialZipply.baseUrl, 'https://api.zipply.my/api/code')
  assert.equal(initialZipply.model, 'glm-5-3-flash-uncensored')
  assert.equal(initialZipply.classifierModel, 'liquid/d1.3-ultra')
  assert.equal(initialZipply.embeddingModel, 'mongodb/voyage-code-4')
  assert.equal(initialZipply.contextLength, 65536)
  assert.equal(initialZipply.reasoningEffort, 'low')

  store.setActiveModel('deepseek-v4-1-flash-1017-uncensored', 'max')
  const updatedZipply = store.getChatConfig()
  assert.equal(updatedZipply.model, 'deepseek-v4-1-flash-1017-uncensored')
  assert.equal(updatedZipply.contextLength, 131072)
  assert.equal(updatedZipply.reasoningEffort, 'max')

  const chatResult = await ChatService.chat({ ...updatedZipply, stream: false }, [{ role: 'user', content: 'hi' }])
  assert.equal(chatResult.content, 'zipply ok')
  assert.equal(chatCalls[0].url, 'https://api.zipply.my/api/code/chat/completions')
  assert.equal(chatCalls[0].auth, 'Bearer oauth-token-1')
  assert.equal(chatCalls[0].body.reasoning_effort, 'max')

  const savedGuest = store.save({
    authMode: 'guest',
    baseUrl: 'http://localhost:11434/v1/',
    apiMode: 'responses',
    model: 'qwen2.5-coder:32b',
    fastModel: 'qwen2.5:3b',
    classifierModel: 'qwen2.5:3b',
    embeddingModel: 'nomic-embed-text',
    apiKey: ''
  })
  assert.equal(savedGuest.authMode, 'guest')
  assert.equal(savedGuest.baseUrl, 'http://localhost:11434/v1')
  assert.equal(store.getChatConfig().apiMode, 'responses')

  // Switching back to Zipply retains saved customApi snapshot on ProviderStatus
  const backToZipply = store.save({ authMode: 'zipply', model: 'glm-5-3-flash-uncensored' })
  assert.equal(backToZipply.authMode, 'zipply')
  assert.equal(backToZipply.customApi?.baseUrl, 'http://localhost:11434/v1')
  assert.equal(backToZipply.customApi?.model, 'qwen2.5-coder:32b')
  assert.equal(backToZipply.customApi?.apiMode, 'responses')
})

test('ProviderSettings never falls back classifierModel to a chat/fast model when classifier catalog is empty', () => {
  const { ProviderSettings } = load('src/main/services/ProviderSettings.ts')
  const values = new Map()
  const store = new ProviderSettings(
    { get: k => values.get(k) || '', set: (k, v) => values.set(k, v) },
    {
      hasTokens: () => true,
      createAuthorizedFetch: () => fetch,
      getState: () => ({
        authMode: 'zipply',
        sessionStatus: 'authenticated',
        models: [
          {
            id: 'glm-5-3-flash-uncensored',
            display_name: 'Zipply Lite',
            category: 'chat',
            context_length: 65536,
            is_default: true
          }
        ]
      })
    }
  )

  const status = store.getStatus()
  assert.equal(status.fastModel, 'glm-5-3-flash-uncensored')
  assert.equal(status.classifierModel, 'liquid/d1.3-ultra')
  assert.notEqual(status.classifierModel, status.fastModel)
})

test('ProviderSettings imports models from guest OpenAI-compatible /models endpoint with cybersec and categories', async () => {
  const { ProviderSettings } = load('src/main/services/ProviderSettings.ts')
  const values = new Map()
  const authCalls = []
  const store = new ProviderSettings(
    { get: k => values.get(k) || '', set: (k, v) => values.set(k, v) },
    undefined,
    async (url, init) => {
      authCalls.push({ url: String(url), auth: new Headers(init?.headers).get('Authorization') })
      return Response.json({
        object: 'list',
        data: [
          {
            id: 'glm-5-3-flash-uncensored',
            display_name: 'GLM 5.3 Flash Uncensored',
            description: 'Abliterated cybersecurity coding model',
            category: 'chat',
            is_cybersecurity: true,
            is_default: true,
            context_length: 1048576,
            reasoning_efforts: ['low', 'high', 'max'],
            default_reasoning_effort: 'high'
          },
          {
            id: 'liquid/d1.3-ultra',
            display_name: 'LiquidAI: d1.3-ultra',
            category: 'classifier',
            context_length: 65536
          },
          {
            id: 'mongodb/voyage-code-4',
            display_name: 'VoyageAI: voyage-code-4',
            category: 'embeddings',
            context_length: 32000
          }
        ]
      })
    }
  )

  store.save({
    authMode: 'guest',
    baseUrl: 'https://router.zipply.my/v1',
    model: 'gpt-4.1',
    apiKey: 'sk-guest-test'
  })

  const imported = await store.importGuestModels()
  assert.equal(authCalls[0].url, 'https://router.zipply.my/v1/models')
  assert.equal(authCalls[0].auth, 'Bearer sk-guest-test')
  assert.equal(imported.models?.length, 3)
  assert.equal(imported.model, 'glm-5-3-flash-uncensored')
  assert.equal(imported.classifierModel, 'liquid/d1.3-ultra')
  assert.equal(imported.embeddingModel, 'mongodb/voyage-code-4')
  const cyber = imported.models?.find(m => m.id === 'glm-5-3-flash-uncensored')
  assert.equal(cyber?.is_cybersecurity, true)
  assert.deepEqual(cyber?.reasoning_levels, ['low', 'high', 'max'])
  const chatCfg = store.getChatConfig()
  assert.equal(chatCfg.contextLength, 1048576)
  assert.equal(chatCfg.reasoningEffort, 'high')
})

test('ProviderSettings skips locked models when resolving default or saved Zipply model', () => {
  const { ProviderSettings } = load('src/main/services/ProviderSettings.ts')
  const values = new Map()
  const store = new ProviderSettings(
    { get: k => values.get(k) || '', set: (k, v) => values.set(k, v) },
    {
      hasTokens: () => true,
      createAuthorizedFetch: () => fetch,
      getState: () => ({
        authMode: 'zipply',
        sessionStatus: 'authenticated',
        models: [
          {
            id: 'openai-gpt-62-astra',
            display_name: 'GPT-6.2 Astra',
            category: 'chat',
            context_length: 1050000,
            is_default: true,
            is_allowed: false,
            is_locked: true,
            required_plan_id: 'pro',
            required_plan_name: 'Pro',
            lock_reason: 'Доступно на тарифе Pro и выше'
          },
          {
            id: 'glm-5-3-flash-uncensored',
            display_name: 'GLM 5.3 Flash Uncensored',
            category: 'chat',
            context_length: 1048576,
            is_allowed: true,
            is_locked: false
          }
        ]
      })
    }
  )

  store.setActiveModel('openai-gpt-62-astra', 'high')
  const status = store.getStatus()
  assert.equal(status.model, 'glm-5-3-flash-uncensored')
  const cfg = store.getChatConfig()
  assert.equal(cfg.model, 'glm-5-3-flash-uncensored')
})

test('ProviderSettings isolates keys, apiMode, and models across presets and supports Anthropic headers on /models', async () => {
  const { ProviderSettings } = load('src/main/services/ProviderSettings.ts')
  const values = new Map()
  const fetchCalls = []
  const store = new ProviderSettings(
    { get: k => values.get(k) || '', set: (k, v) => values.set(k, v) },
    undefined,
    async (url, init) => {
      const headers = new Headers(init?.headers)
      fetchCalls.push({
        url: String(url),
        auth: headers.get('Authorization'),
        xApiKey: headers.get('x-api-key'),
        anthropicVersion: headers.get('anthropic-version')
      })
      return Response.json({
        data: [
          { id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' },
          { id: 'claude-haiku-4-5', display_name: 'Claude Haiku 4.5' }
        ]
      })
    }
  )

  const orStatus = store.save({
    authMode: 'guest',
    presetId: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiMode: 'chat_completions',
    apiKey: 'sk-or-secret',
    model: 'anthropic/claude-sonnet-4'
  })
  assert.equal(orStatus.presetId, 'openrouter')
  assert.equal(orStatus.hasKey, true)

  const antStatus = store.save({
    authMode: 'guest',
    presetId: 'anthropic',
    apiKey: 'sk-ant-secret',
    model: 'claude-sonnet-4-5'
  })
  assert.equal(antStatus.presetId, 'anthropic')
  assert.equal(antStatus.baseUrl, 'https://api.anthropic.com/v1')
  assert.equal(antStatus.apiMode, 'anthropic_messages')
  assert.equal(antStatus.embeddingModel, '')
  assert.equal(antStatus.hasKey, true)
  assert.equal(antStatus.customApi?.presetProfiles?.openrouter?.hasKey, true)
  assert.equal(antStatus.customApi?.presetProfiles?.openrouter?.model, 'anthropic/claude-sonnet-4')

  const importedAnt = await store.importGuestModels(undefined, undefined, 'anthropic')
  assert.equal(fetchCalls[0].url, 'https://api.anthropic.com/v1/models')
  assert.equal(fetchCalls[0].auth, null)
  assert.equal(fetchCalls[0].xApiKey, 'sk-ant-secret')
  assert.equal(fetchCalls[0].anthropicVersion, '2023-06-01')
  assert.equal(importedAnt.models?.length, 2)

  // Switch back to OpenRouter without passing apiKey -> OpenRouter key and model are preserved
  const backToOr = store.save({
    authMode: 'guest',
    presetId: 'openrouter',
    model: 'anthropic/claude-sonnet-4'
  })
  assert.equal(backToOr.presetId, 'openrouter')
  assert.equal(backToOr.baseUrl, 'https://openrouter.ai/api/v1')
  assert.equal(backToOr.hasKey, true)
  assert.equal(store.getChatConfig().apiKey, 'sk-or-secret')
  assert.equal(store.getChatConfig().presetId, 'openrouter')

  // Switch back to Anthropic without passing apiKey -> Anthropic key and imported models remain intact
  const backToAnt = store.save({
    authMode: 'guest',
    presetId: 'anthropic',
    model: 'claude-sonnet-4-5'
  })
  assert.equal(backToAnt.hasKey, true)
  assert.equal(backToAnt.models?.length, 2)
  assert.equal(store.getChatConfig().apiKey, 'sk-ant-secret')
  assert.equal(store.getChatConfig().apiMode, 'anthropic_messages')
})
