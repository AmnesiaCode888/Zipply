const assert = require('node:assert/strict')
const path = require('node:path')
const { renderer, chat } = require('./renderer-fixture.cjs')

const id = 'zipply-1-lite'
function account({ selected, visible }) {
  const { api, probe } = window
  const balance = {
    group: 'zipply-native',
    unit: 'percent',
    usedPercent: 4,
    heldPercent: 0.2,
    remainingPercent: 95.8,
    resetsAtUtc: '2027-01-04T00:00:00.000Z',
    allowFlex: true
  }
  const model = {
    id: 'zipply-1-lite',
    display_name: 'Zipply 1 Lite',
    accounting_group: balance.group,
    native_limit: balance,
    max_output_tokens: 1024,
    is_available: true,
    context_length: 131072,
    supports_tools: true,
    category: 'chat',
    supports_json: true,
    reasoning_levels: ['low', 'medium', 'high', 'xhigh'],
    default_reasoning_effort: 'low'
  }
  const external = {
    id: 'external',
    display_name: 'Внешняя',
    category: 'chat',
    is_default: true,
    context_length: 32768
  }
  const state = {
    authMode: 'zipply',
    sessionStatus: 'authenticated',
    profile: { id: 'qa', displayName: 'Анна' },
    limits: {
      wallet: { balance: 3.21, available: 3.21, reserved: 0 },
      subscription: {
        planId: 'plus',
        planName: 'Plus',
        windows: [{ window: 'week', status: 'active', remainingPercent: 48, resetsAt: balance.resetsAtUtc }]
      },
      ...(visible ? { native: [{ id: model.id, name: model.display_name, balance }] } : {})
    },
    models: visible ? [external, model] : [external],
    avatarVersion: 0,
    modelsFetchedAt: Date.now()
  }
  const listeners = new Set()
  api.auth = {
    getState: async () => state,
    getAvatar: async () => null,
    refreshProfileAndLimits: async () => state,
    refreshModels: async () => state,
    onStateChanged(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    }
  }
  probe.provider = {
    authMode: 'zipply',
    hasKey: true,
    model: selected ? model.id : external.id,
    fastModel: external.id,
    models: state.models,
    reasoningByModel: {},
    baseUrl: 'https://gateway.invalid/api/code'
  }
  probe.availability = (online, until = null) => {
    Object.assign(model, { is_available: online, is_beta: true, resume_at_utc: until })
    Object.assign(state.limits.native[0], { online, is_beta: true, resumeAtUtc: until })
    listeners.forEach((fn) => fn(state))
  }
  probe.revoke = () => {
    state.models = [external]
    probe.provider.models = state.models
    delete state.limits.native
    listeners.forEach((fn) => fn(state))
  }
  api.provider = {
    getStatus: async () => probe.provider,
    setActiveModel: async (id, effort) => (probe.provider = { ...probe.provider, model: id, reasoningEffort: effort })
  }
  const run = api.agent.chat
  api.agent.chat = (history, settings, ...rest) => {
    probe.latest = settings
    run(history, settings, ...rest)
  }
}
async function setup(page, selected, visible = true) {
  await page.addInitScript(account, { selected, visible })
  await page.reload()
  await chat(page, 'A')
  await page.waitForFunction(() => !!document.querySelector('#composer-model').dataset.modelId)
}
async function snap(page, name) {
  if (process.env.NATIVE_SCREENSHOTS)
    await page.screenshot({ path: path.join(process.env.NATIVE_SCREENSHOTS, name + '.png') })
}
const trigger = (page) => page.locator('.composer-model-trigger')
const show = (page) => page.locator('.model-picker-select').click()
const nativeOption = (page) => page.locator('.model-options button[value="zipply-1-lite"]')

renderer('Native can be selected in the Desktop picker, queued in Flex and cancelled', async (page) => {
  await setup(page, false)
  await trigger(page).click()
  await show(page)
  await nativeOption(page).getByText('Beta', { exact: true }).waitFor()
  await snap(page, 'desktop-catalog')
  await nativeOption(page).click()
  const confirm = page.locator('.model-handoff [value=confirm]')
  if (await confirm.isVisible()) await confirm.click()
  await page.waitForFunction(() => document.querySelector('#composer-model').dataset.modelId === 'zipply-1-lite')
  if (!(await page.locator('#model-picker').isVisible())) await trigger(page).click()
  const controls = page.locator('.native-mode')
  await controls.getByText(/Осталось/).waitFor()
  const slider = page.locator('#model-effort')
  assert.equal(await slider.getAttribute('max'), '3')
  await slider.press('End')
  await page.waitForFunction(() => window.probe.provider.reasoningEffort === 'xhigh')
  await controls.getByText('Flex').click()
  await snap(page, 'desktop-flex')
  assert.equal(await controls.locator('button[value=flex]').getAttribute('aria-pressed'), 'true')
  await page.keyboard.press('Escape')
  const input = page.locator('.composer-input')
  await input.fill('Привет')
  await input.press('Enter')
  await page.waitForFunction(() => window.probe.calls.length === 1)
  assert.equal(await page.evaluate(() => window.probe.latest.nativeTier), 'flex')
  await page.evaluate(() =>
    window.emitToRenderer({
      type: 'native_queue',
      requestId: window.probe.calls[0].requestId,
      queue: { position: 3, waiting: 4, running: 2, slots: 2, waitSeconds: 14, flex: true }
    })
  )
  await page
    .getByText(/Flex · №3/)
    .first()
    .waitFor()
  await snap(page, 'desktop-queue')
  await page.locator('.composer-send').click()
  await page.waitForFunction(() => window.probe.cancel.length === 1)
  assert.deepEqual(await page.evaluate(() => window.probe.cancel), ['A'])
})

renderer('Native has its own units, reset and hold next to unchanged external limits', async (page) => {
  await setup(page, true)
  await page.locator('#sidebar-usage').click()
  const card = page.locator('#usage-card')
  await card.getByText('Модели Zipply', { exact: true }).waitFor()
  assert.doesNotMatch(await card.innerText(), /Zipply 1 Lite/)
  assert.doesNotMatch(await card.innerText(), /Zipply Native/)
  await card.getByText('$3.21').waitFor()
  await card.getByText('48%', { exact: true }).waitFor()
  await card.getByText('Резерв 0,2%', { exact: true }).waitFor()
  await snap(page, 'desktop-quota')
  assert.equal(await card.evaluate((node) => node.scrollWidth <= node.clientWidth), true)
  await page.keyboard.press('Escape')
  await page.locator('#sidebar-profile').click()
  const native = page.locator('#settings-account-native')
  await native.waitFor()
  await native.getByText('На неделю · Без списаний с баланса', { exact: true }).waitFor()
  assert.match(await native.locator('summary').innerText(), /Модели Zipply/)
  assert.doesNotMatch(await native.locator('summary').innerText(), /Zipply 1 Lite/)
  assert.doesNotMatch(await native.innerText(), /Zipply Native/)
  assert.equal(await native.locator('progress').evaluate(node => node.value), 95.8)
  await snap(page, 'desktop-account')
  await native.locator('summary').click()
  assert.match(await native.locator('.settings-allowance').innerText(), /Zipply 1 Lite/)
  await native.getByText(/Сброс/).waitFor()
  await native.getByText(/В резерве 0,2%/).waitFor()
  assert.match(await native.innerText(), /95,8%/)
  assert.doesNotMatch(await native.innerText(), /ед\.|кредит|\$/i)
})

renderer('Zipply quota is independent of the composer and separates different model balances', async page => {
  await setup(page, false)
  await page.evaluate(async () => {
    const state = await window.api.auth.getState()
    const first = state.limits.native[0]
    state.limits.native.push({
      id: 'zipply-2-test', name: 'Вторая модель', is_beta: false, online: true,
      balance: { ...first.balance, remainingPercent: 45, usedPercent: 55, heldPercent: 0 }
    })
  })
  await page.locator('#sidebar-profile').click()
  const native = page.locator('#settings-account-native')
  await native.getByText('Модели Zipply', { exact: true }).waitFor()
  assert.equal(await native.locator('summary progress').count(), 0)
  await native.locator('summary').click()
  assert.equal(await native.locator('.settings-allowance').count(), 2)
  assert.match(await native.innerText(), /95,8%/)
  assert.match(await native.innerText(), /Вторая модель/)
  assert.match(await native.innerText(), /45%/)
})

for (const paused of [false, true]) {
  renderer('wallet opens from a ' + (paused ? 'paused' : 'failed') + ' turn with the sidebar closed', async page => {
    await setup(page, false)
    await page.evaluate(() => {
      window.api.provider.checkFunding = async () => window.probe.ready
        ? { decision: 'ready' }
        : { decision: 'exhausted', issue: 'insufficient' }
      window.probe.topUps = 0
      window.api.auth.openTopUp = async () => { window.probe.topUps++ }
    })
    const input = page.locator('.composer-input')
    await input.fill('Собери отчёт')
    await input.press('Enter')
    await page.waitForFunction(() => window.probe.calls.length === 1)
    await page.evaluate(fundingPaused => window.emitToRenderer({
      type: 'error', requestId: window.probe.calls[0].requestId, topUp: 'wallet',
      message: 'insufficient_balance', fundingPaused
    }), paused)
    await page.locator('#sidebar-workspace').click()
    await page.setViewportSize({ width: 410, height: 690 })
    const wallet = page.getByRole('button', { name: 'Кошелёк', exact: true })
    await wallet.click()
    await page.locator('#usage-balance').getByText('$3.21').waitFor()
    const box = await page.locator('#usage-card').boundingBox()
    assert.ok(box.x >= 0 && box.x + box.width <= 410 && box.y >= 0 && box.y + box.height <= 690)
    assert.equal(await page.evaluate(() => window.probe.topUps), 0)
    await page.locator('#usage-topup').click()
    assert.equal(await page.evaluate(() => window.probe.topUps), 1)
    await page.keyboard.press('Escape')
    if (paused) {
      const resume = page.getByRole('button', { name: 'Продолжить', exact: true })
      assert.ok(await resume.isHidden())
      await page.evaluate(() => {
        window.probe.ready = true
        window.dispatchEvent(new Event('focus'))
      })
      await resume.waitFor()
      assert.ok(await wallet.isHidden())
    }
    assert.equal(await page.evaluate(() => window.probe.calls.length), 1)
  })
}

renderer('profile activity follows the period and failed top-ups offer the same link as the browser', async page => {
  await setup(page, true)
  await page.evaluate(async () => {
    const state = await window.api.auth.getState()
    const now = new Date()
    state.history = { days: Array.from({ length: 196 }, (_, i) => ({
      date: new Date(now.getFullYear(), now.getMonth(), now.getDate() + i - 195).toLocaleDateString('sv-SE'),
      requests: i === 195 ? 10 : 1,
      tokens: i + 1
    })) }
    window.api.auth.openTopUp = async () => { throw Error('unavailable') }
    window.api.workspace.writeClipboardText = async text => {
      window.probe.copied = text
      return { ok: true }
    }
  })
  await page.locator('#sidebar-usage').click()
  await page.locator('#usage-topup').click()
  await page.locator('#usage-error .usage-copy').click()
  await page.getByText('Ссылка скопирована').waitFor()
  assert.equal(await page.evaluate(() => window.probe.copied), 'https://zipply.my/#plans?tab=topup')
  await page.locator('#usage-settings').click()
  const count = page.locator('#settings-activity-count')
  const tokens = page.locator('#settings-activity-tokens')
  const dates = page.locator('#settings-account-activity-grid button')
  await count.filter({ hasText: /^10$/ }).waitFor()
  assert.equal(await tokens.textContent(), '196')
  assert.match(await page.locator('#activity-date').textContent(), /Сегодня/)
  assert.equal(await page.getByText('Пик за день', { exact: false }).count(), 0)
  assert.equal(await dates.count(), 7)
  const graph = page.locator('#settings-account-activity-grid')
  assert.equal(await graph.getAttribute('aria-label'), 'Токены по дням')
  const height = async i => (await dates.nth(i).locator('.activity-bar').boundingBox()).height
  assert.ok(await height(0) > await height(6) * .9)
  await page.locator('[data-metric="requests"]').click()
  assert.equal(await graph.getAttribute('aria-label'), 'Запросы по дням')
  assert.ok(await height(0) < await height(6) * .2)
  assert.equal(await tokens.textContent(), '196')
  await page.locator('#settings-activity-range').selectOption('28')
  await dates.nth(26).click()
  assert.equal(await count.textContent(), '1')
  assert.equal(await tokens.textContent(), '195')
  await page.keyboard.press('ArrowUp')
  assert.equal(await tokens.textContent(), '188')
  await page.keyboard.press('ArrowRight')
  assert.equal(await tokens.textContent(), '189')
  await page.locator('#activity-today').click()
  await page.locator('#activity-total').click()
  for (const days of [7, 196, 28]) {
    await page.locator('#settings-activity-range').selectOption(String(days))
    assert.equal(await count.textContent(), String(days + 9))
    assert.equal((await tokens.textContent()).replace(/\s/g, ''), String(days * (393 - days) / 2))
    assert.equal(await dates.count(), Math.min(28, days))
  }
  await page.locator('#settings-activity-range').selectOption('196')
  await page.locator('#activity-earlier').click()
  assert.equal(await tokens.textContent(), '168')
  await dates.last().press('ArrowRight')
  assert.equal(await tokens.textContent(), '169')
  await page.locator('#settings-account-more').click()
  await page.locator('#settings-account-switch-guest').waitFor()
  await page.keyboard.press('Escape')
  await page.locator('#settings-account-menu').waitFor({ state: 'hidden' })
  await page.locator('#settings-account-more').click()
  await page.locator('#settings-account-signout').click()
  await page.getByRole('dialog', { name: 'Выйти из аккаунта?' }).getByText('Отмена').click()
  assert.ok(await page.locator('#settings-panel-account').isVisible())
})

renderer('profile activity distinguishes idle days, partial tokens and missing history on a compact screen', async page => {
  await setup(page, true)
  await page.evaluate(async () => {
    const state = await window.api.auth.getState()
    const now = new Date()
    const date = offset => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset).toLocaleDateString('sv-SE')
    state.history = { days: [
      { date: date(-1), requests: 3, tokens: 42, missing: 1 },
      { date: date(0), requests: 0, tokens: 0 },
      { date: date(-2), requests: 2, tokens: 0, missing: 2 }
    ] }
  })
  await page.locator('#sidebar-profile').click()
  await page.setViewportSize({ width: 320, height: 568 })
  const count = page.locator('#settings-activity-count')
  const tokens = page.locator('#settings-activity-tokens')
  await count.filter({ hasText: /^0$/ }).waitFor()
  assert.equal(await tokens.textContent(), '0')
  await page.locator('#activity-back').click()
  assert.equal(await count.textContent(), '3')
  assert.match(await tokens.innerText(), /42\s*Частично/)
  await page.locator('#activity-back').click()
  assert.equal(await count.textContent(), '2')
  assert.equal(await tokens.textContent(), 'Нет данных')
  assert.equal(await page.locator('#settings-account-activity-grid [aria-pressed=true]').getAttribute('data-unknown'), '')
  await page.locator('#activity-back').click()
  assert.equal(await count.textContent(), 'Нет данных')
  assert.equal(await tokens.textContent(), 'Нет данных')
  assert.ok(await page.locator('#settings-account-activity-card').evaluate(node => node.scrollWidth <= node.clientWidth))
})

renderer('model source menu switches profiles without losing a draft API address', async page => {
  await setup(page, true)
  await page.locator('#sidebar-profile').click()
  await page.locator('#settings-tab-providers').click()
  const source = page.locator('#settings-provider-source')
  const trigger = source.locator('#settings-provider-trigger')
  const url = page.locator('#settings-router-base-url')
  await trigger.filter({ hasText: 'Аккаунт Zipply' }).waitFor()
  assert.equal(await page.locator('#settings-router-save').isVisible(), false)
  assert.equal(await url.isVisible(), false)
  await trigger.press('ArrowUp')
  await page.keyboard.press('Enter')
  assert.equal(await page.locator('#settings-router-save').isVisible(), true)
  await url.fill('http://127.0.0.1:4141/v1')
  await trigger.click()
  await source.getByRole('option', { name: 'Аккаунт Zipply' }).click()
  assert.equal(await url.isVisible(), false)
  await trigger.click()
  await source.getByRole('option', { name: 'Свой API' }).click()
  assert.equal(await url.inputValue(), 'http://127.0.0.1:4141/v1')
})

renderer('revocation hides the internal option without silently selecting an external model', async (page) => {
  await setup(page, true)
  await page.evaluate(() => window.probe.revoke())
  await page.waitForFunction(() => document.querySelector('#composer-model').dataset.displayName === 'Нет доступа')
  assert.equal(await page.locator('#composer-model').getAttribute('data-model-id'), id)
  await trigger(page).click()
  await show(page)
  assert.equal(await nativeOption(page).count(), 0)
  assert.equal(await page.locator('.model-options').getByText('Zipply Native').count(), 0)
  assert.equal(await page.evaluate(() => window.probe.calls.length), 0)
})

renderer('accounts without a grant see no Native card, controls or internal name', async (page) => {
  await setup(page, false, false)
  await trigger(page).click()
  await show(page)
  assert.equal(await nativeOption(page).count(), 0)
  await page.keyboard.press('Escape')
  await page.locator('#sidebar-profile').click()
  await page.locator('#settings-account-plan').waitFor()
  assert.equal(await page.locator('#settings-account-native').isVisible(), false)
  assert.doesNotMatch(await page.locator('body').innerText(), /Zipply Native|Zipply 1 Lite/)
})

renderer('a timed pause shows the Beta model and remaining quota, without enabling it for generation', async (page) => {
  await setup(page, false)
  await page.evaluate(() => window.probe.availability(false, new Date(Date.now() + 3600000).toISOString()))
  await trigger(page).click()
  await show(page)
  const option = nativeOption(page)
  await option.getByText('Beta', { exact: true }).waitFor()
  await option.getByText(/Временно недоступна до \d\d:\d\d/).waitFor()
  assert.equal(await option.getAttribute('aria-disabled'), 'true')
  assert.equal(await option.evaluate((n) => n.scrollWidth <= n.clientWidth && n.scrollHeight <= n.clientHeight), true)
  await snap(page, 'desktop-paused')
  await option.dispatchEvent('click')
  assert.equal(await page.evaluate(() => window.probe.provider.model), 'external')
  await page.keyboard.press('Escape')
  await page.locator('#sidebar-usage').click()
  const card = page.locator('#usage-card')
  await card.getByText('95,8%', { exact: true }).waitFor()
  await card.getByText(/Временно недоступна до/).waitFor()
  await card.getByText('$3.21').waitFor()
  await snap(page, 'desktop-paused-quota')
  await page.keyboard.press('Escape')
  await page.locator('#sidebar-profile').click()
  const native = page.locator('#settings-account-native')
  await native.getByText(/Временно недоступна до/).waitFor()
  await native.locator('summary').click()
  await native.getByText('Beta', { exact: true }).waitFor()
  await snap(page, 'desktop-paused-account')
  await page.evaluate(() => window.probe.availability(false))
  await native.getByText('Временно недоступна', { exact: true }).waitFor()
  await page.evaluate(() => window.probe.availability(true))
  await native.getByText('На неделю · Без списаний с баланса', { exact: true }).waitFor()
  assert.equal(await native.getByText(/Временно недоступна/).count(), 0)
  assert.equal(await page.evaluate(() => window.probe.calls.length), 0)
})

renderer(
  'an already selected offline model stays selected with a pause notice instead of queue buttons',
  async (page) => {
    await setup(page, true)
    await page.evaluate(() => window.probe.availability(false))
    await trigger(page).click()
    await page.locator('.native-mode').getByText('Временно недоступна').waitFor()
    assert.equal(await page.locator('.native-mode button:visible').count(), 0)
    assert.equal(await page.locator('#composer-model').getAttribute('data-model-id'), id)
    await snap(page, 'desktop-selected-pause')
    await page.evaluate(() => window.probe.availability(true))
    await page.locator('.native-mode').getByText('Flex').waitFor()
    assert.equal(await page.evaluate(() => window.probe.calls.length), 0)
  }
)
