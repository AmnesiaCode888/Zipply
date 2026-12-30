const assert = require('node:assert/strict')
const { renderer, chat, openWorkspace } = require('./renderer-fixture.cjs')

// In-memory index only. No test in this file can operate on the checkout.
function gitMock() {
  const {probe,api}=window
  probe.ops=[]
  const item=(path,scope,more={})=>({
    id:scope+':'+path,path,scope,status:'modified',added:4,removed:2,isBinary:false,touchedByChat:true,...more
  })
  probe.entries=[item('src/preview.ts','unstaged'),item('gallery.css','unstaged',{added:1,removed:1})]
  const before=['export async function showPreview(', '  container: HTMLElement,', '  src: string,', "  alt = ''", ') {',
    '  const image = new Image()', '  image.alt = alt', '  image.src = src']
  const after=['  await image.decode()', '', '  // Меняем уже готовый кадр.', '  container.replaceChildren(image)']
  const del=["  container.textContent = ''", '  container.append(image)']
  probe.code=[...before,...after,'}'].join('\n')
  const listeners=new Set()
  Object.assign(api.changes,{
    watch(){}, unwatch(){}, onUpdated(fn){listeners.add(fn);return()=>listeners.delete(fn)},
    async getSummary(session,folder,all){
      const entries=structuredClone(probe.entries.filter(e=>all || !e.noise))
      const mode=probe.mode||'git'
      return {data:{folderPath:folder,repoRoot:probe.repoRoot||folder,mode,branch:'main',gitInstalled:true,
        hasGitFolder:true,truncated:probe.truncated,entries,
        hiddenNoiseCount:probe.entries.length-entries.length,totals:{files:entries.length,
          added:entries.reduce((n,e)=>n+e.added,0),removed:entries.reduce((n,e)=>n+e.removed,0)}}}
    },
    async getFileDiff(session,folder,path,scope,status){
      const lines=[
        ...before.map((text,i)=>({text,type:'context',oldLine:i+1,newLine:i+1})),
        ...del.map((text,i)=>({text,type:'del',oldLine:i+9})),
        ...after.map((text,i)=>({text:probe.changed && i===1?'  // Исправлено':text,type:'add',newLine:i+9})),
        {text:'}',type:'context',oldLine:11,newLine:13}]
      return {data:{path,scope,status,kind:'text',hunks:[
        {id:'h',index:0,header:'@@ -1,11 +1,13 @@',oldStart:1,oldLines:11,newStart:1,newLines:13,lines}
      ]}}
    },
    async stage(folder,paths){
      probe.ops.push(['stage',...paths])
      for(const entry of probe.entries) if(paths.includes(entry.path))entry.scope='staged'
      if(probe.lateStage)probe.entries.push(item('later.ts','staged'))
      return {data:true}
    },
    async unstage(folder,paths){
      probe.ops.push(['unstage',...paths])
      for(const entry of probe.entries) if(paths.includes(entry.path))entry.scope='unstaged'
      return {data:true}
    },
    async discard(session,folder,path){probe.ops.push(['discard',path]);return {data:true}},
    async discardAll(){probe.ops.push(['discardAll']);return {data:{discarded:2}}},
    async revertHunk(session,folder,path,scope,hunkIndex){probe.ops.push(['hunk',path,hunkIndex]);return {data:true}},
    async commit(folder,message){probe.ops.push(['commit',message]);probe.entries=[];return {data:{sha:'sample'}}}
  })
  api.workspace.readPreview=async()=>({data:{kind:'text',text:probe.code,size:probe.code.length}})
}

async function setup(page, options={}) {
  await page.addInitScript(gitMock)
  await page.reload()
  await page.evaluate(options => Object.assign(probe,options),options)
  await chat(page,'A')
  await openWorkspace(page,'files')
  await page.locator('.ws-subtabs-bar').getByText('Изменения',{exact:true}).click()
  await page.locator('.ws-diff-line').first().waitFor()
}

async function commit(page) {
  const input = page.locator('.ws-commit-input')
  await input.fill('Не сбрасывать старый кадр')
  await input.press('Enter')
}

renderer('review and cancel a commit without changing the index, then confirm explicit paths',async page=>{
  await setup(page)
  await commit(page)
  const paths=page.locator('.decision-paths li')
  assert.deepEqual(await paths.allTextContents(),['src/preview.ts','gallery.css'])
  await page.keyboard.press('Escape')
  assert.deepEqual(await page.evaluate(()=>probe.ops),[])
  assert.equal(await page.locator('.ws-commit-input').inputValue(),'Не сбрасывать старый кадр')
  await page.locator('.decision-dialog').waitFor({state:'detached'})
  await page.locator('.ws-commit-input').press('Enter')
  await page.locator('.decision-allow').click()
  await page.getByText('Коммит sample создан').waitFor()
  assert.deepEqual(await page.evaluate(()=>probe.ops),[
    ['stage','gallery.css','src/preview.ts'],['commit','Не сбрасывать старый кадр']
  ])
})

renderer('an already staged service file appears in review and does not trigger implicit stage',async page=>{
  await setup(page,{repoRoot:'C:\\FakeOnly'})
  await page.evaluate(()=>probe.entries.push({...probe.entries[0],scope:'staged',id:'s',path:'dist/review.js',noise:true}))
  await commit(page)
  await page.locator('.decision-dialog[open]').waitFor()
  assert.deepEqual(await page.locator('.decision-paths li').allTextContents(),['dist/review.js'])
  assert.match(await page.locator('.decision-dialog').innerText(),/подпапка репозитория/i)
  await page.locator('.decision-allow').click()
  await page.getByText('Коммит sample создан').waitFor()
  assert.deepEqual(await page.evaluate(()=>probe.ops),[['commit','Не сбрасывать старый кадр']])
})

renderer('changed index or incomplete list stops the commit and retains its draft',async page=>{
  await setup(page,{lateStage:true})
  await commit(page)
  await page.locator('.decision-allow').click()
  await page.getByText(/Состав индекса изменился/).waitFor()
  assert.deepEqual(await page.evaluate(()=>probe.ops),[['stage','gallery.css','src/preview.ts']])
  await page.evaluate(()=>probe.truncated=true)
  await page.locator('.ws-commit-input').press('Enter')
  await page.getByText(/Список изменений неполный/).waitFor()
  assert.equal(await page.locator('.decision-dialog[open]').count(),0)
  assert.equal(await page.locator('.ws-commit-input').inputValue(),'Не сбрасывать старый кадр')
  assert.equal(await page.evaluate(()=>probe.ops.length),1)
})

renderer('a changed hunk or an added path invalidates the corresponding discard request',async page=>{
  await setup(page)
  await page.locator('.ws-hunk-revert').click()
  await page.locator('.decision-danger').waitFor()
  await page.evaluate(()=>probe.changed=true)
  await page.locator('.decision-danger').click()
  await page.getByText(/Фрагмент изменился/).waitFor()
  await page.getByText('Откатить всё…').click()
  await page.locator('.decision-danger').waitFor()
  await page.evaluate(()=>probe.entries.push({...probe.entries[0],path:'other.ts',id:'x'}))
  await page.locator('.decision-danger').click()
  await page.getByText(/Список изменений обновился/).waitFor()
  assert.deepEqual(await page.evaluate(()=>probe.ops),[])
})

renderer('review preserves keyboard focus and the selected comparison on refresh',async page=>{
  await setup(page)
  await page.locator('.ws-change-row').filter({hasText:'gallery.css'}).click()
  await page.locator('.ws-diff-path').filter({hasText:'gallery.css'}).waitFor()
  assert.equal(await page.locator('.ws-change-row[aria-current]').evaluate(el=>el===document.activeElement),true)
  await page.locator('.ws-toolbar [aria-label="Обновить изменения"]').click()
  await page.locator('.ws-diff-line').first().waitFor()
  assert.equal(await page.locator('.ws-diff-path').textContent(),'gallery.css')
  assert.equal(await page.locator('.ws-diff-line').count(),15)
},{colorScheme:'light'})

renderer('non-Git summary exposes only task changes and never a commit control',async page=>{
  await setup(page,{mode:'session'})
  assert.match(await page.locator('.ws-section-head').innerText(),/Изменённые файлы/)
  assert.equal(await page.locator('.ws-commit-input').isVisible(),false)
  assert.equal(await page.locator('.ws-change-row-actions button[title^="Подготовить"]').count(),0)
})

function emitEdit(args) {
  const {revision,files = ['src/preview.ts']}=args
  const {requestId}=window.probe.calls.at(-1)
  const emit=(type,payload={})=>window.emitToRenderer({type,requestId,...payload})
  const stageId='stage-'+revision
  const roundId='round-'+revision
  emit('stage_start',{stageId,roundId,message:'Проверяю вывод'})
  for(const [index,filePath] of files.entries()){
    const toolName=filePath.endsWith('.old')?'delete_file':'edit_file'
    const callId='tool-'+revision+'-'+index
    emit('tool_start',{stageId,roundId,callId,toolName,displayLabel:'Изменил',displayTarget:filePath})
    emit('tool_result',{stageId,roundId,callId,result:'ok',data:{changed:true,filePath,toolIcon:'patch',diff:{
      additions:1,deletions:1,hunks:[{header:'@@ -4,3 +4,3 @@',lines:[
        {type:'ctx',oldLine:4,newLine:4,text:'function showPreview() {'},
        {type:'del',oldLine:5,text:'  return oldImage'},
        {type:'add',newLine:5,text:'  return newImage'+revision},
        {type:'ctx',oldLine:6,newLine:6,text:'}'}
      ]}]
    }}})
  }
  emit('stage_rewrite',{stageId,roundId,state:'done',message:'Изменил загрузку фото'})
  emit('round_end',{roundId,hasToolCalls:true})
  const answer = {roundId: roundId + '-final',content:'Проверил отображение изображения.',itemId:'out-'+revision}
  emit('token',answer)
  emit('round_end',{roundId:answer.roundId,hasToolCalls:false})
  emit('answer_committed',answer)
  emit('done')
}

async function edit(page, revision, files){
  const count=await page.evaluate(()=>window.probe.calls.length)
  const input=page.locator('.composer-input')
  await input.fill('Поменяй обработку фото '+revision)
  await input.press('Enter')
  await page.waitForFunction(count=>window.probe.calls.length>count,count)
  await page.evaluate(emitEdit,{revision,files})
  await page.waitForFunction(revision=>JSON.parse(sessionStorage.getItem('saved-A')||'null')?.messages?.some(
    m=>m.blocks?.some(b=>b.tool?.id==='tool-'+revision+'-0')),revision)
}
const scope=page=>page.locator('.ws-change-scope')
const diff=page=>page.locator('.ws-reply-changes .ws-diff-scroll')

renderer('reply edits stay read-only and distinct from Git even when two turns edited the same file',async page=>{
  await page.addInitScript(gitMock)
  await page.reload()
  await chat(page,'A')
  await edit(page,1)
  await edit(page,2)
  assert.equal(await page.locator('#window-workspace').getAttribute('aria-expanded'),'false')
  await page.locator('.activity-toggle').first().click()
  await page.locator('.activity-comparison').first().click()
  await diff(page).waitFor()
  assert.match(await diff(page).innerText(),/newImage1/)
  assert.doesNotMatch(await diff(page).innerText(),/newImage2|decode/)
  assert.equal(await page.locator('.ws-commit-input:visible,.ws-hunk-revert:visible').count(),0)
  await page.locator('.ws-reply-choose').click()
  await page.locator('.zipply-menu-item').getByText(/обработку фото 2/).click()
  assert.match(await diff(page).innerText(),/newImage2/)
  await scope(page).getByText('Рабочая папка').click()
  await page.locator('.ws-commit-input').fill('черновик')
  assert.match(await page.locator('.ws-changes-main .ws-diff-scroll').innerText(),/decode/)
  await scope(page).getByText('За ответ').click()
  assert.match(await diff(page).innerText(),/newImage2/)
  assert.deepEqual(await page.evaluate(()=>window.probe.ops),[])
  const saved=await page.evaluate(()=>sessionStorage.getItem('saved-A'))
  assert.doesNotMatch(saved,/newImage|oldImage/)
  await page.reload()
  await chat(page,'A')
  await page.locator('#window-workspace').click()
  await page.locator('.workspace-card .ws-subtabs-bar').getByText('Изменения', {exact:true}).click()
  await scope(page).getByText('За ответ').click()
  assert.match(await diff(page).innerText(),/нет снимка строк/)
  assert.doesNotMatch(await diff(page).innerText(),/decode/)
  await page.locator('.ws-reply-header [aria-label="Показать в чате"]').click()
  await page.waitForFunction(()=>document.activeElement?.closest('.activity-action'))
})

renderer('the activity log routes exact paths, comparison records and interrupted commands without replay',async page=>{
  await page.addInitScript(gitMock)
  await page.reload()
  await chat(page,'A')
  await edit(page,1,['src/preview.ts','src/август, сентябрь.ts','remove.old'])
  await page.locator('.chat-turn:has(.activity-stage) .chat-message-actions-assistant button[data-message-action=copy]').press('ArrowDown')
  await page.getByRole('menuitem',{name:'Ход работы рядом'}).click()
  const records = page.locator('.work-log li')
  await records.last().waitFor()
  assert.equal(await records.count(),3)
  assert.equal(await page.locator('.work-log h3').count(),1)
  assert.equal(await records.last().getByRole('button',{name:'remove.old',exact:true}).count(),0)
  await records.nth(1).getByText('Сравнить').click()
  assert.equal(await page.locator('.ws-reply-row').count(),3)
  assert.equal(await page.locator('.ws-reply-changes .ws-diff-path').textContent(),'src/август, сентябрь.ts')
  await page.locator('.ws-reply-row').last().click()
  assert.equal(await page.locator('.ws-reply-changes [aria-label="Открыть файл"]').count(),0)
  await page.locator('.ws-reply-changes .ws-diff-header [aria-haspopup="menu"]').click()
  await page.getByText('В две колонки',{exact:true}).click()
  assert.equal(await page.locator('.ws-reply-changes .ws-diff-pair').count(),3)
  await page.locator('.ws-reply-row').first().click()
  await page.locator('.ws-reply-changes [aria-label="Открыть файл"]').click()
  await page.locator('.workspace-card .ws-viewer').getByText(/preview.ts/).first().waitFor()
  assert.equal(await page.evaluate(()=>window.probe.calls.length),1)
  assert.deepEqual(await page.evaluate(()=>window.probe.ops),[])
},{colorScheme:'light'})

renderer('menu under an earlier answer opens its own record in a single tab, with keyboard return to the source', async page => {
  await page.addInitScript(gitMock)
  await page.reload()
  await chat(page, 'A')
  await edit(page, 1)
  await edit(page, 2)
  const turns = page.locator('.chat-turn:has(.activity-stage)')
  const first = turns.first()
  const menu = first.locator('.chat-message-actions-assistant button[data-message-action=copy]')
  const log = page.getByRole('menuitem', { name: 'Ход работы рядом' })
  const active = handle => handle.evaluate(n => n === document.activeElement)
  await menu.press('ArrowUp')
  assert.ok(await active(page.getByRole('menuitem', { name: 'Вернуться к запросу…' })))
  await page.keyboard.press('Escape')
  assert.ok(await active(menu))
  await menu.press('ArrowDown')
  assert.ok(await active(page.getByRole('menuitem', { name: 'Скопировать текст' })))
  await page.keyboard.press('ArrowDown')
  assert.ok(await active(log))
  await page.keyboard.press('Enter')
  const rows = page.locator('.work-log-event')
  await page.waitForFunction(() => document.activeElement === document.querySelector('.work-log-event'))
  assert.equal(await rows.count(), 2)
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => document.querySelector('.activity-action').contains(document.activeElement))
  assert.equal(await first.locator('.activity-toggle').getAttribute('aria-expanded'), 'true')
  await turns.last().locator('.chat-message-assistant').click({ button: 'right' })
  await log.click()
  await page.waitForFunction(() => document.activeElement === document.querySelectorAll('.work-log-event')[1])
  assert.equal(await page.getByRole('tab', {name:'Ход работы'}).count(), 1)
  assert.equal(await page.locator('#workspace-panel[data-grouped], .workspace-return').count(), 0)
  await menu.press('Shift+F10')
  await page.getByRole('menuitem', {name:'Изменения за ответ'}).click()
  assert.match(await diff(page).innerText(), /newImage1/)
  assert.equal(await page.getByRole('tab', {name:'Файлы'}).getAttribute('aria-selected'), 'true')
  assert.equal(await page.locator('#workspace-panel[data-grouped], .workspace-return').count(), 0)
  await page.locator('#window-workspace').click()
  await page.locator('#window-workspace').click()
  await page.locator('.workspace-tools .workspace-add-tab').waitFor()
  assert.equal(await page.locator('.workspace-groups, .workspace-return').count(), 0)
  assert.deepEqual(await page.evaluate(() => window.probe.ops), [])
})
