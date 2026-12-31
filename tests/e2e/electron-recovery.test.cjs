const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const http = require('node:http')
const path = require('node:path')
const { tmpdir } = require('node:os')
const { _electron: electron } = require('playwright-core')

async function openProfile(t, brokenSecrets = false) {
  const profile = await fs.mkdtemp(path.join(tmpdir(), 'zipply-recovery-'))
  await fs.mkdir(path.join(profile, 'storage'))
  await fs.writeFile(path.join(profile, 'storage', 'zipply_app_settings_v1.json'), '{broken')
  await fs.writeFile(path.join(profile, 'storage', 'zipply_oauth_cache_v1.json'), '{"value":"null"}')
  if (brokenSecrets) await fs.writeFile(path.join(profile, 'secrets.json'), '{unreadable')
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.resolve(__dirname, '../..'), '--user-data-dir=' + profile],
    env: { ...process.env, ZIPPLY_E2E_ROOT: profile, XDG_DATA_HOME: profile, ZIPPLY_DISABLE_VOICE_OVERLAY: '1' },
    timeout: 15000
  })
  t.after(async () => {
    // A failed assertion mid-stream can leave a quit confirmation awaiting a user.
    // Bound teardown to this test's Electron child and report any forced shutdown.
    const child = app.process()
    let timedOut = false
    const watchdog = setTimeout(() => {
      timedOut = true
      child.kill()
    }, 10000)
    try {
      await app.close()
    } finally {
      clearTimeout(watchdog)
      await fs.rm(profile, { recursive: true, force: true, maxRetries: 3 })
    }
    assert.equal(timedOut, false, 'Electron did not shut down after the recovery test')
  })
  const page = await app.firstWindow({ timeout: 10000 })
  await page.locator('#auth-gate-guest').waitFor({ state: 'visible', timeout: 10000 })
  return { app, page, profile }
}

test('Electron opens with damaged preferences and secrets and recovers its renderer', { timeout: 35000 }, async t => {
  const { app, profile } = await openProfile(t, true)
  const loaded = await app.evaluate(async ({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), 8000)
      win.webContents.once('render-process-gone', () => {
        win.webContents.once('did-finish-load', () => {
          clearTimeout(timer)
          resolve(win.isVisible() && !win.webContents.isCrashed())
        })
      })
      win.webContents.forcefullyCrashRenderer()
    })
  })
  assert.equal(loaded, true)
  assert.equal(await fs.readFile(path.join(profile, 'secrets.json'), 'utf8'), '{unreadable')
})

test('a real socket reset after text and a tool preview retries without duplicate UI or edits', { timeout: 55000 }, async t => {
  const requests = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
    if (!body.stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ choices: [{ message: { content: 'Тест' } }] }))
    }
    requests.push(body)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if (requests.length === 1) {
      const delta = { content: 'Прерванный черновик', tool_calls: [{ index: 0, id: 'tc', function: {
        name: 'write_file', arguments: JSON.stringify({ path: 'discarded.txt', content: 'bad' })
      } }] }
      res.write('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n')
      setTimeout(() => res.destroy(), 150)
      return
    }
    res.end('data: {"choices":[{"delta":{"content":"Восстановлено!"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const { page } = await openProfile(t)
  await page.locator('#auth-gate-guest').click()
  await page.locator('#auth-guest-base-url').fill('http://127.0.0.1:' + server.address().port + '/v1')
  await page.locator('#auth-guest-api-key').fill('local-test')
  await page.locator('#auth-guest-model').fill('test-model')
  await page.locator('#auth-guest-submit').click()
  const composer = page.locator('.composer-input')
  await composer.fill('Привет')
  await composer.press('Enter')
  // Foreground requests now wait 15 seconds before reconnecting, even on a custom API.
  await page.locator('#chat-status-pill .chat-status-state')
    .filter({ hasText: 'Переподключение' }).waitFor({ timeout: 10000 })
  assert.equal(requests.length, 1)
  await page.getByText('Восстановлено!', { exact: true }).waitFor({ timeout: 25000 })
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[0], requests[1])
  assert.doesNotMatch(await page.locator('body').innerText(), /Прерванный черновик|discarded\.txt/)
})

for (const interruption of ['failed request', 'manual stop', 'renderer crash']) {
test('Continue uses the saved journal after 27 completed actions and a ' + interruption, { timeout: 40000 }, async t => {
  const calls = []
  const interrupted = Promise.withResolvers()
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    if (!body.stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ choices: [{ message: { content: 'Test' } }] }))
    }
    calls.push(body.messages)
    if (calls.length === 4) {
      interrupted.resolve()
      if (interruption !== 'failed request') return
      res.writeHead(400, { 'Content-Type':'application/json' })
      return res.end(JSON.stringify({ error: { message:'Interrupted test request' } }))
    }
    const offset = (calls.length - 1) * 9
    const delta = calls.length <= 3 ? {
      tool_calls: Array.from({length:9}, (_, index) => ({
        index, id:'step_' + (index + offset), type:'function',
        function: { name:'find_files', arguments: JSON.stringify({ pattern:'step-' + (index + offset) + '.txt' }) }
      }))
    } : {content:'Продолжение завершено.'}
    res.writeHead(200, { 'Content-Type':'text/event-stream' })
    res.end('data: ' + JSON.stringify({choices:[{delta,finish_reason:delta.tool_calls?'tool_calls':'stop'}]}) + '\n\ndata: [DONE]\n\n')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const { app, page } = await openProfile(t)
  page.setDefaultTimeout(7500)
  await page.locator('#auth-gate-guest').click()
  await page.locator('#auth-guest-base-url').fill('http://127.0.0.1:' + server.address().port + '/v1')
  await page.locator('#auth-guest-api-key').fill('local-test')
  await page.locator('#auth-guest-model').fill('test-model')
  await page.locator('#auth-guest-submit').click()
  await page.locator('.composer-input').fill('Проверь наличие файлов')
  await page.locator('.composer-input').press('Enter')
  if (interruption === 'manual stop') {
    await interrupted.promise
    await page.locator('.composer-send[data-stop="true"]').click()
  }
  if (interruption === 'renderer crash') {
    await interrupted.promise
    await app.evaluate(async ({ BrowserWindow }) => {
      const wc = BrowserWindow.getAllWindows()[0].webContents
      await new Promise(resolve => {
        wc.once('render-process-gone', () => wc.once('did-finish-load', () => resolve(true)))
        wc.forcefullyCrashRenderer()
      })
    })
    assert.equal(calls.length, 4)
    // Playwright's original Page stays crashed even when Electron reloads WebContents.
    const restored = await app.evaluate(async ({ BrowserWindow }) => {
      const wc = BrowserWindow.getAllWindows()[0].webContents
      return wc.executeJavaScript(`(async () => {
        const wait = async check => {
          for(let n=0;n<150;n++) {
            if (check()) return true
            await new Promise(resolve=>setTimeout(resolve,60))
          }
          return false
        }
        if (!await wait(()=>document.querySelector('.chat-restart-row button'))) return 'no button'
        document.querySelector('.chat-restart-row button').click()
        if (!await wait(()=>document.body.innerText.includes('Продолжение завершено.'))) return 'no reply'
        return document.querySelectorAll('.chat-message-user').length
      })()`)
    })
    assert.equal(restored, 1)
  } else {
    const resume = interruption === 'manual stop' ? '.composer-send[data-resume="true"]' : '.chat-restart-row button'
    await page.locator(resume).click()
    await page.getByText('Продолжение завершено.', {exact:true}).waitFor()
    assert.equal(await page.locator('.chat-message-user').count(),1)
  }
  assert.equal(calls.length, 5)
  const ids = messages => messages.filter(m => m.role === 'tool').map(m => m.tool_call_id)
  assert.equal(new Set(ids(calls[3])).size, 27)
  assert.deepEqual(ids(calls[4]), ids(calls[3]))
  assert.ok(calls[4].some(m => /Продолжи прерванный запуск|Возобновление прерванного запуска/.test(m.content)))
})
}
