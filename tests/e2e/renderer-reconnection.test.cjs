const assert = require('node:assert/strict')
const { renderer, chat } = require('./renderer-fixture.cjs')

async function start(page) {
  await chat(page, 'A')
  const input = page.locator('.composer-input')
  await input.fill('Продолжай работу')
  await input.press('Enter')
  await page.waitForFunction(() => window.probe.calls[0]?.sessionId === 'A')
  return page.locator('.chat-turn').last()
}

function emit(page, ...events) {
  return page.evaluate(items => {
    const requestId = window.probe.calls.at(-1).requestId
    for (const item of items) {
      const event = typeof item === 'string' ? { type: 'token', content: item } : item
      window.emitToRenderer({ requestId, roundId: 'round', ...event })
    }
  }, events)
}

const retry = { type: 'round_retry', attempt: 2, maxAttempts: 5, delayMs: 2000 }
const wait = { type: 'operation_wait', summary: false }
const end = { type: 'round_end', hasToolCalls: false }
const done = { type: 'done' }
const status = (page, text) => page.locator('#chat-status-pill .chat-status-state').filter({ hasText: text }).waitFor()

renderer('retry keeps the original bubble through repeated split prefixes and appends the remaining text once', async page => {
  const turn = await start(page)
  await emit(page, 'Начало ', 'текста')
  const answer = turn.locator('.chat-message-assistant')
  await answer.filter({ hasText: 'Начало текста' }).waitFor()
  await answer.evaluate(node => { window.probe.original = node })
  await emit(page, retry)
  await status(page, 'Переподключение')
  assert.equal(await answer.getAttribute('data-markdown'), 'Начало текста')
  await emit(page, 'Нач', { ...retry, attempt: 3 }, 'Начало те')
  assert.equal(await answer.getAttribute('data-markdown'), 'Начало текста')
  await emit(page, { type: 'history', messages: [] })
  await page.waitForFunction(() => window.probe.saved.at(-1)?.messages.at(-1)?.content === 'Начало те')
  await emit(page, 'кста и ', 'конец.', end, done)
  assert.equal(await answer.getAttribute('data-markdown'), 'Начало текста и конец.')
  assert.ok(await answer.evaluate(node => node === window.probe.original))
  assert.equal(await turn.locator('.chat-restart-row, [data-retry-notice]').count(), 0)
  assert.equal(await page.evaluate(() => window.probe.calls.length), 1)
})

renderer('a divergent retry replaces the old draft, and a shorter final removes the unmatched suffix', async page => {
  const turn = await start(page)
  const answer = turn.locator('.chat-message-assistant')
  await emit(page, 'План старый', retry, 'План ', 'новый')
  await answer.filter({ hasText: 'План новый' }).waitFor()
  assert.equal(await answer.getAttribute('data-markdown'), 'План новый')
  await emit(page, { ...retry, attempt: 3 }, 'План', end, done)
  assert.equal(await answer.getAttribute('data-markdown'), 'План')
})

renderer('a tool-only retry drops the old draft without folding it into a stage and clears reconnect status', async page => {
  const turn = await start(page)
  await emit(page, 'Лишний текст', retry, { ...end, hasToolCalls: true }, wait,
    { type: 'tool_start', callId: 'call', toolName: 'read_file', args: {} })
  await status(page, 'Читает файл')
  assert.equal(await turn.locator('.chat-reply, [data-commentary]').count(), 0)
  await emit(page, { type: 'tool_result', callId: 'call', result: 'ok' }, wait,
    { type: 'native_queue', queue: { position: 3, waitSeconds: 4, flex: false } })
  await status(page, 'Очередь')
  await emit(page, { type: 'token', roundId: 'next', content: 'Готово' }, done)
  assert.equal(await turn.locator('.chat-message-assistant').getAttribute('data-markdown'), 'Готово')
})

renderer('Stop during a replay saves only the current prefix and ignores late tokens', async page => {
  const turn = await start(page)
  await emit(page, { type: 'stage_start', stageId: 'stage', message: 'Проверяю' }, 'Один два три')
  await turn.locator('[data-commentary="Один два три"]').waitFor({ state: 'attached' })
  await emit(page, retry, 'Один', wait)
  await status(page, 'Переподключение')
  assert.equal(await turn.locator('[data-commentary]').getAttribute('data-commentary'), 'Один два три')
  await page.locator('.composer-send[data-stop=true]').click()
  await page.locator('.composer-send[data-resume=true]').waitFor()
  await emit(page, 'лишний ответ', done)
  assert.equal(await turn.locator('.chat-message-assistant').getAttribute('data-markdown'), 'Один')
  assert.deepEqual(await page.evaluate(() => window.probe.cancel), ['A'])
})
