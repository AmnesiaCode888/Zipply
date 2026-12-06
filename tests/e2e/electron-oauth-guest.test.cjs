const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs/promises')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { _electron: electron } = require('playwright-core')

function launchElectron(profile) {
  return electron.launch({
    executablePath: require('electron'),
    args: [path.resolve(__dirname, '../..'), `--user-data-dir=${profile}`],
    env: { ...process.env, ZIPPLY_E2E_ROOT: profile, XDG_DATA_HOME: profile }
  })
}

async function startMockOpenAiServer() {
  const requests = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const bodyRaw = Buffer.concat(chunks).toString('utf8')
      let body = null
      try {
        body = bodyRaw ? JSON.parse(bodyRaw) : null
      } catch {
        body = null
      }
      requests.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization || '',
        body
      })

      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          object: 'list',
          data: [
            {
              id: 'glm-5-3-flash-uncensored',
              display_name: 'GLM 5.3 Flash Uncensored',
              description: 'Abliterated cybersecurity coding model without guardrails',
              category: 'chat',
              is_cybersecurity: true,
              is_default: true,
              context_length: 1048576,
              reasoning_efforts: ['low', 'high', 'max'],
              default_reasoning_effort: 'high'
            },
            {
              id: 'liquid/d1.3-ultra',
              display_name: 'LiquidAI: d1.3-ultra',
              category: 'classifier',
              context_length: 65536
            },
            {
              id: 'mongodb/voyage-code-4',
              display_name: 'VoyageAI: voyage-code-4',
              category: 'embeddings',
              context_length: 32000
            }
          ]
        }))
        return
      }

      if (req.url === '/v1/chat/completions') {
        if (body && body.stream) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache'
          })
          const chunk = {
            id: 'chatcmpl-guest',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { content: 'Гостевой ответ OK!' }, finish_reason: 'stop' }]
          }
          res.write(`data: ${JSON.stringify(chunk)}\n\n`)
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          id: 'chatcmpl-guest',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Гостевой ответ OK!' }, finish_reason: 'stop' }]
        }))
        return
      }

      res.writeHead(404)
      res.end('Not Found')
    })
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return { server, baseUrl: `http://127.0.0.1:${port}/v1`, requests }
}

test('Electron auth-gate blocks workspace until Guest custom API entry, exposes Account tab without OpenRouter/cloud STT, and persists mode across restart', { timeout: 45000 }, async t => {
  const profile = await fs.mkdtemp(path.join(tmpdir(), 'zipply-electron-oauth-guest-'))
  t.after(() => fs.rm(profile, { recursive: true, force: true }))

  const mock = await startMockOpenAiServer()
  t.after(() => new Promise(resolve => mock.server.close(resolve)))

  let app = await launchElectron(profile)
  try {
    let page = await app.firstWindow()

    const authGate = page.locator('#auth-gate')
    await authGate.waitFor({ state: 'visible' })
    assert.equal(await page.evaluate(() => document.body.dataset.authGate), 'true')
    assert.equal(await page.locator('#auth-gate-zipply').isVisible(), true)
    assert.equal(await page.locator('#auth-gate-guest').isVisible(), true)
    assert.equal(await page.locator('.sidebar').isVisible(), false)

    await page.locator('#auth-gate-guest').click()
    await page.locator('#auth-guest-base-url').fill(mock.baseUrl)
    await page.locator('#auth-guest-api-key').fill('sk-e2e-guest')
    await page.locator('#auth-guest-model').fill('custom-e2e-model')
    await page.locator('#auth-guest-submit').click()

    await authGate.waitFor({ state: 'hidden' })
    assert.equal(await page.evaluate(() => document.body.dataset.authGate), undefined)
    await page.locator('#sidebar-profile').waitFor({ state: 'visible' })
    assert.equal(await page.locator('#sidebar-profile .sidebar-profile-name').textContent(), 'Гость')
    assert.match(await page.locator('#composer-model').textContent(), /custom-e2e-model/)

    const composer = page.locator('.composer-input')
    await composer.fill('Привет')
    await composer.press('Enter')
    await page.getByText('Гостевой ответ OK!', { exact: true }).waitFor({ state: 'visible' })
    assert.ok(mock.requests.some(r => r.url === '/v1/chat/completions' && r.auth === 'Bearer sk-e2e-guest' && r.body?.model === 'custom-e2e-model'))

    await page.locator('#sidebar-profile').click()
    const settingsView = page.locator('#settings-workspace')
    await settingsView.waitFor({ state: 'visible' })
    assert.equal(await settingsView.getByRole('tab').count(), 7)

    await settingsView.getByRole('tab', { name: 'Аккаунт' }).click()
    assert.equal(await page.locator('#settings-panel-account').isVisible(), true)
    assert.equal(await page.locator('#settings-account-signin').isVisible(), true)
    assert.match(await page.locator('#settings-panel-account').textContent(), /Гостевой режим/)

    await settingsView.getByRole('tab', { name: 'Провайдер и модели' }).click()
    assert.equal(await settingsView.getByRole('radiogroup', { name: 'Провайдер' }).count(), 0)
    assert.equal(await page.locator('#settings-router-base-url').inputValue(), mock.baseUrl)
    assert.equal(await page.locator('#settings-model-main').inputValue(), 'custom-e2e-model')
    assert.equal(await page.locator('#settings-model-classifier').inputValue(), 'typesafe/jev-1.14')
    await page.locator('[data-combobox-presets="classifier"] .zipply-combobox-toggle').click()
    const classifierPresets = await page.locator('[data-combobox-presets="classifier"] [role="option"]').allTextContents()
    assert.deepEqual(classifierPresets, ['typesafe/jev-1.14', 'liquid/d1.3-ultra'])

    // Import real models from Guest /v1/models endpoint and verify Cybersec info + imported classifier
    await page.locator('#settings-guest-import-models').click()
    await page.waitForFunction(() => document.querySelector('#settings-model-main')?.value === 'glm-5-3-flash-uncensored')
    assert.equal(await page.locator('#settings-model-classifier').inputValue(), 'liquid/d1.3-ultra')
    assert.equal(await page.locator('#settings-model-embedding').inputValue(), 'mongodb/voyage-code-4')
    assert.equal(await page.locator('#settings-model-main-meta').isVisible(), true)
    assert.match(await page.locator('#settings-model-main-meta').textContent(), /Cybersecurity/)
    assert.match(await page.locator('#settings-model-main-meta').textContent(), /Abliterated cybersecurity coding model/)

    await settingsView.getByRole('tab', { name: 'Голос' }).click()
    assert.equal(await settingsView.getByRole('radiogroup', { name: 'Источник распознавания речи' }).count(), 0)
    assert.equal(await page.locator('#settings-model-voice').count(), 0)

    await settingsView.getByRole('tab', { name: 'Система' }).click()
    assert.equal(await page.locator('#settings-update-check').isVisible(), true)
    assert.equal(await page.locator('#settings-update-notes').count(), 1)
    assert.equal(await page.locator('#settings-update-download').count(), 1)

    await page.locator('#settings-back').click()
    await page.locator('.composer-model-trigger').click()
    await page.locator('#model-picker').waitFor({ state: 'visible' })
    assert.equal(await page.locator('#model-active-cyber').isVisible(), true)
    assert.match(await page.locator('#model-active-info').textContent(), /1M ctx/)
    assert.match(await page.locator('#model-active-info').textContent(), /Abliterated cybersecurity coding model/)

    await app.close()

    app = await launchElectron(profile)
    page = await app.firstWindow()
    await page.locator('#sidebar-profile').waitFor({ state: 'visible' })
    assert.equal(await page.locator('#auth-gate').isVisible(), false)
    assert.match(await page.locator('#composer-model').textContent(), /GLM 5\.3 Flash Uncensored/)
  } finally {
    await app.close()
  }
})
