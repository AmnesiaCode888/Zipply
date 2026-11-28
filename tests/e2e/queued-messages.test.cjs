const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { chromium } = require('playwright-core')
const { buildSync } = require('esbuild')

const browserPath = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium'
].find(value => value && fs.existsSync(value))

test('QueuedMessages renders above composer without breaking ActionDrawer or clipping controls', { timeout: 30000, skip: !browserPath && 'Chromium executable is unavailable' }, async () => {
  const assets = path.join('out', 'renderer', 'assets')
  const cssName = fs.readdirSync(assets).find(name => name.startsWith('index-') && name.endsWith('.css'))
  assert.ok(cssName, 'build the renderer before running UI tests')
  const css = fs.readFileSync(path.join(assets, cssName), 'utf8')
  const script = buildSync({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { ChatCanvas } from './src/renderer/src/components/chat/ChatCanvas';
        const session = { id: 's', title: 'Test', folderPath: 'C:/demo', createdAt: 1, updatedAt: 1, messages: [] };
        const drafts = new Map();
        const sentNow = [];
        const removed = [];
        window.__calls = { sentNow, removed };
        const items = [
          { id: 'q1', content: 'Первое сообщение в очереди', status: 'queued', createdAt: 1 },
          { id: 'q2', content: 'Второе сообщение с длинным текстом для проверки переноса строк', planMode: true, status: 'queued', createdAt: 2 },
          { id: 'q3', content: 'Третье сообщение', status: 'sending', createdAt: 3 }
        ];
        const messages = [
          { id: 'u1', role: 'user', content: 'Основная задача' },
          { id: 'a1', role: 'assistant', isStreaming: true, blocks: [{ type: 'text', id: 't1', content: 'Выполняю основную задачу...', isStreaming: true }] }
        ];
        const root = createRoot(document.getElementById('root'));
        root.render(
          <ChatCanvas
            activeSession={session}
            drafts={drafts}
            messages={messages}
            isStreaming={true}
            queuedMessages={items}
            onSendMessage={() => {}}
            onSendQueuedNow={id => sentNow.push(id)}
            onRemoveQueuedMessage={id => removed.push(id)}
          />
        );
      `,
      resolveDir: process.cwd(),
      loader: 'tsx'
    },
    bundle: true,
    write: false,
    format: 'iife',
    loader: { '.svg': 'dataurl' },
    platform: 'browser'
  }).outputFiles[0].text

  const browser = await chromium.launch({ headless: true, executablePath: browserPath })
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } })
    const errors = []
    page.on('pageerror', err => errors.push(err.message))
    await page.setContent('<div id="root" style="display:flex;height:700px"></div>')
    await page.addStyleTag({ content: css })
    await page.addScriptTag({ content: script })

    const queueBox = page.locator('[data-queued-messages]')
    await queueBox.waitFor({ timeout: 3000 })
    const composerBox = page.locator('[data-composer-box]')
    const feedBox = page.locator('[data-message-feed]')

    const qRect = await queueBox.boundingBox()
    const cRect = await composerBox.boundingBox()
    const fRect = await feedBox.boundingBox()

    assert.ok(qRect && cRect && fRect)
    assert.ok(fRect.y + fRect.height <= qRect.y + 2, 'message feed sits above queued tray')
    assert.ok(qRect.y + qRect.height <= cRect.y + 2, 'queued tray sits above composer input')

    await page.locator('[data-queued-message-id="q1"]').getByRole('button', { name: 'Отправить сейчас' }).click()
    await page.locator('[data-queued-message-id="q2"]').getByRole('button', { name: 'Убрать из очереди' }).click()
    assert.equal(await page.locator('[data-queued-message-id="q3"]').getByText('Передаётся…').count(), 1)

    const calls = await page.evaluate(() => window.__calls)
    assert.deepEqual(calls.sentNow, ['q1'])
    assert.deepEqual(calls.removed, ['q2'])

    // Verify ActionDrawer still opens cleanly above composer
    await page.getByRole('button', { name: 'Действия' }).click()
    await page.getByRole('button', { name: 'Прикрепить файлы' }).waitFor({ timeout: 2000 })
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
})
