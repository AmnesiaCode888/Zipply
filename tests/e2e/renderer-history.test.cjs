const { renderer, chat, systemTheme } = require('./renderer-fixture.cjs')
const assert = require('node:assert/strict')

renderer('stage targets, exact URLs, diagnostics and independent disclosures survive a cold reload', async page => {
  await page.setViewportSize({width:1000, height:700})
  await chat(page, 'B')
  const composer = page.locator('.composer-input')
  await composer.fill('Проверь галерею')
  await composer.press('Enter')
  await page.waitForFunction(() => window.probe.calls[0])
  await page.evaluate(() => {
    const { requestId } = window.probe.calls[0]
    const emit = (type, payload) => window.emitToRenderer({ type, requestId, ...payload })
    const stage = (stageId, callId, toolName, displayTarget, data) => {
      const row = {stageId, roundId: 'round', callId}
      emit('stage_start', {stageId, roundId:'round',message:'Этап ' + stageId})
      emit('tool_start', {...row, toolName, displayLabel:'Открыл', displayTarget})
      const result = {...row, data, result:'ok', eventId:'result-' + callId}
      emit('tool_result', result)
      emit('tool_result', result)
      emit('stage_rewrite', {...row, state:'done', message:'Этап ' + stageId})
    }
    stage('A','one','read_file','docs/Апрель, май.md',{filePath:'docs/Апрель, май.md', diagnosticsCount:2})
    stage('B','url','web_fetch','developer.mozilla.org',{toolIcon:'preview', url:'https://developer.mozilla.org/en-US/docs/Web/API/Image?tab=1#test'})
    stage('C','many','read_file','a,b.ts, c.ts',{batch:true,ranges:[{path:'a,b.ts'},{path:'c.ts'},{path:'c.ts'}]})
    emit('round_end',{roundId:'round', hasToolCalls:true})
    const answer = {roundId:'final', content:'Проверил галерею.', itemId:'reply'}
    emit('token',answer)
    emit('round_end',{roundId:answer.roundId, hasToolCalls:false})
    emit('answer_committed',answer)
    emit('done', {})
  })
  const toggle = page.locator('.activity-stage .activity-toggle')
  await page.waitForFunction(() => document.querySelectorAll('.activity-toggle').length === 3)
  await page.locator('.chat-message-assistant', {hasText:'Проверил галерею.'}).waitFor()
  const offsets = await page.evaluate(() => {
    const top = node => node.getBoundingClientRect().top
    const stages = [...document.querySelectorAll('.activity-toggle')]
    const reply = [...document.querySelectorAll('.chat-message-assistant')].at(-1)
    return [...stages, reply].map(node => top(node) - top(stages[0]))
  })
  assert.deepEqual(offsets, [0,76,152,228])
  await toggle.nth(0).press('Enter')
  await page.keyboard.press('Tab')
  await page.locator('.activity-action-file-link:focus').waitFor()
  await toggle.nth(1).press('Space')
  await page.keyboard.press('Tab')
  await page.locator('a.activity-source-link:focus').waitFor()
  const check = async () => {
    assert.equal(await page.locator('.activity-action').count(), 3)
    const paths = await page.locator('.activity-action-file-link').evaluateAll(nodes=>nodes.map(n=>n.dataset.filePath))
    assert.deepEqual(paths,['docs/Апрель, май.md', 'a,b.ts', 'c.ts'])
    assert.equal(await page.locator('.activity-diag-badge').innerText(),'2')
    const link = page.locator('a.activity-source-link')
    assert.equal(await link.getAttribute('href'),'https://developer.mozilla.org/en-US/docs/Web/API/Image?tab=1#test')
    assert.equal(await link.getAttribute('rel'),'noopener noreferrer')
    assert.deepEqual(await toggle.evaluateAll(ns=>ns.map(n=>n.ariaExpanded)),['true','true','false'])
    assert.ok(!await page.locator('.workspace-frame').isVisible() ||
      await page.locator('#window-workspace').getAttribute('aria-expanded') !== 'true')
  }
  await check()
  await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('saved-B') || 'null')?.messages?.some(m=>m.blocks?.some(b=>b.tool?.id==='many')))
  await chat(page,'A')
  await page.reload()
  await chat(page,'B')
  await check()
  assert.equal(await page.evaluate(()=>window.probe.calls.length),0)
})

renderer('old paths with ambiguous separators and malformed URLs remain plain text, interrupted calls stay interrupted', async page => {
  await page.evaluate(() => sessionStorage.setItem('saved-A', JSON.stringify({
    id:'A', title:'Архив', createdAt:1, updatedAt:2,
    messages:[{id:'m1',role:'assistant',content:'Ответ',extra:{keep:1},blocks:[
      {id:'b1',roundId:'s',type:'text',isActivity:true,content:'Проверка'},
      {id:'b2',roundId:'s',type:'tool',tool:{id:'t2',type:'file_read',label:'Читаю',targetName:'foo.txt, bar.txt',status:'running',future:5}},
      {id:'b3',roundId:'s',type:'tool',tool:{id:'t3',type:'search',label:'Открыл',targetName:'пример',sourceUrl:'file:///example'}}
    ]}]
  })))
  await page.reload()
  await chat(page,'A')
  await page.locator('.activity-toggle').click()
  assert.equal(await page.locator('.activity-action button, .activity-action a').count(),0)
  assert.match(await page.locator('.activity-interruption').textContent(),/прервано/)
  await page.locator('.chat-messages').evaluate(n=>n.dispatchEvent(new CustomEvent('chat-poll-vote')))
  await page.waitForFunction(()=>window.probe.saved.length>0)
  const first = await page.evaluate(()=>window.probe.saved.at(-1).messages[0])
  assert.equal(first.id,'m1')
  assert.deepEqual(first.extra,{keep:1})
  assert.equal(first.blocks[1].id,'b2')
  assert.equal(first.blocks[1].tool.status,'running')
  assert.equal(first.blocks[1].tool.future,5)
  assert.equal(first.blocks[2].tool.status, undefined)
  await page.locator('#sidebar-workspace').click({button:'right'})
  await page.getByRole('menuitem', {name:'Ход работы рядом'}).click()
  assert.deepEqual(await page.locator('.work-log [data-outcome]').allTextContents(), ['Прервано', 'Нет результата'])
  assert.equal(await page.evaluate(() => window.probe.calls.length), 0)
})

renderer('files, charts, votes and their keyboard selection follow the live appearance', async page=>{
  await chat(page,'B')
  await systemTheme(page)
  await page.locator('.composer-input').fill('Сравни загрузку и предложи варианты')
  await page.locator('.composer-input').press('Enter')
  await page.waitForFunction(()=>window.probe.calls[0])
  await page.evaluate(() => {
    const { requestId } = window.probe.calls[0]
    const emit = (type, payload) => window.emitToRenderer({ type, requestId, ...payload })
    const chart = {type:'chart',title:'Загрузка фотографии',labels:['До','После'],unit:'мс',
      series:[{label:'Из сети',values:[127,74]},{label:'Из кэша',values:[83,24]}]}
    const poll = {type:'poll',title:'Что проверить дальше?',options:['Переход между альбомами','Сохранение на диск']}
    const content = [chart,poll].map(data=>'\x60\x60\x60zipply-visual\n'+JSON.stringify(data)+'\n\x60\x60\x60').join('\n\n')
    emit('assistant_attachments', {roundId:'r2',attachments:[
      {id:'reply-1', name:'Результаты.md', path:'reports/Результаты.md', kind:'text',size:3024}]})
    emit('token', {roundId:'r2',content})
    emit('round_end',{roundId:'r2', hasToolCalls:false})
    emit('done',{})
  })
  await page.locator('.chat-poll-option').first().waitFor()
  const check = async expected => {
    const actual = await page.locator(
      '.chat-visual-title,.chat-visual-value,.chat-poll-option,.chat-file-card-name'
    ).evaluateAll(nodes=>nodes.map(n=>getComputedStyle(n).color))
    assert.equal(actual.length,9)
    assert.ok(actual.every(c=>expected.includes(c)),actual.join(', '))
  }
  await check(['rgb(239, 239, 239)','rgb(244, 244, 244)','rgb(221, 221, 221)','rgb(217, 217, 217)'])
  await page.emulateMedia({ colorScheme:'light' })
  await page.waitForFunction(()=>document.documentElement.dataset.scheme==='light')
  await page.locator('.chat-poll-option input').last().press('Space')
  await check(['rgb(22, 22, 22)'])
  await page.locator('.chat-poll-action').press('Enter')
  assert.equal(await page.locator('.chat-poll-status').innerText(),'Голос сохранён')
  await page.setViewportSize({width:320,height:650})
  const overflows = () => page.locator('zipply-visual,.chat-file-card').evaluateAll(nodes=>
    nodes.filter(n=>n.scrollWidth>n.clientWidth+1).map(n=>n.tagName))
  assert.deepEqual(await overflows(),[])
  await page.locator('#sidebar-backdrop').waitFor()
  await page.locator('#sidebar-workspace').click()
  assert.deepEqual(await overflows(),[])
})
