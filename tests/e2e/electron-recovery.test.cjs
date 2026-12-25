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
    await app.close()
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 3 })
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

test('a real socket reset after text and a tool preview retries without duplicate UI or edits', { timeout: 40000 }, async t => {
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
  await page.getByText('Восстановлено!', { exact: true }).waitFor({ timeout: 12000 })
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[0], requests[1])
  assert.doesNotMatch(await page.locator('body').innerText(), /Прерванный черновик|discarded\.txt/)
})
