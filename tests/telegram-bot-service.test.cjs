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
    { type: 'token', content: 'first ' }, { type: 'round_end', roundId: 'r1', hasToolCalls: true },
    { type: 'token', content: 'bad' }, { type: 'reasoning', content: 'bad' },
    { type: 'round_retry', roundId: 'r2', attempt: 2, maxAttempts: 5, delayMs: 0 },
    { type: 'token', content: 'second' }
  ]) bridge.send('agent:event', event)
  await bridge.finalize()
  assert.equal(final.replyText, 'first second')
  assert.equal(final.thinkingText, '')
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
  assert.ok(sentDrafts.some(d => d.can_stop === true))
  assert.ok(sentMessages.some(m => !m.edited && m.text.includes('Привет из Zipply!')))

  // 4. Approval callback
  await svc.handleUpdate({
    update_id: 4,
    callback_query: {
      id: 'cb1',
      from: { id: 777, is_bot: false, first_name: 'Bob' },
      message: { message_id: 99, chat: { id: 777, type: 'private' } },
      data: 'tg:apr:apr_123:1'
    }
  })
  assert.deepEqual(resolvedApprovals, [{ approvalId: 'apr_123', approved: true }])
  assert.equal(answeredCallbacks.length, 1)
})
