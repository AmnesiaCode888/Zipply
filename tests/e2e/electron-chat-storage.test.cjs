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

test('Electron migrates, saves and deletes a chat across application restarts', { timeout: 30000 }, async t => {
  const profile = await fs.mkdtemp(path.join(tmpdir(), 'zipply-electron-history-'))
  t.after(() => fs.rm(profile, { recursive: true, force: true }))
  const id = randomUUID()
  const stored = {
    id, title: 'Старый чат', createdAt: 1, updatedAt: 2,
    messages: [{ id: 'original', role: 'user', content: 'История из предыдущей версии' }]
  }
  const backup = JSON.stringify({ value: JSON.stringify([stored]) })
  const backupPath = path.join(profile, 'storage', 'zipply_chat_sessions_v1.json')
  await fs.mkdir(path.dirname(backupPath), { recursive: true })
  await fs.writeFile(backupPath, backup)

  let app = await launchElectron(profile)
  try {
    assert.equal(path.resolve(await app.evaluate(({ app }) => app.getPath('userData'))), path.resolve(profile))
    let page = await app.firstWindow()
    await page.getByText('История из предыдущей версии', { exact: true }).waitFor({ state: 'attached' })
    const next = { ...stored, messages: [{ id: 'saved', role: 'user', content: 'Новое сохранённое сообщение' }] }
    assert.deepEqual(await page.evaluate(session => window.api.workspace.saveSession(session), next), { success: true })
    await app.close()

    app = await launchElectron(profile)
    page = await app.firstWindow()
    await page.getByText('Новое сохранённое сообщение', { exact: true }).waitFor({ state: 'attached' })
    assert.deepEqual(await page.evaluate(sessionId => window.api.workspace.deleteSession(sessionId), id), { success: true })
    await app.close()

    app = await launchElectron(profile)
    page = await app.firstWindow()
    assert.deepEqual(await page.evaluate(() => window.api.workspace.initializeSessions(null)), { sessions: [], errors: [] })
    assert.equal(await fs.readFile(backupPath, 'utf8'), backup)
  } finally {
    await app.close()
  }
})

test('Electron restores completed subagent cards and marks interrupted subagents after restart without duplicate messages', { timeout: 30000 }, async t => {
  const profile = await fs.mkdtemp(path.join(tmpdir(), 'zipply-electron-subagents-'))
  t.after(() => fs.rm(profile, { recursive: true, force: true }))
  const teamChatId = randomUUID()
  const teamSession = {
    id: teamChatId,
    title: 'Команда сабагентов',
    createdAt: 10,
    updatedAt: 20,
    messages: [
      { id: 'u1', role: 'user', content: 'Разбери архитектуру' },
      {
        id: 'a1',
        role: 'assistant',
        content: 'Итоговый ответ.',
        blocks: [
          {
            type: 'subagent',
            id: 'blk_done',
            agent: {
              id: 'sub_done',
              parentId: 'parent',
              rootRunId: 'r1',
              depth: 1,
              role: 'explorer',
              roleLabel: 'Исследователь',
              name: 'Архитектура',
              task: 'Изучить цикл',
              color: 2,
              status: 'completed',
              activities: [{ id: 'act1', kind: 'tool', text: 'Читаю AgentRunner.ts', toolName: 'read_file', label: 'Читаю', target: 'AgentRunner.ts', status: 'completed' }],
              messages: [
                { id: 'm1', fromId: 'sub_done', fromName: 'Архитектура', toId: 'parent', toName: 'Родитель', content: 'Отчёт готов', createdAt: 12, delivered: true, deliveredAt: 13 }
              ],
              result: 'Готовый отчёт'
            }
          },
          {
            type: 'subagent',
            id: 'blk_interrupted',
            agent: {
              id: 'sub_interrupted',
              parentId: 'parent',
              rootRunId: 'r1',
              depth: 1,
              role: 'reviewer',
              roleLabel: 'Ревьюер',
              name: 'Ревью отмены',
              task: 'Проверить прерывание',
              color: 3,
              status: 'running',
              activities: [{ id: 'act2', kind: 'tool', text: 'Ищу по коду', toolName: 'grep_files', label: 'Ищу по коду', target: 'cancel', status: 'running' }],
              messages: []
            }
          }
        ]
      }
    ]
  }

  let app = await launchElectron(profile)
  try {
    let page = await app.firstWindow()
    await page.evaluate(() => window.api.auth.enterGuestMode())
    assert.deepEqual(await page.evaluate(s => window.api.workspace.saveSession(s), teamSession), { success: true })
    await app.close()

    app = await launchElectron(profile)
    page = await app.firstWindow()
    const doneCard = page.locator('.subagent-card[data-agent-id="sub_done"]')
    const intCard = page.locator('.subagent-card[data-agent-id="sub_interrupted"]')
    await doneCard.waitFor()
    await intCard.waitFor()
    assert.equal(await doneCard.getAttribute('data-status'), 'completed')
    assert.equal(await doneCard.locator('.subagent-avatar').getAttribute('data-color'), '2')
    assert.equal(await doneCard.locator('.activity-actions .activity-action').count(), 1)
    assert.match(await doneCard.locator('.subagent-result-body').textContent(), /Готовый отчёт/)
    assert.equal(await intCard.getAttribute('data-status'), 'interrupted')
    assert.equal(await intCard.locator('.subagent-status').textContent(), 'Прерван')
    assert.equal(await intCard.locator('.subagent-stop').isHidden(), true)

    await page.evaluate(() => document.querySelector('.chat-messages')?.dispatchEvent(new CustomEvent('chat-poll-vote')))
    await new Promise(r => setTimeout(r, 150))
    const reloaded = await page.evaluate(() => window.api.workspace.initializeSessions(null))
    const savedTeam = reloaded.sessions.find(s => s.id === teamChatId)
    const savedInterrupted = savedTeam.messages[1].blocks.find(b => b.type === 'subagent' && b.agent.id === 'sub_interrupted')
    assert.ok(savedInterrupted)
    assert.equal(savedInterrupted.agent.status, 'interrupted')
  } finally {
    await app.close()
  }
})
