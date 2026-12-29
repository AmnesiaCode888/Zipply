const assert = require('node:assert/strict')
const {renderer, chat, groups} = require('./renderer-fixture.cjs')

async function manyTurns(page) {
  await page.evaluate(()=>{
    const messages = []
    for (let i = 0; i < 180; i++) {
      const now = 1766630000000 + i * 20000
      messages.push({id:'u-'+i,role:'user',content:'Задача '+i+'. Проверь галерею.',startedAt:now})
      messages.push({id:'a-'+i,role:'assistant',
        content:'Ответ '+i+'. '+('Сохраняю текущий кадр, пока загружается следующий. ').repeat(1 + i % 6),
        ...(i%5 === 0 ? {blocks:[
          {id:'s'+i,roundId:'r'+i,type:'text',isActivity:true,content:'Проверил переход '+i},
          {id:'b'+i,roundId:'r'+i,type:'tool',tool:{
            type:'file_read',id:'file-'+i,label:'Прочитал',targetName:'src/show-'+i+'.ts',
            filePaths:['src/show-'+i+'.ts'],status:'completed'
          }}]} : {})
      })
    }
    sessionStorage.setItem('saved-A',JSON.stringify({id:'A',title:'Галерея',folderPath:'C:\\FakeOnly\\A',
      createdAt:1766630000000,updatedAt:1766700000000,messages}))
  })
  await page.reload()
  await chat(page,'A')
  await page.waitForFunction(()=>document.querySelector('.chat-messages').childElementCount===180)
}
const frames = page => page.evaluate(async () => {
  for(let i=0;i<5;i++) await new Promise(requestAnimationFrame)
})
const top = page=>page.evaluate(()=>{
  const feed=document.querySelector('.chat-feed')
  const target=document.querySelector('.chat-messages').children[60]
  return Math.round(target.querySelector('.activity-toggle').getBoundingClientRect().top-feed.getBoundingClientRect().top)
})
const approx=(a,b,tolerance=3)=>assert.ok(Math.abs(a-b)<=tolerance, 'reference '+a+'px, observed '+b+'px')
const panel=page=>page.locator('#window-workspace')
async function position(page) {
  const turn = page.locator('.chat-turn').nth(60)
  await turn.evaluate(n=>n.scrollIntoView({block:'center'}))
  await frames(page)
  const header = turn.locator('.activity-toggle')
  await header.evaluate(n=>n.scrollIntoView({block:'center'}))
  await frames(page)
  const before = await top(page)
  assert.ok(before>120 && before<650, String(before))
  await header.click()
  await frames(page)
  approx(before, await top(page))
  return before
}

renderer('reading anchor survives sidebar, code, reduced width, task switch and cold restore without replay',async page=>{
  await manyTurns(page)
  const base=await position(page)
  await groups(page)
  await page.locator('.work-picker button').filter({hasText:'Субагенты'}).click()
  await frames(page)
  approx(base,await top(page))
  await page.setViewportSize({width:900,height:780})
  await frames(page)
  approx(base,await top(page))
  await panel(page).click()
  await page.setViewportSize({width:1290,height:780})
  await frames(page)
  approx(base,await top(page))
  await chat(page,'B')
  await page.setViewportSize({width:760,height:780})
  await chat(page,'A')
  await frames(page)
  approx(base,await top(page))
  await page.reload()
  await page.waitForFunction(()=>document.querySelector('.chat-messages').childElementCount===180)
  await frames(page)
  approx(base,await top(page))
  assert.equal(await page.locator('.chat-turn').nth(60).locator('.activity-toggle').getAttribute('aria-expanded'),'true')
  assert.equal(await page.evaluate(()=>window.probe.calls.length),0)
})

renderer('long feeds follow the end, respect wheel scrolling and release a previous anchor on send',async page=>{
  await manyTurns(page)
  const location=()=>page.locator('.chat-feed').evaluate(n=>n.scrollTop)
  assert.equal(await location(),0)
  await position(page)
  const before = await location()
  await page.mouse.move(640,350)
  await page.mouse.wheel(0,600)
  await page.waitForFunction(before=>document.querySelector('.chat-feed').scrollTop > before+200,before)
  await frames(page)
  assert.ok((await location())>before+200)
  const input = page.locator('.composer-input')
  await input.fill('Обновить')
  await input.press('Enter')
  await page.waitForFunction(()=>window.probe.calls.length===1)
  await frames(page)
  assert.equal(await location(),0)
  await page.evaluate(()=>{
    const requestId = window.probe.calls[0].requestId
    window.emitToRenderer({type:'token',requestId,roundId:'final',content:'Снова внизу. '.repeat(60)})
  })
  await frames(page)
  assert.equal(await location(),0)
  assert.equal(await page.locator('.chat-turn').count(),181)
})
