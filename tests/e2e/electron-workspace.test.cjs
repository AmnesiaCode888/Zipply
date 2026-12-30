const { test } = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const fs = require('node:fs/promises')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { _electron: electron } = require('playwright-core')

async function project(t) {
  const parent = await fs.realpath(tmpdir())
  const profile = await fs.mkdtemp(path.join(parent, 'zipply-electron-workspace-'))
  const folder = path.join(profile, 'project')
  const id = randomUUID()
  const file = 'preview.ts'
  const original = 'const img = new Image()\n'
  const messages = [
    { id: 'm1', role: 'user', content: 'Проверь галерею' },
    { id: 'm2', role: 'assistant', content: 'Готово.', blocks: [
      { id: 'b1', roundId: 's', type: 'text', isActivity: true, content: 'Открыл галерею' },
      { id: 'b2', roundId: 's', type: 'tool', tool: {
        id: 'read', type: 'file_read', label: 'Прочитал', targetName: file, filePaths: [file], status: 'completed'
      } }
    ] }
  ]
  await fs.mkdir(folder)
  await fs.mkdir(path.join(profile, 'storage'))
  await fs.mkdir(path.join(profile, 'sessions'))
  await fs.writeFile(path.join(folder, file), original)
  await fs.writeFile(path.join(profile, 'sessions', id + '.json'), JSON.stringify({
    id, title: 'Галерея', folderPath: folder, createdAt: 1, updatedAt: 2, messages
  }))
  const settings = { terminalShell: process.platform === 'win32' ? 'cmd' : 'sh', terminalShellArgs: process.platform === 'win32' ? '/d' : '' }
  await fs.writeFile(path.join(profile, 'storage/zipply_app_settings_v1.json'), JSON.stringify({ value: JSON.stringify(settings) }))
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.resolve(__dirname, '../..'), '--user-data-dir=' + profile],
    env: { ...process.env, ZIPPLY_E2E_ROOT: profile, ZIPPLY_E2E_HIDDEN: '1', XDG_DATA_HOME: profile, ZIPPLY_DISABLE_VOICE_OVERLAY: '1' }
  })
  let page
  t.after(async () => {
    if (page && !page.isClosed()) await page.evaluate(() => {
      // Only test-created data is present, and a failed assertion may have
      // left an unsaved file or PTY in this disposable application.
      const close = () => document.querySelector('.decision-dialog[open] .decision-danger')?.click()
      close()
      new MutationObserver(close).observe(document.body, { childList: true })
    }).catch(() => {})
    await app.close()
    const target = await fs.realpath(profile)
    if (path.dirname(target) !== parent || !path.basename(target).startsWith('zipply-electron-workspace-')) {
      throw Error('Unexpected temporary profile path')
    }
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 3 })
  })
  page = await app.firstWindow()
  page.setDefaultTimeout(7500)
  await page.waitForLoadState('load')
  assert.equal(path.resolve(await app.evaluate(({ app }) => app.getPath('userData'))), path.resolve(profile))
  await page.evaluate(() => window.api.auth.enterGuestMode())
  // A cancelled quit requests attention. Keep the disposable test window off screen.
  await app.evaluate(({ BrowserWindow }) => {
    const [main] = BrowserWindow.getAllWindows()
    if (main.isVisible()) throw Error('Expected a hidden test window')
    main.webContents.setBackgroundThrottling(false)
    main.show = main.focus = () => {}
  })
  await page.locator('.activity-toggle').first().click()
  await page.locator('.activity-action-file-link').first().click()
  await page.locator('.ws-viewer').waitFor()
  return { page, app, id, file, folder, original }
}

test('the single window keeps a draft through panel toggles and cancelled quit', { timeout: 50000 }, async t => {
  const { page, app, file, folder, original } = await project(t)
  const target = path.join(folder, file)
  await page.getByRole('button', { name: 'Редактировать файл' }).first().click()
  const editor = page.locator('.ws-editor')
  assert.equal(await editor.inputValue(), original)
  await editor.fill('Changes in the main window')
  assert.equal(await page.evaluate(() => window.open('about:blank') === null), true)
  await page.locator('#window-workspace').click()
  await page.locator('#window-workspace').click()
  await page.locator('.workspace-tabs').waitFor()
  assert.equal(await page.locator('.workspace-tabs').count(), 1)
  assert.equal(await editor.inputValue(), 'Changes in the main window')
  assert.equal(app.windows().length, 1)
  await app.evaluate(({ app }) => app.quit())
  const dialog = page.locator('.decision-dialog[open]')
  await dialog.waitFor()
  assert.match(await dialog.innerText(), /изменения в файлах/)
  await dialog.getByText('Отмена', { exact: true }).click()
  assert.equal(await fs.readFile(target, 'utf8'), original)
  await editor.waitFor()
  assert.equal(await editor.inputValue(), 'Changes in the main window')
  await editor.press(process.platform === 'darwin' ? 'Meta+s' : 'Control+s')
  await page.locator('.ws-dirty-dot').waitFor({ state: 'hidden' })
  assert.equal(await fs.readFile(target, 'utf8'), 'Changes in the main window')
})

test('one live PTY handles typed input across tab toggles, hiding and cancelling quit', { timeout: 55000 }, async t => {
  const { page, app, id, folder } = await project(t)
  const list = () => page.evaluate(([key, dir]) => window.api.terminal.list(key, dir), [id, folder])
  await page.locator('.workspace-add-tab').click()
  await page.locator('.workspace-card-picker:visible [data-workspace-kind=terminal]').click()
  await page.locator('.ws-term-chip-title').waitFor()
  const sessions = await list()
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].origin, 'user')
  assert.equal(sessions[0].status, 'running')
  assert.equal(sessions[0].tty, true)
  const input = page.locator('.xterm-helper-textarea')
  async function check(mark) {
    await input.focus()
    await page.keyboard.type('echo ' + mark)
    await input.press('Enter')
    // Command plus echo output. A local input preview alone isn't enough.
    await page.waitForFunction(value =>
      document.querySelector('.ws-term-screen .xterm-rows')?.textContent?.split(value).length >= 3, mark)
    assert.deepEqual((await list()).map(entry => entry.id), [sessions[0].id])
  }
  await check('ZP_CHECK_1')
  const tab = page.locator('.workspace-tab').filter({ hasText: 'Терминал' })
  await tab.click()
  await page.locator('.ws-terminal').waitFor({ state: 'hidden' })
  await tab.click()
  await check('ZP_CHECK_2')
  await page.locator('#window-workspace').click()
  await page.locator('#window-workspace').click()
  await check('ZP_CHECK_3')
  await app.evaluate(({ app }) => app.quit())
  const dialog = page.locator('.decision-dialog[open]')
  await dialog.waitFor()
  assert.match(await dialog.innerText(), /терминале/)
  await dialog.getByText('Отмена', { exact: true }).click()
  await check('ZP_CHECK_4')
  await input.focus()
  await page.keyboard.type('exit')
  await input.press('Enter')
  await page.waitForFunction(async ([key, dir]) =>
    !(await window.api.terminal.list(key, dir)).some(entry => entry.status === 'running'), [id, folder])
})
