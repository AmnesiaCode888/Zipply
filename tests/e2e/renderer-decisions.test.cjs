const { renderer, chat } = require('./renderer-fixture.cjs')
const assert = require('node:assert/strict')

const approval = {type:'approval_request', approvalId:'p1', kind:'command', command:'node --test',
  cwd:'C:\\FakeOnly\\A', trustFolder:'C:\\FakeOnly\\A'}
const question = {type:'question_request', questionId:'q1', question:'Какие файлы?', options:['Все','Только фотографии']}
const confirm = '.decision-dialog[open] .decision-allow'
async function emit(page, ...events) {
  await page.evaluate(events => {
    const { requestId } = window.probe.calls[0]
    for (const event of events) window.emitToRenderer({...event,requestId})
  }, events)
}
async function start(page, ...events) {
  await chat(page,'A')
  await page.evaluate(() => {
    const s = window.probe
    s.answers = []
    s.grants = []
    const send = bucket => (...args) => {
      bucket.push(args)
      if (s.behavior === 'throw') throw new Error('test failure')
      if (s.behavior === 'pending') return new Promise(resolve => { window.complete = resolve })
      return s.behavior
    }
    window.api.agent.approve = send(s.grants)
    window.api.agent.answer = send(s.answers)
  })
  const input = page.locator('.composer-input')
  await input.fill('Проверь галерею')
  await input.press('Enter')
  await page.waitForFunction(() => window.probe.calls[0])
  await emit(page, ...events)
}
const behavior = (page, value) => page.evaluate(v => { window.probe.behavior = v }, value)
const settings = page => page.evaluate(() => JSON.parse(localStorage.getItem('zipply_app_settings_v1') || '{}'))
async function trust(page) {
  await page.locator('.approval-btn-trust').click()
  await page.locator(confirm).waitFor()
}

renderer('one-way approvals show dispatch only and never grant twice, including after reload', async page => {
  await start(page, approval, approval)
  assert.equal(await page.locator('.approval-card').count(), 1)
  await page.locator('.approval-btn-approve').click()
  await emit(page, approval)
  assert.equal(await page.locator('.approval-card').getAttribute('data-status'),'sent')
  assert.equal(await page.locator('.approval-card-status').innerText(),'Решение отправлено')
  assert.equal(await page.evaluate(() => window.probe.grants.length), 1)
  assert.equal((await settings(page)).trustedFolders?.length || 0, 0)
  await emit(page, question, {type:'done'})
  await page.waitForFunction(() => sessionStorage.getItem('saved-A')?.includes('Решение отправлено'))
  await page.reload()
  await chat(page,'A')
  assert.match((await page.locator('.decision-history').first().innerText()), /Решение отправлено/)
  assert.equal(await page.locator('.approval-card, .decision-history button').count(), 0)
  assert.equal(await page.evaluate(() => window.probe.calls.length), 0)
})

renderer('persistent trust requires an extra decision and ignores a late acknowledgement after cancellation', async page => {
  await start(page, approval)
  await trust(page)
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Отмена')
  assert.equal(await page.locator('.decision-dialog code').innerText(), approval.cwd)
  await page.keyboard.press('Escape')
  assert.equal(await page.evaluate(() => window.probe.grants.length), 0)
  await behavior(page, 'pending')
  await trust(page)
  await page.locator(confirm).click()
  await page.waitForFunction(() => window.complete)
  assert.equal(await page.locator('.approval-btn-approve').isDisabled(), true)
  await page.locator('.approval-btn-approve').evaluate(n=>n.click())
  await emit(page,{type:'approval_cancelled',approvalId:'p1'})
  await page.evaluate(() => window.complete(true))
  assert.equal(await page.evaluate(() => window.probe.grants.length), 1)
  assert.equal((await settings(page)).trustedFolders?.length || 0, 0)
  assert.equal(await page.locator('.approval-card').getAttribute('data-status'),'cancelled')
})

renderer('negative and failed grants remain retryable and persist only the approved folder', async page => {
  await start(page, approval)
  for (const value of [false,'throw']) {
    await behavior(page,value)
    await trust(page)
    await page.locator(confirm).click()
    await page.locator('.decision-error').waitFor()
    assert.equal((await settings(page)).trustedFolders?.length || 0, 0)
    assert.equal(await page.locator('.approval-card').getAttribute('data-status'),'pending')
  }
  await behavior(page,{accepted:true})
  await trust(page)
  await page.locator(confirm).click()
  await page.locator('.approval-card[data-status="approved"]').waitFor()
  assert.deepEqual((await settings(page)).trustedFolders, [approval.cwd])
  assert.equal(await page.evaluate(() => window.probe.grants.length), 3)
})

renderer('a ready answer submits once from the keyboard, with skip above and custom submit inside the field', async page => {
  await start(page, question)
  const card = page.locator('.question-card[data-question-id="q1"]')
  const skip = card.getByRole('button', {name:'Пропустить'})
  const submit = card.getByRole('button', {name:'Ответить'})
  const option = card.getByRole('button', {name:'Только фотографии'})
  assert.ok(await submit.isDisabled())
  const prompt = await card.locator('.question-item-prompt').boundingBox()
  const skipBox = await skip.boundingBox()
  assert.ok(skipBox.x > prompt.x && Math.abs(skipBox.y - prompt.y) < 2)
  const field = await card.locator('.question-answer').boundingBox()
  const send = await submit.boundingBox()
  assert.ok(send.x + send.width <= field.x + field.width && send.y >= field.y && send.y + send.height <= field.y + field.height)
  await behavior(page, 'pending')
  await option.press('Enter')
  await page.waitForFunction(() => window.complete)
  assert.ok(await option.isDisabled())
  assert.equal(await card.getByRole('status').first().innerText(),'Отправляем…')
  await emit(page, {...question, questionId:'q2'})
  await page.evaluate(() => window.complete(true))
  await card.locator('.question-card-toggle').waitFor()
  assert.ok(await page.locator('[data-question-id="q2"] .question-option-btn').first().evaluate(n=>n===document.activeElement))
  assert.deepEqual(await page.evaluate(() => window.probe.answers.map(args => args.slice(1))), [['q1', 'Только фотографии']])
})

renderer('UTF-16 answer limit, composition, failed submission, retry and reload keep exactly one answer', async page => {
  await start(page, question, question)
  const input = page.locator('.question-custom-input')
  const submit = page.locator('.question-card .approval-btn-approve')
  for (const length of [3999,4000,4001]) {
    await input.fill('🫧' + 'x'.repeat(length - 2))
    assert.equal(await submit.isEnabled(), length <= 4000)
  }
  await input.press('Enter')
  assert.equal(await page.evaluate(()=>window.probe.answers.length), 0)
  assert.match(await page.locator('.question-limit').innerText(), /4000/)
  await input.fill('Мой ответ')
  await input.evaluate(n=>n.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true})))
  assert.equal(await page.evaluate(()=>window.probe.answers.length), 0)
  await behavior(page,{accepted:false, error:'Повторите отправку'})
  await input.press('Enter')
  assert.equal(await page.locator('.decision-error').innerText(), 'Повторите отправку')
  assert.equal(await input.inputValue(),'Мой ответ')
  await behavior(page,true)
  await submit.click()
  await emit(page,{type:'done'})
  await page.waitForFunction(()=>sessionStorage.getItem('saved-A')?.includes('Мой ответ'))
  await page.reload()
  await chat(page,'A')
  await page.locator('.decision-history summary').click()
  assert.equal(await page.locator('.decision-history p').last().innerText(),'Мой ответ')
  assert.equal(await page.locator('.question-custom-input').count(),0)
})

renderer('restored questions keep their layout, wrap long answers and stay read-only', async page => {
  const answer = 'exports/' + 'long_directory_name_'.repeat(12) + 'report.csv'
  await start(page, {type:'question_request',questionId:'batch',questions:[
    {question:'Какой формат нужен?',options:['CSV','PDF']},
    {question:'Куда сохранить отчёт?',options:[answer,'Документы']}
  ]})
  const card = page.locator('.question-card')
  await card.getByRole('button',{name:'CSV',exact:true}).click()
  await card.locator('.question-item').last().locator('.question-option-btn').first().click()
  await card.locator('.question-card-toggle').click()
  const live = await card.locator('.question-summary-item').allTextContents()
  await emit(page,{type:'done'})
  await page.waitForFunction(()=>sessionStorage.getItem('saved-A')?.includes('report.csv'))
  await page.reload()
  await chat(page,'A')
  await page.setViewportSize({width:360,height:720})
  await page.locator('#sidebar-backdrop').waitFor()
  await page.keyboard.press('Escape')
  await page.locator('#sidebar-backdrop').waitFor({state:'hidden'})
  const history=page.locator('.decision-history')
  const summary=history.locator('summary')
  assert.equal(await summary.locator('.approval-card-status').innerText(),'Отправлено')
  assert.ok(await summary.evaluate(el => {
    const title=el.querySelector('.approval-card-title').getBoundingClientRect()
    return el.querySelector('.approval-card-status').getBoundingClientRect().left > title.right
  }))
  await summary.press('Enter')
  await history.locator('.question-summary-answer').last().waitFor()
  assert.deepEqual(await history.locator('.question-summary-item').allTextContents(),live)
  assert.equal(await history.locator('.question-summary-answer').last().innerText(),answer)
  assert.ok(await history.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth))
  assert.equal(await history.locator('button,input').count(),0)
})

renderer('a steer is bound to the exact pending decisions and preserves the draft until confirmed', async page => {
  await start(page, approval, question)
  const field = page.locator('.composer-input')
  await field.fill('Проверь только фотографии')
  await page.locator('.question-custom-input').fill('Отложенный ответ')
  await field.press('Enter')
  await page.locator(confirm).waitFor()
  await page.keyboard.press('Escape')
  // Native Escape clears [open] before the close event resolves the pending decision.
  await page.locator('.decision-dialog').waitFor({ state: 'detached' })
  assert.equal(await page.locator('.question-custom-input').inputValue(), 'Отложенный ответ')
  assert.equal(await page.evaluate(() => window.probe.steer.length), 0)
  await field.press('Enter')
  await page.locator(confirm).waitFor()
  await emit(page, {...approval, approvalId:'p2'})
  await page.locator(confirm).waitFor({state:'detached'})
  assert.equal(await field.innerText(),'Проверь только фотографии')
  assert.equal(await page.evaluate(() => window.probe.steer.length), 0)
  await field.press('Enter')
  await page.locator(confirm).click()
  await page.waitForFunction(() => window.probe.steer.length)
  assert.equal(await page.evaluate(() => window.probe.steer.length), 1)
  assert.equal(await page.locator('.approval-card[data-status="cancelled"]').count(),3)
  assert.equal(await page.evaluate(() => window.probe.grants.length + window.probe.answers.length),0)
})

renderer('an interrupted request is shown as unknown after relaunch without executing a command', async page => {
  await start(page, approval)
  await page.waitForFunction(() => sessionStorage.getItem('saved-A')?.includes('Ожидает решения'))
  await page.reload()
  await chat(page,'A')
  assert.match(await page.locator('.decision-history').innerText(),/Результат неизвестен/)
  assert.equal(await page.locator('.approval-card, .decision-history button').count(),0)
  assert.equal(await page.evaluate(()=>window.probe.calls.length),0)
})

renderer('question markers keep the option name and reflect changes to a batch answer', async page => {
  await start(page, {type:'question_request', questionId:'batch', questions:[
    {question:'Какие файлы?', options:['Все','Только фотографии']},
    {question:'Куда сохранить?', options:['В проект','В загрузки']}
  ]})
  const item = page.locator('.question-item').first()
  const answer = item.getByRole('button',{name:'Только фотографии',exact:true})
  await answer.click()
  assert.equal(await answer.getAttribute('aria-pressed'),'true')
  assert.ok(await answer.locator('.icon-complete').isVisible())
  await item.getByRole('textbox').fill('Документы')
  assert.equal(await answer.getAttribute('aria-pressed'),'false')
  assert.ok(await answer.locator('.icon-complete').isHidden())
  assert.equal(await page.evaluate(()=>window.probe.answers.length),0)
})

renderer('context and access panels slide up with a fade and respect reduced motion', async page => {
  const panels = [['context','context-details'], ['access','access-menu']]
  for (const [trigger, panel] of panels) {
    const id = '#composer-' + panel
    const button = page.locator('#composer-' + trigger + '-trigger')
    const { from, transitions } = await button.evaluate(btn => {
      const menu = document.getElementById(btn.getAttribute('aria-controls'))
      const from = new DOMMatrix(getComputedStyle(menu).transform).m42
      btn.click()
      return { from, transitions: menu.getAnimations().map(anim => anim.transitionProperty).sort() }
    })
    assert.ok(from > 0, trigger)
    assert.deepEqual(transitions, ['opacity','transform'])
    await page.waitForFunction(sel => getComputedStyle(document.querySelector(sel)).opacity === '1', id)
    await page.keyboard.press('Escape')
    await page.locator(id).waitFor({state:'hidden'})
    assert.ok(await page.locator(id).evaluate(node => node.inert))
  }
  await page.emulateMedia({reducedMotion:'reduce'})
  for (const [trigger, panel] of panels) {
    await page.locator('#composer-' + trigger + '-trigger').evaluate(btn => btn.click())
    assert.deepEqual(await page.locator('#composer-' + panel).evaluate(menu => [
      getComputedStyle(menu).opacity, getComputedStyle(menu).transform, menu.getAnimations().length
    ]), ['1','none',0])
    await page.keyboard.press('Escape')
  }
}, {reducedMotion:'no-preference'})

renderer('switching to unrestricted access requires a decision for every chat', async page => {
  const trigger = page.locator('#composer-access-trigger')
  await trigger.click()
  await page.locator('[data-access-mode="unrestricted"]').click()
  assert.match(await page.locator('.decision-dialog p').innerText(),/всех чатах/)
  await page.keyboard.press('Escape')
  assert.equal(await trigger.getAttribute('data-access-mode'),'confirm')
  assert.notEqual((await settings(page)).accessMode,'unrestricted')
  await trigger.click()
  await page.locator('[data-access-mode="unrestricted"]').click()
  await page.locator(confirm).click()
  await page.waitForFunction(() => document.querySelector('#composer-access-trigger').dataset.accessMode === 'unrestricted')
  assert.equal((await settings(page)).accessMode,'unrestricted')
})
