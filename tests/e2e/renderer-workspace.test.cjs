const { renderer, chat, openWorkspace } = require('./renderer-fixture.cjs')
const assert = require('node:assert/strict')

function files() {
  const { probe, api } = window
  probe.writes = []
  probe.reads = []
  probe.attach = []
  probe.create = []
  probe.disk = 'const theme = 1\n'
  Object.assign(api.workspace, {
    async readPreview(folder, path) {
      probe.reads.push([folder,path])
      return { data: { kind:'text', text:probe.disk, size:probe.disk.length } }
    },
    async writeText(folder, path, original, text, session) {
      probe.writes.push({folder,path,original,text,session})
      if (original !== probe.disk) return { error:'Конфликт', conflict:{diskText:probe.disk} }
      probe.disk = text
      return { success:true }
    }
  })
  const terminal = { id:'same-pty', name:'shell', title:'shell', shell:'pwsh', status:'running',
    cwd:'C:\\FakeOnly\\A', origin:'user', startedAt:1, rawBuffer:'old output\r\n> ', rawCursor:14 }
  api.terminal = {
    list:async()=>probe.noTerminal ? [] : [terminal],
    attach:async (session,id)=>{probe.attach.push([session,id]);return terminal},
    create:async (session)=>{probe.create.push(session);return terminal},
    write(){}, resize(){}, onEvent:()=>()=>{}
  }
}

async function setup(page, paths = ['src/preview.ts','src/gallery.ts']) {
  await page.addInitScript(files)
  await page.evaluate(paths => {
    sessionStorage.setItem('saved-A', JSON.stringify({
      id:'A', title:'Проект', folderPath:'C:\\FakeOnly\\A', createdAt:1, updatedAt:2,
      messages:[{id:'m1',role:'assistant',content:'Ответ',blocks:[
        {id:'b1',roundId:'s',type:'text',isActivity:true,content:'Проверил проект'},
        ...paths.map((path,i) => ({id:'b'+(2+i),roundId:'s',type:'tool',tool:{
          id:'read-'+i,type:'file_read',label:'Прочитал',targetName:path,filePaths:[path],status:'completed'
        }}))
      ]}]
    }))
  },paths)
  await page.reload()
  await chat(page,'A')
  await page.locator('.activity-toggle').click()
  await page.locator('.activity-action-file-link').first().waitFor()
}

const link = (page,index = 0) => page.locator('.activity-action-file-link').nth(index)
const tabs = page => page.locator('.workspace-tab')
const work = page => page.locator('#window-workspace')

renderer('the panel and plus buttons always use a single tab strip', async page => {
  await chat(page,'A')
  await work(page).click({button:'right'})
  assert.equal(await work(page).getAttribute('aria-expanded'), 'false')
  await openWorkspace(page)
  const add=page.locator('.workspace-add-tab')
  await add.click({button:'right'})
  await add.press('Shift+F10')
  assert.equal(await page.locator('.zipply-menu-item:visible').count(),0)
  assert.equal(await page.locator('.workspace-tabs:visible').count(),1)
  assert.equal(await page.locator('.workspace-add-tab:visible').count(),1)
  assert.equal(await page.locator('.workspace-return, .workspace-groups, .work-toolbar').count(),0)
  assert.deepEqual(await page.locator('.workspace-card-picker:visible button').evaluateAll(nodes =>
    nodes.map(button=>button.dataset.workspaceKind)),['files','terminal','agents'])
  await add.click()
  assert.equal(await tabs(page).count(),2)
  await work(page).click()
  await page.reload()
  await openWorkspace(page)
  assert.equal(await tabs(page).count(),2)
  assert.equal(await page.locator('.workspace-tabs:visible').count(),1)
})

renderer('chat file links share a single file tab and leave the chat draft intact', async page => {
  await setup(page)
  assert.equal(await work(page).getAttribute('aria-expanded'), 'false')
  assert.deepEqual(await page.evaluate(()=>window.probe.reads),[])
  await page.locator('.composer-input').fill('Черновик A')
  await link(page).click()
  await link(page).click()
  await page.locator('.ws-viewer').waitFor()
  await link(page,1).click()
  await page.locator('.ws-viewer').getByText(/gallery.ts/).first().waitFor()
  assert.deepEqual(await tabs(page).allTextContents(),['Файлы'])
  assert.equal(await page.locator('.ws-viewer').count(),1)
  assert.equal(await page.locator('.composer-input').innerText(),'Черновик A')
  assert.equal(await page.locator('.activity-toggle').getAttribute('aria-expanded'),'true')
  assert.deepEqual(await page.evaluate(()=>window.probe.reads.at(-1)),['C:\\FakeOnly\\A','src/gallery.ts'])
  await work(page).click()
  await page.reload()
  assert.equal(await work(page).getAttribute('aria-expanded'),'false')
})

renderer('hiding and reopening the panel keeps the same editor node, selection, undo stack and PTY', async page => {
  await setup(page)
  await link(page).click()
  await page.getByRole('button',{name:'Редактировать файл'}).first().click()
  const editor = page.locator('.ws-editor')
  await editor.press('End')
  await page.keyboard.type(' // keep')
  const before = await editor.evaluate(n=>{window.editor=n;return [n.value,n.selectionStart]})
  await openWorkspace(page,'terminal')
  await page.waitForFunction(()=>window.probe.attach.length===1)
  await page.locator('.xterm').first().evaluate(n=>window.term=n)
  await work(page).click()
  await work(page).click()
  assert.equal(await page.evaluate(()=>window.editor===document.querySelector('.ws-editor') && window.term===document.querySelector('.xterm')),true)
  assert.deepEqual(await editor.evaluate(n=>[n.value,n.selectionStart]),before)
  await editor.press('Control+z')
  assert.equal(await editor.inputValue(), 'const theme = 1\n')
  assert.deepEqual(await page.evaluate(()=>window.probe.attach),[['A','same-pty']])
  assert.deepEqual(await page.evaluate(()=>window.probe.create),[])
})

renderer('a dirty editor cannot be silently closed, deleted with its chat or overwrite an external change', async page => {
  await setup(page)
  await link(page).click()
  await page.getByRole('button',{name:'Редактировать файл'}).first().click()
  const editor = page.locator('.ws-editor')
  await editor.fill('локальная версия')
  await page.locator('.ws-dirty-dot').waitFor()
  const dismissed=page.waitForEvent('dialog').then(dialog=>dialog.dismiss())
  await tabs(page).press('Delete')
  await dismissed
  assert.equal(await editor.inputValue(),'локальная версия')
  await page.locator('.sidebar-chat-button[aria-current=true]').click({button:'right'})
  await page.getByRole('menuitem',{name:'Удалить'}).click()
  assert.match(await page.locator('.chat-persistence-notice').innerText(),/Сохраните/)
  assert.equal(await page.locator('.decision-dialog[open]').count(),0)
  await chat(page,'B')
  await chat(page,'A')
  assert.equal(await editor.inputValue(),'локальная версия')
  await page.evaluate(()=>window.probe.disk='внешняя версия')
  await editor.press('Control+s')
  const dialog = page.locator('.ws-conflict-dialog')
  await dialog.waitFor()
  assert.deepEqual(await dialog.locator('textarea[readonly]').evaluateAll(list=>list.map(n=>n.value)),
    ['const theme = 1\n','локальная версия','внешняя версия'])
  await dialog.locator('textarea:not([readonly])').fill('результат слияния')
  await dialog.getByText('Применить как черновик').click()
  assert.equal(await page.evaluate(()=>window.probe.disk),'внешняя версия')
  await editor.press('Control+s')
  await page.waitForFunction(()=>window.probe.disk==='результат слияния')
  const saved = await page.evaluate(()=>window.probe.writes.at(-1))
  assert.equal(saved.session,'A')
  assert.equal(saved.original,'внешняя версия')
  assert.equal(saved.folder,'C:\\FakeOnly\\A')
  await page.locator('.ws-dirty-dot').waitFor({state:'hidden'})
  await tabs(page).press('Delete')
  assert.equal(await work(page).getAttribute('aria-expanded'),'false')
})
