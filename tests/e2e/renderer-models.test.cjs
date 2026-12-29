const assert = require('node:assert/strict')
const { renderer, chat } = require('./renderer-fixture.cjs')

function catalog() {
  const { api, probe } = window
  const model = (id,name,levels) => ({
    id,display_name:name,category:'chat',context_length:60000,reasoning_levels:levels,
    default_reasoning_effort:levels?.[1]
  })
  probe.provider = {model:'model-a',authMode:'guest',baseUrl:'https://example.test/v1',
    reasoningEffort:'high',reasoningByModel:{'model-b':'not-supported'},
    models:[
      model('model-a','Первая',['low','high']),
      model('model-b','Вторая',['auto','medium','max']),
      model('third','Быстрая'),
      {...model('dream','Закрытая'),is_locked:true,lock_reason:'Только для подписчиков'}
    ]}
  probe.savedModels=[]
  api.provider = {
    getStatus: async () => probe.provider,
    setActiveModel: async (id,effort)=>{
      probe.savedModels.push([id,effort])
      if (probe.fail) throw Error('simulated secret not for display')
      if (probe.defer) await new Promise(resolve=>{window.finishModel=resolve})
      return probe.provider = {...probe.provider,model:id,reasoningEffort:effort}
    },
    importModels: async () => { throw Error('network') }
  }
  const run = api.agent.chat
  api.agent.chat=(history,...args)=>{probe.used=history;run(history,...args)}
}

async function setup(page,long=true){
  await page.addInitScript(catalog)
  await page.evaluate(long=>sessionStorage.setItem('saved-A',JSON.stringify({
    id:'A',title:'Проект',folderPath:'C:\\FakeOnly\\A',createdAt:1,updatedAt:2,
    messages:[{id:'m1',role:'user',content:'Начало'},{id:'m2',role:'assistant',content:'Готово',
      agentHistory:[{role:'user',content:'Начало'},{role:'assistant',content:long?'xyz'.repeat(2200):'abc'}]}]
  })),long)
  await page.reload()
  await chat(page,'A')
}
const active=page=>page.locator('#composer-model')
const choice=(page,id)=>page.locator('.model-options button[value="'+id+'"]')
const menu=page=>page.locator('#model-picker')
const trigger=page=>page.locator('.composer-model-trigger')
const accept=page=>page.locator('.model-handoff [value=confirm]')
const calls=page=>page.evaluate(()=>window.probe.savedModels)
const reasoning=async page=>{
  if(!await menu(page).isVisible()) await trigger(page).click()
  if(await page.locator('#model-catalog:not([inert])').count()) await page.locator('.model-picker-back').click()
  await page.locator('.model-reasoning:not([inert])').waitFor()
}
const open=async page=>{
  await reasoning(page)
  await page.locator('.model-picker-select').click()
  await page.locator('#model-catalog:not([inert])').waitFor()
}

renderer('selecting a context is reversible until confirmation and never sends the draft by itself',async page=>{
  await setup(page)
  const input=page.locator('.composer-input')
  await input.fill('Черновик')
  for(const cancel of [true,false]){
    await open(page)
    await choice(page,'model-b').click()
    await accept(page).waitFor()
    assert.match(await page.locator('.model-handoff h2').textContent(),/Вторая/)
    const brief=page.locator('.model-handoff [value=short]')
    await brief.focus()
    await page.keyboard.press('ArrowRight')
    assert.match(await page.locator('#model-handoff-detail').textContent(),/всю историю/)
    assert.equal(await brief.getAttribute('aria-checked'),'false')
    await page.keyboard.press('ArrowLeft')
    assert.equal(await brief.getAttribute('aria-checked'),'true')
    assert.deepEqual(await calls(page),[])
    if(cancel){
      await page.keyboard.press('Escape')
      await page.locator('.model-handoff').waitFor({state:'detached'})
      assert.deepEqual(await calls(page),[])
      assert.equal(await active(page).getAttribute('data-model-id'),'model-a')
    } else await accept(page).click()
  }
  await page.locator('#composer-model[data-model-id=model-b]').waitFor()
  assert.deepEqual(await calls(page),[['model-b','medium']])
  assert.equal(await input.innerText(),'Черновик')
  assert.equal(await page.evaluate(()=>window.probe.calls.length),0)
  await input.press('Enter')
  await page.waitForFunction(()=>window.probe.calls.length===1)
  assert.equal(await page.evaluate(()=>window.probe.used[0].name),'zipply_context_summary')
  assert.equal(await page.evaluate(()=>window.probe.used.at(-1).content),'Черновик')
  assert.equal(await page.locator('.model-handoff').count(),0)
})

renderer('model catalog follows its trigger inside small screens and shows locks to keyboard users',async page=>{
  await setup(page)
  await open(page)
  await page.waitForFunction(()=>document.activeElement?.value==='model-a')
  await page.evaluate(()=>document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'з',bubbles:true})))
  await page.locator('#model-hover-lock').waitFor()
  assert.match(await page.locator('#model-hover-lock').innerText(),/Только для подписчиков/)
  await page.keyboard.press('Enter')
  assert.deepEqual(await calls(page),[])
  assert.equal(await menu(page).isVisible(),true)
  for(const [width,height] of [[980,620],[430,410],[320,300],[256,240]]){
    await page.setViewportSize({width,height})
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))
    const m=await menu(page).boundingBox(),t=await trigger(page).boundingBox()
    assert.ok(m.x>=6&&m.y>=6&&m.x+m.width<=width-6&&m.y+m.height<=height-6,JSON.stringify(m))
    assert.ok(m.x<t.x+t.width&&m.x+m.width>t.x)
  }
  await page.keyboard.press('Escape')
  await page.locator('.model-reasoning:not([inert])').waitFor()
  await page.keyboard.press('Escape')
  await menu(page).waitFor({state:'hidden'})
  await page.setViewportSize({width:980,height:620})
  await trigger(page).click({button:'right'})
  await page.locator('#settings-panel-providers').waitFor()
})

renderer('only advertised reasoning levels appear and a failed save can be retried',async page=>{
  await setup(page)
  await open(page)
  await reasoning(page)
  const slider=page.locator('#model-effort')
  assert.equal(await slider.getAttribute('max'),'1')
  assert.equal(await slider.inputValue(),'1')
  assert.equal(await slider.getAttribute('aria-valuetext'),'High')
  await page.evaluate(()=>{window.probe.fail=true})
  await slider.press('Home')
  const notice=page.locator('.model-selection-error')
  await notice.waitFor()
  assert.doesNotMatch(await notice.innerText(),/secret/)
  assert.equal(await slider.inputValue(),'1')
  await page.evaluate(()=>{window.probe.fail=false})
  await reasoning(page)
  await slider.press('Home')
  await page.waitForFunction(()=>window.probe.provider.reasoningEffort==='low')
  assert.equal(await slider.inputValue(),'0')
  await open(page)
  await choice(page,'third').click()
  await accept(page).click()
  await page.locator('#composer-model[data-model-id=third]').waitFor()
  await reasoning(page)
  assert.equal(await slider.isVisible(),false)
  await open(page)
  await page.locator('#model-catalog-refresh').click()
  await notice.filter({hasText:'не обновился'}).waitFor()
})

renderer('a pending model save never sends to the previous model or loses typed text',async page=>{
  await setup(page)
  await page.evaluate(()=>{window.probe.defer=true})
  await open(page)
  await choice(page,'model-b').click()
  await accept(page).click()
  await page.waitForFunction(()=>window.finishModel)
  const input=page.locator('.composer-input')
  await input.fill('Подождём')
  await input.press('Enter')
  assert.equal(await page.evaluate(()=>window.probe.calls.length),0)
  assert.equal(await input.innerText(),'Подождём')
  await page.evaluate(()=>window.finishModel())
  await page.locator('#composer-model[data-model-id=model-b]').waitFor()
  await input.press('Enter')
  await page.waitForFunction(()=>window.probe.calls.length===1)
})

renderer('a slow first provider read never labels the draft with the fallback model from markup', async page => {
  await page.addInitScript({ content: '(' + catalog + ')();' + `
    const pending = new Promise(resolve => {
      window.deliverModel = () => resolve(window.probe.provider)
    })
    window.api.provider.getStatus = () => pending
  ` })
  await page.reload({waitUntil:'domcontentloaded'})
  await page.waitForFunction(() => window.deliverModel && document.querySelector('.composer-model-trigger')?.ariaBusy === 'true')
  assert.equal(await active(page).textContent(), 'Модель…')
  assert.equal(await trigger(page).getAttribute('data-model-brand'), null)
  await page.evaluate(() => window.deliverModel())
  await page.waitForFunction(() => document.querySelector('#composer-model').dataset.modelId === 'model-a')
  assert.equal(await active(page).textContent(), 'Первая')
  assert.equal(await trigger(page).getAttribute('aria-busy'), null)
})

renderer('a disconnected catalog can name an exact model id without implying access to fallback models', async page=>{
  await page.addInitScript({ content: '(' + catalog + ')();' + `
    Object.assign(window.probe.provider, {model:'z-ai-glm-5.3-flash',baseUrl:'',models:[]})
  `})
  await page.reload()
  await page.waitForFunction(()=>document.querySelector('#composer-model').dataset.modelId==='z-ai-glm-5.3-flash')
  assert.equal((await active(page).innerText()).trim(),'GLM 5.3 Flash')
  await open(page)
  assert.equal(await menu(page).locator('.model-options button').count(),0)
  assert.match(await menu(page).innerText(),/адрес провайдера/)
  assert.deepEqual(await calls(page),[])
})
