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

test('long approval scrolls only inside the command box while keeping action buttons visible', { timeout: 30000, skip: !browserPath && 'Chromium executable is unavailable' }, async () => {
  const assets = path.join('out', 'renderer', 'assets')
  const cssName = fs.readdirSync(assets).find(name => name.startsWith('index-') && name.endsWith('.css'))
  assert.ok(cssName, 'build the renderer before running the UI tests')
  const css = fs.readFileSync(path.join(assets, cssName), 'utf8')
  const script = buildSync({
    stdin: {
      contents: `import React from 'react'; import { createRoot } from 'react-dom/client'; import { ChatCanvas } from './src/renderer/src/components/chat/ChatCanvas';
const session = { id: 's', folderPath: 'C:/demo/project' };
const drafts = new Map();
const root = createRoot(document.getElementById('root'));
window.renderApproval = approval => root.render(<ChatCanvas activeSession={session} drafts={drafts} messages={[]} onSendMessage={() => {}} approval={approval} />);`,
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
    const page = await browser.newPage({ viewport: { width: 1200, height: 700 } })
    await page.setContent('<div id="root" style="height:100vh"></div>')
    await page.addStyleTag({ content: css })
    await page.addScriptTag({ content: script })

    const longCommand = Array.from({ length: 24 }, (_, i) => `echo "step ${i + 1}: verify command line wrapping and internal scroll --option=${i + 1}"`).join('\n')
    await page.evaluate(command => window.renderApproval({
      requestId: 'r-cmd',
      approvalId: 'a-cmd',
      kind: 'command',
      cwd: 'D:/0 ПРОЕКТЫ/Zipply',
      command
    }), longCommand)

    const cmdStats = await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"] > div')
      const pre = document.querySelector('[role="dialog"] pre')
      const wrapper = pre.parentElement
      const allow = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Разрешить'))
      const cancel = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Отмена'))
      const dr = dialog.getBoundingClientRect()
      const pr = pre.getBoundingClientRect()
      const wr = wrapper.getBoundingClientRect()
      const ar = allow.getBoundingClientRect()
      const cr = cancel.getBoundingClientRect()
      return {
        dialogOverflowY: getComputedStyle(dialog).overflowY,
        dialogScrollH: dialog.scrollHeight,
        dialogClientH: dialog.clientHeight,
        preScrollH: pre.scrollHeight,
        preClientH: pre.clientHeight,
        inset: {
          top: pr.top - wr.top,
          bottom: wr.bottom - pr.bottom,
          right: wr.right - pr.right,
          sameElement: pre === wrapper
        },
        allowVisible: ar.top >= dr.top && ar.bottom <= dr.bottom + 1,
        cancelVisible: cr.top >= dr.top && cr.bottom <= dr.bottom + 1
      }
    })

    assert.equal(cmdStats.dialogOverflowY, 'hidden', 'outer approval bubble must not scroll')
    assert.ok(cmdStats.dialogScrollH <= cmdStats.dialogClientH + 1, `outer bubble must not overflow: ${JSON.stringify(cmdStats)}`)
    assert.ok(cmdStats.preScrollH > cmdStats.preClientH, `command box must scroll: ${JSON.stringify(cmdStats)}`)
    assert.equal(cmdStats.inset.sameElement, false, 'command scroller must sit inside rounded container')
    assert.ok(cmdStats.inset.top >= 4 && cmdStats.inset.bottom >= 4 && cmdStats.inset.right >= 4, `scrollbar must be inset from rounded border: ${JSON.stringify(cmdStats.inset)}`)
    assert.equal(cmdStats.allowVisible, true, 'allow button must remain visible inside bubble')
    assert.equal(cmdStats.cancelVisible, true, 'cancel button must remain visible inside bubble')

    const longContent = Array.from({ length: 40 }, (_, i) => `export const line${i + 1} = ${i + 1}`).join('\n')
    await page.evaluate(content => window.renderApproval({
      requestId: 'r-file',
      approvalId: 'a-file',
      kind: 'file',
      cwd: 'D:/0 ПРОЕКТЫ/Zipply',
      target: 'src/demo.ts',
      command: 'write_file',
      details: JSON.stringify({ path: 'src/demo.ts', content })
    }), longContent)

    const fileStats = await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"] > div')
      const scroller = Array.from(dialog.querySelectorAll('.code-scrollbar')).find(el => el.scrollHeight > el.clientHeight)
      const wrapper = scroller?.parentElement
      const allow = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Разрешить'))
      const dr = dialog.getBoundingClientRect()
      const ar = allow.getBoundingClientRect()
      const sr = scroller?.getBoundingClientRect()
      const wr = wrapper?.getBoundingClientRect()
      return {
        dialogOverflowY: getComputedStyle(dialog).overflowY,
        dialogScrollH: dialog.scrollHeight,
        dialogClientH: dialog.clientHeight,
        hasScroller: Boolean(scroller),
        insetRight: sr && wr ? wr.right - sr.right : 0,
        insetTop: sr && wr ? sr.top - wr.top : 0,
        allowVisible: ar.top >= dr.top && ar.bottom <= dr.bottom + 1
      }
    })

    assert.equal(fileStats.dialogOverflowY, 'hidden', 'outer file approval bubble must not scroll')
    assert.ok(fileStats.dialogScrollH <= fileStats.dialogClientH + 1, `outer file bubble must not overflow: ${JSON.stringify(fileStats)}`)
    assert.equal(fileStats.hasScroller, true, 'file preview container must scroll internally')
    assert.ok(fileStats.insetRight >= 4 && fileStats.insetTop >= 4, `file preview scrollbar must be inset from rounded frame: ${JSON.stringify(fileStats)}`)
    assert.equal(fileStats.allowVisible, true, 'allow button must remain visible on long file approval')

    const longMcpDetails = JSON.stringify({ query: 'select * from users', rows: Array.from({ length: 30 }, (_, i) => ({ id: i, value: `item-${i}` })) }, null, 2)
    await page.evaluate(details => window.renderApproval({
      requestId: 'r-mcp',
      approvalId: 'a-mcp',
      kind: 'mcp',
      serverId: 'sqlite',
      target: 'sqlite',
      toolId: 'query',
      command: 'sqlite · query',
      details
    }), longMcpDetails)

    const mcpStats = await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"] > div')
      const pre = document.querySelector('[role="dialog"] pre')
      const dr = dialog.getBoundingClientRect()
      const allowOnce = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Разрешить один раз')).getBoundingClientRect()
      const allowRemember = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Разрешить и запомнить')).getBoundingClientRect()
      return {
        dialogOverflowY: getComputedStyle(dialog).overflowY,
        dialogScrollH: dialog.scrollHeight,
        dialogClientH: dialog.clientHeight,
        preScrollH: pre.scrollHeight,
        preClientH: pre.clientHeight,
        allowOnceVisible: allowOnce.bottom <= dr.bottom + 1,
        allowRememberVisible: allowRemember.bottom <= dr.bottom + 1
      }
    })
    assert.equal(mcpStats.dialogOverflowY, 'hidden', 'outer mcp bubble must not scroll')
    assert.ok(mcpStats.dialogScrollH <= mcpStats.dialogClientH + 1, `outer mcp bubble must not overflow: ${JSON.stringify(mcpStats)}`)
    assert.ok(mcpStats.preScrollH > mcpStats.preClientH, 'mcp details must scroll internally')
    assert.equal(mcpStats.allowOnceVisible, true, 'allow once button must remain visible')
    assert.equal(mcpStats.allowRememberVisible, true, 'allow and remember button must remain visible')

    await page.evaluate(details => window.renderApproval({
      requestId: 'r-conn',
      approvalId: 'a-conn',
      kind: 'mcp_connection',
      command: 'Подключить удалённый MCP-сервер',
      details
    }), Array.from({ length: 20 }, (_, i) => `https://example.com/mcp/segment-${i}`).join('/'))

    const connStats = await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"] > div')
      const detailsEl = dialog.querySelector('.approval-body > p')
      const dr = dialog.getBoundingClientRect()
      const connectBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Подключить')).getBoundingClientRect()
      return {
        dialogOverflowY: getComputedStyle(dialog).overflowY,
        dialogScrollH: dialog.scrollHeight,
        dialogClientH: dialog.clientHeight,
        detailsScrollH: detailsEl.scrollHeight,
        detailsClientH: detailsEl.clientHeight,
        connectVisible: connectBtn.bottom <= dr.bottom + 1
      }
    })
    assert.equal(connStats.dialogOverflowY, 'hidden', 'outer mcp_connection bubble must not scroll')
    assert.ok(connStats.dialogScrollH <= connStats.dialogClientH + 1, `outer mcp_connection bubble must not overflow: ${JSON.stringify(connStats)}`)
    assert.ok(connStats.detailsScrollH > connStats.detailsClientH, 'mcp_connection details must scroll internally')
    assert.equal(connStats.connectVisible, true, 'connect button must remain visible')

    await page.evaluate(() => window.renderApproval({
      requestId: 'r-short',
      approvalId: 'a-short',
      kind: 'command',
      command: 'npm test'
    }))

    const shortStats = await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"] > div')
      const pre = document.querySelector('[role="dialog"] pre')
      return {
        dialogHeight: dialog.getBoundingClientRect().height,
        preScrollH: pre.scrollHeight,
        preClientH: pre.clientHeight
      }
    })
    assert.ok(shortStats.preScrollH <= shortStats.preClientH + 1, 'short command must not scroll')
    assert.ok(shortStats.dialogHeight < 300, `short command bubble should shrink-wrap: ${JSON.stringify(shortStats)}`)
  } finally {
    await browser.close()
  }
})
