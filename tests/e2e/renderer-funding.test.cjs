const assert = require('node:assert/strict')
const { renderer, chat } = require('./renderer-fixture.cjs')

renderer('funding pause keeps a draft and only resumes a server-approved saved step', async (page) => {
  await chat(page, 'A')
  await page.evaluate(() => {
    window.api.provider = {
      ...window.api.provider,
      checkFunding: async () => ({
        decision: window.probe.ready ? 'ready' : 'exhausted',
        issue: window.probe.issue || 'limit',
        resetsAt: window.probe.issue ? null : Date.now() + 3600000,
      }),
    }
    window.api.agent.getJournal = async () => ({
      requestId: window.probe.calls[0]?.requestId,
      runId: 'saved',
      canResume: true,
      fundingPaused: true,
    })
    window.api.agent.resume = (id, config, req, agent, hist, runId) => {
      window.probe.resumed = [id, runId]
    }
  })
  const input = page.locator('.composer-input')
  await input.fill('Start work')
  await input.press('Enter')
  await page.waitForFunction(() => window.probe.calls.length === 1)
  await page.evaluate(() =>
    window.emitToRenderer({
      type: 'error',
      requestId: window.probe.calls[0].requestId,
      fundingPaused: true,
      message: 'quota_exhausted',
      topUp: 'subscription',
    })
  )
  const pause = page.locator('.funding-pause')
  await pause.waitFor()
  await pause.getByText(/Лимиты закончились до/).waitFor()
  for (const [issue, message] of [
    ['insufficient', 'Недостаточно средств на балансе.'],
    ['empty', 'Баланс закончился.'],
  ]) {
    await page.evaluate((value) => {
      window.probe.issue = value
      window.dispatchEvent(new Event('focus'))
    }, issue)
    await pause.getByText(message, { exact: true }).waitFor()
    assert.equal(await pause.locator('button').isVisible(), false)
  }
  assert.equal(await pause.locator('button').isVisible(), false)
  await input.fill('Draft for later')
  assert.equal(await page.locator('.composer-send').isDisabled(), true)
  await input.press('Enter')
  assert.equal(await page.evaluate(() => window.probe.calls.length), 1)
  await page.evaluate(() => {
    window.probe.ready = true
    window.dispatchEvent(new Event('focus'))
  })
  await pause.getByRole('button', { name: 'Продолжить' }).click()
  await page.waitForFunction(() => !!window.probe.resumed)
  assert.deepEqual(await page.evaluate(() => window.probe.resumed), ['A', 'saved'])
  assert.equal(await input.textContent(), 'Draft for later')
})

renderer('training opt-in, switch off and explicit deletion are independent', async (page) => {
  await page.addInitScript(() => {
    let enabled = false
    window.probe.actions = []
    window.api.provider = {
      ...window.api.provider,
      training: async (action) => {
        window.probe.actions.push(action)
        if (action === 'disable' || action === 'enable') enabled = action === 'enable'
        return { enabled, owner: 'user', revision: 1, policy: 1, since: 1 }
      },
    }
  })
  await page.reload()
  await page.keyboard.press('Control+Comma')
  await page.locator('#settings-tab-data').click()
  const toggle = page.locator('#training-enabled')
  await toggle.waitFor()
  assert.equal(await toggle.getAttribute('aria-checked'), 'false')
  await toggle.press('Space')
  await page.locator('#training-enabled[aria-checked=true]').waitFor()
  assert.equal(await page.locator('#training-state').innerText(), 'Вкл')
  await toggle.click()
  await page.locator('#training-enabled[aria-checked=false]').waitFor()
  assert.deepEqual(await page.evaluate(() => window.probe.actions.filter((a) => a !== 'read')), [
    'enable',
    'disable',
  ])
  await page.locator('#training-delete').click()
  await page.locator('.decision-dialog[open]').getByRole('button', { name: 'Удалить', exact: true }).click()
  await page.waitForFunction(() => window.probe.actions.includes('delete'))
  assert.equal(await toggle.getAttribute('aria-checked'), 'false')
})
