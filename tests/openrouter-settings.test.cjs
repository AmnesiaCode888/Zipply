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

test('Router settings store OpenRouter + custom router URL, 4 model roles, and retain secrets', () => {
  const { OpenRouterSettings } = load('src/main/services/OpenRouterSettings.ts')
  const values = new Map()
  const store = new OpenRouterSettings({
    get: key => values.get(key) || '',
    set: (key, value) => values.set(key, value)
  })

  assert.deepEqual(store.getStatus(), {
    router: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiMode: 'chat_completions',
    model: 'zipply-1-pro',
    fastModel: 'zipply-1-lite',
    classifierModel: 'typesafe/jev-1.14',
    embeddingModel: 'text-embedding-3-small',
    voiceProvider: 'local',
    voiceModel: 'faster-whisper-large-v3-turbo',
    hasKey: false,
    hasTavilyKey: false,
    hasFishAudioKey: false,
    fishAudioVoiceId: '',
    fishAudioEnabled: true
  })
  assert.equal(store.getSpeechConfig().voiceProvider, 'local')
  assert.throws(() => store.getChatConfig(), /API-ключ роутера/)
  assert.throws(() => store.save({ router: 'openrouter', model: 'invalid model id', apiKey: 'fixture-key' }), /ID модели/)
  assert.throws(
    () => store.save({ router: 'custom', baseUrl: 'ftp://example.com', model: 'local-model', apiKey: '' }),
    /Base URL/
  )

  const saved = store.save({
    router: 'openrouter',
    model: ' openai/gpt-4o ',
    fastModel: ' zipply-1-lite ',
    classifierModel: ' typesafe/jev-1.14 ',
    embeddingModel: ' openai/text-embedding-3-small ',
    voiceProvider: 'router',
    voiceModel: ' whisper-1 ',
    apiKey: ' fixture-key ',
    tavilyApiKey: ' tvly-secret ',
    fishAudioApiKey: ' fish-secret ',
    fishAudioVoiceId: ' voice-ref-1 ',
    fishAudioEnabled: false
  })
  assert.deepEqual(saved, {
    router: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiMode: 'chat_completions',
    model: 'openai/gpt-4o',
    fastModel: 'zipply-1-lite',
    classifierModel: 'typesafe/jev-1.14',
    embeddingModel: 'openai/text-embedding-3-small',
    voiceProvider: 'router',
    voiceModel: 'whisper-1',
    hasKey: true,
    hasTavilyKey: true,
    hasFishAudioKey: true,
    fishAudioVoiceId: 'voice-ref-1',
    fishAudioEnabled: false
  })
  assert.deepEqual(store.getFishAudioConfig(), {
    apiKey: 'fish-secret',
    voiceId: 'voice-ref-1',
    enabled: false
  })

  store.save({ router: 'openrouter', model: 'anthropic/claude-sonnet-4', apiKey: '' })
  assert.deepEqual(store.getChatConfig(), {
    model: 'anthropic/claude-sonnet-4',
    fastModel: 'zipply-1-lite',
    classifierModel: 'typesafe/jev-1.14',
    embeddingModel: 'openai/text-embedding-3-small',
    voiceModel: 'whisper-1',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'fixture-key',
    apiMode: 'chat_completions',
    contextLength: 200000,
    tavilyKey: 'tvly-secret'
  })
  assert.equal(store.getTitleConfig()?.model, 'zipply-1-lite')
  assert.equal(store.getSpeechConfig().voiceModel, 'whisper-1')

  const customSaved = store.save({
    router: 'custom',
    baseUrl: 'http://localhost:11434/v1/',
    apiMode: 'responses',
    model: 'qwen2.5-coder:32b',
    fastModel: 'qwen2.5:3b',
    classifierModel: 'typesafe/jev-1.14',
    embeddingModel: 'nomic-embed-text',
    apiKey: ''
  })
  assert.equal(customSaved.router, 'custom')
  assert.equal(customSaved.baseUrl, 'http://localhost:11434/v1')
  assert.equal(store.getChatConfig().baseUrl, 'http://localhost:11434/v1')
  assert.equal(store.getTitleConfig()?.model, 'qwen2.5:3b')
})

test('ChatService sends the configured model/key for chat and embeddings and surfaces errors', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  const requests = []
  const result = await ChatService.chat(
    {
      model: 'openai/gpt-4o',
      apiKey: 'fixture-key',
      stream: false,
      requestTransport: async (url, init) => {
        requests.push({ url, auth: init.headers.Authorization, model: JSON.parse(init.body).model })
        return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })
      }
    },
    [{ role: 'user', content: 'hello' }]
  )
  assert.equal(result.content, 'ok')
  assert.deepEqual(requests, [
    { url: 'https://openrouter.ai/api/v1/chat/completions', auth: 'Bearer fixture-key', model: 'openai/gpt-4o' }
  ])

  const embedRequests = []
  const embedded = await ChatService.embed(
    {
      model: 'openai/gpt-4o',
      embeddingModel: 'text-embedding-3-small',
      baseUrl: 'http://localhost:11434/v1',
      apiKey: 'fixture-key',
      requestTransport: async (url, init) => {
        embedRequests.push({ url, auth: init.headers.Authorization, model: JSON.parse(init.body).model })
        return Response.json({ data: [{ embedding: [0.1, 0.2, 0.3] }] })
      }
    },
    'index this file'
  )
  assert.deepEqual(embedded, [[0.1, 0.2, 0.3]])
  assert.deepEqual(embedRequests, [
    { url: 'http://localhost:11434/v1/embeddings', auth: 'Bearer fixture-key', model: 'text-embedding-3-small' }
  ])

  await assert.rejects(
    ChatService.chat(
      {
        model: 'openai/gpt-4o',
        stream: false,
        requestTransport: async () => Response.json({ error: { message: 'Rate limit reached' } }, { status: 429 })
      },
      [{ role: 'user', content: 'hello' }]
    ),
    /Rate limit reached/
  )
})
