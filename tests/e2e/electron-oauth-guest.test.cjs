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
              id: 'deepseek-v4-1-flash-1017-uncensored',
              display_name: 'DeepSeek V4.1 Flash 1017 Uncensored',
              description: 'Long name uncensored cybersecurity MoE model',
              category: 'chat',
              is_cybersecurity: true,
              context_length: 1000000,
              reasoning_efforts: ['off', 'low', 'high', 'max'],
              default_reasoning_effort: 'low'
            },
            {
              id: 'anthropic-claude-haiku-5.5',
              display_name: 'Anthropic: Claude Haiku 5.5',
              description: 'Fast coding model without explicit context length',
              category: 'chat'
            },
            {
              id: 'openai-gpt-62-astra',
              display_name: 'GPT-6.2 Astra',
              description: 'Flagship model gated by plan',
              category: 'chat',
              is_allowed: false,
              is_locked: true,
              required_plan_id: 'pro',
              required_plan_name: 'Pro',
              lock_reason: 'Доступно на тарифе Pro и выше'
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
    assert.equal(await page.locator('#chat-status-pill .chat-status-title').textContent(), 'Вход')
    assert.equal(await page.locator('#auth-gate-zipply').isVisible(), true)
    assert.equal(await page.locator('#auth-gate-guest').isVisible(), true)
    assert.equal(await page.locator('.sidebar').isVisible(), false)

    await page.locator('#auth-gate-guest').click()
    assert.match(await page.locator('#chat-status-pill .chat-status-state').textContent(), /Своя API/)
    await page.locator('#auth-guest-preset-trigger').click()
    assert.equal(await page.locator('#auth-guest-preset-select [role="option"]').count(), 16)
    await page.locator('#auth-guest-preset-select [role="option"][data-value="openrouter"]').click()
    assert.equal(await page.locator('#auth-guest-base-url').inputValue(), 'https://openrouter.ai/api/v1')
    await page.locator('#auth-guest-preset-trigger').click()
    await page.locator('#auth-guest-preset-select [role="option"][data-value="custom"]').click()
    await page.locator('#auth-guest-base-url').fill(mock.baseUrl)
    await page.locator('#auth-guest-api-key').fill('sk-e2e-guest')
    await page.locator('#auth-guest-model').fill('custom-e2e-model')
    await page.locator('#auth-guest-submit').click()

    await authGate.waitFor({ state: 'hidden' })
    assert.equal(await page.evaluate(() => document.body.dataset.authGate), undefined)
    assert.equal(await page.locator('#chat-status-pill .chat-status-title').textContent(), 'Новый чат')
    await page.locator('#sidebar-profile').waitFor({ state: 'visible' })
    assert.equal(await page.locator('#sidebar-profile .sidebar-profile-name').textContent(), 'Гость')
    assert.match(await page.locator('#composer-model').textContent(), /custom-e2e-model/)

    const composer = page.locator('.composer-input')
    await composer.fill('Привет')
    await composer.press('Enter')
    await page.getByText('Гостевой ответ OK!', { exact: true }).waitFor({ state: 'visible' })
    assert.ok(mock.requests.some(r => r.url === '/v1/chat/completions' && r.auth === 'Bearer sk-e2e-guest' && r.body?.model === 'custom-e2e-model'))
    await page.locator('.sidebar-chat-item[data-working]').waitFor({ state: 'detached' })
    if (!(await page.locator('#sidebar-chats').isVisible())) {
      await page.locator('.sidebar-expand').click()
      await page.locator('#sidebar-chats').waitFor({ state: 'visible' })
    }
    const firstChatBtn = page.locator('.sidebar-chat-list .sidebar-chat-button').first()
    await firstChatBtn.click({ button: 'right' })
    await page.locator('.zipply-context-menu .zipply-menu-item', { hasText: 'Переименовать' }).click()
    const renameInput = page.locator('.sidebar-chat-list .sidebar-chat-rename').first()
    await renameInput.fill('Очень длинное тестовое название чата для проверки плавного скролла')
    await renameInput.press('Enter')
    await firstChatBtn.hover()
    assert.equal(await page.locator('.sidebar-chat-list .sidebar-chat-item').first().getAttribute('data-overflow'), 'true')

    await page.locator('#sidebar-profile').click()
    const settingsView = page.locator('#settings-workspace')
    const settingsNav = page.locator('#sidebar-settings-nav')
    await settingsView.waitFor({ state: 'visible' })
    assert.equal(await settingsNav.getByRole('tab').count(), 9)
    await settingsNav.getByRole('tab', { name: 'Telegram' }).click()
    assert.equal(await page.locator('#settings-panel-telegram').isVisible(), true)

    await settingsNav.getByRole('tab', { name: 'Аккаунт' }).click()
    assert.equal(await page.locator('#settings-panel-account').isVisible(), true)
    assert.equal(await page.locator('#settings-account-signin').isVisible(), true)
    assert.match(await page.locator('#settings-panel-account').textContent(), /Гостевой режим/)

    await settingsNav.getByRole('tab', { name: 'Провайдер и модели' }).click()
    assert.equal(await settingsView.getByRole('radiogroup', { name: 'Провайдер' }).count(), 1)
    assert.equal(await page.locator('#settings-provider-mode-custom').getAttribute('aria-checked'), 'true')
    assert.equal(await page.locator('#settings-router-base-url').inputValue(), mock.baseUrl)
    assert.equal(await page.locator('#settings-model-main-select').getAttribute('data-value'), 'custom-e2e-model')
    assert.equal(await page.locator('#settings-model-classifier-select').getAttribute('data-value'), 'typesafe/jev-1.14')
    await page.locator('#settings-model-classifier-select .zipply-select-trigger').click()
    const classifierPresets = await page.locator('#settings-model-classifier-select [role="option"]').allTextContents()
    assert.deepEqual(classifierPresets, ['typesafe/jev-1.14', 'liquid/d1.3-ultra', 'Указать ID вручную…'])
    await page.locator('#settings-model-classifier-select .zipply-select-trigger').click()

    // Import real models from Guest /v1/models endpoint and verify Cybersec info + imported classifier
    await page.locator('#settings-guest-import-models').click()
    await page.waitForFunction(() => document.querySelector('#settings-model-main-select')?.getAttribute('data-value') === 'glm-5-3-flash-uncensored')
    assert.equal(await page.locator('#settings-model-classifier-select').getAttribute('data-value'), 'liquid/d1.3-ultra')
    assert.equal(await page.locator('#settings-model-embedding-select').getAttribute('data-value'), 'mongodb/voyage-code-4')
    assert.equal(await page.locator('#settings-model-main-meta').isVisible(), true)
    assert.match(await page.locator('#settings-model-main-meta').textContent(), /Cybersecurity/)
    assert.match(await page.locator('#settings-model-main-meta').textContent(), /Abliterated cybersecurity coding model/)

    // Switch preset to Anthropic and back to Custom URL without losing custom URL or imported models
    await page.locator('#settings-router-preset-trigger').click()
    assert.equal(await page.locator('#settings-router-preset-select [role="option"]').count(), 16)
    await page.locator('#settings-router-preset-select [role="option"][data-value="anthropic"]').click()
    assert.equal(await page.locator('#settings-router-base-url').inputValue(), 'https://api.anthropic.com/v1')
    assert.equal(await page.locator('[data-setting="apiMode"] [data-value="anthropic_messages"]').getAttribute('aria-checked'), 'true')
    assert.equal(await page.locator('#settings-model-embedding-note').isVisible(), true)
    await page.locator('#settings-router-preset-trigger').click()
    await page.locator('#settings-router-preset-select [role="option"][data-value="custom"]').click()
    assert.equal(await page.locator('#settings-router-base-url').inputValue(), mock.baseUrl)
    assert.equal(await page.locator('#settings-model-main-select').getAttribute('data-value'), 'glm-5-3-flash-uncensored')

    await settingsNav.getByRole('tab', { name: 'Голос' }).click()
    assert.equal(await settingsView.getByRole('radiogroup', { name: 'Источник распознавания речи' }).count(), 0)
    assert.equal(await page.locator('#settings-model-voice').count(), 0)
    assert.equal(await page.locator('#settings-tts-soon-card').getAttribute('aria-disabled'), 'true')

    await settingsNav.getByRole('tab', { name: 'Система' }).click()
    assert.equal((await page.locator('#settings-app-version').textContent()).trim(), `Zipply ${require('../../package.json').version}`)
    assert.equal(await page.locator('#settings-update-check').isVisible(), true)
    assert.equal(await page.locator('#settings-update-notes').count(), 1)
    assert.equal(await page.locator('#settings-update-download').count(), 1)

    const wasMaximized = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMaximized())
    await page.locator('#window-maximize').click()
    for (let i = 0; i < 20; i++) {
      if ((await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMaximized())) !== wasMaximized) break
      await page.waitForTimeout(25)
    }
    const afterMaxToggle = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMaximized())
    assert.notEqual(afterMaxToggle, wasMaximized)
    await page.locator('#window-maximize').click()
    for (let i = 0; i < 20; i++) {
      if ((await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMaximized())) === wasMaximized) break
      await page.waitForTimeout(25)
    }
    assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMaximized()), wasMaximized)

    await page.locator('#settings-back').click()
    await page.locator('.composer-model-trigger').click()
    await page.locator('#model-picker').waitFor({ state: 'visible' })
    const pickerBox = await page.locator('#model-picker').boundingBox()
    assert.ok(pickerBox && Math.round(pickerBox.width) === 260, `expected 260px picker width, got ${pickerBox?.width}`)
    assert.equal(await page.locator('#model-active-cyber').isVisible(), true)
    await page.locator('.model-picker-select').hover()
    await page.locator('#model-hover-card').waitFor({ state: 'visible' })
    assert.equal(await page.locator('#model-hover-cyber').isVisible(), true)
    assert.match(await page.locator('#model-hover-card').textContent(), /1M ctx/)
    assert.match(await page.locator('#model-hover-card').textContent(), /Abliterated cybersecurity coding model/)
    assert.equal(await page.locator('#model-active-info').count(), 0)
    assert.equal(await page.locator('#model-catalog-info').count(), 0)
    assert.equal(await page.locator('.model-guest-note').count(), 0)

    await page.locator('.model-picker-select').click()
    assert.equal(await page.locator('#model-company-zipply').count(), 0)
    const companyHeaders = await page.locator('#model-catalog .model-company-name').allTextContents()
    assert.ok(!companyHeaders.some(h => /zipply/i.test(h)))
    assert.equal(await page.locator('#model-catalog-refresh').isVisible(), true)

    const longCyberBtn = page.locator('.model-options button[value="deepseek-v4-1-flash-1017-uncensored"]')
    await longCyberBtn.hover()
    await page.locator('#model-hover-card').waitFor({ state: 'visible' })
    assert.equal(await longCyberBtn.getAttribute('data-overflow'), 'true')
    const btnBox = await longCyberBtn.boundingBox()
    assert.ok(btnBox && pickerBox && btnBox.x + btnBox.width <= pickerBox.x + pickerBox.width + 1, 'button overflows 260px picker')
    assert.equal(await longCyberBtn.locator('.model-cyber-badge').isVisible(), true)
    const badgeStyle = await longCyberBtn.locator('.model-cyber-badge').evaluate(el => ({
      color: getComputedStyle(el).color,
      borderWidth: getComputedStyle(el).borderTopWidth,
      beforeContent: getComputedStyle(el, '::before').content
    }))
    assert.equal(badgeStyle.color, 'rgb(74, 222, 128)')
    assert.equal(badgeStyle.borderWidth, '0px')
    assert.equal(badgeStyle.beforeContent, 'none')
    const hoverBoxShadow = await page.locator('#model-hover-card').evaluate(el => getComputedStyle(el).boxShadow)
    assert.ok(!/inset/.test(hoverBoxShadow), `hover card must have no inset border, got ${hoverBoxShadow}`)
    assert.equal(await page.locator('#model-hover-cyber').isVisible(), true)
    assert.match(await page.locator('#model-hover-card').textContent(), /Long name uncensored cybersecurity MoE model/)

    const haikuBtn = page.locator('.model-options button[value="anthropic-claude-haiku-5.5"]')
    assert.equal(await haikuBtn.textContent(), 'Claude Haiku 5.5')
    await haikuBtn.hover()
    await page.locator('#model-hover-card').waitFor({ state: 'visible' })
    assert.equal(await page.locator('#model-hover-title').getAttribute('data-reel-value'), 'Claude Haiku 5.5')
    assert.equal(await page.locator('#model-hover-cyber').isVisible(), false)
    assert.equal(await page.locator('#model-hover-lock').isVisible(), false)
    assert.match(await page.locator('#model-hover-meta').textContent(), /1M ctx/)

    const lockedBtn = page.locator('.model-options button[value="openai-gpt-62-astra"]')
    assert.equal(await lockedBtn.getAttribute('data-locked'), 'true')
    assert.equal(await lockedBtn.getAttribute('aria-disabled'), 'true')
    await lockedBtn.hover()
    await page.locator('#model-hover-card').waitFor({ state: 'visible' })
    assert.equal(await page.locator('#model-hover-lock').isVisible(), true)
    assert.equal(await page.locator('#model-hover-lock').textContent(), 'Доступно на тарифе Pro и выше')
    await lockedBtn.click({ force: true })
    assert.match(await page.locator('#composer-model').textContent(), /GLM 5\.3 Flash Uncensored/)

    await page.locator('.model-picker-back').hover()
    await page.locator('#model-hover-card').waitFor({ state: 'hidden' })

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
