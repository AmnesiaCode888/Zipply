const assert = require('node:assert/strict')
const { renderer, chat, groups } = require('./renderer-fixture.cjs')

function folderMock(){
 const {api,probe}=window
 probe.disk='const length = 2'
 probe.opens=[]
 probe.attached=[]
 document.addEventListener('zipply:composer-add-files',event=>probe.attached.push(event.detail.files.map(f=>f.name)))
 probe.root='C:\\FakeOnly\\A'
 const files=window.treeRows=(dir,entries)=>entries.map(n=>{
   const isDirectory=n.endsWith('/')
   const name=isDirectory?n.slice(0,-1):n
   const relPath=dir==='.'?name:dir+'/'+name
   return {name,type:isDirectory?'directory':'file',kind:isDirectory?'directory':'file',path:relPath,relativePath:relPath,isDirectory,size:1200}
 })
 probe.fileSets={'.':files('.',['assets/','src/','tests/','.gitignore','gallery.css','index.html','package.json','README.md','Сценарии.md']),
   src:files('src',['gallery.ts','index.ts','preview.ts','upload.ts']),tests:files('tests',['preview.test.ts'])}
 Object.assign(api.workspace,{
   async readPreview(folder,path){probe.opens.push([folder,path]);return{data:{kind:'text',text:probe.disk,size:probe.disk.length}}},
   async writeText(){return {success:true}},
   async readAttachmentBytes(){return new Promise(ok=>window.done=()=>ok({bytes:new Uint8Array([0x21])}))},
   async listFiles(folder,path){return {data:probe.fileSets[path]||[]}},
   async createFile(folder,path,text){probe.createdFile=[folder,path,text];return {data:path}},
   async createDir(folder,path){return {data:path}},
   openFolder:async()=>{},selectFolder:async()=>probe.folder,
   revealFile:async()=>{},openAttachment:async()=>{}
 })
}

async function setup(page, configure) {
  await page.addInitScript(folderMock)
  await page.reload()
  if (configure) await page.evaluate(configure)
  await chat(page,'A')
  await groups(page)
  await page.locator('.work-picker button').filter({hasText:'Файлы'}).click()
}

const row = (page,path) => page.locator('.ws-tree-row[data-path="'+path+'"]')
const menu = (page,text) => page.locator('.zipply-menu-item').filter({hasText:text}).first()

renderer('one tab stop in the files tree, arrows and find by name preserve the selection during refresh', async page=>{
  await setup(page)
  const src=row(page,'src')
  await src.waitFor()
  assert.equal(await page.locator('.ws-files .ws-segmented').count(),0)
  assert.equal(await page.locator('.ws-tree-row[tabindex="0"]').count(),1)
  await row(page,'assets').focus()
  await page.keyboard.press('s')
  await page.keyboard.press('ArrowRight')
  const gallery=row(page,'src/gallery.ts')
  await gallery.waitFor()
  assert.equal(await src.getAttribute('aria-expanded'),'true')
  await page.keyboard.press('ArrowRight')
  assert.equal(await gallery.evaluate(el=>el===document.activeElement),true)
  await page.keyboard.press('ArrowLeft')
  assert.equal(await src.evaluate(el=>el===document.activeElement),true)
  await page.locator('.ws-subtabs-tools [aria-label="Обновить"]').click()
  await gallery.waitFor()
  assert.equal(await page.locator('.ws-tree-row[tabindex="0"]').getAttribute('data-path'),'src')
  await gallery.press('Enter')
  await page.locator('.ws-code-pre').waitFor()
  assert.deepEqual(await page.evaluate(()=>probe.opens),[['C:\\FakeOnly\\A','src/gallery.ts']])
},{colorScheme:'light'})

renderer('browsing another folder names both roots, opens its file and returns to the original project',async page=>{
  await setup(page,()=>probe.folder='D:/Sources/Images')
  const browse = page.locator('.ws-folder-bar button').first()
  await browse.click()
  await page.locator('.ws-folder-name').filter({hasText:'Images'}).waitFor()
  const back=page.locator('.ws-folder-bar button').last()
  assert.match(await back.innerText(),/«A»/)
  await row(page,'README.md').click()
  await page.waitForFunction(()=>probe.opens.length>0)
  assert.deepEqual(await page.evaluate(()=>probe.opens),[['D:/Sources/Images','README.md']])
  await page.locator('.work-tab[aria-label="Файлы"]').click()
  await back.click()
  assert.equal(await browse.innerText(),'A')
  assert.equal(await back.isVisible(),false)
})

renderer('a refused file creation keeps the input intact, retry uses the same path exactly once',async page=>{
  await setup(page,()=>{
    probe.created=[]
    api.workspace.createFile=async(folder,path)=>{
      probe.created.push([folder,path])
      return probe.created.length>1 ? {data:path} : {error:'Такой файл уже есть'}
    }
  })
  await page.locator('.ws-tree-create-btn[aria-label="Создать файл"]').click()
  const field=page.locator('.ws-prompt-input')
  await field.fill('../план.md')
  await field.press('Enter')
  await page.getByText('Укажите путь внутри открытой папки.').waitFor()
  await field.fill('src/план (1).md')
  await field.press('Enter')
  await page.getByText('Такой файл уже есть').waitFor()
  assert.equal(await field.inputValue(),'src/план (1).md')
  assert.equal(await field.evaluate(e=>e===document.activeElement),true)
  await field.fill('src/план (2).md')
  await field.press('Enter')
  await page.locator('.ws-editor').waitFor()
  assert.deepEqual(await page.evaluate(()=>probe.created.map(x=>x[1])),['src/план (1).md','src/план (2).md'])
})

renderer('late attachment and picker responses never leak into a different task or revive after switching back',async page=>{
  await setup(page,()=>{
    api.workspace.selectFolder=()=>new Promise(ok=>window.picked=()=>ok('D:/Other'))
  })
  await row(page,'index.html').click({button:'right'})
  await menu(page,'Добавить в чат').click()
  await page.waitForFunction(()=>window.done)
  await page.locator('.ws-folder-bar button').first().click()
  await page.waitForFunction(()=>window.picked)
  await chat(page,'B')
  await page.evaluate(()=>done())
  await chat(page,'A')
  await page.evaluate(()=>picked())
  assert.equal(await page.locator('.ws-folder-name:visible').textContent(),'A')
  assert.deepEqual(await page.evaluate(()=>probe.attached),[])
  await row(page,'index.html').press('Shift+F10')
  await menu(page,'Добавить в чат').click()
  await page.evaluate(()=>done())
  assert.deepEqual(await page.evaluate(()=>probe.attached),[['index.html']])
})

renderer('missing file bridge exits loading and the chooser reports failure',async page=>{
  await setup(page,()=>{
    delete api.workspace.listFiles
    api.workspace.selectFolder=async()=>{throw new Error('Папка недоступна')}
  })
  await page.getByText('Просмотр файлов недоступен в этом режиме.').waitFor()
  assert.equal(await page.getByText('Загрузка файлов…').count(),0)
  await page.locator('.ws-folder-bar button').first().click()
  await page.getByText('Папка недоступна',{exact:true}).waitFor()
})

async function edit(page,configure) {
  await setup(page,configure)
  await row(page,'index.html').click()
  await page.getByRole('button',{name:'Редактировать файл'}).first().click()
  const editor=page.locator('.ws-editor')
  await editor.fill('Мои правки')
  return editor
}

function conflict() {
  probe.writes=[]
  api.workspace.writeText=async(folder,path,expected,next)=>{
    probe.writes.push({expected,next})
    return {error:'Изменено на диске',conflict:{diskText:'Новая версия'}}
  }
}

renderer('comparing a conflict can save a local copy or reread with explicit confirmation and a fresh disk read',async page=>{
  const editor=await edit(page,conflict)
  const dialog=page.locator('.ws-conflict-dialog')
  await editor.press('Control+s')
  await dialog.getByText('Сохранить копию правок').click()
  const copy=await page.evaluate(()=>probe.createdFile)
  assert.equal(copy[0],'C:\\FakeOnly\\A')
  assert.match(copy[1],/^index\.zipply-copy-\d+\.html$/)
  assert.equal(copy[2],'Мои правки')
  assert.equal(await editor.inputValue(),'Мои правки')
  await editor.press('Control+s')
  await dialog.getByText('Перечитать с диска…').click()
  await page.keyboard.press('Escape')
  assert.equal(await editor.inputValue(),'Мои правки')
  await page.evaluate(()=>probe.disk='Самая свежая версия')
  await dialog.getByText('Перечитать с диска…').click()
  await page.locator('.decision-danger').click()
  await dialog.waitFor({state:'detached'})
  assert.equal(await editor.inputValue(),'Самая свежая версия')
  assert.equal(await page.locator('.work-tab[data-dirty]').count(),0)
  assert.equal(await page.evaluate(()=>probe.writes.length),2)
})

renderer('a background save conflict cannot pop up over another task and the original editor still owns its changes',async page=>{
  const editor=await edit(page,()=>{
    api.workspace.writeText=()=>new Promise(ok=>window.saved=()=>ok({error:'Конфликт',conflict:{diskText:'Иное'}}))
  })
  await editor.press('Control+s')
  await chat(page,'B')
  await page.evaluate(()=>saved())
  assert.equal(await page.locator('dialog[open]').count(),0)
  await chat(page,'A')
  assert.equal(await editor.inputValue(),'Мои правки')
  await page.getByText(/Повторите сохранение, чтобы сравнить версии/).waitFor()
  await page.locator('.ws-viewer [aria-label="Выйти из редактирования"]').click()
  await page.locator('.decision-dialog[open]').waitFor()
  await page.keyboard.press('Escape')
  assert.equal(await editor.inputValue(),'Мои правки')
})

renderer('retry after a read error and ignore a late refresh after the editor has saved newer work',async page=>{
  await setup(page,()=>{
    probe.attempt=0
    const read=api.workspace.readPreview
    api.workspace.readPreview=(...args)=>{
      probe.attempt++
      if(probe.attempt===1)return Promise.resolve({error:'Нет доступа к файлу'})
      if(probe.attempt===3)return new Promise(ok=>window.stale=()=>ok({data:{kind:'text',text:'outdated',size:8}}))
      return read(...args)
    }
  })
  await row(page,'index.html').click()
  await page.getByText('Нет доступа к файлу').waitFor()
  await page.locator('.ws-viewer-body').getByText('Повторить').click()
  await page.locator('.ws-viewer [aria-label="Действия с файлом"]').click()
  await menu(page,'Обновить с диска').click()
  await page.waitForFunction(()=>window.stale)
  await page.getByRole('button',{name:'Редактировать файл'}).click()
  const editor=page.locator('.ws-editor')
  await editor.fill('newer')
  await editor.press('Control+s')
  await page.locator('.ws-inline-notice').filter({hasText:'Сохранено'}).waitFor()
  await page.evaluate(()=>stale())
  assert.equal(await editor.inputValue(),'newer')
  assert.equal(await page.locator('.ws-editor:visible').count(),1)
})

renderer('closing a receiver before its acknowledgement leaves the source usable, then a completed transfer keeps editor and menu focus',async page=>{
  // Chromium can defer a file: stylesheet indefinitely if request interception
  // is active during creation of an about:blank popup. Keep the network offline.
  await page.context().setOffline(true)
  await page.unrouteAll({behavior:'wait'})
  await page.addInitScript(()=>{
    api.requestDocumentView=async()=>'zipply-view-'+crypto.randomUUID()
    api.showDocumentView=()=>probe.ready ? Promise.resolve(true) : new Promise(ok=>window.ready=()=>ok(true))
  })
  const editor=await edit(page)
  await editor.evaluate(n=>{window.original=n;n.setSelectionRange(1,4)})
  async function detach() {
    await page.locator('.work-tab[aria-selected="true"]').click({button:'right'})
    const opened=page.waitForEvent('popup')
    await menu(page,'В отдельное окно').click()
    return opened
  }
  const first=await detach()
  await page.waitForFunction(()=>window.ready)
  await first.close()
  await page.evaluate(()=>{probe.ready=true;ready()})
  await page.locator('.ws-editor').waitFor()
  assert.equal(await editor.inputValue(),'Мои правки')
  const second=await detach()
  await second.locator('.ws-editor').waitFor()
  await second.locator('[aria-label="Действия с файлом"]').click()
  assert.equal(await page.locator('.zipply-context-menu').count(),0)
  await second.locator('.zipply-context-menu').waitFor()
  await second.keyboard.press('Escape')
  assert.equal(await second.evaluate(()=>document.activeElement?.ariaLabel),'Действия с файлом')
  await second.locator('header').getByText('Вернуть в окно').click()
  await editor.waitFor()
  assert.deepEqual(await editor.evaluate(n=>[n===window.original,n.value,n.selectionStart,n.selectionEnd]),[true,'Мои правки',1,4])
  assert.equal(await page.evaluate(()=>probe.opens.length),1)
})
