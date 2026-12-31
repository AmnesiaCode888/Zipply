const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { _electron: electron } = require('playwright-core')

function launchElectron(profile, emptySttDir) {
  return electron.launch({
    executablePath: require('electron'),
    args: [path.resolve(__dirname, '../..'), '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--user-data-dir=${profile}`],
    env: {
      ...process.env,
      ZIPPLY_E2E_ROOT: profile,
      ZIPPLY_ENABLE_STT_ONBOARDING: '1',
      ZIPPLY_STT_MODELS_DIR: emptySttDir,
      XDG_DATA_HOME: profile
    }
  })
}

test('first-run STT onboarding prompts after unlock with GigaAM v4 recommended and remembers dismissal', { timeout: 45000 }, async t => {
  const profile = await fs.mkdtemp(path.join(tmpdir(), 'zipply-electron-stt-profile-'))
  const emptySttDir = await fs.mkdtemp(path.join(tmpdir(), 'zipply-electron-stt-models-'))
  t.after(() => fs.rm(profile, { recursive: true, force: true }))
  t.after(() => fs.rm(emptySttDir, { recursive: true, force: true }))

  let app = await launchElectron(profile, emptySttDir)
  try {
    const page = await app.firstWindow()

    const authGate = page.locator('#auth-gate')
    await authGate.waitFor({ state: 'visible' })
    await page.locator('#auth-gate-guest').click()
    await page.locator('#auth-guest-base-url').fill('http://127.0.0.1:41999/v1')
    await page.locator('#auth-guest-api-key').fill('sk-stt-test')
    await page.locator('#auth-guest-model').fill('custom-stt-model')
    await page.locator('#auth-guest-submit').click()
    await authGate.waitFor({ state: 'hidden' })

    const dialog = page.locator('#stt-onboarding-dialog')
    await dialog.waitFor({ state: 'visible' })
    assert.equal(await page.locator('#stt-onboarding-title').textContent(), 'Голосовой ввод')

    const recommendedOpt = dialog.locator('[role="radio"][data-model-id="gigaam-v4"]')
    assert.equal(await recommendedOpt.getAttribute('aria-checked'), 'true')
    assert.match(await recommendedOpt.textContent(), /Рекомендуется/)
    assert.match(await dialog.locator('#stt-onboarding-confirm').textContent(), /Скачать/)

    await dialog.getByRole('combobox', { name: 'Язык диктовки' }).selectOption('en')
    assert.equal(await dialog.locator('[aria-checked="true"]').getAttribute('data-model-id'), 'faster-whisper-large-v3-turbo')
    await dialog.locator('select').selectOption('fr')
    assert.equal(await dialog.locator('[data-model-id="gigaam-v4"]').count(), 0)
    await dialog.getByRole('combobox', { name: 'Язык диктовки' }).selectOption('ru')
    await dialog.locator('.stt-onboarding-more').click()
    assert.equal(await dialog.locator('[role="radio"][data-model-id="faster-whisper-large-v3-turbo"]').isVisible(), true)

    await dialog.locator('#stt-onboarding-later').click()
    await dialog.waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => localStorage.getItem('zipply:stt-onboarding-done')), '1')

    const catalog = await page.evaluate(() => window.api.voice.listSttModels())
    await app.evaluate(({ ipcMain }, models) => {
      for (const [channel, reply] of [
        ['voice:sttModels', models.map(model => ({ ...model, installed: model.id === 'gigaam-v4' }))],
        ['voice:transcribe', {text: 'ну ну привет мир'}],
        ['agent:polishVoiceText', 'Привет, мир!']
      ]) {
        ipcMain.removeHandler(channel)
        ipcMain.handle(channel, () => reply)
      }
    }, catalog)
    const editor = page.locator('.composer-input')
    const mic = page.locator('.composer-mic')
    await editor.fill('До после')
    await editor.press('Home')
    await editor.press('ArrowRight')
    await editor.press('ArrowRight')
    await mic.click()
    await page.locator('.composer-mic[aria-pressed=true]').waitFor()
    await page.waitForTimeout(750)
    await mic.click()
    await page.waitForFunction(() => document.querySelector('.composer-input').innerText.includes('Привет, мир!'))
    assert.equal(await editor.innerText(), 'До Привет, мир! после')
    await page.keyboard.press('Control+z')
    assert.equal(await editor.innerText(), 'До ну ну привет мир после')
    await page.locator('#sidebar-profile').click()
    await page.locator('#settings-workspace').waitFor({ state: 'visible' })
    await page.locator('#sidebar-settings-nav').getByRole('tab', { name: 'Голос' }).click()
    const gigaamRow = page.locator('#settings-local-stt-picker .voice-mini-model[data-model-id="gigaam-v4"]')
    assert.equal(await gigaamRow.isVisible(), true)
    assert.match(await gigaamRow.textContent(), /Рекомендуется/)
    assert.equal(await page.evaluate(async () => (await window.api.provider.getStatus()).voiceModel), 'gigaam-v4')
    assert.equal(await page.locator('#sidebar-voice, #settings-tts-soon-card').count(), 0)
  } finally {
    await app.close()
  }

  // Relaunch with same profile: onboarding must NOT open a second time once dismissed/saved
  app = await launchElectron(profile, emptySttDir)
  try {
    const page = await app.firstWindow()
    await page.locator('#sidebar-profile').waitFor({ state: 'visible' })
    await page.waitForTimeout(400)
    assert.equal(await page.locator('#stt-onboarding-dialog').count(), 0)
  } finally {
    await app.close()
  }
})
