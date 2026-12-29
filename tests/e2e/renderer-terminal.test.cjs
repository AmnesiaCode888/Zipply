const assert = require('node:assert/strict')
const { renderer, chat, groups, systemTheme } = require('./renderer-fixture.cjs')

function termMock(){
 const {api,probe}=window
 api.onWindowLeave = fn => { window.leave = kind => fn(kind, () => {}) }
 api.workspace.writeClipboardText=async text=>{probe.copied=text;return {ok:true}}
 api.workspace.readClipboardText=()=>new Promise(resolve=>{window.finishPaste=text=>resolve({text})})
 const listeners=new Set()
 const shell=(id='shell-1',title='PowerShell',origin='user')=>({
   id,title,shell:title,cwd:'D:/Miros',origin,status:'running',tty:true,
   command:'',exitCode:null,signal:null,startedAt:1
 })
 const emit=window.termEvent=(event,sessionId='A',workspace='C:\\FakeOnly\\A')=>listeners.forEach(l=>l({sessionId,workspace,event}))
 probe.terminals=[shell()]
 probe.ct=1
 probe.raw='PS D:\\Miros> npm test\r\n\r\n\x1b[32m✓\x1b[0m Предпросмотр без вспышки\r\n\x1b[32m✓\x1b[0m Переключение с клавиатуры\r\n\x1b[32m✓\x1b[0m Ошибка загрузки\r\n\r\n3 теста прошли\r\nPS D:\\Miros> '
 probe.effects=[]
 const snapshot=window.termSnap=s=>({...s,rawBuffer:probe.raw,rawCursor:probe.raw.length})
 api.terminal={
  detectShells:async()=>[{id:'pwsh',label:'PowerShell 7',isDefault:true,available:true},{id:'cmd',label:'cmd',available:true}],
  list:async()=>probe.terminals.map(t=>({...t})), getAiLog:async()=>probe.aiLog||'',
  create:async(sessionId,workspace,cols,rows,choice)=>{
   probe.effects.push(['create',choice])
   if (probe.fail)throw new Error('Оболочка не найдена')
   const s=shell('shell-'+(++probe.ct),choice)
   probe.terminals.push(s)
   emit({type:'session_created',session:s},sessionId,workspace)
   return snapshot(s)
  },
  attach:async(_,id)=>{
   probe.effects.push(['attach',id])
   if(probe.badAttach)throw new Error('Вывод недоступен')
   return snapshot(probe.terminals.find(t=>t.id===id))
  },
  write(_,id,text){probe.effects.push(['write',id,text])},
  resize(){},
  signal:async(_,id,signal)=>{probe.effects.push(['signal',id,signal]);return {ok:!probe.failSignal}},
  close:async(_,id)=>{probe.effects.push(['close',id]);return {ok:!probe.failClose}},
  onEvent(l){listeners.add(l);return()=>listeners.delete(l)}
 }
}

const rows='.ws-term-screen .xterm-rows'
const waitForText=(page,text='npm test') => page.waitForFunction(([selector,value]) =>
  document.querySelector(selector)?.textContent.includes(value), [rows,text])
const menu = (page,text) => page.locator('.zipply-menu-item').filter({hasText:text})
const effects = page => page.evaluate(()=>window.probe.effects)
const notice = page => page.locator('.ws-terminal-notice')
const open = async page => {
  await groups(page)
  await page.locator('.work-picker button').filter({hasText:'Терминал'}).click()
}
async function boot(page, configure) {
  await page.addInitScript(termMock)
  if (configure) await page.addInitScript(configure)
  await page.reload()
  await chat(page,'A')
}
const context=page=>page.locator('.ws-term-screen').click({button:'right',position:{x:40,y:16}})

renderer('terminal matches the system theme, exposes a keyboard shell list and selects one new session',async page=>{
  await boot(page)
  await systemTheme(page)
  await open(page)
  await waitForText(page)
  assert.equal(await page.locator('.ws-term-meta span').last().textContent(),'Работает')
  const color=()=>page.locator(rows).locator('div').first().evaluate(n=>getComputedStyle(n).color)
  const before=await color()
  await page.emulateMedia({colorScheme:'dark'})
  await page.waitForFunction(c=>getComputedStyle(document.querySelector('.xterm-rows div')).color!==c,before)
  const shells=page.locator('.ws-term-shells-btn')
  await shells.click()
  assert.equal(await shells.getAttribute('aria-expanded'),'true')
  assert.equal(await page.getByRole('menuitemradio',{checked:true}).count(),1)
  await page.keyboard.press('Escape')
  assert.equal(await shells.evaluate(n=>document.activeElement===n),true)
  await page.locator('.ws-term-new-btn').press('Alt+ArrowDown')
  await menu(page,'cmd').click()
  await page.getByRole('tab',{name:'cmd',exact:true}).waitFor()
  assert.deepEqual(await effects(page),[['attach','shell-1'],['create','cmd']])
  assert.equal(await page.locator('.ws-term-chip').count(),2)
  await page.locator('.ws-term-chip-btn[aria-selected="true"]').press('ArrowLeft')
  await page.waitForFunction(()=>document.querySelector('.ws-term-chip-btn[aria-selected="true"]')?.textContent==='PowerShell')
  await waitForText(page)
  assert.deepEqual((await effects(page)).at(-1),['attach','shell-1'])
},{colorScheme:'light'})

renderer('selected output can be copied to the current draft and a delayed paste cannot cross task switches', async page=>{
  await boot(page)
  await open(page)
  await waitForText(page)
  await context(page)
  await menu(page,'Вставить').click()
  await page.waitForFunction(()=>!!window.finishPaste)
  await chat(page,'B')
  await chat(page,'A')
  await page.evaluate(()=>window.finishPaste('old-task'))
  await context(page)
  await menu(page,'Выделить всё').click()
  await context(page)
  await menu(page,'Добавить в чат').click()
  const draft=page.locator('.composer-input')
  assert.match(await draft.textContent(),/PowerShell.*npm test/s)
  assert.equal((await effects(page)).filter(e=>e[0]==='write').length,0)
  assert.equal(await page.evaluate(()=>window.probe.calls.length),0)
  await chat(page,'B')
  assert.doesNotMatch(await draft.textContent(),/npm test/)
})

renderer('terminal combines queued PTY output and a late snapshot exactly once, ignoring events from other folders',async page=>{
  await boot(page,()=>{
    window.api.terminal.attach=(_,id)=>new Promise(resolve=>{
      window.completeRead=()=>resolve({...window.probe.terminals[0],id,rawBuffer:'ABCD',rawCursor:4})
    })
  })
  await open(page)
  await page.waitForFunction(()=>!!window.completeRead)
  await page.evaluate(()=>{
    const send=(chunk,cursor,workspace)=>window.termEvent({type:'session_output',terminalId:'shell-1',chunk,cursor},'A',workspace)
    send('AB',2)
    send('CDEF',6)
    send('G',7)
    send('WRONG',12,'D:/other-workspace')
    window.completeRead()
    send('G',7)
  })
  await waitForText(page,'ABCDEFG')
  await page.evaluate(()=>{
    window.termEvent({type:'session_output',terminalId:'shell-1',chunk:'GG',cursor:7})
    window.termEvent({type:'session_output',terminalId:'shell-1',chunk:'GH',cursor:8})
  })
  await waitForText(page,'ABCDEFGH')
  assert.equal((await page.locator(rows).textContent()).trim(),'ABCDEFGH')
})

renderer('process termination is confirmable, survives errors and remains protected when the work tab is closed',async page=>{
  await boot(page)
  await open(page)
  await waitForText(page)
  const stop=page.locator('.ws-term-stop-btn')
  const dialog=page.locator('.decision-dialog[open]')
  await stop.click()
  await dialog.getByText('Отмена').click()
  assert.deepEqual(await effects(page),[['attach','shell-1']])
  await page.evaluate(()=>window.probe.failSignal=true)
  await stop.click()
  await dialog.locator('.decision-danger').click()
  await notice(page).getByText(/не подтвердил/).waitFor()
  assert.deepEqual((await effects(page)).at(-1),['signal','shell-1','SIGKILL'])
  assert.equal(await stop.isEnabled(),true)
  await page.locator('.work-tab[aria-selected="true"]').press('Delete')
  await page.locator('.ws-terminal').waitFor({state:'detached'})
  await page.evaluate(()=>{window.leaving=window.leave('quit')})
  await dialog.getByText(/активные сеансы/).waitFor()
  await dialog.getByText('Отмена').click()
  assert.equal(await page.evaluate(()=>window.leaving),false)
  await open(page)
  await waitForText(page)
  assert.deepEqual((await effects(page)).map(e=>e[0]),['attach','signal','attach'])
  await page.evaluate(()=>window.termEvent({type:'session_state',terminalId:'shell-1',status:'exited',exitCode:0}))
  await stop.waitFor({state:'hidden'})
  assert.equal(await page.evaluate(()=>window.leave('quit')),true)
})

renderer('a lost shell startup response only offers a list refresh and a failed connection retries attach',async page=>{
  await boot(page,()=>{
    window.probe.terminals=[]
    window.probe.fail=true
  })
  await open(page)
  await notice(page).getByText('Обновить список').click()
  await page.locator('.ws-term-empty').getByText(/Нет открытых/).waitFor()
  assert.equal((await effects(page)).length,1)
  await page.evaluate(()=>{
    window.probe.fail=false
    window.probe.badAttach=true
    window.probe.terminals.push({id:'s',title:'cmd',shell:'cmd',status:'running',origin:'user',cwd:'D:/Miros'})
    window.termEvent({type:'session_created',session:window.probe.terminals[0]})
  })
  await page.evaluate(()=>window.probe.badAttach=false)
  await notice(page).getByText('Повторить').click()
  await waitForText(page)
  assert.deepEqual((await effects(page)).map(e=>e[0]),['create','attach','attach'])
})

renderer('restored command links cannot create a shell when the exact terminal and history are gone',async page=>{
  await page.evaluate(()=>{
    sessionStorage.setItem('saved-A',JSON.stringify({
      id:'A',title:'Test',folderPath:'C:\\FakeOnly\\A',createdAt:1,updatedAt:2,
      messages:[{id:'m',role:'assistant',content:'Done',blocks:[
        {id:'b1',roundId:'s',type:'text',isActivity:true,content:'Проверил проект'},
        {id:'b2',roundId:'s',type:'tool',tool:{
          id:'run-1',type:'command',label:'Запустил',targetName:'npm test',terminalSessionId:'gone',status:'completed'
        }}
      ]}]
    }))
  })
  await boot(page,()=>{ window.probe.terminals=[] })
  await page.locator('.activity-toggle').click()
  await page.locator('[data-terminal-session-id] button.activity-action-target').click()
  await notice(page).getByText(/не сохранился/).waitFor()
  assert.deepEqual(await effects(page),[])
})

renderer('a late terminal list preserves other shells and newer state events without reopening a closed session',async page=>{
  await boot(page,()=>{
    const [main]=window.probe.terminals
    window.api.terminal.list=()=>new Promise(resolve=>{
      window.releaseList=()=>resolve([{...main},{...main,id:'gone',title:'old'}])
    })
    window.burst=()=>{
      const next={...main,id:'additional',title:'Fresh'}
      window.probe.terminals.push(next)
      window.termEvent({type:'session_created',session:next})
      window.termEvent({type:'session_closed',terminalId:'gone'})
      window.termEvent({type:'session_state',terminalId:main.id,status:'exited',exitCode:1})
    }
  })
  await open(page)
  await page.waitForFunction(()=>!!window.releaseList)
  assert.equal(await page.locator('.ws-term-new-btn').isDisabled(),true)
  await page.evaluate(()=>{window.burst();window.releaseList()})
  await waitForText(page)
  assert.deepEqual(await page.locator('.ws-term-chip-title').allTextContents(),['PowerShell','Fresh'])
  assert.deepEqual(await effects(page),[['attach','additional']])
  assert.equal(await page.locator('.ws-term-exit-code').textContent(),'1')
})

renderer('retrying failed terminal enumeration does not create a new command', async page=>{
  await boot(page,()=>{
    const api=window.api.terminal
    api.list=async()=>{api.list=async()=>[];throw new Error('Временная ошибка чтения')}
  })
  await open(page)
  await notice(page).getByText('Повторить').click()
  await page.locator('.ws-term-empty').getByText(/Нет открытых/).waitFor()
  assert.deepEqual(await effects(page),[])
})
