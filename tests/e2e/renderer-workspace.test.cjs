const { renderer, chat, groups } = require('./renderer-fixture.cjs')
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
  await groups(page, true)
  await page.locator('.activity-toggle').click()
  await page.locator('.activity-action-file-link').first().waitFor()
}

const link = (page,index = 0) => page.locator('.activity-action-file-link').nth(index)
const selected = page => page.locator('.work-group[data-current] .work-tab[aria-selected="true"]')
const tabs = page => page.locator('.work-tab')
const work = page => page.locator('#window-workspace')
const labels = page => tabs(page).evaluateAll(list => list.map(n=>n.getAttribute('aria-label')))
const menu = (page,label) => page.locator('.zipply-menu-item').filter({ hasText:label }).first().click()
const arrange = async (page,label) => {
  await page.locator('.work-group[data-current] .work-layout').click()
  await menu(page,label)
}
const add = async (page,label) => {
  await page.locator('.work-group[data-current] .work-add').click()
  await menu(page,label)
}

renderer('explicit file actions deduplicate by path, stay with the chat and survive reload without reopening a hidden panel', async page => {
  await setup(page)
  assert.equal(await work(page).getAttribute('aria-expanded'), 'false')
  assert.deepEqual(await page.evaluate(()=>window.probe.reads),[])
  await link(page).click()
  await link(page).click()
  assert.deepEqual(await labels(page),['preview.ts'])
  await page.locator('.composer-input').fill('Черновик A')
  await chat(page,'B')
  assert.equal(await work(page).getAttribute('aria-expanded'), 'false')
  await work(page).click()
  assert.deepEqual(await labels(page),[])
  await page.locator('.work-picker button').filter({hasText:'Субагенты'}).click()
  await chat(page,'A')
  assert.deepEqual(await labels(page),['preview.ts'])
  assert.equal(await page.locator('.composer-input').innerText(),'Черновик A')
  assert.equal(await page.locator('.activity-toggle').getAttribute('aria-expanded'),'true')
  assert.equal(await page.evaluate(()=>window.probe.reads.length),1)
  await work(page).click()
  await chat(page,'B')
  assert.deepEqual(await labels(page),['Субагенты'])
  await chat(page,'A')
  assert.equal(await work(page).getAttribute('aria-expanded'), 'false')
  await page.reload()
  await chat(page,'A')
  assert.equal(await work(page).getAttribute('aria-expanded'),'false')
  await groups(page)
  assert.deepEqual(await labels(page),['preview.ts'])
  assert.deepEqual(await page.evaluate(()=>window.probe.reads),[['C:\\FakeOnly\\A','src/preview.ts']])
})

renderer('moving a live terminal below the chat keeps the same editor node, selection, undo stack and PTY', async page => {
  await setup(page)
  await link(page).click()
  await page.getByRole('button',{name:'Редактировать файл'}).first().click()
  const editor = page.locator('.ws-editor')
  await editor.press('End')
  await page.keyboard.type(' // keep')
  const before = await editor.evaluate(n=>{window.editor=n;return [n.value,n.selectionStart]})
  await add(page,'Терминал')
  await page.waitForFunction(()=>window.probe.attach.length===1)
  await page.locator('.xterm').first().evaluate(n=>window.term=n)
  await arrange(page,'Переместить вниз')
  await page.waitForSelector('body[data-work-tray]')
  const tray = page.locator('.work-group[data-lower]')
  const width = (await page.locator('.chat-workspace').boundingBox()).width
  assert.equal(Math.round((await tray.boundingBox()).width),Math.round(width))
  const divider = page.locator('.work-divider:visible')
  const h = (await tray.boundingBox()).height
  await divider.press('ArrowUp')
  assert.equal((await tray.boundingBox()).height,h+8)
  await divider.press('Shift+ArrowDown')
  assert.equal((await tray.boundingBox()).height,h-16)
  await divider.dblclick()
  await arrange(page,'Объединить вкладки')
  await page.keyboard.press('Control+Shift+Tab')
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
  await page.locator('.work-tab[data-dirty]').waitFor()
  await selected(page).press('Delete')
  await page.keyboard.press('Escape')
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
  await page.locator('.work-tab[data-dirty]').waitFor({state:'detached'})
  await selected(page).press('Delete')
  assert.equal(await work(page).getAttribute('aria-expanded'),'false')
})

renderer('a narrow tab strip keeps the selection and file extension, disambiguates names and restores focus from the chat sheet', async page=>{
  const paths = ['a/index.ts','b/index.ts','c/index.ts','script.js','test.css','x.vue','page.md','длинное-имя-проекта-для-галереи-фотографий.ts']
  await setup(page,paths)
  for (let i=0;i<paths.length;i++) await link(page,i).click()
  assert.equal(await tabs(page).count(),paths.length)
  assert.equal(await selected(page).getAttribute('title'),paths[7])
  assert.match(await selected(page).innerText(),/….*\.ts$/)
  await page.locator('.work-overflow').click()
  await menu(page,'b/index.ts')
  assert.equal(await selected(page).getAttribute('title'),paths[1])
  await selected(page).press('Alt+ArrowUp')
  assert.equal(await tabs(page).first().getAttribute('title'),paths[1])
  await selected(page).press('End')
  assert.equal(await selected(page).getAttribute('title'),paths[7])
  await page.keyboard.press('Control+Tab')
  await selected(page).press('Delete')
  assert.equal(await selected(page).getAttribute('title'),paths[0])
  assert.equal(await page.evaluate(()=>document.activeElement?.title),paths[0])
  const width = (await page.locator('.work-group').boundingBox()).width
  assert.ok(width > 300)
  await work(page).click()
  await page.setViewportSize({width:490,height:690})
  // The open sidebar is now a modal drawer covering the chat.
  await page.locator('#sidebar-backdrop').waitFor()
  await page.keyboard.press('Escape')
  await page.locator('#sidebar-backdrop').waitFor({state:'hidden'})
  await link(page,2).focus()
  assert.equal(await page.evaluate(()=>document.activeElement?.dataset.filePath),paths[2])
  await page.keyboard.press('Enter')
  await page.waitForSelector('body[data-work-open]')
  assert.equal(await selected(page).getAttribute('title'),paths[2])
  await work(page).click()
  assert.equal(await page.evaluate(()=>document.activeElement?.dataset.filePath),paths[2])
})

renderer('four visible legacy tools and a hidden one migrate once and a restored terminal never starts a new process', async page => {
  await page.addInitScript(files)
  const legacy = {tabs:['files','terminal','agents','files','agents'].map((kind,i)=>({kind,id:'t'+i,weight:i+1})),
    selectedIds:['t0','t1','t2','t3']}
  await page.evaluate(value=>localStorage.setItem('zipply_workspace_tabs_v4',JSON.stringify(value)),legacy)
  await page.reload()
  await chat(page,'B')
  await page.evaluate(()=>window.probe.noTerminal=true)
  await groups(page)
  assert.equal(await page.locator('.work-group').count(),4)
  assert.equal(await tabs(page).count(),5)
  await page.waitForFunction(()=>localStorage.getItem('zipply_work_groups_v1'))
  assert.deepEqual(await page.evaluate(()=>window.probe.create),[])
  assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem('zipply_workspace_tabs_v4'))),legacy)
  await page.setViewportSize({width:800,height:540})
  await page.waitForSelector('.workspace-groups[data-compact]')
  assert.equal(await page.locator('.work-group:visible').count(),1)
  await page.locator('.work-overflow:visible').click()
  await menu(page,'Терминал')
  assert.equal(await selected(page).getAttribute('title'),'Терминал')
  await page.setViewportSize({width:1500,height:910})
  await page.waitForFunction(()=>document.querySelectorAll('.work-group:not([hidden])').length===4)
  await chat(page,'A')
  await work(page).click()
  assert.deepEqual(await labels(page),[])
})

renderer('a tool can be docked on all four edges and resizing does not reorder groups or cover the composer',async page=>{
  await setup(page)
  await link(page).click()
  for (const [direction,edge] of Object.entries({вниз:'bottom',влево:'left',вверх:'top',вправо:'right'})) {
    await arrange(page,'Переместить '+direction)
    await page.waitForSelector('body[data-work-dock="'+edge+'"]')
    const bounds = await page.locator('.work-group').boundingBox()
    const field = await page.locator('.composer-field').boundingBox()
    const header = await page.locator('.chat-status-pill').boundingBox()
    const apart = (a,b) => a.x+a.width<=b.x+1 || b.x+b.width<=a.x+1 || a.y+a.height<=b.y+1 || b.y+b.height<=a.y+1
    assert.ok(apart(bounds,field) && apart(bounds,header),JSON.stringify({edge,bounds,field,header}))
  }
})

renderer('splitting a utility uncovers the last document instead of the adjacent file', async page=>{
  await page.setViewportSize({width:1420,height:908})
  await setup(page,['src/preview.ts','src/gallery.ts','Сценарии.md'])
  for (let i=0;i<3;i++) await link(page,i).click()
  await link(page,0).click()
  await add(page,'Терминал')
  await arrange(page,'Переместить вниз')
  const chosen = () => page.locator('.work-tab[aria-selected="true"]:visible').evaluateAll(nodes=>nodes.map(n=>n.ariaLabel))
  assert.deepEqual(await chosen(),['preview.ts','Терминал'])
  assert.deepEqual(await labels(page),['preview.ts','gallery.ts','Сценарии.md','Терминал'])
  await work(page).click()
  await work(page).click()
  assert.deepEqual(await chosen(),['preview.ts','Терминал'])
  assert.equal(await page.evaluate(()=>probe.reads.filter(r=>r[1]==='src/preview.ts').length),1)
})

renderer('compact neighbours keep their file extensions while overflow contains every tab', async page=>{
  await page.setViewportSize({width:1376,height:764})
  const paths = ['src/preview.ts','src/gallery.ts','Сценарии.md']
  await setup(page,paths)
  for(let i=0;i<3;i++)await link(page,i).click()
  for (const width of [1376,1440,1260,1312,1540,1032]) {
    await page.setViewportSize({width,height:764})
    const names = await page.evaluate(async () => {
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
      return Array.from(document.querySelectorAll('.work-tab-item:not([hidden]) .work-tab')).map(el=>{
        const text = el.querySelector('.work-tab-name')
        return [el.ariaLabel, text.innerText, text.scrollWidth - text.clientWidth]
      })
    })
    for (const [full, label, overflow] of names) {
      assert.ok(label.endsWith(full.slice(full.lastIndexOf('.'))),width+' '+full+' → '+label)
      assert.ok(overflow<=1,width+' '+label+' overflows by '+overflow)
    }
    assert.ok(names.some(([name])=>name===paths[2]))
    if (names.length<3) assert.ok(await page.locator('.work-overflow').isVisible())
  }
})
