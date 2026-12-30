const assert = require('node:assert/strict')
const {renderer,chat}=require('./renderer-fixture.cjs')

function agentBridge(){
  const {probe,api}=window
  probe.cancelAgents=[]
  api.agent.cancelSubagent=(requestId,id)=>{
    probe.cancelAgents.push([requestId,id])
    return probe.rejectStop ? Promise.reject(new Error('Ошибка связи')) : undefined
  }
  api.workspace.writeClipboardText=async text=>{probe.copied=text;return {ok:true}}
  const common={
    parentId:'parent',rootRunId:'run',depth:1,usage:{promptTokens:240,completionTokens:105,totalTokens:345,estimated:true},
    messages:[],createdAt:Date.now(),updatedAt:Date.now()
  }
  probe.agents=[
    {...common,id:'a1',name:'Аналитик',role:'explorer',roleLabel:'Исследователь',color:0,status:'running',
      task:'Проверить структуру файла',currentActivity:'Сверяет названия колонок',
      activities:[{id:'one',kind:'tool',toolName:'read_file',text:'Прочитал · catalog.csv',status:'completed'}]},
    {...common,id:'a2',name:'Тестировщик',role:'reviewer',roleLabel:'Ревьюер',color:1,status:'completed',
      task:'Найти строки без названия',currentActivity:'Проверка завершена',
      result:'**Проверил 24 строки, две требуют исправления.**\n\nВ строках 8 и 19 не указано название. Эти строки можно показать в отчёте до импорта.',
      activities:[{id:'two',kind:'tool',toolName:'read_file',text:'Прочитал · catalog.csv',status:'completed'}]}
  ]
  window.sendAgents=(indices=[0,1])=>{
    const {requestId}=probe.calls[0]
    for(const i of indices)window.emitToRenderer({type:'subagent_update',requestId,agent:structuredClone(probe.agents[i])})
  }
}

const draft=page=>page.locator('.composer-input')
const report=page=>page.locator('.agent-report-result')
const selected=page=>page.locator('.workspace-agent-main[aria-pressed=true] .workspace-agent-name')
async function start(page,configure) {
  await page.addInitScript(agentBridge)
  if (configure) await page.addInitScript(configure)
  await page.reload()
  await chat(page,'A')
  await draft(page).fill('Проверь каталог')
  await draft(page).press('Enter')
  await page.waitForFunction(()=>window.probe.calls[0])
  await page.evaluate(()=>window.sendAgents())
  await page.locator('.subagent-toggle').last().click()
  await page.locator('.subagent-toggle').last().click({button:'right'})
  await page.getByRole('menuitem',{name:'Открыть отчёт во вкладке'}).click()
  await page.locator('.agent-report-heading').waitFor()
  assert.equal(await page.getByRole('tab', {name:'Субагенты'}).getAttribute('aria-selected'), 'true')
  assert.equal(await page.locator('.workspace-return, .workspace-groups').count(), 0)
}
const finish=page=>page.evaluate(()=>{
  window.emitToRenderer({type:'done',requestId:window.probe.calls[0].requestId})
})

renderer('agent selection survives updates to another worker and adds only the highlighted fragment as one undoable edit',async page=>{
  await start(page)
  assert.equal(await selected(page).textContent(),'Тестировщик')
  await draft(page).fill('Мои заметки')
  await report(page).evaluate(n=>{
    const text=Array.from(n.querySelectorAll('p')).at(-1).firstChild
    const range=document.createRange()
    range.setStart(text,0)
    range.setEnd(text,text.textContent.indexOf('.')+1)
    document.getSelection().removeAllRanges()
    document.getSelection().addRange(range)
    window.resultNode=text
    window.probe.agents[0].currentActivity='Сохраняет отчёт'
    window.sendAgents([0])
  })
  await page.locator('.workspace-agent-activity').getByText(/Сохраняет/).waitFor()
  assert.equal(await selected(page).textContent(),'Тестировщик')
  assert.equal(await page.evaluate(()=>window.resultNode.isConnected),true)
  await page.getByRole('button',{name:'Копировать выделение'}).click()
  assert.equal(await page.evaluate(()=>window.probe.copied),'В строках 8 и 19 не указано название.')
  await page.getByRole('button',{name:'Добавить выделение'}).click()
  assert.match(await draft(page).innerText(),/^Мои заметки\s+В строках 8 и 19 не указано название\.$/)
  await page.keyboard.press('Control+z')
  assert.equal((await draft(page).innerText()).trim(),'Мои заметки')
  assert.deepEqual(await page.evaluate(()=>[window.probe.calls.length,window.probe.steer.length]),[1,0])
  await page.locator('.agent-insert').click()
  assert.match(await draft(page).innerText(),/Проверил 24 строки/)
})

renderer('agent report, expanded steps and per-task selection return without changing another conversation',async page=>{
  await start(page)
  await page.locator('.agent-report-label').click()
  await page.locator('.agent-steps').waitFor()
  await chat(page,'B')
  await page.evaluate(()=>{
    window.probe.agents[0].status='completed'
    window.probe.agents[0].result='Проверил колонки'
    window.sendAgents([0])
  })
  await finish(page)
  assert.equal(await page.locator('.workspace-agent-item').count(),0)
  assert.equal(await page.locator('#window-workspace').getAttribute('aria-expanded'),'false')
  assert.equal(await draft(page).textContent(),'')
  await chat(page,'A')
  await report(page).waitFor()
  assert.equal(await selected(page).textContent(),'Тестировщик')
  assert.equal(await page.locator('.agent-report-steps').evaluate(n=>n.open),true)
  await page.locator('.workspace-agent-main').first().click()
  assert.match(await report(page).innerText(),/Проверил колонки/)
  await page.locator('.agent-jump').click()
  assert.equal(await page.locator('.subagent-toggle').first().getAttribute('aria-expanded'),'true')
  assert.equal(await page.locator('.subagent-toggle').first().evaluate(n=>n===document.activeElement),true)
})

renderer('agent cancellation is a single shared request, supports failed delivery and does not target completed work',async page=>{
  await start(page,()=>{ window.probe.rejectStop=true })
  const stop=page.locator('.workspace-agent-stop')
  await stop.click()
  await page.locator('.subagent-stop').getByText('Повторить').waitFor()
  await page.evaluate(()=>window.probe.rejectStop=false)
  await stop.click()
  await page.evaluate(()=>{
    window.probe.agents[0].currentActivity='Шаг 2'
    window.sendAgents([0])
  })
  await page.locator('.workspace-agent-activity').getByText('Шаг 2').waitFor()
  assert.equal(await stop.isDisabled(),true)
  assert.equal(await page.locator('.subagent-stop').first().isDisabled(),true)
  assert.deepEqual(await page.evaluate(()=>window.probe.cancelAgents.map(pair=>pair[1])),['a1','a1'])
  await page.evaluate(()=>{
    window.probe.agents[0].status='cancelled'
    window.sendAgents([0])
  })
  await stop.waitFor({state:'detached'})
  assert.equal(await page.locator('.subagent-stop:visible').count(),0)
})

renderer('report insertion from a small window returns to the composer and keeps the rest of the draft',async page=>{
  await start(page)
  await draft(page).fill('Сверь вывод')
  await page.setViewportSize({width:540,height:590})
  await page.locator('body[data-work-open]').waitFor()
  await page.locator('.agent-insert').click()
  await draft(page).waitFor()
  assert.equal(await draft(page).evaluate(n=>document.activeElement===n),true)
  assert.match(await draft(page).innerText(),/Сверь вывод.*Проверил 24 строки/s)
  assert.equal(await page.locator('#window-workspace').getAttribute('aria-expanded'),'false')
})

renderer('reloading a long report restores the two disclosures without recreating a running agent',async page=>{
  await start(page,()=>{
    window.probe.agents[1].result+='\n\n'+('Тестовая строка. '.repeat(24))
  })
  await finish(page)
  const card=page.locator('.subagent-card[data-agent-id="a2"]')
  await card.locator('.subagent-result-more').click()
  await card.locator('.activity-toggle').click()
  await page.waitForFunction(()=>JSON.parse(sessionStorage.getItem('saved-A')||'null')?.messages?.some(m=>m.blocks?.some(b=>b.agent?.id==='a2')))
  await chat(page,'B')
  await page.reload()
  await chat(page,'A')
  await card.locator('.subagent-toggle').waitFor()
  assert.equal(await card.getAttribute('data-card-expanded'),'true')
  assert.equal(await card.locator('.activity-toggle').getAttribute('aria-expanded'),'true')
  assert.equal(await card.locator('.subagent-result-more').innerText(),'Свернуть')
  assert.equal(await page.locator('.workspace-agent-stop:visible').count(),0)
  assert.equal(await page.evaluate(()=>window.probe.calls.length),0)
})
