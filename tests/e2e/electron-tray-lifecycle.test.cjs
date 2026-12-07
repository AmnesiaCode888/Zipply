const { test } = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const fs = require('node:fs/promises')
const http = require('node:http')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { _electron: electron } = require('playwright-core')

test('window close hides to tray, background coding agent finishes while hidden, and window restores cleanly', { timeout: 45000 }, async (t) => {
  const profile = await fs.mkdtemp(path.join(tmpdir(), 'zipply-electron-tray-'))
  const workspace = path.join(profile, 'project')
  const sessionId = randomUUID()

  let holdResponse
  const seenRequests = []
  const server = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const bodyRaw = Buffer.concat(chunks).toString()
    let body = {}
    try {
      body = bodyRaw ? JSON.parse(bodyRaw) : {}
    } catch {
      body = {}
    }
    const lastUser = Array.isArray(body.messages) ? body.messages.findLast((m) => m.role === 'user')?.content || '' : ''
    seenRequests.push({ url: request.url, model: body.model, stream: body.stream, lastUser: String(lastUser).slice(0, 120) })
    const respond = (delta, finishReason = 'stop') => {
      if (body.stream === false) {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: delta.content || '' }, finish_reason: finishReason }] }))
        return
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\ndata: [DONE]\n\n`
      )
    }
    if (String(lastUser).includes('Выполни задачу в фоне')) {
      holdResponse = () => respond({ content: 'Готово в фоне из трея.' })
      return
    }
    respond({ content: '{}' })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))

  await fs.mkdir(workspace)
  await fs.mkdir(path.join(profile, 'sessions'))
  await fs.writeFile(
    path.join(profile, 'sessions', `${sessionId}.json`),
    JSON.stringify({
      id: sessionId,
      title: 'Тест трея',
      folderPath: workspace,
      createdAt: 1,
      updatedAt: 2,
      messages: [{ id: 'm1', role: 'user', content: 'Стартовый контекст' }]
    })
  )

  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.resolve(__dirname, '../..'), `--user-data-dir=${profile}`],
    env: {
      ...process.env,
      ZIPPLY_E2E_ROOT: profile,
      XDG_DATA_HOME: profile,
      ZIPPLY_ENABLE_TRAY_E2E: '1',
      ZIPPLY_DISABLE_VOICE_OVERLAY: '1'
    }
  })

  t.after(async () => {
    try {
      await app.close()
    } catch {
      /* ignore */
    }
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await fs.rm(profile, { recursive: true, force: true })
  })

  const page = await app.firstWindow()
  await page.evaluate(
    (baseUrl) => window.api.provider.save({ authMode: 'guest', baseUrl, model: 'test-model' }),
    `http://127.0.0.1:${server.address().port}/v1`
  )
  await page.getByText('Стартовый контекст', { exact: true }).waitFor()

  // Verify default tray settings
  const initialTraySettings = await page.evaluate(() => window.api.tray.getSettings())
  assert.equal(initialTraySettings.closeToTray, true)
  assert.equal(initialTraySettings.backgroundVoiceEnabled, true)
  assert.equal(initialTraySettings.agentTrayNotifications, true)

  // Start coding agent turn that stays in-flight while we close the window to tray
  const composer = page.locator('.composer-input')
  await composer.fill('Выполни задачу в фоне')
  await composer.press('Enter')
  for (let i = 0; i < 60 && !holdResponse; i++) await delay(50)
  assert.equal(typeof holdResponse, 'function')

  // Click window close button -> hides window to tray instead of quitting
  await page.locator('#window-close').click()
  await delay(250)

  const hiddenState = await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    return {
      windowCount: BrowserWindow.getAllWindows().length,
      isVisible: win ? win.isVisible() : null,
      isDestroyed: win ? win.isDestroyed() : null
    }
  })
  assert.equal(hiddenState.windowCount, 1)
  assert.equal(hiddenState.isDestroyed, false)
  assert.equal(hiddenState.isVisible, false)

  // Complete the coding agent stream while the window is hidden in tray
  holdResponse()
  await page.getByText('Готово в фоне из трея.', { exact: true }).waitFor({ timeout: 10000 })

  // Tray state in main reflects completed run once journal + terminal finish settle
  let trayState
  for (let i = 0; i < 60; i++) {
    trayState = await page.evaluate(() => window.api.tray.getState())
    if (trayState.agents.some((a) => a.sessionId === sessionId && a.status === 'completed')) break
    await delay(50)
  }
  assert.ok(
    trayState.agents.some((a) => a.sessionId === sessionId && a.status === 'completed'),
    `Expected completed agent for ${sessionId}, got: ${JSON.stringify(trayState)} seenRequests=${JSON.stringify(seenRequests)}`
  )

  // Restore window via tray IPC -> window becomes visible again
  await page.evaluate(() => window.api.tray.showWindow())
  await delay(200)
  const restoredVisible = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible())
  assert.equal(restoredVisible, true)

  // Verify settings changes sync to main TrayCoordinator
  await page.locator('#sidebar-profile').click()
  await page.locator('#sidebar-settings-nav').getByRole('tab', { name: 'Основные' }).click()
  await page.locator('[data-setting="minimizeToTray"]').click()
  await delay(100)
  const updatedSettings = await page.evaluate(() => window.api.tray.getSettings())
  assert.equal(updatedSettings.minimizeToTray, true)

  // Real quit via tray:quitApp exits cleanly
  const proc = app.process()
  const exitPromise =
    proc.exitCode !== null
      ? Promise.resolve(proc.exitCode)
      : new Promise((resolve) => proc.once('exit', resolve))
  await page.evaluate(() => window.api.tray.quitApp())
  const exitCode = await exitPromise
  assert.equal(exitCode, 0)
})
