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
    env: { ...process.env, ZIPPLY_E2E_ROOT: profile, XDG_DATA_HOME: profile, ZIPPLY_DISABLE_VOICE_OVERLAY: '1' }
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
  await page.locator('#window-workspace').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Группы вкладок' }).click()
  await page.locator('.activity-toggle').first().click()
  await page.locator('.activity-action-file-link').first().click()
  await page.locator('.ws-viewer').waitFor()
  const menu = async (label, action = '.work-layout') => {
    // Opening the file animates the workspace. A resize dismisses a menu opened mid-transition.
    await page.locator('.chat-workspace').evaluate(async workspace => {
      const transitions = workspace.getAnimations().filter(animation => animation instanceof CSSTransition)
      await Promise.allSettled(transitions.map(animation => animation.finished))
      // Revealing the source message can still scroll after the panel has opened.
      // Let queued scroll and resize events settle before clicking the menu trigger.
      await new Promise(resolve => {
        let stable = 0
        const reset = () => { stable = 0 }
        window.addEventListener('scroll', reset, true)
        window.addEventListener('resize', reset)
        const frame = () => {
          if (++stable < 4) return requestAnimationFrame(frame)
          window.removeEventListener('scroll', reset, true)
          window.removeEventListener('resize', reset)
          resolve()
        }
        requestAnimationFrame(frame)
      })
    })
    await page.locator('.work-group[data-current] ' + action).click()
    await page.locator('.zipply-menu-item').getByText(label, { exact: true }).click()
  }
  return { page, app, id, file, folder, original, menu }
}

test('document windows require a ticket, preserve an edit across a display change and return on close', { timeout: 50000 }, async t => {
  const { page, app, file, folder, original, menu } = await project(t)
  const target = path.join(folder, file)
  await page.getByRole('button', { name: 'Редактировать файл' }).first().click()
  const editor = page.locator('.ws-editor')
  assert.equal(await editor.inputValue(), original)
  await editor.fill('Changes in the main window')
  const denied = await page.evaluate(() => window.open('about:blank', 'zipply-view-00000000-0000-0000-0000-000000000000') === null)
  assert.equal(denied, true)
  const ticket = await page.evaluate(async () => {
    const key = await window.api.requestDocumentView()
    window.open('about:blank', key)?.close()
    return key
  })
  assert.ok(ticket)
  await page.waitForTimeout(300)
  assert.equal(await page.evaluate(key => window.api.showDocumentView(key), ticket), false)
  assert.equal(await page.evaluate(key => window.open('about:blank', key) === null, ticket), true)
  assert.equal(await editor.inputValue(), 'Changes in the main window')

  await menu('В отдельное окно')
  await page.locator('.work-window-return').waitFor()
  const child = app.windows().find(p => p !== page && !p.isClosed())
  assert.ok(child)
  assert.equal(await child.evaluate(() => typeof window.api), 'undefined')
  const detached = child.locator('.ws-editor')
  assert.equal(await detached.inputValue(), 'Changes in the main window')
  await detached.fill('Changes in the document window')
  const fits = await app.evaluate(({ BrowserWindow, screen }) => {
    const window = BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === 'about:blank')
    const left = Math.min(...screen.getAllDisplays().map(d => d.bounds.x))
    window.setPosition(left - 1800, -1800)
    screen.emit('display-removed', {}, {})
    const { x, y, width, height } = window.getBounds()
    const area = screen.getDisplayMatching({ x, y, width, height }).workArea
    return x + width > area.x && x < area.x + area.width && y >= area.y && y < area.y + area.height
  })
  assert.equal(fits, true)
  await app.evaluate(({ app }) => app.quit())
  const dialog = page.locator('.decision-dialog[open]')
  await dialog.waitFor()
  assert.match(await dialog.innerText(), /изменения в файлах/)
  await dialog.getByText('Отмена', { exact: true }).click()
  assert.equal(await fs.readFile(target, 'utf8'), original)
  await child.close()
  await editor.waitFor()
  assert.equal(await editor.inputValue(), 'Changes in the document window')
  await editor.press(process.platform === 'darwin' ? 'Meta+s' : 'Control+s')
  await page.locator('.work-tab[data-dirty]').waitFor({ state: 'detached' })
  assert.equal(await fs.readFile(target, 'utf8'), 'Changes in the document window')
})

test('one live PTY handles typed input before and after splitting, hiding and cancelling quit', { timeout: 55000 }, async t => {
  const { page, app, id, folder, menu } = await project(t)
  const list = () => page.evaluate(([key, dir]) => window.api.terminal.list(key, dir), [id, folder])
  await menu('Терминал', '.work-add')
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
  await menu('Переместить вниз')
  await page.locator('body[data-work-tray]').waitFor()
  await check('ZP_CHECK_2')
  await menu('Объединить вкладки')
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
