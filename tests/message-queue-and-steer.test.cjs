const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const fs = require('node:fs/promises')
const os = require('node:os')
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')

function load(file, mocks = {}) {
  const source = path.resolve(file)
  const output = buildSync({
    entryPoints: [source],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external',
    loader: { '.svg': 'dataurl', '.css': 'empty' }
  })
  const mod = new Module(source, module)
  mod.filename = source
  mod.paths = module.paths
  const originalLoad = Module._load
  Module._load = function (id, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, id)) return mocks[id]
    return originalLoad.call(this, id, parent, isMain)
  }
  try {
    mod._compile(output.outputFiles[0].text, source)
  } finally {
    Module._load = originalLoad
  }
  return mod.exports
}

function createUseChatHarness(withSteer = true) {
  const original = {
    load: Module._load,
    window: global.window,
    storage: global.localStorage,
    raf: global.requestAnimationFrame,
    cancel: global.cancelAnimationFrame,
    timeout: global.setTimeout,
    clearTimeout: global.clearTimeout
  }
  const slots = []
  let cursor = 0
  let effects = []
  let listener
  let frame = null
  const sent = []
  const steers = []
  const cancelled = []
  const updates = []
  const react = {
    useState(initial) {
      const i = cursor++
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial
      return [slots[i], value => { slots[i] = typeof value === 'function' ? value(slots[i]) : value }]
    },
    useRef(initial) {
      const i = cursor++
      if (!(i in slots)) slots[i] = { current: initial }
      return slots[i]
    },
    useCallback(fn) { cursor++; return fn },
    useEffect(fn, deps) {
      const i = cursor++
      const prev = slots[i]
      if (!prev || !deps || deps.some((v, j) => v !== prev.deps?.[j])) {
        effects.push(() => { prev?.cleanup?.(); slots[i] = { deps, cleanup: fn() } })
      }
    }
  }
  const storage = new Map([['zipply_app_settings_v1', JSON.stringify({ apiKey: 'test-key' })]])
  global.setTimeout = () => 1
  global.clearTimeout = () => {}
  global.localStorage = { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) }
  global.requestAnimationFrame = callback => { frame = callback; return 1 }
  global.cancelAnimationFrame = () => { frame = null }
  global.window = {
    addEventListener() {},
    removeEventListener() {},
    api: {
      agent: {
        onEvent(fn) { listener = fn; return () => {} },
        chat(history, config, requestId, _agentId, sessionId, extensionRefs) {
          sent.push({ history, config, requestId, sessionId, extensionRefs })
        },
        ...(withSteer ? {
          steer(requestId, sessionId, text, options) {
            steers.push({ requestId, sessionId, text, options })
          }
        } : {}),
        cancel(id) { cancelled.push(id) },
        answerUncensoredMode() {},
        generateTitle: async () => null
      }
    }
  }

  Module._load = function (id, ...args) {
    return id === 'react' ? react : original.load.call(this, id, ...args)
  }
  const { useChat } = load('src/renderer/src/hooks/useChat.ts')
  Module._load = original.load

  const update = (...args) => updates.push(args)
  return {
    render(activeSession, sessions) {
      cursor = 0
      effects = []
      const hook = useChat({ activeSession, sessions, onUpdateSessionMessages: update })
      for (const effect of effects) effect()
      return hook
    },
    emit(event) { listener(event) },
    flush() { const cb = frame; frame = null; cb?.() },
    sent,
    steers,
    cancelled,
    updates,
    cleanup() {
      for (const slot of slots) slot?.cleanup?.()
      Module._load = original.load
      global.window = original.window
      global.localStorage = original.storage
      global.requestAnimationFrame = original.raf
      global.cancelAnimationFrame = original.cancel
      global.setTimeout = original.timeout
      global.clearTimeout = original.clearTimeout
    }
  }
}

test('applyEventsToMessages splits on steer_applied so pre-steer output stays above and post-steer output renders below', () => {
  const { applyEventsToMessages } = load('src/renderer/src/services/agentEventReducer.ts')
  const initial = [
    { id: 'u1', role: 'user', content: 'Первая задача' },
    { id: 'a1', role: 'assistant', content: '', blocks: [], isStreaming: true }
  ]
  const updated = applyEventsToMessages(initial, [
    { type: 'token', roundId: 'r1', content: 'Читаю файлы...' },
    { type: 'tool_start', roundId: 'r1', callId: 'c1', toolName: 'read_file', args: { path: 'a.ts' } },
    { type: 'tool_result', callId: 'c1', result: 'ok' },
    { type: 'tool_call_stream', roundId: 'r2', callId: 'c2', toolName: 'write_file', argsDelta: '{"path":"b.ts"' },
    { type: 'steer_applied', steerId: 'q1', content: 'Не пиши b.ts, проверь c.ts' },
    { type: 'token', roundId: 'r3', content: 'Понял, проверяю c.ts.' },
    { type: 'done' }
  ], 'a1')

  assert.equal(updated.length, 4)
  assert.equal(updated[0].id, 'u1')
  assert.equal(updated[1].id, 'a1')
  assert.equal(updated[1].isStreaming, false)
  assert.equal(updated[1].blocks[0].content, 'Читаю файлы...')
  assert.equal(updated[1].blocks[1].tool.status, 'completed')
  assert.equal(updated[1].blocks[2].tool.status, 'error', 'unfinished pre-steer streaming tool is finalized')

  assert.equal(updated[2].role, 'user')
  assert.equal(updated[2].id, 'user-q1')
  assert.equal(updated[2].content, 'Не пиши b.ts, проверь c.ts')

  assert.equal(updated[3].role, 'assistant')
  assert.equal(updated[3].isStreaming, false)
  assert.equal(updated[3].blocks.length, 1)
  assert.equal(updated[3].blocks[0].content, 'Понял, проверяю c.ts.')
})

test('applyEventsToMessages replaces an empty streaming placeholder on steer_applied without leaving a blank assistant bubble', () => {
  const { applyEventsToMessages } = load('src/renderer/src/services/agentEventReducer.ts')
  const initial = [
    { id: 'u1', role: 'user', content: 'Задача 1' },
    { id: 'a1', role: 'assistant', content: '', blocks: [], isStreaming: true }
  ]
  const updated = applyEventsToMessages(initial, [
    { type: 'steer_applied', steerId: 'q1', content: 'Поправка 1' },
    { type: 'steer_applied', steerId: 'q2', content: 'Поправка 2' },
    { type: 'token', roundId: 'r2', content: 'Ответ на обе поправки.' },
    { type: 'done' }
  ], 'a1')

  assert.deepEqual(updated.map(m => [m.role, m.content || m.blocks?.map(b => b.content).join('')]), [
    ['user', 'Задача 1'],
    ['user', 'Поправка 1'],
    ['user', 'Поправка 2'],
    ['assistant', 'Ответ на обе поправки.']
  ])
})

test('messages sent while streaming are queued and dispatched strictly one by one after each completed turn', () => {
  const h = createUseChatHarness(true)
  const session = { id: 'chat-1', title: 'Чат', messages: [] }
  try {
    let hook = h.render(session, [session])
    hook.sendMessage('Задача 1')
    assert.equal(h.sent.length, 1)
    const req1 = h.sent[0].requestId

    h.emit({ type: 'token', requestId: req1, content: 'Работаю над задачей 1...' })
    h.flush()

    // User sends 3 follow-ups while run 1 is still active
    hook = h.render(session, [session])
    hook.sendMessage('Дополнение 1')
    hook.sendMessage('Дополнение 2')
    hook.sendMessage('Дополнение 3')

    hook = h.render(session, [session])
    assert.equal(h.steers.length, 0, 'queued messages must not steer until explicitly sent now')
    assert.deepEqual(hook.queuedMessages.map(q => q.content), ['Дополнение 1', 'Дополнение 2', 'Дополнение 3'])
    assert.deepEqual(hook.messages.map(m => m.role), ['user', 'assistant'], 'queued items stay out of the active message feed')

    // Finish turn 1 -> only Дополнение 1 should dispatch
    h.emit({ type: 'run_summary', requestId: req1, summary: { reason: 'completed', rounds: 1, usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, elapsedMs: 1, checks: [], verificationStatus: 'answered', unverifiedCriteria: [] } })
    h.emit({ type: 'done', requestId: req1 })

    assert.equal(h.sent.length, 2)
    const req2 = h.sent[1].requestId
    assert.equal(h.sent[1].history.at(-1).content, 'Дополнение 1')
    hook = h.render(session, [session])
    assert.deepEqual(hook.queuedMessages.map(q => q.content), ['Дополнение 2', 'Дополнение 3'])
    assert.deepEqual(hook.messages.map(m => [m.role, m.content ?? null]), [
      ['user', 'Задача 1'],
      ['assistant', ''],
      ['user', 'Дополнение 1'],
      ['assistant', '']
    ])

    // Finish turn 2 -> Дополнение 2 dispatches
    h.emit({ type: 'token', requestId: req2, content: 'Ответ 2' })
    h.flush()
    h.emit({ type: 'done', requestId: req2 })
    assert.equal(h.sent.length, 3)
    assert.equal(h.sent[2].history.at(-1).content, 'Дополнение 2')
    hook = h.render(session, [session])
    assert.deepEqual(hook.queuedMessages.map(q => q.content), ['Дополнение 3'])

    // Finish turn 3 -> Дополнение 3 dispatches
    h.emit({ type: 'done', requestId: h.sent[2].requestId })
    assert.equal(h.sent.length, 4)
    assert.equal(h.sent[3].history.at(-1).content, 'Дополнение 3')
    hook = h.render(session, [session])
    assert.equal(hook.queuedMessages.length, 0)
  } finally {
    h.cleanup()
  }
})

test('cancelling or failing a run pauses the queue without losing queued items', () => {
  const h = createUseChatHarness(true)
  const session = { id: 'chat-stop', title: 'Stop', messages: [] }
  try {
    let hook = h.render(session, [session])
    hook.sendMessage('Задача 1')
    const req1 = h.sent[0].requestId

    hook = h.render(session, [session])
    hook.sendMessage('Следующий шаг')
    hook.sendMessage('И ещё шаг')
    hook = h.render(session, [session])
    assert.equal(hook.queuedMessages.length, 2)

    hook.cancelStream()
    h.emit({ type: 'run_summary', requestId: req1, summary: { reason: 'cancelled', rounds: 1, usage: { promptTokens: 1, completionTokens: 0, totalTokens: 1 }, elapsedMs: 1, checks: [], verificationStatus: 'unverified', unverifiedCriteria: [] } })
    h.emit({ type: 'error', requestId: req1, message: 'Операция отменена пользователем.' })

    assert.equal(h.sent.length, 1, 'queue must not auto-run after user cancellation')
    hook = h.render(session, [session])
    assert.deepEqual(hook.queuedMessages.map(q => q.content), ['Следующий шаг', 'И ещё шаг'])

    // User removes second item and manually clicks Send on first item while idle
    hook.removeQueuedMessage(hook.queuedMessages[1].id)
    hook = h.render(session, [session])
    assert.deepEqual(hook.queuedMessages.map(q => q.content), ['Следующий шаг'])

    hook.sendNowFromQueue(hook.queuedMessages[0].id)
    assert.equal(h.sent.length, 2)
    assert.equal(h.sent[1].history.at(-1).content, 'Следующий шаг')
    hook = h.render(session, [session])
    assert.equal(hook.queuedMessages.length, 0)
  } finally {
    h.cleanup()
  }
})

test('sendNowFromQueue keeps message out of feed until AI perceives steer_applied, then continues response below it', () => {
  const h = createUseChatHarness(true)
  const session = { id: 'chat-now', title: 'Now', messages: [] }
  try {
    let hook = h.render(session, [session])
    hook.sendMessage('Сделай X')
    const req1 = h.sent[0].requestId

    h.emit({ type: 'token', requestId: req1, roundId: 'r1', content: 'Начинаю X...' })
    h.flush()

    hook = h.render(session, [session])
    hook.sendMessage('Сделай вместо этого Y')
    hook.sendMessage('Потом проверь Z')
    hook = h.render(session, [session])
    const [firstQ, secondQ] = hook.queuedMessages

    // Click "Отправить сейчас" on first queued message
    hook.sendNowFromQueue(firstQ.id)
    assert.equal(h.steers.length, 1)
    assert.equal(h.steers[0].text, 'Сделай вместо этого Y')
    assert.equal(h.steers[0].options.immediate, true)
    assert.equal(h.steers[0].options.steerId, firstQ.id)

    hook = h.render(session, [session])
    assert.equal(hook.queuedMessages[0].status, 'sending')
    assert.equal(hook.messages.length, 2, 'before steer_applied, user bubble is NOT prematurely dumped below assistant1')

    // Even if one last buffered token arrives before steer_applied, it stays in assistant1 above
    h.emit({ type: 'token', requestId: req1, roundId: 'r1', content: ' ещё деталь.' })
    h.emit({ type: 'steer_applied', requestId: req1, steerId: firstQ.id, content: 'Сделай вместо этого Y' })
    h.emit({ type: 'token', requestId: req1, roundId: 'r2', content: 'Хорошо, выполняю Y!' })
    h.flush()

    hook = h.render(session, [session])
    assert.deepEqual(hook.queuedMessages.map(q => q.content), ['Потом проверь Z'])
    assert.equal(hook.messages.length, 4)
    assert.equal(hook.messages[1].blocks[0].content, 'Начинаю X... ещё деталь.')
    assert.equal(hook.messages[1].isStreaming, false)
    assert.equal(hook.messages[2].role, 'user')
    assert.equal(hook.messages[2].content, 'Сделай вместо этого Y')
    assert.equal(hook.messages[3].role, 'assistant')
    assert.equal(hook.messages[3].isStreaming, true)
    assert.equal(hook.messages[3].blocks[0].content, 'Хорошо, выполняю Y!')

    // Finishing the steered run dispatches the remaining queued item "Потом проверь Z"
    h.emit({ type: 'done', requestId: req1 })
    assert.equal(h.sent.length, 2)
    assert.equal(h.sent[1].history.at(-1).content, 'Потом проверь Z')
  } finally {
    h.cleanup()
  }
})

test('AgentIpcHandler + AgentRunner interrupt an active LLM stream on immediate steer, emit steer_applied, and keep clean history', async () => {
  const listeners = new Map()
  const ipcMainMock = { on: (ch, fn) => listeners.set(ch, fn), handle: () => {} }
  const { AgentIpcHandler } = load('src/main/ipc/AgentIpcHandler.ts', {
    electron: { ipcMain: ipcMainMock, BrowserWindow: { getAllWindows: () => [] }, app: { getPath: () => os.tmpdir() } },
    '../agent/services/TerminalSessionManager': {
      terminalSessionManager: { stopRequest: async () => {}, stopSession: async () => {} }
    }
  })
  const { PluginManager } = load('src/main/agent/plugins/PluginManager.ts')
  const { applyEventsToMessages } = load('src/renderer/src/services/agentEventReducer.ts')
  const { buildAgentHistory } = load('src/renderer/src/services/agentHistory.ts')

  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-immediate-steer-'))
  const originalFetch = global.fetch
  const requestBodies = []
  let firstChunkSent
  const firstChunkReady = new Promise(resolve => { firstChunkSent = resolve })
  let reqCount = 0

  global.fetch = async (_url, options) => {
    requestBodies.push(JSON.parse(options.body))
    reqCount++
    if (reqCount === 1) {
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Начинаю длинный ответ..."}}]}\n\n'))
          firstChunkSent()
          options.signal?.addEventListener('abort', () => {
            try { controller.error(new DOMException('Aborted', 'AbortError')) } catch {}
          }, { once: true })
        }
      }))
    }
    return new Response(
      'data: {"choices":[{"delta":{"content":"Принял срочную поправку!"},"finish_reason":"stop"}]}\n\n' +
      'data: [DONE]\n\n'
    )
  }

  const events = []
  const sender = {
    id: 5,
    mainFrame: {},
    isDestroyed: () => false,
    once: () => {},
    removeListener: () => {},
    send: (_ch, evt) => events.push(evt)
  }

  try {
    const ipc = new AgentIpcHandler(new PluginManager(ws))
    ipc.register()

    const chatPromise = listeners.get('agent:chat')(
      { sender, senderFrame: sender.mainFrame },
      {
        sessionId: 's-immediate',
        requestId: 'req-immediate',
        history: [{ role: 'user', content: 'Расскажи подробно' }],
        settings: { model: 'test', stream: true, workspacePath: ws }
      }
    )

    await firstChunkReady
    // Give SSE parser a tick to emit the first token
    await new Promise(resolve => setTimeout(resolve, 25))

    listeners.get('agent:steer')(
      { sender, senderFrame: sender.mainFrame },
      { requestId: 'req-immediate', sessionId: 's-immediate', text: 'Ответь в двух словах', immediate: true, steerId: 'q-fast' }
    )

    await chatPromise

    assert.equal(requestBodies.length, 2, 'immediate steer aborted first stream and immediately started second LLM round')
    const secondMessages = requestBodies[1].messages
    assert.ok(secondMessages.some(m => m.role === 'assistant' && m.content === 'Начинаю длинный ответ...'))
    assert.equal(secondMessages.at(-1).role, 'user')
    assert.equal(secondMessages.at(-1).content, 'Ответь в двух словах')

    const steerIdx = events.findIndex(e => e.type === 'steer_applied')
    assert.ok(steerIdx > -1)
    assert.equal(events[steerIdx].steerId, 'q-fast')

    const rendered = applyEventsToMessages([
      { id: 'u-1', role: 'user', content: 'Расскажи подробно' },
      { id: 'a-1', role: 'assistant', content: '', blocks: [], isStreaming: true }
    ], events, 'a-1')

    assert.equal(rendered.length, 4)
    assert.equal(rendered[1].blocks[0].content, 'Начинаю длинный ответ...')
    assert.equal(rendered[2].role, 'user')
    assert.equal(rendered[2].content, 'Ответь в двух словах')
    assert.equal(rendered[3].blocks[0].content, 'Принял срочную поправку!')

    const nextHistory = buildAgentHistory(rendered)
    assert.deepEqual(nextHistory.map(m => [m.role, m.content]), [
      ['user', 'Расскажи подробно'],
      ['assistant', 'Начинаю длинный ответ...'],
      ['user', 'Ответь в двух словах'],
      ['assistant', 'Принял срочную поправку!']
    ])
  } finally {
    global.fetch = originalFetch
    await fs.rm(ws, { recursive: true, force: true })
  }
})

test('QueuedMessages component renders queue items, send-now button, sending state, and obeys minimalist styling rules', () => {
  const { QueuedMessages } = load('src/renderer/src/components/chat-input/QueuedMessages.tsx')
  const html = renderToStaticMarkup(
    React.createElement(QueuedMessages, {
      isStreaming: true,
      items: [
        { id: 'q1', content: 'Первый запрос в очереди', planMode: true, status: 'queued', createdAt: 1 },
        { id: 'q2', content: 'Второй запрос', status: 'sending', createdAt: 2 }
      ],
      onSendNow: () => {},
      onRemove: () => {}
    })
  )

  assert.match(html, /В очереди · 2/)
  assert.match(html, /Отправятся по очереди/)
  assert.match(html, /Первый запрос в очереди/)
  assert.match(html, /План/)
  assert.match(html, /Отправить сейчас/)
  assert.match(html, /Передаётся…/)
  assert.match(html, /Убрать из очереди/)
  assert.doesNotMatch(html, /border-white|drop-shadow/)
})
