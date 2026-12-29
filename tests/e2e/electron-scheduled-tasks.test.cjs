const { test } = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const fs = require('node:fs/promises')
const http = require('node:http')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { _electron: electron } = require('playwright-core')

function observeNotificationSounds() {
  const Audio = window.Audio
  window.Audio = function (src) {
    const audio = new Audio(src)
    audio.addEventListener('playing', () => window.recordNotificationSound(audio.currentSrc, performance.now()))
    return audio
  }
}

test('scheduled turns wait for idle, survive restart, and deliver plain reminders without a model call', { timeout: 40000 }, async t => {
  const profile = await fs.mkdtemp(path.join(tmpdir(), 'zipply-electron-scheduled-'))
  const workspace = path.join(profile, 'project')
  const sessionId = randomUUID()
  const scheduledRequests = []
  const requestTails = []
  let busyResponse
  let reminderResponse
  let backgroundResponse
  let sawTool = false
  const server = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    // Runtime context and tool reminders can follow the actual turn in the user role.
    const lastUser = body.messages.findLast(message => message.role === 'user' &&
      typeof message.content === 'string' && !/^\s*<(runtime_context|system_reminder)>/.test(message.content))?.content || ''
    const action = body.messages.findLast(message => message.role === 'tool')
    requestTails.push([lastUser, action?.content])
    const respond = (delta, finishReason = 'stop') => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\ndata: [DONE]\n\n`)
    }
    if (lastUser.endsWith('Отложенная задача\n\nbusy reminder') || lastUser.endsWith('Отложенная задача\n\nrestart reminder')) {
      scheduledRequests.push({ prompt: lastUser.slice(lastUser.lastIndexOf('Отложенная задача')), tools: body.tools })
      respond({ content: lastUser.endsWith('busy reminder') ? 'Первое напоминание' : 'Напоминание после перезапуска' })
      return
    }
    const busy = lastUser.endsWith('Запланируй первое напоминание')
    if (lastUser.endsWith('Ответь в фоне')) {
      backgroundResponse = () => respond({ content: 'Ответ готов.' })
      return
    }
    if (lastUser.endsWith('Просто напомни через минуту')) {
      if (action?.tool_call_id === 'call_remind') {
        reminderResponse = () => respond({ content: 'Напомню.' })
      } else {
        respond({ tool_calls: [{
          index: 0, id: 'call_remind', type: 'function',
          function: { name: 'schedule_task', arguments: JSON.stringify({ action: 'remind', delay_seconds: 4, run_at: '2000-01-01T00:00Z' }) }
        }] }, 'tool_calls')
      }
      return
    }
    if (action?.content?.includes(busy ? 'busy reminder' : 'restart reminder')) {
      if (busy) busyResponse = () => respond({ content: 'Первое задание сохранено' })
      else respond({ content: 'Второе задание сохранено' })
      return
    }
    sawTool ||= body.tools?.some(tool => tool.function.name === 'schedule_task') === true
    respond({ tool_calls: [{
      index: 0,
      id: busy ? 'call_busy' : 'call_restart',
      type: 'function',
      function: {
        name: 'schedule_task',
        arguments: JSON.stringify({ action: 'create', delay_seconds: busy ? 1 : 120, prompt: busy ? 'busy reminder' : 'restart reminder' })
      }
    }] }, 'tool_calls')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await fs.rm(profile, { recursive: true, force: true })
  })
  await fs.mkdir(workspace)
  await fs.mkdir(path.join(profile, 'sessions'))
  await fs.writeFile(path.join(profile, 'sessions', `${sessionId}.json`), JSON.stringify({
    id: sessionId, title: 'Чат с задачами', folderPath: workspace, createdAt: 1, updatedAt: 2,
    messages: [{ id: 'original', role: 'user', content: 'Чат для отложенных задач' }]
  }))
  const launch = () => electron.launch({
    executablePath: require('electron'),
    args: [path.resolve(__dirname, '../..'), `--user-data-dir=${profile}`],
    env: { ...process.env, ZIPPLY_E2E_ROOT: profile, XDG_DATA_HOME: profile }
  })
  let app = await launch()
  // A text delta can be visible while the turn is still active. Closing then
  // opens a quit confirmation, and reloading then can interrupt persistence.
  const waitForIdle = page => page.locator('.composer-input[aria-label="Сообщение"]').waitFor({ timeout: 8000 })
  const send = async (page, text, approve = true) => {
    const composer = page.locator('.composer-input')
    await composer.fill(text)
    await composer.press('Enter')
    if (!approve) return
    const approval = page.locator('.approval-card[data-kind="scheduled_task"][data-status="pending"]')
    await approval.getByText('Подтвердите действие с отложенной задачей', { exact: true }).waitFor({ timeout: 8000 })
    await approval.getByRole('button', { name: 'Разрешить', exact: true }).click({ timeout: 8000 })
  }
  try {
    let page = await app.firstWindow()
    await page.evaluate(baseUrl => window.api.provider.save({ authMode: 'guest', baseUrl, model: 'test-model' }),
      `http://127.0.0.1:${server.address().port}/v1`)
    await page.getByText('Чат для отложенных задач', { exact: true }).waitFor()
    await send(page, 'Запланируй первое напоминание')
    for (let i = 0; i < 40 && !busyResponse; i++) await delay(50)
    assert.equal(typeof busyResponse, 'function', JSON.stringify(requestTails))
    await delay(1200)
    assert.equal(scheduledRequests.length, 0)
    busyResponse()
    await page.getByText('Первое напоминание', { exact: true }).waitFor()
    await waitForIdle(page)

    await send(page, 'Запланируй второе напоминание')
    await page.getByText('Второе задание сохранено', { exact: true }).waitFor()
    await waitForIdle(page)
    await app.close()
    app = await launch()
    page = await app.firstWindow()
    // A BrowserWindow can exist before the restored conversation is ready to receive resume events.
    await page.getByText('Второе задание сохранено', { exact: true }).waitFor({ timeout: 8000 })
    // Advance the clock in the process responsible for dispatching the persisted task.
    await app.evaluate(({ powerMonitor }) => {
      const now = Date.now.bind(Date)
      Date.now = () => now() + 180_000
      powerMonitor.emit('resume')
    })
    await page.getByText('Напоминание после перезапуска', { exact: true }).waitFor()
    assert.equal(sawTool, true)
    assert.deepEqual(scheduledRequests.map(request => request.prompt), [
      'Отложенная задача\n\nbusy reminder', 'Отложенная задача\n\nrestart reminder'
    ])
    assert.ok(scheduledRequests.every(request => !request.tools.some(tool => tool.function.name === 'schedule_task')))
    assert.equal(await page.locator('.chat-message-user').filter({ hasText: 'Отложенная задача' }).count(), 0)
    await waitForIdle(page)
    const played = []
    await page.exposeBinding('recordNotificationSound', (_source, url, time) => played.push({ name: path.posix.basename(new URL(url).pathname), time }))
    await page.addInitScript(observeNotificationSounds)
    await page.reload()
    await page.getByText('Напоминание после перезапуска', { exact: true }).waitFor()
    const triggered = []
    await page.exposeBinding('recordNotificationTrigger', (_source, sound, time) => triggered.push({ sound, time }))
    await page.evaluate(() => window.api.agent.onNotificationSound(sound => window.recordNotificationTrigger(sound, performance.now())))
    const requestCount = requestTails.length
    await send(page, 'Просто напомни через минуту', false)
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide())
    for (let i = 0; i < 80 && !played.length; i++) await delay(100)
    assert.equal(played.length, 1)
    assert.match(played[0].name, /^reminder-.*\.wav$/)
    assert.ok(played[0].time - triggered[0].time < 500)
    assert.equal(typeof reminderResponse, 'function')
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]
      window.show()
      window.isFocused = () => true
    })
    reminderResponse()
    const requestTurn = page.locator('.chat-turn').filter({ hasText: 'Просто напомни через минуту' })
    const footer = requestTurn.getByText(/^Напоминание · .*\d\d:\d\d:\d\d$/)
    await footer.waitFor()
    assert.match(await requestTurn.locator('.chat-message-assistant').textContent(), /^Напомню\.\s*Напоминание · /)
    assert.equal(await requestTurn.locator('.activity-stage, .approval-card').count(), 0)
    await page.getByText('Напоминание. Время вышло.', { exact: true }).waitFor()
    assert.equal(requestTails.length - requestCount, 2)
    assert.equal(await page.locator('.chat-turn').last().locator('.chat-message-user, .activity-stage, .approval-card').count(), 0)
    await waitForIdle(page)
    await page.reload()
    await page.getByText('Напоминание. Время вышло.', { exact: true }).waitFor()
    await page.evaluate(() => window.api.agent.onNotificationSound(sound => window.recordNotificationTrigger(sound, performance.now())))
    await footer.waitFor()
    assert.equal(played.length, 1)

    await send(page, 'Ответь в фоне', false)
    for (let i = 0; i < 40 && !backgroundResponse; i++) await delay(50)
    assert.equal(typeof backgroundResponse, 'function')
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide())
    backgroundResponse()
    for (let i = 0; i < 60 && played.length === 1; i++) await delay(50)
    assert.equal(played.length, 2)
    assert.match(played[1].name, /^reply-ready-.*\.wav$/)
    assert.equal(triggered[1].sound, 'reply-ready')
    assert.ok(played[1].time - triggered[1].time < 500)
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].show())
    await page.getByText('Ответ готов.', { exact: true }).waitFor()
    await waitForIdle(page)
  } finally {
    await app.close()
  }
})
