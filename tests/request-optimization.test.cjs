const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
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

function createMemoryStorage() {
  const map = new Map()
  return {
    get: (k) => map.get(k),
    set: (k, v) => map.set(k, v)
  }
}

function createMemorySecrets() {
  const map = new Map()
  return {
    get: (k) => map.get(k) ?? null,
    set: (k, v) => map.set(k, v)
  }
}

test('normalizeImageForModel resizes >1536px images and compresses opaque images to JPEG 82 while preserving transparent PNG', () => {
  const { normalizeImageForModel, MAX_IMAGE_BYTES } = load('src/main/services/ImageUploads.ts')

  assert.equal(MAX_IMAGE_BYTES, 10 * 1024 * 1024)

  const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 12, 0, 0, 0, 8, 0])
  let resizedWidth = null
  let jpegQuality = null

  const mockNativeOpaque = {
    createFromBuffer: () => {
      const makeInstance = (w, h) => ({
        isEmpty: () => false,
        getSize: () => ({ width: w, height: h }),
        resize: (opts) => makeInstance(opts.width || Math.round(w * (opts.height / h)), opts.height || Math.round(h * (opts.width / w))),
        toBitmap: () => Buffer.from([255, 255, 255, 255, 0, 0, 0, 255]),
        toPNG: () => Buffer.concat([pngHeader, Buffer.alloc(500)]),
        toJPEG: (q) => {
          resizedWidth = w
          jpegQuality = q
          return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])
        }
      })
      return makeInstance(3072, 2048)
    }
  }

  const opaqueResult = normalizeImageForModel(pngHeader, 'screenshot.png', MAX_IMAGE_BYTES, mockNativeOpaque)
  assert.equal(opaqueResult.mime, 'image/jpeg')
  assert.equal(resizedWidth, 1536)
  assert.equal(jpegQuality, 82)
  assert.equal(opaqueResult.width, 1536)
  assert.equal(opaqueResult.height, 1024)

  const mockNativeTransparent = {
    createFromBuffer: () => {
      const makeInstance = (w, h) => ({
        isEmpty: () => false,
        getSize: () => ({ width: w, height: h }),
        resize: (opts) => makeInstance(opts.width || Math.round(w * (opts.height / h)), opts.height || Math.round(h * (opts.width / w))),
        toBitmap: () => Buffer.from([255, 255, 255, 0, 0, 0, 0, 255]),
        toPNG: () => Buffer.concat([pngHeader, Buffer.alloc(128)]),
        toJPEG: () => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2])
      })
      return makeInstance(2000, 1000)
    }
  }

  const transparentResult = normalizeImageForModel(pngHeader, 'logo.png', MAX_IMAGE_BYTES, mockNativeTransparent)
  assert.equal(transparentResult.mime, 'image/png')
  assert.equal(transparentResult.width, 1536)
  assert.equal(transparentResult.height, 768)

  const oversizedMock = {
    createFromBuffer: () => {
      const makeInstance = (w, h) => ({
        isEmpty: () => false,
        getSize: () => ({ width: w, height: h }),
        resize: () => makeInstance(960, 540),
        toBitmap: () => Buffer.from([255, 255, 255, 255]),
        toPNG: () => Buffer.alloc(MAX_IMAGE_BYTES + 100),
        toJPEG: () => Buffer.alloc(MAX_IMAGE_BYTES + 100)
      })
      return makeInstance(4000, 3000)
    }
  }
  assert.throws(
    () => normalizeImageForModel(pngHeader, 'huge.png', MAX_IMAGE_BYTES, oversizedMock),
    /превышает 10 МБ/
  )
})

test('resolveMessageAttachments keeps full image_url only in recent 1-2 messages and replaces older images/docs with short notes', async () => {
  const { resolveMessageAttachments } = load('src/main/agent/services/chat/messageSanitizer.ts')
  const { saveAttachment } = load('src/main/services/DocumentUploads.ts')

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-dedup-'))
  try {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    )
    const img1 = await saveAttachment(dir, 'old-screen.png', png)
    const img2 = await saveAttachment(dir, 'mid-screen.png', png)
    const img3 = await saveAttachment(dir, 'new-screen.png', png)

    const messages = [
      { role: 'system', content: 'System prompt' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '[Вложение-фото: "old-screen.png" (#1)]' },
          { type: 'image_url', image_url: { url: `zipply-upload:${img1.path}` } },
          { type: 'text', text: 'zipply-document:docs/spec.txt' }
        ]
      },
      { role: 'assistant', content: 'Saw old screen' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '[Вложение-фото: "mid-screen.png" (#2)]' },
          { type: 'image_url', image_url: { url: `zipply-upload:${img2.path}` } }
        ]
      },
      { role: 'assistant', content: 'Saw mid screen' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '[Вложение-фото: "new-screen.png" (#3)]' },
          { type: 'image_url', image_url: { url: `zipply-upload:${img3.path}` } }
        ]
      }
    ]

    const resolved = await resolveMessageAttachments(messages, { workspacePath: dir })
    const userMessages = resolved.filter(m => m.role === 'user')
    assert.equal(userMessages.length, 3)

    // Oldest user message: image_url and zipply-document replaced with short text notes
    assert.equal(userMessages[0].content.some(p => p.type === 'image_url'), false)
    assert.ok(userMessages[0].content.some(p => p.text === '[Прикреплённое изображение: old-screen.png]'))
    assert.ok(userMessages[0].content.some(p => p.text === '[Прикреплённый документ: spec.txt]'))

    // Recent 2 user messages: full base64 image_url preserved
    assert.ok(userMessages[1].content.some(p => p.type === 'image_url' && p.image_url.url.startsWith('data:image/png;base64,')))
    assert.ok(userMessages[2].content.some(p => p.type === 'image_url' && p.image_url.url.startsWith('data:image/png;base64,')))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('ContextCompactor.applySlidingWindow trims oldest turns while preserving system prompt', () => {
  const { ContextCompactor } = load('src/main/agent/core/ContextCompactor.ts')
  const messages = [{ role: 'system', content: 'System' }]
  for (let i = 1; i <= 10; i++) {
    messages.push({ role: 'user', content: `Turn ${i}` })
    messages.push({ role: 'assistant', content: `Reply ${i}` })
  }
  const windowed = ContextCompactor.applySlidingWindow(messages, 7)
  assert.equal(windowed[0].role, 'system')
  assert.ok(windowed.length <= 7)
  assert.equal(windowed[windowed.length - 1].content, 'Reply 10')
  assert.equal(windowed[1].role, 'user')
})

test('ChatService sends Accept-Encoding: gzip, br, defaults to stream: true, enforces separate Zipply and custom payload caps, and calls onModelError', async () => {
  const { ChatService, MAX_REQUEST_PAYLOAD_BYTES } = load('src/main/agent/services/ChatService.ts')
  assert.equal(MAX_REQUEST_PAYLOAD_BYTES, 28 * 1024 * 1024)

  let capturedInit = null
  let modelErrorCalled = false
  const transport = async (_url, init) => {
    capturedInit = init
    return new Response(JSON.stringify({ error: { message: 'Invalid model' } }), { status: 400 })
  }

  await assert.rejects(
    () => ChatService.chat(
      {
        authMode: 'zipply',
        model: 'bad-model',
        stream: false,
        maxAttempts: 1,
        requestTransport: transport,
        onModelError: () => { modelErrorCalled = true }
      },
      [{ role: 'user', content: 'hi' }]
    ),
    /API error HTTP 400/
  )

  assert.equal(capturedInit.headers['Accept-Encoding'], 'gzip, br')
  assert.equal(modelErrorCalled, true)

  let transportCalled = false
  await assert.rejects(() => ChatService.chat({
    authMode: 'zipply', model: 'test', requestTransport: async () => { transportCalled = true }
  }, [{ role: 'user', content: 'я'.repeat(2 * 1024 * 1024) }]), /HTTP 413: body_too_large/)
  assert.equal(transportCalled, false)
  // Custom providers retain the previous 28 MiB limit.
  const hugeText = 'a'.repeat(29 * 1024 * 1024)
  await assert.rejects(
    () => ChatService.chat(
      {
        authMode: 'guest',
        model: 'gpt-4.1',
        maxAttempts: 1,
        requestTransport: async () => {
          transportCalled = true
          return new Response('{}', { status: 200 })
        }
      },
      [{ role: 'user', content: hugeText }]
    ),
    /Размер запроса .* превышает допустимый лимит/
  )
  assert.equal(transportCalled, false)
})

test('ZipplyAuthService caches /api/code/models for TTL and refreshes on force or invalidateModelsCache', async () => {
  const { ZipplyAuthService } = load('src/main/services/ZipplyAuthService.ts')
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-models-cache-'))
  try {
    const secrets = createMemorySecrets()
    secrets.set('zipply_oauth_tokens_v1', JSON.stringify({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: Date.now() + 60 * 60 * 1000,
      scope: 'profile:read limits:read code:api'
    }))

    let modelRequests = 0
    let lastAcceptEncoding = null
    const service = new ZipplyAuthService({
      userDataDir,
      secrets,
      storage: createMemoryStorage(),
      openExternal: async () => {},
      fetchFn: async (url, init) => {
        if (String(url).endsWith('/api/code/models')) {
          modelRequests++
          lastAcceptEncoding = new Headers(init?.headers).get('Accept-Encoding')
          return Response.json({
            object: 'list',
            data: [{ id: 'glm-5-3-flash-uncensored', display_name: 'Zipply Lite', category: 'chat', is_default: true }]
          })
        }
        return new Response('Not Found', { status: 404 })
      }
    })

    await service.refreshModels()
    assert.equal(modelRequests, 1)
    assert.equal(lastAcceptEncoding, 'gzip, br')

    // Second call within TTL uses local cache
    await service.refreshModels()
    assert.equal(modelRequests, 1)

    // Forced refresh hits API
    await service.refreshModels({ force: true })
    assert.equal(modelRequests, 2)

    // Invalidation clears TTL so next call hits API
    service.invalidateModelsCache()
    await service.refreshModels()
    assert.equal(modelRequests, 3)

    service.dispose()
  } finally {
    await fs.rm(userDataDir, { recursive: true, force: true })
  }
})

test('buildCompletionsBody enables prompt_cache_key for openai-gpt-6*, cache_control for Anthropic/Gemini on zipply & openrouter, and session_id on openrouter', () => {
  const { buildCompletionsBody } = load('src/main/agent/services/chat/completionsProtocol.ts')
  const messages = [
    { role: 'system', content: 'System rules' },
    { role: 'user', content: 'Turn 1' },
    { role: 'assistant', content: 'Reply 1' },
    { role: 'user', content: 'Turn 2' }
  ]

  const gpt6 = buildCompletionsBody({
    cleanModel: 'openai-gpt-62-astra',
    messages,
    tools: undefined,
    config: { authMode: 'zipply' },
    isStreaming: true,
    isOpenAI: false,
    isOpenRouter: false,
    cacheSeed: 'seed-1'
  })
  assert.equal(gpt6.prompt_cache_key, 'seed-1')
  assert.equal(gpt6.session_id, undefined)

  const zipplyClaude = buildCompletionsBody({
    cleanModel: 'anthropic-claude-opus-5.5',
    messages,
    tools: undefined,
    config: { authMode: 'zipply', sessionId: 'sess-9' },
    isStreaming: true,
    isOpenAI: false,
    isOpenRouter: false,
    cacheSeed: 'seed-2'
  })
  assert.equal(zipplyClaude.messages[0].content[0].cache_control.type, 'ephemeral')
  assert.equal(zipplyClaude.messages[2].content[0].cache_control.type, 'ephemeral')
  assert.equal(zipplyClaude.session_id, undefined)

  const orGemini = buildCompletionsBody({
    cleanModel: 'google/gemini-2.5-pro',
    messages,
    tools: undefined,
    config: { sessionId: 'sess-or' },
    isStreaming: true,
    isOpenAI: false,
    isOpenRouter: true,
    cacheSeed: 'seed-3'
  })
  assert.equal(orGemini.session_id, 'sess-or')
  assert.equal(orGemini.messages[0].content[0].cache_control.type, 'ephemeral')
})

test('SystemPromptPipeline keeps master and subagent prefixes compact and omits runtimeSuffix on standard turns', () => {
  const { SystemPromptPipeline } = load('src/main/agent/core/SystemPromptPipeline.ts')
  const {
    IdentityProvider, InteractionContractProvider, ToolStrategyProvider,
    CodeEditingRulesProvider, VerificationHonestyProvider, OutputStyleProvider,
    EnvironmentProvider, UserRulesProvider, ProjectRulesProvider,
    RoleInstructionsProvider, RuntimeContextProvider
  } = load('src/main/agent/core/PromptProviders.ts')

  ;[
    IdentityProvider, InteractionContractProvider, ToolStrategyProvider,
    CodeEditingRulesProvider, VerificationHonestyProvider, OutputStyleProvider,
    EnvironmentProvider, UserRulesProvider, ProjectRulesProvider,
    RoleInstructionsProvider, RuntimeContextProvider
  ].forEach(p => SystemPromptPipeline.registerProvider(p))

  const master = SystemPromptPipeline.compile('zipply', {
    agentId: 'zipply',
    isSubagent: false,
    workspacePath: 'C:/project',
    userPromptPath: 'C:/Users/u/.zipply/user_prompt.md',
    hasVerificationTools: true
  }, { accessMode: 'confirm', planMode: false, terminalShell: 'powershell' })

  assert.ok(master.systemPromptPrefix.length < 4400, `Master prefix too large: ${master.systemPromptPrefix.length}`)
  assert.equal(master.dynamicSuffix, '')

  const planning = SystemPromptPipeline.compile('zipply', {
    agentId: 'zipply', isSubagent: false, availableTools: new Set(['update_plan'])
  }, { planMode: true })
  assert.match(planning.dynamicSuffix, /update_plan with pending steps/)
  assert.doesNotMatch(planning.systemPromptPrefix, /in_progress|stage_message/)

  const sub = SystemPromptPipeline.compile('subagent_explorer', {
    agentId: 'subagent_explorer',
    isSubagent: true,
    role: 'explorer',
    roleInstructions: 'Role: Zipply Researcher (read-only).',
    workspacePath: 'C:/project',
    hasVerificationTools: false
  }, { accessMode: 'read-only', planMode: false })

  assert.ok(sub.systemPromptPrefix.length < 1000, `Subagent prefix too large: ${sub.systemPromptPrefix.length}`)
})

test('AgentRunner detects Russian time-sensitive prompts for runtime Time injection without leaking into standard turns', async () => {
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')
  const originalFetch = global.fetch
  const bodies = []
  global.fetch = async (_url, options) => {
    bodies.push(JSON.parse(options.body))
    return Response.json({ choices: [{ message: { content: 'Ок.' } }] })
  }
  const agent = new ZipplyAgent()
  try {
    await AgentRunner.run(agent, [{ role: 'user', content: 'Напомни через 10 минут проверить сборку' }], { model: 'test', stream: false }, () => {})
    await AgentRunner.run(agent, [{ role: 'user', content: 'Проверь tsconfig.json' }], { model: 'test', stream: false }, () => {})
  } finally {
    global.fetch = originalFetch
  }
  assert.equal(bodies.length, 2)
  assert.match(bodies[0].messages.at(-1).content, /Time: \d{4}-\d{2}-\d{2} \d{2}:\d{2}/)
  assert.doesNotMatch(bodies[1].messages.at(-1).content, /Time:/)
})

test('normalizeUsage captures DeepSeek prompt_cache_hit_tokens, cache_creation_input_tokens, and reasoning_tokens', () => {
  const { normalizeUsage } = load('src/main/agent/services/chat/types.ts')
  const parsed = normalizeUsage({
    prompt_tokens: 1200,
    prompt_cache_hit_tokens: 960,
    cache_creation_input_tokens: 240,
    completion_tokens: 180,
    completion_tokens_details: { reasoning_tokens: 110 },
    total_tokens: 1380
  })
  assert.equal(parsed.cachedTokens, 960)
  assert.equal(parsed.cacheCreationTokens, 240)
  assert.equal(parsed.reasoningTokens, 110)
  assert.equal(parsed.complete, true)
})

test('buildCompletionsBody sends stream_options and provider-appropriate reasoning fields for DeepSeek, Kimi, Z.ai GLM, and local vLLM', () => {
  const { buildCompletionsBody } = load('src/main/agent/services/chat/completionsProtocol.ts')
  const msgs = [{ role: 'user', content: 'hi' }]

  const deepseek = buildCompletionsBody({
    cleanModel: 'deepseek-v4.1-flash-1017',
    messages: msgs,
    tools: undefined,
    config: { reasoningEffort: 'high' },
    isStreaming: true,
    isOpenAI: false,
    isOpenRouter: false,
    cacheSeed: 's1',
    baseUrl: 'https://api.deepseek.com/v1'
  })
  assert.deepEqual(deepseek.stream_options, { include_usage: true })
  assert.equal(deepseek.reasoning_effort, 'high')

  const kimi = buildCompletionsBody({
    cleanModel: 'kimi-k3.1-pro',
    messages: msgs,
    tools: undefined,
    config: { reasoningEffort: 'high' },
    isStreaming: true,
    isOpenAI: false,
    isOpenRouter: false,
    cacheSeed: 's2',
    baseUrl: 'https://api.moonshot.ai/v1'
  })
  assert.deepEqual(kimi.stream_options, { include_usage: true })
  assert.equal(kimi.reasoning_effort, 'high')

  const zai = buildCompletionsBody({
    cleanModel: 'glm-5.3-flash',
    messages: msgs,
    tools: undefined,
    config: { reasoningEffort: 'off' },
    isStreaming: true,
    isOpenAI: false,
    isOpenRouter: false,
    cacheSeed: 's3',
    baseUrl: 'https://api.z.ai/api/paas/v4'
  })
  assert.deepEqual(zai.stream_options, { include_usage: true })
  assert.deepEqual(zai.thinking, { type: 'disabled' })

  const localQwen = buildCompletionsBody({
    cleanModel: 'qwen3-coder',
    messages: msgs,
    tools: undefined,
    config: { reasoningEffort: 'high' },
    isStreaming: true,
    isOpenAI: false,
    isOpenRouter: false,
    cacheSeed: 's4',
    baseUrl: 'http://localhost:8000/v1'
  })
  assert.deepEqual(localQwen.stream_options, { include_usage: true })
  assert.deepEqual(localQwen.chat_template_kwargs, { enable_thinking: true })
})

test('ChatService gracefully strips rejected optional field on HTTP 400 and caches omission for endpoint', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  const seenBodies = []
  const transport = async (_url, init) => {
    const body = JSON.parse(init.body)
    seenBodies.push(body)
    if (body.stream_options) {
      return new Response(JSON.stringify({ error: { message: 'Unknown parameter: stream_options' } }), { status: 400 })
    }
    return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' }
    })
  }
  const cfg = {
    baseUrl: 'http://127.0.0.1:19999/v1',
    model: 'compat-test-model',
    stream: true,
    maxAttempts: 1,
    requestTransport: transport
  }
  const r1 = await ChatService.chat(cfg, [{ role: 'user', content: 'hi' }])
  assert.equal(r1.content, 'ok')
  assert.equal(seenBodies.length, 2)
  assert.ok('stream_options' in seenBodies[0])
  assert.equal('stream_options' in seenBodies[1], false)

  const r2 = await ChatService.chat(cfg, [{ role: 'user', content: 'hi again' }])
  assert.equal(r2.content, 'ok')
  assert.equal(seenBodies.length, 3)
  assert.equal('stream_options' in seenBodies[2], false)
})

test('ChatService does not blacklist reasoning_effort on invalid value errors and avoids guessing zai for third-party glm routers', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  const { buildCompletionsBody } = load('src/main/agent/services/chat/completionsProtocol.ts')

  const seenBodies = []
  const transport = async (_url, init) => {
    seenBodies.push(JSON.parse(init.body))
    return new Response(JSON.stringify({ error: { message: "Invalid value for parameter 'reasoning_effort': must be one of low, high" } }), { status: 400 })
  }
  const cfg = {
    baseUrl: 'http://127.0.0.1:20001/v1',
    model: 'strict-value-model',
    reasoningEffort: 'ultra',
    stream: false,
    maxAttempts: 1,
    requestTransport: transport
  }
  await assert.rejects(() => ChatService.chat(cfg, [{ role: 'user', content: 'hi' }]))
  assert.equal(seenBodies.length, 1)
  assert.equal(seenBodies[0].reasoning_effort, 'ultra')

  // Next call with a valid effort must still send reasoning_effort
  await assert.rejects(() => ChatService.chat({ ...cfg, reasoningEffort: 'high' }, [{ role: 'user', content: 'hi' }]))
  assert.equal(seenBodies.length, 2)
  assert.equal(seenBodies[1].reasoning_effort, 'high')

  // Third-party OpenAI-compatible router serving glm-* should get reasoning_effort, not z.ai thinking object
  const routerBody = buildCompletionsBody({
    cleanModel: 'glm-5.3-flash',
    messages: [{ role: 'user', content: 'hi' }],
    tools: undefined,
    config: { reasoningEffort: 'high' },
    isStreaming: false,
    isOpenAI: false,
    isOpenRouter: false,
    cacheSeed: 's5',
    baseUrl: 'https://custom-router.example/v1'
  })
  assert.equal(routerBody.reasoning_effort, 'high')
  assert.equal('thinking' in routerBody, false)
})

test('ContextCompactor ignores precomputedSummary if sliceSignature mismatches or split lands on tool message', async () => {
  const { ContextCompactor } = load('src/main/agent/core/ContextCompactor.ts')
  const msgs = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'first user ' + 'x'.repeat(200) },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', name: 'read_file', content: 'result '.repeat(50) },
    { role: 'user', content: 'latest user' }
  ]
  let summarizeCalls = 0
  const out = await ContextCompactor.compactAsync(msgs, {
    force: true,
    maxContextTokens: 200,
    precomputedSummary: {
      splitIndex: 3, // lands directly on role='tool'
      summary: 'STALE SUMMARY',
      sliceSignature: ContextCompactor.computeSliceSignature(msgs.slice(1, 3))
    },
    summarize: async () => {
      summarizeCalls++
      return 'FRESH SUMMARY'
    }
  })
  assert.equal(summarizeCalls, 1)
  assert.ok(out.some(m => typeof m.content === 'string' && m.content.includes('FRESH SUMMARY')))
  assert.ok(!out.some(m => typeof m.content === 'string' && m.content.includes('STALE SUMMARY')))
})
