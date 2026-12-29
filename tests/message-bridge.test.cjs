const { test } = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const path = require('node:path')
const { buildSync } = require('esbuild')

const mod = new Module(path.resolve(__dirname, 'telegram-bridge-fixture.cjs'), module)
mod.filename = mod.id
mod.paths = module.paths
mod._compile(buildSync({
  entryPoints: [path.resolve(__dirname, '../src/main/services/telegram/TelegramRunBridge.ts')],
  platform: 'node', bundle: true, format: 'cjs', packages: 'external', write: false
}).outputFiles[0].text, mod.filename)
const { TelegramRunBridge } = mod.exports

const finding = 'Проверены оба формата.'
const message = { type: 'assistant_message', eventId: 'r1:call_0/assistant_message/', itemId: 'r1:call_0',
  roundId: 'r1', message: finding }
const commit = content => ({ type: 'answer_committed', roundId: 'r2', itemId: 'r2:answer', content })

// Drive the public sender synchronously, just like AgentRunService. In particular,
// finalize() can be requested while the first network result is still pending.
function fixture(t, { failSends = 0, conversation = true } = {}) {
  const attempts = [], delivered = [], saved = [], finalized = []
  let cancellations = 0
  const client = {
    sendChatAction: async () => true,
    sendMessageDraft: async () => true,
    sendMessage: async msg => {
      attempts.push(msg.text)
      if (attempts.length <= failSends) throw new Error('test delivery failed')
      delivered.push(msg.text)
      return { message_id: delivered.length }
    }
  }
  const bridge = new TelegramRunBridge({
    client, userId: 1, chatId: 2, requestId: 'request', sessionId: 'session',
    onCancelRequested: () => { cancellations++ },
    onConversation: conversation ? async (role, text) => { saved.push([role, text]) } : undefined,
    onFinalized: ({ replyText, error }) => {
      finalized.push(replyText)
      // Match TelegramBotService: a nonempty reply or an error appends a row.
      if (replyText || error) saved.push(['assistant', replyText || error])
    }
  })
  t.after(() => bridge.destroy())
  const emit = event => bridge.send('agent:event', event)
  const finish = async () => {
    emit({ type: 'done' })
    await Promise.all([bridge.finalize(), bridge.finalize()])
    assert.equal(finalized.length, 1)
    return { attempts, delivered, saved, finalized, cancellations }
  }
  return { bridge, emit, finish }
}

test('Telegram commits a previously published message once without any token events', async t => {
  const { emit, finish } = fixture(t)
  emit(message)
  emit(message) // replay of the same event
  emit(commit(finding))
  const { attempts, delivered, saved } = await finish()
  assert.deepEqual(delivered, [finding])
  assert.equal(attempts.length, 1)
  assert.deepEqual(saved, [['assistant', finding]])
})

test('Telegram retains a final with additional information, including a repeated first sentence', async t => {
  const { emit, finish } = fixture(t)
  const more = finding + ' В CSV исправлены кавычки.'
  emit(message)
  emit(commit(more))
  const { delivered, saved, finalized } = await finish()
  assert.deepEqual(delivered, [finding, more])
  assert.deepEqual(saved, [['assistant', finding], ['assistant', more]])
  assert.deepEqual(finalized, [more])
})

test('Telegram strips two delivered paragraphs from the final and keeps the new verification result', async t => {
  const { emit, finish } = fixture(t)
  const second = 'В CSV исправлены кавычки.'
  const status = 'Проверка пройдена, все 12 тестов успешны.'
  emit(message)
  emit({ type: 'assistant_message', eventId: 'r2:call_0/assistant_message/', itemId: 'r2:call_0',
    roundId: 'r2', message: second })
  emit({ type: 'answer_committed', roundId: 'r3', itemId: 'r3:answer',
    content: [finding, second, status].join('\n\n') })
  const { attempts, delivered, saved, finalized } = await finish()
  assert.deepEqual(attempts, [finding, second, status])
  assert.deepEqual(delivered, [finding, second, status])
  assert.deepEqual(saved, [['assistant', finding], ['assistant', second], ['assistant', status]])
  assert.deepEqual(finalized, [status])
})

test('Telegram keeps the final callback payload when no intermediate persistence callback is registered', async t => {
  const { emit, finish } = fixture(t, { conversation: false })
  emit(message)
  emit(commit(finding))
  const { delivered, saved, finalized } = await finish()
  assert.deepEqual(delivered, [finding])
  assert.deepEqual(saved, [['assistant', finding]])
  assert.deepEqual(finalized, [finding])
})

test('Telegram discards a cancelled draft while preserving an earlier publication', async t => {
  const { bridge, emit, finish } = fixture(t)
  emit(message)
  emit({ type: 'token', roundId: 'r2', content: 'Отменённый черновик' })
  assert.equal(bridge.requestStop(), true)
  assert.equal(bridge.requestStop(), false)
  emit({ type: 'round_end', roundId: 'r2', hasToolCalls: false, discardDraft: true })
  const { delivered, saved, cancellations } = await finish()
  assert.equal(cancellations, 1)
  assert.deepEqual(delivered, [finding])
  assert.deepEqual(saved, [['assistant', finding]])
})

test('Telegram allows an identical answer after a user steer and forgets the discarded draft', async t => {
  const { emit, finish } = fixture(t)
  const question = 'Повтори последний результат.'
  emit(message)
  emit({ type: 'token', roundId: 'old', content: 'Отброшено' })
  emit({ type: 'round_end', roundId: 'old', hasToolCalls: false, discardDraft: true })
  emit({ type: 'steer_applied', content: question, id: 'steer-1' })
  emit(commit(finding))
  const { delivered, saved } = await finish()
  assert.deepEqual(delivered, [finding, finding])
  assert.deepEqual(saved, [['assistant', finding], ['user', question], ['assistant', finding]])
})

for (const failSends of [1, 2]) {
  const scenario = failSends === 1 ? 'a successful plain-text fallback' : 'a completely failed first publication'
  test('Telegram delivers and saves one final after ' + scenario, async t => {
    const { emit, finish } = fixture(t, { failSends })
    emit(message)
    emit(commit(finding))
    const { attempts, delivered, saved } = await finish()
    assert.equal(attempts.length, failSends + 1)
    assert.deepEqual(delivered, [finding])
    assert.deepEqual(saved, [['assistant', finding]])
  })
}
