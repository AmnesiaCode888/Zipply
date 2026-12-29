const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

function load(file) {
  const code = buildSync({
    entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external'
  }).outputFiles[0].text
  const filename = path.resolve(file)
  const mod = new Module(filename, module)
  mod.filename = filename
  mod.paths = module.paths
  mod._compile(code, filename)
  return mod.exports
}

const mockCodec = {
  isEncryptionAvailable: () => true,
  encryptString: (v) => Buffer.from(v, 'utf8'),
  decryptString: (b) => b.toString('utf8')
}

test('Telegram retries roll back only the interrupted round', async t => {
  const { TelegramRunBridge } = load('src/main/services/telegram/TelegramRunBridge.ts')
  let final
  const bridge = new TelegramRunBridge({
    client: {
      sendChatAction: async () => true,
      sendMessageDraft: async () => true,
      sendMessage: async () => ({ message_id: 1 })
    },
    userId: 1, chatId: 1, requestId: 'retry', sessionId: 's',
    onFinalized: result => { final = result }
  })
  t.after(() => bridge.destroy())
  for (const event of [
    { type: 'token', content: 'first ' }, { type: 'round_end', roundId: 'r1', hasToolCalls: false },
    { type: 'token', content: 'Reading now.' }, { type: 'round_end', roundId: 'tools', hasToolCalls: true },
    { type: 'token', content: 'bad' }, { type: 'reasoning', content: 'bad' },
    { type: 'round_retry', roundId: 'r2', attempt: 2, maxAttempts: 5, delayMs: 0 },
    { type: 'token', content: 'second' }
  ]) bridge.send('agent:event', event)
  await bridge.finalize()
  assert.equal(final.replyText, 'first second')
  assert.equal(final.thinkingText, '')
})

test('Telegram commits the accepted reply once and stores only published commentary', async t => {
  const { TelegramRunBridge } = load('src/main/services/telegram/TelegramRunBridge.ts')
  const saved = [], sent = []
  const bridge = new TelegramRunBridge({
    client: {
      sendChatAction: async () => true,
      sendMessageDraft: async () => true,
      sendMessage: async msg => { sent.push(msg.text); return { message_id: sent.length } },
      editMessageText: async msg => { sent.push(msg.text); return true }
    },
    userId: 1, chatId: 1, requestId: 'published', sessionId: 's',
    onFinalized: result => saved.push(result)
  })
  t.after(() => bridge.destroy())
  const note = { type: 'assistant_commentary', content: 'Порт проверен.', itemId: 'r1:note' }
  for (const event of [note, note, { type: 'reasoning', content: 'PRIVATE' },
    { type: 'token', content: 'Ранний ответ' }, { type: 'round_end', roundId: 'r1', hasToolCalls: false, discardDraft: true },
    { type: 'token', content: 'Сокращённый ответ' }, { type: 'round_end', roundId: 'r2', hasToolCalls: false },
    { type: 'answer_committed', roundId: 'r2', itemId: 'r2:answer', content: 'Полный ответ.' }
  ]) bridge.send('agent:event', event)
  await bridge.toggleToolkit()
  await bridge.finalize()
  assert.equal(saved.length, 1)
  assert.equal(saved[0].thinkingText, note.content)
  assert.equal(saved[0].replyText, 'Полный ответ.')
  assert.equal(sent.filter(msg => msg === 'Полный ответ.').length, 1)
  assert.doesNotMatch(JSON.stringify({ saved, sent }), /PRIVATE|Ранний ответ|Сокращённый ответ/)
})

test('Telegram delivery errors still finalize a recovered answer exactly once', async t => {
  const { TelegramRunBridge } = load('src/main/services/telegram/TelegramRunBridge.ts')
  const saved = []
  const bridge = new TelegramRunBridge({
    client: {
      sendChatAction: async () => true,
      sendMessageDraft: async () => true,
      sendMessage: async () => { throw new Error('offline') }
    },
    userId: 1, chatId: 1, requestId: 'offline', sessionId: 's',
    onFinalized: result => saved.push(result.replyText)
  })
  t.after(() => bridge.destroy())
  bridge.send('agent:event', { type: 'token', content: 'Ответ' })
  bridge.send('agent:event', { type: 'done' })
  await bridge.finalize()
  assert.deepEqual(saved, ['Ответ'])
})

test('TelegramBotService handles pairing, commands, draft streaming, and approval callbacks', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-tg-svc-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))

  const { AppStorage } = load('src/main/services/AppStorage.ts')
  const { SecretStore } = load('src/main/services/SecretStore.ts')
  const { SessionStore } = load('src/main/services/SessionStore.ts')
  const { TelegramConfigStore } = load('src/main/services/telegram/TelegramConfigStore.ts')
  const { TelegramBotService } = load('src/main/services/telegram/TelegramBotService.ts')

  const storage = new AppStorage(root)
  const secrets = new SecretStore(root, mockCodec)
  const sessions = new SessionStore(root)
  await sessions.initialize('desktop')

  const config = new TelegramConfigStore(storage, secrets)
  config.setToken('123:TEST')

  const sentMessages = []
  const sentDrafts = []
  const answeredCallbacks = []
  const executedRuns = []
  const cancelledRuns = []
  const resolvedApprovals = []
  const completed = Promise.withResolvers()

  const fakeClient = {
    getMe: async () => ({ id: 1, is_bot: true, first_name: 'ZipplyBot', username: 'zipply_test_bot' }),
    setMyCommands: async () => true,
    getUpdates: async () => [],
    sendChatAction: async () => true,
    deleteMessage: async () => true,
    sendMessage: async (params) => {
      const msg = { message_id: 100 + sentMessages.length, chat: { id: params.chat_id, type: 'private' }, text: params.text }
      sentMessages.push(params)
      return msg
    },
    editMessageText: async (params) => {
      sentMessages.push({ edited: true, ...params })
      return true
    },
    sendMessageDraft: async (params) => {
      sentDrafts.push(params)
      return true
    },
    answerCallbackQuery: async (params) => {
      answeredCallbacks.push(params)
      return true
    }
  }

  const fakeRuns = {
    hasActiveRun: () => false,
    execute: async (sender, params) => {
      executedRuns.push({ senderId: sender.id, params })
      sender.send('agent:event', { type: 'stage_start', stageId: 'st1', message: 'Читаю файлы', requestId: params.requestId })
      sender.send('agent:event', { type: 'token', content: 'Привет из ', requestId: params.requestId })
      await new Promise(resolve => setTimeout(resolve, 20))
      sender.send('agent:event', { type: 'token', content: 'Zipply!', requestId: params.requestId })
      sender.send('agent:event', { type: 'done', requestId: params.requestId })
      await sender.finalize()
      completed.resolve()
    },
    steer: () => false,
    cancel: (senderId, requestId) => {
      cancelledRuns.push({ senderId, requestId })
      return true
    }
  }

  const fakeInteractions = {
    resolveApproval: (approvalId, approved) => {
      resolvedApprovals.push({ approvalId, approved })
      return true
    },
    resolveQuestion: () => true
  }

  const svc = new TelegramBotService({
    config,
    sessions,
    runs: fakeRuns,
    interactions: fakeInteractions,
    getModelLabel: () => 'Zipply 1 Lite',
    getProjects: () => [{ name: 'DemoProj', folderPath: path.join(root, 'DemoProj') }],
    createClient: () => fakeClient
  })

  // 1. Unpaired user blocked
  await svc.handleUpdate({
    update_id: 1,
    message: { message_id: 1, from: { id: 777, is_bot: false, first_name: 'Bob' }, chat: { id: 777, type: 'private' }, text: 'hi' }
  })
  assert.match(sentMessages.at(-1).text, /привяз/i)
  assert.equal(executedRuns.length, 0)

  // 2. Pair via code
  const { code } = svc.generatePairingCode()
  await svc.handleUpdate({
    update_id: 2,
    message: { message_id: 2, from: { id: 777, is_bot: false, first_name: 'Bob', username: 'bob' }, chat: { id: 777, type: 'private' }, text: `/start ${code}` }
  })
  assert.equal(config.isPaired(777), true)
  assert.ok(sentMessages.at(-1).reply_markup?.inline_keyboard?.length > 0)

  // 3. Send prompt -> runs agent and streams draft + final message
  await svc.handleUpdate({
    update_id: 3,
    message: { message_id: 3, from: { id: 777, is_bot: false, first_name: 'Bob' }, chat: { id: 777, type: 'private' }, text: 'Проверь статус' }
  })
  assert.equal(executedRuns.length, 1)
  await completed.promise
  assert.ok(sentDrafts.some(d => d.can_stop === true))
  assert.ok(sentMessages.some(m => !m.edited && m.text.includes('Привет из Zipply!')))

  // 4. Stale approval callback cannot authorize an unrelated request.
  await svc.handleUpdate({
    update_id: 4,
    callback_query: {
      id: 'cb1',
      from: { id: 777, is_bot: false, first_name: 'Bob' },
      message: { message_id: 99, chat: { id: 777, type: 'private' } },
      data: 'tg:apr:apr_123:1'
    }
  })
  assert.deepEqual(resolvedApprovals, [])
  assert.equal(answeredCallbacks.length, 1)
})

test('Telegram polling routes questions, approvals and stops to the owning session while runs execute', { timeout: 5000 }, async t => {
  const { TelegramBotService } = load('src/main/services/telegram/TelegramBotService.ts')
  const chats = ['a', 'b'].map(id => ({ id, title: id, messages: [] }))
  const user = { activeSessionId: 'a' }
  const runs = [], steers = [], approvals = [], cancelled = [], messages = []
  const from = { id: 777, is_bot: false }
  const chat = { id: 777, type: 'private' }
  const msg = text => ({ message: { from, chat, text, message_id: 1 } })
  const callback = data => ({ callback_query: { id: 'cb', data, from, message: { chat, message_id: 2 } } })
  const done = Promise.withResolvers()
  let poll = 0
  const client = {
    sendChatAction: async () => true,
    sendMessage: async p => { messages.push(p.text); return { message_id: messages.length } },
    deleteMessage: async () => true,
    answerCallbackQuery: async () => true,
    getUpdates: async (_, signal) => {
      const current = ++poll
      if (current === 1) return [{ update_id: current, ...msg('start A') }]
      if (current === 2) {
        user.activeSessionId = 'b'
        return [{ update_id: current, ...msg('start B') }]
      }
      if (current === 3) return [{ update_id: current, ...msg('progress') }]
      if (current === 4) return [{ update_id: current, ...callback('tg:apr:taskB:1') }]
      if (current === 5) return [{ update_id: current, ...msg('/stop') }]
      done.resolve()
      return new Promise(resolve => signal.addEventListener('abort', () => resolve([]), { once: true }))
    }
  }
  const svc = new TelegramBotService({
    config: {
      hasToken: () => true, isPaired: () => true, getPairedUser: () => user,
      isEnabled: () => true, getPairedUsers: () => [user], getActivePairingCode: () => undefined
    },
    sessions: {
      initialize: async () => ({ sessions: structuredClone(chats) }),
      save: async s => { chats[chats.findIndex(c => c.id === s.id)] = structuredClone(s) }
    },
    runs: {
      hasActiveRun: id => runs.some(run => run.sessionId === id),
      execute: async (bridge, params) => {
        const gate = Promise.withResolvers()
        runs.push({ ...params, bridge, gate })
        if (params.sessionId === 'b') bridge.send('agent:event', { type: 'approval_request', approvalId: 'taskB', command: 'check' })
        await gate.promise
        bridge.send('agent:event', { type: 'done' })
      },
      steer: (senderId, sessionId, requestId, content) => {
        steers.push({ senderId, sessionId, requestId, content })
        const { bridge } = runs.find(r => r.requestId === requestId)
        bridge.send('agent:event', { type: 'steer_applied', content })
        bridge.send('agent:event', { type: 'assistant_message', message: '**Checking B**' })
        return true
      },
      cancel: (senderId, requestId) => { cancelled.push({ senderId, requestId }) }
    },
    interactions: { resolveApproval: (...args) => { approvals.push(args); return true } }
  })
  t.after(async () => { runs.forEach(r => r.gate.resolve()); await svc.stop() })
  svc.startPollingLoop(client)
  await done.promise
  assert.equal(runs.length, 2)
  const [a, b] = runs
  assert.notEqual(a.bridge.id, b.bridge.id)
  const target = { senderId: b.bridge.id, requestId: b.requestId }
  assert.deepEqual(steers, [{ ...target, sessionId: 'b', content: 'progress' }])
  assert.deepEqual(cancelled, [target])
  assert.deepEqual(approvals, [['taskB', true, { ...target, trustFolder: undefined }]])
  const foreign = callback('tg:stop:' + a.requestId)
  foreign.callback_query.from = { ...from, id: 888 }
  await svc.handleUpdate(foreign, client)
  await svc.handleUpdate({ stopped_message_generation: { from, chat: { ...chat, id: 888 }, draft_id: a.bridge.draftId } }, client)
  assert.deepEqual(cancelled, [target])
  await svc.handleUpdate({ stopped_message_generation: { from, chat, draft_id: a.bridge.draftId } }, client)
  assert.deepEqual(cancelled[1], { senderId: a.bridge.id, requestId: a.requestId })
  runs.forEach(r => r.gate.resolve())
  await Promise.all(runs.map(r => r.bridge.finalize()))
  assert.deepEqual(chats[0].messages.map(m => m.content), ['start A'])
  assert.deepEqual(chats[1].messages.map(m => [m.role, m.content]), [
    ['user', 'start B'], ['user', 'progress'], ['assistant', '**Checking B**']
  ])
  assert.equal(messages.filter(text => text.includes('Checking B')).length, 1)
})
