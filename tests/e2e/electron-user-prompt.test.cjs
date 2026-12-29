const { test } = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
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

test('Electron Settings edits user-prompt.md on disk, syncs live updates, and clears on reset', { timeout: 30000 }, async (t) => {
  const profile = await fs.mkdtemp(path.join(tmpdir(), 'zipply-electron-user-prompt-'))
  t.after(() => fs.rm(profile, { recursive: true, force: true }))

  const app = await launchElectron(profile)
  try {
    const page = await app.firstWindow()
    await page.evaluate(() => window.api.auth.enterGuestMode())
    await page.locator('#sidebar-profile').waitFor({ state: 'visible' })
    await page.locator('#sidebar-profile').click()
    await page.getByRole('tab', { name: 'Агент' }).click()

    const field = page.locator('#settings-system-prompt')
    const counter = page.locator('#settings-user-prompt-counter')
    const pathHint = page.locator('#settings-user-prompt-path')
    await field.waitFor({ state: 'visible' })

    assert.equal(await field.inputValue(), '')
    assert.equal(await counter.textContent(), '0 / 4096 Б')
    assert.match(await pathHint.textContent(), /user-prompt\.md/)

    const firstPrompt = 'Пиши на C#'
    await field.fill(firstPrompt)
    const diskPath = path.join(profile, 'user-prompt.md')
    await page.waitForFunction(
      expected => document.querySelector('#settings-user-prompt-counter')?.textContent === expected,
      `${Buffer.byteLength(firstPrompt, 'utf8')} / 4096 Б`
    )
    for (let i = 0; i < 40; i++) {
      if ((await fs.readFile(diskPath, 'utf8').catch(() => null)) === firstPrompt) break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.equal(await fs.readFile(diskPath, 'utf8'), firstPrompt)

    const secondPrompt = 'Не пиши стикеры'
    await page.evaluate(text => window.api.userPrompt.save(text), secondPrompt)
    await page.waitForFunction(
      expected => document.querySelector('#settings-system-prompt')?.value === expected,
      secondPrompt
    )
    assert.equal(await counter.textContent(), `${Buffer.byteLength(secondPrompt, 'utf8')} / 4096 Б`)

    await page.getByRole('tab', { name: 'Система' }).click()
    await page.locator('#settings-reset').click()
    await page.locator('.decision-dialog[open]').getByRole('button', { name: 'Сбросить', exact: true }).click()
    await page.getByRole('tab', { name: 'Агент' }).click()
    await page.waitForFunction(
      () => document.querySelector('#settings-user-prompt-counter')?.textContent === '0 / 4096 Б'
    )
    for (let i = 0; i < 40; i++) {
      if ((await fs.readFile(diskPath, 'utf8').catch(() => null)) === '') break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.equal(await field.inputValue(), '')
    assert.equal(await fs.readFile(diskPath, 'utf8'), '')
  } finally {
    await app.close()
  }
})

test('Electron clicking user-prompt.md in chat opens and edits it cleanly, and invalid external path does not show bogus binary state', { timeout: 30000 }, async (t) => {
  const profile = await fs.mkdtemp(path.join(tmpdir(), 'zipply-electron-open-prompt-'))
  t.after(() => fs.rm(profile, { recursive: true, force: true }))

  const diskPath = path.join(profile, 'user-prompt.md')
  await fs.writeFile(diskPath, '- Без воды\n', 'utf8')
  const ws = path.join(profile, 'ws')
  await fs.mkdir(ws, { recursive: true })
  const otherExternalPath = path.join(profile, 'other-secret.txt')
  await fs.writeFile(otherExternalPath, 'secret\n', 'utf8')

  const chatId = randomUUID()
  const session = {
    id: chatId,
    title: 'Проверка файла промпта',
    createdAt: 10,
    updatedAt: 20,
    folderPath: ws,
    messages: [
      { id: 'u1', role: 'user', content: 'Без воды' },
      {
        id: 'a1',
        role: 'assistant',
        content: 'Учёл.',
        blocks: [
          {
            type: 'tool',
            id: 't1',
            tool: { id: 't1', type: 'file_edit', label: 'Записываю файл', targetName: diskPath, status: 'completed', diff: { added: 1, removed: 0 } }
          },
          {
            type: 'tool',
            id: 't2',
            tool: { id: 't2', type: 'file_read', label: 'Читаю', targetName: otherExternalPath, status: 'completed' }
          }
        ]
      }
    ]
  }

  let app = await launchElectron(profile)
  try {
    let page = await app.firstWindow()
    await page.evaluate(() => window.api.auth.enterGuestMode())
    assert.deepEqual(await page.evaluate(s => window.api.workspace.saveSession(s), session), { success: true })
    await app.close()

    app = await launchElectron(profile)
    page = await app.firstWindow()
    const cardHeader = page.locator('.activity-toggle').first()
    await cardHeader.waitFor({ state: 'visible' })
    await cardHeader.click()

    const promptLink = page.locator('.activity-action-file-link', { hasText: 'user-prompt.md' })
    await promptLink.waitFor({ state: 'visible' })
    await promptLink.click()

    const viewer = page.locator('.ws-viewer:visible')
    await viewer.waitFor({ state: 'visible' })
    await page.waitForFunction(() => document.querySelector('.ws-markdown-preview')?.textContent?.includes('Без воды'))
    assert.equal(await viewer.locator('.ws-inline-notice').isHidden(), true)
    assert.doesNotMatch(await viewer.textContent(), /Бинарный файл/)

    // Edit user-prompt.md right in the Files viewer and save
    await viewer.getByRole('button', { name: 'Редактировать файл' }).click()
    const editor = viewer.locator('textarea.ws-editor')
    await editor.fill('- Без воды\n- Пиши на C#')
    await viewer.getByRole('button', { name: 'Сохранить (Ctrl+S)' }).click()
    for (let i = 0; i < 40; i++) {
      if ((await fs.readFile(diskPath, 'utf8').catch(() => null)) === '- Без воды\n- Пиши на C#') break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.equal(await fs.readFile(diskPath, 'utf8'), '- Без воды\n- Пиши на C#')

    // Disallowed external file shows error notice without bogus "Бинарный файл (0 Б)."
    const otherLink = page.locator('.activity-action-file-link', { hasText: 'other-secret.txt' })
    await otherLink.click()
    await viewer.locator('.ws-inline-notice[data-kind="error"]').waitFor()
    assert.match(await viewer.locator('.ws-inline-notice').textContent(), /Недопустимый путь/)
    assert.doesNotMatch(await viewer.textContent(), /Бинарный файл/)
    assert.match(await viewer.locator('.ws-empty-state').textContent(), /Предпросмотр файла недоступен/)
  } finally {
    await app.close()
  }
})
