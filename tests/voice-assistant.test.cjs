const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file) {
  const out = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const m = new Module(path.resolve(file), module)
  m.filename = path.resolve(file)
  m.paths = module.paths
  m._compile(out.outputFiles[0].text, m.filename)
  return m.exports
}

const baseChatConfig = {
  apiKey: 'test-key',
  baseUrl: 'https://openrouter.ai/api/v1',
  model: 'openai/gpt-4o',
  fastModel: 'openai/gpt-4o-mini'
}

// ---------------------------------------------------------------------------
// VoiceIntentRouter
// ---------------------------------------------------------------------------

test('VoiceIntentRouter fast-paths stop commands without calling LLM', async () => {
  const { VoiceIntentRouter } = load('src/main/services/voice/VoiceIntentRouter.ts')
  let called = 0
  const router = new VoiceIntentRouter({
    classifyFn: async () => {
      called++
      return { content: '{}', reasoningContent: '', toolCalls: [], status: 'completed' }
    }
  })

  for (const phrase of ['стоп', 'Хватит!', 'тише', 'отмена', 'stop', 'cancel', 'be quiet', 'Зиппли, стоп']) {
    const decision = await router.classify({ transcript: phrase, config: baseChatConfig })
    assert.equal(decision.route, 'stop')
    assert.equal(decision.confidence, 1)
  }
  assert.equal(called, 0)
})

test('VoiceIntentRouter parses JSON with and without code fences and falls back to fastModel', async () => {
  const { VoiceIntentRouter } = load('src/main/services/voice/VoiceIntentRouter.ts')
  let usedClassifierModel = ''
  const router = new VoiceIntentRouter({
    classifyFn: async (cfg) => {
      usedClassifierModel = cfg.fastModel || ''
      return {
        content: '```json\n{"route":"os_action","confidence":0.95,"action":{"kind":"open_target","targetKind":"app","query":"telegram"}}\n```',
        reasoningContent: '',
        toolCalls: [],
        status: 'completed'
      }
    }
  })

  const decision = await router.classify({
    transcript: 'открой телеграм',
    config: { ...baseChatConfig }
  })

  assert.equal(usedClassifierModel, 'openai/gpt-4o-mini')
  assert.equal(decision.route, 'os_action')
  assert.equal(decision.action?.kind, 'open_target')
  assert.equal(decision.action?.query, 'telegram')
})

test('VoiceIntentRouter falls back cleanly on malformed JSON, low confidence, or workspace keywords', async () => {
  const { VoiceIntentRouter } = load('src/main/services/voice/VoiceIntentRouter.ts')

  const malformedRouter = new VoiceIntentRouter({
    classifyFn: async () => ({ content: 'not valid json at all', reasoningContent: '', toolCalls: [], status: 'completed' })
  })
  const qaFallback = await malformedRouter.classify({ transcript: 'что такое фотосинтез', config: baseChatConfig })
  assert.equal(qaFallback.route, 'quick_qa')

  const agentFallback = await malformedRouter.classify({
    transcript: 'исправь баг в файле App.tsx',
    config: baseChatConfig
  })
  assert.equal(agentFallback.route, 'agent_task')

  const lowConfRouter = new VoiceIntentRouter({
    classifyFn: async () => ({
      content: '{"route":"web_qa","confidence":0.25,"searchQuery":"foo"}',
      reasoningContent: '',
      toolCalls: [],
      status: 'completed'
    })
  })
  const lowConfRes = await lowConfRouter.classify({ transcript: 'проверь тесты проекта', config: baseChatConfig })
  assert.equal(lowConfRes.route, 'agent_task')
})

// ---------------------------------------------------------------------------
// OsAppResolver & VoiceActionExecutor
// ---------------------------------------------------------------------------

test('OsAppResolver resolves Russian and English app aliases and validates HTTP/HTTPS URLs only', async () => {
  const { OsAppResolver, validateHttpUrl } = load('src/main/services/voice/OsAppResolver.ts')

  assert.equal(validateHttpUrl('https://youtube.com/watch?v=1'), 'https://youtube.com/watch?v=1')
  assert.equal(validateHttpUrl('http://localhost:3000'), 'http://localhost:3000/')
  assert.equal(validateHttpUrl('javascript:alert(1)'), null)
  assert.equal(validateHttpUrl('file:///C:/Windows/System32/calc.exe'), null)

  const spawned = []
  const openedExternal = []
  const resolver = new OsAppResolver({
    platform: 'win32',
    env: {},
    execFile: async () => ({ stdout: '', stderr: '' }),
    spawnDetached: async (cmd, args) => { spawned.push({ cmd, args }) },
    shell: {
      openExternal: async (url) => { openedExternal.push(url) },
      openPath: async () => ''
    }
  })

  const chromeMatch = await resolver.resolveTarget('хром')
  assert.equal(chromeMatch?.entry.id, 'well_known:chrome')
  const tgMatch = await resolver.resolveTarget('телеграм')
  assert.equal(tgMatch?.entry.id, 'well_known:telegram')
  const vscodeMatch = await resolver.resolveTarget('вскод')
  assert.equal(vscodeMatch?.entry.id, 'well_known:code')
  const notepadMatch = await resolver.resolveTarget('блокнот')
  assert.equal(notepadMatch?.entry.id, 'well_known:notepad')
  const unknownMatch = await resolver.resolveTarget('несуществующееприложение12345')
  assert.equal(unknownMatch, null)

  const openBrowser = await resolver.openTarget('browser')
  assert.equal(openBrowser.ok, true)
  assert.deepEqual(openedExternal, ['https://www.google.com'])

  const openBadUrl = await resolver.openTarget('url', undefined, 'javascript:alert(1)')
  assert.equal(openBadUrl.ok, false)
  assert.equal(openedExternal.length, 1)

  const openGoodUrl = await resolver.openTarget('url', 'ютуб')
  assert.equal(openGoodUrl.ok, true)
  assert.equal(openedExternal[1], 'https://www.youtube.com/')

  const openUnknownApp = await resolver.openTarget('app', 'неизвестная_программа_xyz')
  assert.equal(openUnknownApp.ok, false)
  assert.equal(openUnknownApp.fallbackToAgent, true)

  const openCode = await resolver.openTarget('app', 'вскод')
  assert.equal(openCode.ok, true)
  assert.equal(spawned[0].cmd, 'code')
})

test('VoiceActionExecutor handles web_search_browser, media_control, clipboard_write, system_action, and fallback', async () => {
  const { OsAppResolver } = load('src/main/services/voice/OsAppResolver.ts')
  const { VoiceActionExecutor } = load('src/main/services/voice/VoiceActionExecutor.ts')

  const openedUrls = []
  const execCalls = []
  const copied = []

  const shell = {
    openExternal: async (u) => { openedUrls.push(u) },
    openPath: async () => ''
  }
  const resolver = new OsAppResolver({
    platform: 'win32',
    env: {},
    execFile: async () => ({ stdout: '', stderr: '' }),
    spawnDetached: async () => {},
    shell
  })

  const executor = new VoiceActionExecutor({
    platform: 'win32',
    appResolver: resolver,
    shell,
    clipboard: { writeText: (t) => { copied.push(t) } },
    execFile: async (file, args) => {
      execCalls.push({ file, args })
      return { stdout: '', stderr: '' }
    }
  })

  const searchRes = await executor.execute({ kind: 'web_search_browser', query: 'погода в Москве' })
  assert.equal(searchRes.ok, true)
  assert.equal(openedUrls[0], 'https://www.google.com/search?q=%D0%BF%D0%BE%D0%B3%D0%BE%D0%B4%D0%B0%20%D0%B2%20%D0%9C%D0%BE%D1%81%D0%BA%D0%B2%D0%B5')

  const mediaRes = await executor.execute({ kind: 'media_control', mediaCommand: 'play_pause' })
  assert.equal(mediaRes.ok, true)
  assert.equal(execCalls[0].file, 'powershell')
  assert.match(execCalls[0].args.join(' '), /SendKeys\(\[char\]179\)/)

  const clipRes = await executor.execute({ kind: 'clipboard_write', text: 'hello zipply' })
  assert.equal(clipRes.ok, true)
  assert.deepEqual(copied, ['hello zipply'])

  const lockRes = await executor.execute({ kind: 'system_action', systemCommand: 'lock' })
  assert.equal(lockRes.ok, true)
  assert.equal(execCalls[1].file, 'rundll32.exe')

  const unknownRes = await executor.execute({ kind: 'open_target', targetKind: 'app', query: 'суперсекретныйредактор' })
  assert.equal(unknownRes.ok, false)
  assert.equal(unknownRes.fallbackToAgent, true)
})

// ---------------------------------------------------------------------------
// VoiceTextNormalizer & SentenceChunker
// ---------------------------------------------------------------------------

test('normalizeForSpeech strips Markdown, simplifies URLs, and handles fenced code blocks', () => {
  const { normalizeForSpeech } = load('src/main/services/voice/VoiceTextNormalizer.ts')

  const input = [
    '## Заголовок ответа',
    '- **Первый** пункт с `inline_code` и [документацией](https://example.com/docs).',
    '- Смотри сайт https://www.github.com/openai/whisper для деталей.',
    '```ts',
    'const x = 1',
    'const y = 2',
    'console.log(x + y)',
    '```',
    'И `foo_bar` сохраняется.'
  ].join('\n')

  const normalized = normalizeForSpeech(input)
  assert.doesNotMatch(normalized, /##|\*\*|`|https:\/\//)
  assert.match(normalized, /Заголовок ответа/)
  assert.match(normalized, /Первый пункт с inline_code и документацией/)
  assert.match(normalized, /github\.com/)
  assert.match(normalized, /код показан на экране/)
  assert.match(normalized, /foo_bar/)
})

test('SentenceChunker protects abbreviations and decimals across streaming token boundaries', () => {
  const { SentenceChunker } = load('src/main/services/voice/VoiceTextNormalizer.ts')
  const chunker = new SentenceChunker()

  const tokens = [
    'Версия ', 'v1', '.', '2', ' стоит ', '3', '.', '14', ' руб', '.', ' ',
    'и т', '.', 'д', '.', ' ', 'Она полностью готова к работе', '.', ' ',
    'Проверьте результат!'
  ]
  const emitted = []
  for (const tok of tokens) {
    emitted.push(...chunker.push(tok))
  }
  emitted.push(...chunker.flush())

  assert.deepEqual(emitted, [
    'Версия v1.2 стоит 3.14 руб. и т.д. Она полностью готова к работе.',
    'Проверьте результат!'
  ])
})

test('SentenceChunker splits overly long clauses at commas after maxClauseChars', () => {
  const { SentenceChunker } = load('src/main/services/voice/VoiceTextNormalizer.ts')
  const chunker = new SentenceChunker({ minChunkChars: 24, maxClauseChars: 80 })

  const text = 'Это очень длинное предложение без точки в самом начале, которое должно аккуратно разделиться на удобной паузе, чтобы синтез речи начался как можно быстрее.'
  const emitted = [...chunker.push(text), ...chunker.flush()]
  assert.ok(emitted.length >= 2)
  assert.ok(emitted[0].endsWith(','))
})

test('voice Q&A starts speaking a completed sentence while the text stream is paused', async () => {
  const { VoiceQaPipeline } = load('src/main/services/voice/VoiceQaPipeline.ts')
  let release
  const pending = new Promise(resolve => { release = resolve })
  const sentences = []
  const pipeline = new VoiceQaPipeline({ chatFn: async (_config, _messages, _tools, onToken) => {
    onToken('Привет, я слушаю.')
    await pending
    onToken(' Чем помочь?')
    return { content: 'Привет, я слушаю. Чем помочь?', status: 'completed' }
  } })
  const resultPromise = pipeline.runQa({ mode: 'quick_qa', transcript: 'Привет', config: baseChatConfig,
    abortSignal: new AbortController().signal, onSpeechSentence: value => sentences.push(value) })
  await new Promise(resolve => setTimeout(resolve, 400))
  assert.deepEqual(sentences, ['Привет, я слушаю.'])
  release()
  const result = await resultPromise
  assert.equal(result.text, 'Привет, я слушаю. Чем помочь?')
  assert.deepEqual(sentences, ['Привет, я слушаю.', 'Чем помочь?'])
  const chunker = new (load('src/main/services/voice/VoiceTextNormalizer.ts').SentenceChunker)()
  chunker.push('Это версия 3.')
  assert.deepEqual(chunker.flushCompleteSentence(), [])
  chunker.push('14 и т.д.')
  assert.deepEqual(chunker.flushCompleteSentence(), [])
})

test('voice retries discard unfinished speech without repeating a sentence already spoken', async () => {
  const { VoiceAgent } = load('src/main/services/voice/VoiceAgent.ts')
  const { VoiceQaPipeline } = load('src/main/services/voice/VoiceQaPipeline.ts')
  for (const agent of [new VoiceAgent(), new VoiceQaPipeline()]) {
    let calls = 0
    const sentences = []
    const params = {
      mode: 'quick_qa', transcript: 'Привет', abortSignal: new AbortController().signal,
      onSpeechSentence: sentence => sentences.push(sentence),
      config: {
        model: 'test', retryBaseDelayMs: 0,
        requestTransport: async () => {
          const first = ++calls === 1
          const content = first ? 'Здравствуйте! Обрыв' : 'Здравствуйте! Как дела?'
          return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n' +
            (first ? '' : 'data: [DONE]\n\n'))
        }
      }
    }
    const result = await (agent.runTurn ? agent.runTurn(params) : agent.runQa(params))
    assert.equal(result.text, 'Здравствуйте! Как дела?')
    assert.deepEqual(sentences, ['Здравствуйте!', 'Как дела?'])
    assert.equal(calls, 2)
  }
})

test('voice never reports a truncated last attempt as a successful answer', async () => {
  const { VoiceAgent } = load('src/main/services/voice/VoiceAgent.ts')
  const { VoiceQaPipeline } = load('src/main/services/voice/VoiceQaPipeline.ts')
  for (const agent of [new VoiceAgent(), new VoiceQaPipeline()]) {
    const params = {
      mode: 'quick_qa', transcript: 'Привет', abortSignal: new AbortController().signal,
      config: {
        model: 'test', maxAttempts: 1,
        requestTransport: async () => new Response('data: {"choices":[{"delta":{"content":"Обрыв"}}]}\n\n')
      }
    }
    await assert.rejects(() => agent.runTurn ? agent.runTurn(params) : agent.runQa(params), /оборвался/)
  }
})

test('voice Q&A reports an empty model response', async () => {
  const { VoiceQaPipeline } = load('src/main/services/voice/VoiceQaPipeline.ts')
  const pipeline = new VoiceQaPipeline({ chatFn: async () => ({ content: '', status: 'completed' }) })
  await assert.rejects(() => pipeline.runQa({ mode: 'quick_qa', transcript: 'Привет', config: baseChatConfig,
    abortSignal: new AbortController().signal }), /Модель не вернула ответ/)
})

// ---------------------------------------------------------------------------
// FishAudioTtsService
// ---------------------------------------------------------------------------

test('FishAudioTtsService streams sequential base64 audio chunks and skips cleanly when disabled or unkeyed', async () => {
  const { FishAudioTtsService } = load('src/main/services/voice/FishAudioTtsService.ts')

  const noKeyService = new FishAudioTtsService()
  const skippedNoKey = await noKeyService.synthesize({
    turnId: 't1',
    text: 'Привет',
    config: { apiKey: '', enabled: true },
    onChunk: () => { throw new Error('Should not emit') }
  })
  assert.equal(skippedNoKey.skipped, true)
  assert.equal(skippedNoKey.reason, 'missing_api_key')

  const disabledService = new FishAudioTtsService()
  const skippedDisabled = await disabledService.synthesize({
    turnId: 't1',
    text: 'Привет',
    config: { apiKey: 'fish-key', enabled: false },
    onChunk: () => { throw new Error('Should not emit') }
  })
  assert.equal(skippedDisabled.skipped, true)
  assert.equal(skippedDisabled.reason, 'disabled')

  let capturedRequest = null
  const mockStream = new ReadableStream({
    start(controller) {
      // Deliberately split on odd byte counts to verify 2-byte PCM sample alignment
      controller.enqueue(new Uint8Array([1, 2, 3, 4, 5]))
      controller.enqueue(new Uint8Array([6, 7, 8]))
      controller.close()
    }
  })

  const service = new FishAudioTtsService({
    minEmitBytes: 4,
    fetchImpl: async (url, init) => {
      capturedRequest = { url, init }
      return new Response(mockStream, { status: 200 })
    }
  })

  const chunks = []
  const res = await service.synthesize({
    turnId: 'turn-1',
    text: 'Привет мир',
    config: { apiKey: 'fish-secret', voiceId: 'voice-123', enabled: true },
    onChunk: (c) => chunks.push(c)
  })

  assert.equal(res.skipped, false)
  assert.equal(res.emittedChunks, 2)
  assert.equal(capturedRequest.url, 'https://api.fish.audio/v1/tts')
  assert.equal(capturedRequest.init.headers.Authorization, 'Bearer fish-secret')
  assert.equal(capturedRequest.init.headers.model, 's2.1-pro-free')
  const parsedBody = JSON.parse(capturedRequest.init.body)
  assert.equal(parsedBody.reference_id, 'voice-123')
  assert.equal(parsedBody.format, 'pcm')
  assert.equal(parsedBody.sample_rate, 24000)

  assert.equal(chunks.length, 3)
  assert.deepEqual(chunks.map(c => c.seq), [0, 1, 2])
  assert.equal(chunks[0].mimeType, 'audio/pcm;rate=24000')
  assert.equal(Buffer.from(chunks[0].audioBase64, 'base64').toString('hex'), '01020304')
  assert.equal(Buffer.from(chunks[1].audioBase64, 'base64').toString('hex'), '05060708')
  assert.equal(chunks[2].final, true)

  // Verify automatic fallback to s2.1-pro-free when a paid model returns HTTP 402
  const seenModels = []
  const fallbackService = new FishAudioTtsService({
    model: 's2.1-pro',
    minEmitBytes: 4,
    fetchImpl: async (_url, init) => {
      seenModels.push(init.headers.model)
      if (init.headers.model === 's2.1-pro') {
        return new Response('{"status":402,"message":"Insufficient API credit"}', { status: 402 })
      }
      return new Response(new Uint8Array([9, 10, 11, 12]), { status: 200 })
    }
  })
  const fallbackChunks = []
  const fallbackRes = await fallbackService.synthesize({
    turnId: 'turn-402',
    text: 'Проверка',
    config: { apiKey: 'fish-secret', enabled: true },
    onChunk: (c) => fallbackChunks.push(c)
  })
  assert.equal(fallbackRes.error, undefined)
  assert.deepEqual(seenModels, ['s2.1-pro', 's2.1-pro-free'])
  assert.equal(fallbackRes.emittedChunks, 1)
})

test('Fish Audio emits the first playable bytes early and reports an empty response', async () => {
  const { FishAudioTtsService } = load('src/main/services/voice/FishAudioTtsService.ts')
  let controller
  const body = new ReadableStream({ start(c) { controller = c } })
  const chunks = []
  const service = new FishAudioTtsService({ fetchImpl: async () => new Response(body) })
  const pending = service.synthesize({ turnId: 'early', text: 'Привет', config: { apiKey: 'key' }, onChunk: c => chunks.push(c) })
  controller.enqueue(new Uint8Array(2048))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(chunks.length, 1)
  assert.equal(Buffer.from(chunks[0].audioBase64, 'base64').length, 2048)
  controller.close()
  await pending
  const empty = new FishAudioTtsService({ fetchImpl: async () => new Response(new Uint8Array()) })
  const errors = []
  const result = await empty.synthesize({ turnId: 'empty', text: 'Привет', config: { apiKey: 'key' }, onChunk: c => errors.push(c) })
  assert.match(result.error, /не вернул звук/)
  assert.match(errors[0].error, /не вернул звук/)
})

test('voice player reports an audio device resume failure and stops playback', async () => {
  const { createVoiceTtsPlayer } = load('src/renderer/src/voice/voice-tts-player.ts')
  const previousWindow = global.window
  const errors = []
  const states = []
  global.window = { AudioContext: class {
    constructor() { this.state = 'suspended'; this.destination = {} }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} } }
    async resume() { throw new Error('device unavailable') }
    async close() {}
  } }
  const player = createVoiceTtsPlayer({ onError: message => errors.push(message), onPlaybackStateChange: state => states.push(state) })
  try {
    player.enqueueChunk({ turnId: 'test', seq: 0, mimeType: 'audio/pcm;rate=24000', audioBase64: 'AAA=' })
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(errors, ['device unavailable'])
    assert.equal(player.isPlaying(), false)
    assert.deepEqual(states, [true, false])
  } finally { player.dispose(); global.window = previousWindow }
})

test('voice turn reports disabled TTS once but respects an explicitly muted speaker', async () => {
  const { VoiceTurnOrchestrator } = load('src/main/services/voice/VoiceTurnOrchestrator.ts')
  const orchestrator = new VoiceTurnOrchestrator({
    getChatConfig: () => baseChatConfig,
    getFishAudioConfig: () => ({ apiKey: 'key', enabled: false }),
    qaPipeline: { async runQa(params) {
      params.onSpeechSentence('Первое предложение.')
      params.onSpeechSentence('Второе предложение.')
      return { text: 'Первое предложение. Второе предложение.', spokenText: 'Первое предложение. Второе предложение.' }
    } }
  })
  const chunks = []
  await orchestrator.startTurn('sender', { turnId: 'disabled', transcript: 'Привет' }, { onTurnEvent: () => {}, onTtsChunk: c => chunks.push(c) })
  assert.equal(chunks.length, 1)
  assert.match(chunks[0].error, /Озвучивание отключено/)
  await orchestrator.startTurn('sender', { turnId: 'muted', transcript: 'Привет', speakResponse: false }, { onTurnEvent: () => {}, onTtsChunk: c => chunks.push(c) })
  assert.equal(chunks.length, 1)
})

// ---------------------------------------------------------------------------
// VoiceTurnOrchestrator & VoiceAssistantIpcHandler
// ---------------------------------------------------------------------------

test('VoiceTurnOrchestrator streams quick_qa into ordered TTS chunks and supports abort cancellation', async () => {
  const { VoiceIntentRouter } = load('src/main/services/voice/VoiceIntentRouter.ts')
  const { VoiceQaPipeline } = load('src/main/services/voice/VoiceQaPipeline.ts')
  const { FishAudioTtsService } = load('src/main/services/voice/FishAudioTtsService.ts')
  const { VoiceTurnOrchestrator } = load('src/main/services/voice/VoiceTurnOrchestrator.ts')

  const router = new VoiceIntentRouter({
    classifyFn: async () => ({
      content: '{"route":"quick_qa","confidence":0.96}',
      reasoningContent: '',
      toolCalls: [],
      status: 'completed'
    })
  })

  const qaPipeline = new VoiceQaPipeline({
    chatFn: async (_cfg, _msgs, _tools, onToken) => {
      onToken('Первое предложение готово. ')
      onToken('Второе предложение тоже.')
      return {
        content: 'Первое предложение готово. Второе предложение тоже.',
        reasoningContent: '',
        toolCalls: [],
        status: 'completed'
      }
    }
  })

  const synthesizedTexts = []
  const ttsService = new FishAudioTtsService({
    minEmitBytes: 1,
    fetchImpl: async (_url, init) => {
      const parsed = JSON.parse(init.body)
      synthesizedTexts.push(parsed.text)
      return new Response(new Uint8Array([9, 10]), { status: 200 })
    }
  })

  const orchestrator = new VoiceTurnOrchestrator({
    getChatConfig: () => baseChatConfig,
    getFishAudioConfig: () => ({ apiKey: 'fish-key', voiceId: '', enabled: true }),
    directQaOnly: false,
    router,
    qaPipeline,
    ttsService
  })

  const events = []
  const ttsChunks = []
  await orchestrator.startTurn(
    'sender-1',
    { turnId: 't-qa', transcript: 'Расскажи кратко про WebRTC' },
    {
      onTurnEvent: (e) => events.push(e),
      onTtsChunk: (c) => ttsChunks.push(c)
    }
  )

  assert.deepEqual(synthesizedTexts, ['Первое предложение готово.', 'Второе предложение тоже.'])
  assert.deepEqual(ttsChunks.map(c => c.seq), [0, 1, 2])
  assert.equal(ttsChunks[2].final, true)
  assert.equal(events.some(e => e.type === 'phase' && e.phase === 'classifying'), true)
  assert.equal(events.some(e => e.type === 'phase' && e.phase === 'speaking'), true)
  const finalEvt = events.find(e => e.type === 'final')
  assert.equal(finalEvt?.route, 'quick_qa')
  assert.equal(events[events.length - 1]?.phase, 'done')
})

test('VoiceTurnOrchestrator falls back to agent_task when os_action cannot resolve target, and aborts cleanly on cancel', async () => {
  const { VoiceIntentRouter } = load('src/main/services/voice/VoiceIntentRouter.ts')
  const { OsAppResolver } = load('src/main/services/voice/OsAppResolver.ts')
  const { VoiceActionExecutor } = load('src/main/services/voice/VoiceActionExecutor.ts')
  const { VoiceQaPipeline } = load('src/main/services/voice/VoiceQaPipeline.ts')
  const { VoiceTurnOrchestrator } = load('src/main/services/voice/VoiceTurnOrchestrator.ts')

  // 1) Unknown app falls back to agent_task
  const resolver = new OsAppResolver({
    platform: 'win32',
    env: {},
    execFile: async () => ({ stdout: '', stderr: '' }),
    spawnDetached: async () => {}
  })
  const actionExecutor = new VoiceActionExecutor({ platform: 'win32', appResolver: resolver })
  const agentPrompts = []
  const qaPipeline = new VoiceQaPipeline({
    agentTaskRunner: async (params) => {
      agentPrompts.push(params.prompt)
      params.onToken?.('Агент нашёл решение.')
      return { text: 'Агент нашёл решение.', spokenText: 'Агент нашёл решение.' }
    }
  })
  const orchestrator = new VoiceTurnOrchestrator({
    getChatConfig: () => baseChatConfig,
    directQaOnly: false,
    router: new VoiceIntentRouter({
      classifyFn: async () => ({
        content: '{"route":"os_action","confidence":0.9,"action":{"kind":"open_target","targetKind":"app","query":"неизвестная_утилита_99"}}',
        reasoningContent: '',
        toolCalls: [],
        status: 'completed'
      })
    }),
    actionExecutor,
    qaPipeline
  })

  const fallbackEvents = []
  await orchestrator.startTurn(
    'sender-2',
    { turnId: 't-fallback', transcript: 'открой неизвестная_утилита_99' },
    { onTurnEvent: (e) => fallbackEvents.push(e), onTtsChunk: () => {} }
  )

  assert.deepEqual(agentPrompts, ['открой неизвестная_утилита_99'])
  assert.equal(fallbackEvents.find(e => e.type === 'action')?.ok, false)
  assert.equal(fallbackEvents.find(e => e.type === 'final')?.route, 'agent_task')

  // 2) Active turn aborted via cancel()
  let ttsAborted = false
  const slowQa = new VoiceQaPipeline({
    chatFn: async (_cfg, _msgs, _tools, onToken, _r, _t, abortSignal) => {
      onToken('Начинаю длинный ответ. ')
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 500)
        abortSignal?.addEventListener('abort', () => {
          clearTimeout(timer)
          ttsAborted = true
          resolve()
        }, { once: true })
      })
      if (abortSignal?.aborted) throw new Error('Cancelled by user.')
      return { content: 'Done', reasoningContent: '', toolCalls: [], status: 'completed' }
    }
  })

  const slowOrchestrator = new VoiceTurnOrchestrator({
    getChatConfig: () => baseChatConfig,
    getFishAudioConfig: () => ({ apiKey: 'fish-key', enabled: true }),
    router: new VoiceIntentRouter({
      classifyFn: async () => ({ content: '{"route":"quick_qa","confidence":0.95}', reasoningContent: '', toolCalls: [], status: 'completed' })
    }),
    qaPipeline: slowQa
  })

  const cancelEvents = []
  const runPromise = slowOrchestrator.startTurn(
    'sender-3',
    { turnId: 't-cancel', transcript: 'расскажи длинную историю' },
    { onTurnEvent: (e) => cancelEvents.push(e), onTtsChunk: () => {} }
  )

  await new Promise(r => setTimeout(r, 25))
  assert.equal(slowOrchestrator.cancel('sender-3', 't-cancel'), true)
  await runPromise

  assert.equal(ttsAborted, true)
  assert.equal(cancelEvents.some(e => e.type === 'phase' && e.phase === 'cancelled'), true)
  assert.equal(cancelEvents.some(e => e.type === 'error'), false)
})

test('VoiceTurnOrchestrator defaults to direct quick_qa with reasoningEffort=none and skips classifier/tools', async () => {
  const { VoiceIntentRouter } = load('src/main/services/voice/VoiceIntentRouter.ts')
  const { VoiceQaPipeline } = load('src/main/services/voice/VoiceQaPipeline.ts')
  const { VoiceTurnOrchestrator } = load('src/main/services/voice/VoiceTurnOrchestrator.ts')

  let classifyCalled = false
  let seenReasoningEffort = ''
  const router = new VoiceIntentRouter({
    classifyFn: async () => {
      classifyCalled = true
      return { content: '{"route":"os_action"}', reasoningContent: '', toolCalls: [], status: 'completed' }
    }
  })
  const qaPipeline = new VoiceQaPipeline({
    chatFn: async (cfg, _msgs, _tools, onToken) => {
      seenReasoningEffort = cfg.reasoningEffort || ''
      onToken('Быстрый ответ готов.')
      return { content: 'Быстрый ответ готов.', reasoningContent: '', toolCalls: [], status: 'completed' }
    }
  })

  const orchestrator = new VoiceTurnOrchestrator({
    getChatConfig: () => baseChatConfig,
    router,
    qaPipeline
  })

  const events = []
  await orchestrator.startTurn(
    'sender-direct',
    { turnId: 't-direct', transcript: 'Открой браузер или расскажи шутку' },
    { onTurnEvent: (e) => events.push(e), onTtsChunk: () => {} }
  )

  assert.equal(classifyCalled, false)
  assert.equal(seenReasoningEffort, 'none')
  assert.equal(events.some(e => e.type === 'phase' && e.phase === 'classifying'), false)
  assert.equal(events.find(e => e.type === 'final')?.route, 'quick_qa')
})

test('voice turns use the configured fast model for routing and answering', async () => {
  const { VoiceTurnOrchestrator } = load('src/main/services/voice/VoiceTurnOrchestrator.ts')
  const seen = []
  const orchestrator = new VoiceTurnOrchestrator({
    getChatConfig: () => ({ ...baseChatConfig, model: 'main-model', fastModel: 'zipply-1-lite' }),
    directQaOnly: false,
    router: {
      classify: async ({ config }) => {
        seen.push(['router', config.model, config.fastModel])
        return { route: 'quick_qa', confidence: 1 }
      }
    },
    qaPipeline: {
      runQa: async ({ config }) => {
        seen.push(['answer', config.model, config.fastModel])
        return { text: 'Готово.', spokenText: 'Готово.' }
      }
    }
  })

  await orchestrator.startTurn('sender', { turnId: 'lite', transcript: 'Привет', speakResponse: false }, {
    onTurnEvent: () => {},
    onTtsChunk: () => {}
  })

  assert.deepEqual(seen, [
    ['router', 'zipply-1-lite', 'zipply-1-lite'],
    ['answer', 'zipply-1-lite', 'zipply-1-lite']
  ])

  const agentSeen = []
  const agentOrchestrator = new VoiceTurnOrchestrator({
    getChatConfig: () => ({ ...baseChatConfig, model: 'main-model', fastModel: 'zipply-1-lite' }),
    directQaOnly: false,
    router: { classify: async () => ({ route: 'agent_task', confidence: 1 }) },
    qaPipeline: {
      runAgentTask: async (_params, config) => {
        agentSeen.push(config.model, config.fastModel)
        return { text: 'Готово.' }
      }
    }
  })
  await agentOrchestrator.startTurn('sender', { turnId: 'agent', transcript: 'Проверь проект', speakResponse: false }, {
    onTurnEvent: () => {},
    onTtsChunk: () => {}
  })
  assert.deepEqual(agentSeen, ['zipply-1-lite', 'zipply-1-lite'])
})

test('validateVoiceTurnStartRequest validates IPC request payloads strictly', () => {
  const { validateVoiceTurnStartRequest } = load('src/main/ipc/VoiceAssistantIpcHandler.ts')

  const valid = validateVoiceTurnStartRequest({
    turnId: ' turn-1 ',
    transcript: ' привет ',
    history: [{ role: 'user', content: 'hi' }, { role: 'invalid', content: 'skip' }],
    speakResponse: false
  })
  assert.equal(valid.turnId, 'turn-1')
  assert.equal(valid.transcript, 'привет')
  assert.equal(valid.history?.length, 1)
  assert.equal(valid.speakResponse, false)

  assert.throws(() => validateVoiceTurnStartRequest({ turnId: '', transcript: 'hi' }))
  assert.throws(() => validateVoiceTurnStartRequest({ turnId: 't1', transcript: '   ' }))
  assert.throws(() => validateVoiceTurnStartRequest(null))
})

test('VoiceTtsPlayer supports duck, unduck, played duration tracking, and smooth fade-out stop', async () => {
  const { createVoiceTtsPlayer } = load('src/renderer/src/voice/voice-tts-player.ts')
  const previousWindow = global.window
  let suspended = 0
  let resumed = 0
  global.window = {
    AudioContext: class {
      constructor() { this.state = 'running'; this.currentTime = 0; this.destination = {} }
      createGain() {
        return {
          gain: { value: 1, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} },
          connect() {},
          disconnect() {}
        }
      }
      createBuffer(_ch, len, sr) {
        return { duration: len / sr, getChannelData: () => new Float32Array(len) }
      }
      createBufferSource() {
        return { buffer: null, onended: null, connect() {}, disconnect() {}, start() {}, stop() {} }
      }
      async suspend() { this.state = 'suspended'; suspended++ }
      async resume() { this.state = 'running'; resumed++ }
      async close() {}
    }
  }
  const player = createVoiceTtsPlayer()
  try {
    player.enqueueChunk({ turnId: 't-duck', seq: 0, mimeType: 'audio/pcm;rate=24000', audioBase64: 'AAA=' })
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve))
    assert.equal(player.isPlaying(), true)

    player.duck(10)
    assert.equal(player.isDucked(), true)
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(suspended, 1)

    player.unduck(10)
    assert.equal(player.isDucked(), false)
    assert.ok(resumed >= 1)
    assert.ok(player.getPlayedDurationMs() >= 0)

    player.stop('t-duck', 15)
    assert.equal(player.isPlaying(), false)
    assert.deepEqual(player.getOutputBands(9), new Array(9).fill(0))
    await new Promise(resolve => setTimeout(resolve, 30))
  } finally {
    player.dispose()
    global.window = previousWindow
  }
})

test('VoiceIntentRouter skips classifier LLM on conversational queries while routing OS/web/workspace intents', async () => {
  const { VoiceIntentRouter, isDeterministicFarewellCommand } = load('src/main/services/voice/VoiceIntentRouter.ts')
  assert.equal(isDeterministicFarewellCommand('Спасибо большое!'), true)
  assert.equal(isDeterministicFarewellCommand('расскажи про космос'), false)

  let classifyCalls = 0
  const router = new VoiceIntentRouter({
    classifyFn: async () => {
      classifyCalls++
      return { content: '{"route":"web_qa","confidence":0.95,"searchQuery":"погода сегодня"}', reasoningContent: '', toolCalls: [], status: 'completed' }
    }
  })

  const fast = await router.classify({ transcript: 'Объясни, почему небо голубое', config: baseChatConfig })
  assert.equal(fast.route, 'quick_qa')
  assert.equal(classifyCalls, 0)

  const web = await router.classify({ transcript: 'Какая погода сегодня в Москве', config: baseChatConfig })
  assert.equal(web.route, 'web_qa')
  assert.equal(classifyCalls, 1)
})

test('SentenceChunker with fastFirstClause flushes first long clause early and keeps full sentences after', () => {
  const { SentenceChunker } = load('src/main/services/voice/VoiceTextNormalizer.ts')
  const chunker = new SentenceChunker({ fastFirstClause: true })
  const first = chunker.push('Хороший вопрос, давайте разберёмся по порядку, чтобы ')
  assert.equal(first.length, 1)
  assert.equal(first[0], 'Хороший вопрос, давайте разберёмся по порядку,')
  const second = [
    ...chunker.push('всё стало ясно. А теперь вторая фраза, без спешки.'),
    ...chunker.flush()
  ]
  assert.deepEqual(second, ['чтобы всё стало ясно.', 'А теперь вторая фраза, без спешки.'])
})

test('VoiceTurnOrchestrator prefetches TTS sentences in parallel with strict seq ordering and respects [IGNORE]', async () => {
  const { VoiceQaPipeline } = load('src/main/services/voice/VoiceQaPipeline.ts')
  const { FishAudioTtsService } = load('src/main/services/voice/FishAudioTtsService.ts')
  const { VoiceTurnOrchestrator } = load('src/main/services/voice/VoiceTurnOrchestrator.ts')

  const qaPipeline = new VoiceQaPipeline({
    chatFn: async (_cfg, _msgs, _tools, onToken) => {
      onToken('Первое предложение готово. Второе предложение готово.')
      return { content: 'Первое предложение готово. Второе предложение готово.', reasoningContent: '', toolCalls: [], status: 'completed' }
    }
  })
  // Make sentence 2 resolve faster than sentence 1 to verify strict seq ordering
  const ttsService = new FishAudioTtsService({
    minEmitBytes: 1,
    fetchImpl: async (_url, init) => {
      const text = JSON.parse(init.body).text
      await new Promise(r => setTimeout(r, text.includes('Первое') ? 35 : 5))
      return new Response(new Uint8Array([1, 2]), { status: 200 })
    }
  })
  const orchestrator = new VoiceTurnOrchestrator({
    getChatConfig: () => baseChatConfig,
    getFishAudioConfig: () => ({ apiKey: 'fish-key', enabled: true }),
    qaPipeline,
    ttsService
  })
  const chunks = []
  await orchestrator.startTurn('s-par', { turnId: 't-par', transcript: 'Привет' }, {
    onTurnEvent: () => {},
    onTtsChunk: (c) => chunks.push(c)
  })
  assert.deepEqual(chunks.map(c => c.seq), [0, 1, 2])
  assert.equal(chunks[2].final, true)

  const ignorePipeline = new VoiceQaPipeline({
    chatFn: async (_cfg, _msgs, _tools, onToken) => {
      onToken('[IGNORE]')
      return { content: '[IGNORE]', reasoningContent: '', toolCalls: [], status: 'completed' }
    }
  })
  const ignoreEvents = []
  const ignoreChunks = []
  const ignoreOrchestrator = new VoiceTurnOrchestrator({
    getChatConfig: () => baseChatConfig,
    getFishAudioConfig: () => ({ apiKey: 'fish-key', enabled: true }),
    qaPipeline: ignorePipeline,
    ttsService
  })
  await ignoreOrchestrator.startTurn('s-ign', { turnId: 't-ign', transcript: 'бла бла', isFollowUp: true }, {
    onTurnEvent: (e) => ignoreEvents.push(e),
    onTtsChunk: (c) => ignoreChunks.push(c)
  })
  assert.equal(ignoreChunks.length, 0)
  assert.equal(ignoreEvents.some(e => e.type === 'phase' && e.phase === 'cancelled'), true)
})


test('standalone VoiceAgent answers directly with zero tools and zero web search and falls back when reasoning is mandatory', async () => {
  const { VoiceAgent } = load('src/main/services/voice/VoiceAgent.ts')
  const { VoiceTurnOrchestrator } = load('src/main/services/voice/VoiceTurnOrchestrator.ts')

  const seenCalls = []
  const agent = new VoiceAgent({
    chatFn: async (cfg, messages, tools, onContentChunk) => {
      seenCalls.push({ reasoningEffort: cfg.reasoningEffort, tools })
      assert.equal(messages[0].role, 'system')
      assert.equal(messages[messages.length - 1].content, 'Привет, как дела?')
      if (cfg.reasoningEffort === 'none') {
        throw new Error('API error HTTP 400: Reasoning is mandatory for this endpoint and cannot be disabled.')
      }
      onContentChunk('Всё отлично! ')
      onContentChunk('Готов к работе.')
      return { content: 'Всё отлично! Готов к работе.', tool_calls: [] }
    }
  })

  const orchestrator = new VoiceTurnOrchestrator({
    getChatConfig: () => ({ router: 'openrouter', apiKey: 'k', baseUrl: 'https://openrouter.ai/api/v1', model: 'm', fastModel: 'f' }),
    directQaOnly: true,
    voiceAgent: agent
  })

  const events = []
  await orchestrator.startTurn(
    'win-1',
    { turnId: 't-voice-agent', transcript: 'Привет, как дела?', speakResponse: false },
    { onTurnEvent: (e) => events.push(e), onTtsChunk: () => {} }
  )

  assert.deepEqual(seenCalls, [
    { reasoningEffort: 'none', tools: undefined },
    { reasoningEffort: 'default', tools: undefined }
  ])
  const final = events.find((e) => e.type === 'final')
  assert.equal(final.text, 'Всё отлично! Готов к работе.')
  assert.equal(final.route, 'quick_qa')
})

test('VoiceFastClassifier handles 0ms chitchat, deterministic screenshot, context-aware routing, and error fallback', async () => {
  const { VoiceFastClassifier } = load('src/main/services/voice/VoiceFastClassifier.ts')
  let llmCalls = 0
  const classifier = new VoiceFastClassifier({
    classifyFn: async (_cfg, messages) => {
      llmCalls += 1
      const userMsg = messages[messages.length - 1].content
      if (userMsg.includes('а ещё')) {
        return { content: JSON.stringify({ toolkit: 'web_search', query: 'курс доллара сегодня', confidence: 0.94 }) }
      }
      if (userMsg.includes('ошибка')) {
        return { content: '```json\n{"toolkit":"see_screen","focus":"error dialog","confidence":0.91}\n```' }
      }
      throw new Error('classifier network timeout')
    }
  })

  const cfg = { router: 'openrouter', apiKey: 'k', baseUrl: 'https://openrouter.ai/api/v1', model: 'm', fastModel: 'f' }

  const chatRes = await classifier.classify({ transcript: 'Привет, как дела?', config: cfg })
  assert.equal(chatRes.toolkit, 'none')
  assert.equal(llmCalls, 0)

  const shotRes = await classifier.classify({ transcript: 'Джарвис, сделай скриншот', config: cfg })
  assert.equal(shotRes.toolkit, 'screenshot')
  assert.equal(llmCalls, 0)

  const ctxRes = await classifier.classify({
    transcript: 'а ещё',
    history: [{ role: 'user', content: 'Какой сегодня курс евро?' }, { role: 'assistant', content: '98 рублей.' }],
    config: cfg
  })
  assert.equal(ctxRes.toolkit, 'web_search')
  assert.equal(ctxRes.query, 'курс доллара сегодня')
  assert.equal(llmCalls, 1)

  const screenRes = await classifier.classify({ transcript: 'посмотри что это за ошибка на экране', config: cfg })
  assert.equal(screenRes.toolkit, 'see_screen')
  assert.equal(screenRes.focus, 'error dialog')

  const fallbackRes = await classifier.classify({ transcript: 'найди последнюю версию node', config: cfg })
  assert.equal(fallbackRes.toolkit, 'web_search')
})

test('VoiceTurnOrchestrator fastToolkits dispatches web_search, see_screen, and screenshot cleanly', async () => {
  const { VoiceTurnOrchestrator } = load('src/main/services/voice/VoiceTurnOrchestrator.ts')
  const { VoiceAgent } = load('src/main/services/voice/VoiceAgent.ts')

  const agentCalls = []
  const agent = new VoiceAgent({
    chatFn: async (_cfg, messages, _tools, onChunk) => {
      agentCalls.push(messages[messages.length - 1].content)
      onChunk('Готово.')
      return { content: 'Готово.', tool_calls: [] }
    }
  })

  const screenService = {
    captureForVision: async () => ({ dataUrl: 'data:image/jpeg;base64,ZmFrZQ==', width: 1280, height: 720 }),
    saveFastScreenshot: async () => ({ ok: true, filePath: 'C:/Users/test/Pictures/Screenshots/Zipply-1.png', fileName: 'Zipply-1.png', copiedToClipboard: true })
  }

  const qaPipeline = {
    searchWeb: async (query) => ({ ok: true, context: `Результаты по "${query}": 22°C, солнечно.` })
  }

  const fastClassifier = {
    classify: async ({ transcript }) => {
      if (transcript.includes('погода')) return { toolkit: 'web_search', query: 'погода Москва', confidence: 0.95 }
      if (transcript.includes('экране')) return { toolkit: 'see_screen', focus: 'active window', confidence: 0.92 }
      if (transcript.includes('скрин')) return { toolkit: 'screenshot', confidence: 0.99 }
      return { toolkit: 'none', confidence: 0.9 }
    }
  }

  const orchestrator = new VoiceTurnOrchestrator({
    getChatConfig: () => ({ router: 'openrouter', apiKey: 'k', baseUrl: 'https://openrouter.ai/api/v1', model: 'm', fastModel: 'f' }),
    fastToolkits: true,
    fastClassifier,
    screenService,
    qaPipeline,
    voiceAgent: agent
  })

  const webEvents = []
  await orchestrator.startTurn(
    'w-1',
    { turnId: 't-web', transcript: 'Какая сейчас погода?', speakResponse: false },
    { onTurnEvent: (e) => webEvents.push(e), onTtsChunk: () => {} }
  )
  assert.equal(webEvents.some(e => e.type === 'toolkit' && e.toolkit.kind === 'web_search' && e.toolkit.state === 'running'), true)
  assert.equal(webEvents.some(e => e.type === 'toolkit' && e.toolkit.kind === 'web_search' && e.toolkit.state === 'done'), true)
  assert.equal(typeof agentCalls[0], 'string')
  assert.equal(agentCalls[0].includes('Результаты по "погода Москва"'), true)

  const seeEvents = []
  await orchestrator.startTurn(
    'w-1',
    { turnId: 't-see', transcript: 'Что у меня на экране?', speakResponse: false },
    { onTurnEvent: (e) => seeEvents.push(e), onTtsChunk: () => {} }
  )
  assert.equal(seeEvents.some(e => e.type === 'toolkit' && e.toolkit.kind === 'see_screen' && e.toolkit.state === 'done'), true)
  assert.equal(Array.isArray(agentCalls[1]), true)
  assert.equal(agentCalls[1].some(p => p.type === 'image_url' && p.image_url.url === 'data:image/jpeg;base64,ZmFrZQ=='), true)

  const shotEvents = []
  await orchestrator.startTurn(
    'w-1',
    { turnId: 't-shot', transcript: 'Сделай скриншот', speakResponse: false },
    { onTurnEvent: (e) => shotEvents.push(e), onTtsChunk: () => {} }
  )
  assert.equal(shotEvents.some(e => e.type === 'toolkit' && e.toolkit.kind === 'screenshot' && e.toolkit.state === 'done'), true)
  assert.equal(shotEvents.some(e => e.type === 'action' && e.ok === true), true)
  assert.equal(agentCalls.length, 2)
})

test('VoiceAssistantIpcHandler sanitizeOverlayPayload preserves valid toolkit payload', () => {
  const { sanitizeOverlayPayload } = load('src/main/ipc/VoiceAssistantIpcHandler.ts')
  const valid = sanitizeOverlayPayload({
    phase: 'thinking',
    queryText: 'Погода',
    toolkit: { kind: 'web_search', state: 'running', label: 'Ищу в интернете', detail: 'погода' }
  })
  assert.deepEqual(valid.toolkit, {
    kind: 'web_search',
    state: 'running',
    label: 'Ищу в интернете',
    detail: 'погода'
  })

  const invalid = sanitizeOverlayPayload({
    phase: 'thinking',
    toolkit: { kind: 'unknown_tool', state: 'running', label: 'Bad' }
  })
  assert.equal(invalid.toolkit, undefined)
})

test('VoiceFastClassifier fast-paths only chitchat and routes real requests to LLM classifier', async () => {
  const { VoiceFastClassifier, mightNeedToolkit } = load('src/main/services/voice/VoiceFastClassifier.ts')
  assert.equal(mightNeedToolkit('Привет, как дела?'), false)
  assert.equal(mightNeedToolkit('Спасибо'), false)
  assert.equal(mightNeedToolkit('Что там сейчас с битком?'), true)
  assert.equal(mightNeedToolkit('Проверь что не так'), true)
  assert.equal(mightNeedToolkit('Джараз. Что взять?'), true)

  let calls = 0
  const classifier = new VoiceFastClassifier({
    classifyFn: async () => {
      calls++
      return { content: JSON.stringify({ toolkit: 'web_search', query: 'курс биткоина', confidence: 0.95 }) }
    }
  })
  const cfg = { router: 'openrouter', apiKey: 'k', baseUrl: 'https://openrouter.ai/api/v1', model: 'm', fastModel: 'f' }
  const res = await classifier.classify({ transcript: 'Что там сейчас с битком?', config: cfg })
  assert.equal(calls, 1)
  assert.equal(res.toolkit, 'web_search')
  assert.equal(res.query, 'курс биткоина')
})

test('VoiceTerminalService safety gate and VoiceTurnOrchestrator terminal toolkit work end-to-end', async () => {
  const { VoiceTerminalService } = load('src/main/services/voice/VoiceTerminalService.ts')
  const { VoiceFastClassifier } = load('src/main/services/voice/VoiceFastClassifier.ts')
  const { VoiceTurnOrchestrator } = load('src/main/services/voice/VoiceTurnOrchestrator.ts')
  const { VoiceAgent } = load('src/main/services/voice/VoiceAgent.ts')
  const { sanitizeOverlayPayload } = load('src/main/ipc/VoiceAssistantIpcHandler.ts')

  const term = new VoiceTerminalService({
    execFn: async (cmd) => ({ stdout: `branch main clean (${cmd})`, stderr: '', exitCode: 0 })
  })

  const blocked = await term.runCommand('rm -rf /')
  assert.equal(blocked.ok, false)
  assert.equal(blocked.blocked, true)

  const okRes = await term.runCommand('git status')
  assert.equal(okRes.ok, true)
  assert.equal(okRes.stdout.includes('branch main clean'), true)

  const termOverlay = sanitizeOverlayPayload({
    phase: 'thinking',
    toolkit: { kind: 'terminal', state: 'running', label: 'Выполняю в терминале', detail: 'git status' }
  })
  assert.equal(termOverlay.toolkit.kind, 'terminal')

  const classifier = new VoiceFastClassifier({
    classifyFn: async () => ({
      content: JSON.stringify({ toolkit: 'terminal', command: 'git status', confidence: 0.95 })
    })
  })

  let seenPrompt = ''
  const agent = new VoiceAgent({
    chatFn: async (_cfg, messages, _tools, onChunk) => {
      seenPrompt = messages[messages.length - 1].content
      onChunk('Ветка main чистая.')
      return { content: 'Ветка main чистая.', tool_calls: [] }
    }
  })

  const cfg = { router: 'openrouter', apiKey: 'k', baseUrl: 'https://openrouter.ai/api/v1', model: 'm', fastModel: 'f' }
  const orchestrator = new VoiceTurnOrchestrator({
    getChatConfig: () => cfg,
    fastToolkits: true,
    fastClassifier: classifier,
    terminalService: term,
    voiceAgent: agent
  })

  const events = []
  await orchestrator.startTurn(
    'w-term',
    { turnId: 't-term', transcript: 'проверь git status в терминале', speakResponse: false },
    { onTurnEvent: (e) => events.push(e), onTtsChunk: () => {} }
  )
  assert.equal(events.some((e) => e.type === 'toolkit' && e.toolkit.kind === 'terminal' && e.toolkit.state === 'done'), true)
  assert.equal(seenPrompt.includes('branch main clean'), true)
})
