const assert = require('node:assert/strict')
const { renderer, chat } = require('./renderer-fixture.cjs')

function bridge() {
  const { api, probe } = window
  probe.requests = []
  probe.installs = 0
  probe.scale = []
  probe.revealed = 0
  probe.ready = {
    currentVersion:'1', latestVersion:'2', downloadUrl:'https://example.com/app', status:'ready',
    installMode:'restart', autoDownload:false, autoInstallOnQuit:true, channel:'stable'
  }
  api.onWindowLeave = fn => { window.leave = kind => fn(kind, () => { probe.revealed++ }) }
  api.onWindowCommand = fn => { window.command = fn }
  api.setInterfaceScale = value => probe.scale.push(value)
  api.close = () => { probe.closed = true }
  api.updates = {
    getState:async () => probe.ready,
    onStateChanged(fn) { probe.requests.push(fn) },
    installAndRestart: async () => { probe.installs++; return {ok:false, error:'Повторите попытку'} },
    setPreferences: patch => new Promise((resolve,reject) => {
      window.savePreference = success => {
        if (success) resolve({...probe.ready,...patch})
        else reject(new Error('fail'))
      }
    })
  }
}
async function boot(page) {
  await page.addInitScript(bridge)
  await page.reload()
  await chat(page,'B')
}
const preferences = async page => {
  await page.evaluate(()=>window.command('preferences'))
  await page.locator('#settings-tab-data').click()
}
async function busy(page) {
  await page.locator('.composer-input').fill('Работа')
  await page.locator('.composer-input').press('Enter')
  await page.waitForFunction(()=>window.probe.calls[0]?.sessionId==='B')
  await chat(page,'A')
}
const warning = page=>page.locator('.decision-dialog[open]')
const command = (page,id)=>page.evaluate(name=>window.command(name),id)
const startLeave = page=>page.evaluate(()=>{window.decision=window.leave('quit')})
const complete = page=>page.evaluate(()=>window.decision)

renderer('preflight flushes the current draft synchronously and never cancels a task in the background', async page=>{
  await boot(page)
  const input = page.locator('.composer-input')
  await input.fill('Не потерять')
  assert.equal(await page.evaluate(()=>window.leave('close')),true)
  assert.ok(await page.evaluate(()=>localStorage.getItem('zipply_composer_drafts_v1').includes('Не потерять')))
  await busy(page)
  await startLeave(page)
  await warning(page).waitFor()
  assert.match(await warning(page).textContent(),/запрос/)
  assert.equal(await page.evaluate(()=>window.leave('quit')),false)
  assert.equal(await page.evaluate(()=>window.probe.revealed),1)
  await page.keyboard.press('Escape')
  assert.equal(await complete(page),false)
  assert.deepEqual(await page.evaluate(()=>window.probe.cancel),[])
  await startLeave(page)
  await warning(page).locator('.decision-danger').click()
  assert.equal(await complete(page),true)
})

renderer('failed draft storage warns and a successful retry removes the warning',async page=>{
  await boot(page)
  await page.evaluate(()=>{
    const write=Storage.prototype.setItem
    Storage.prototype.setItem=function(k,v){
      if(k==='zipply_composer_drafts_v1') throw Error('quota')
      write.call(this,k,v)
    }
    window.repair=()=>{Storage.prototype.setItem=write}
  })
  await page.locator('.composer-input').fill('Моя запись')
  await startLeave(page)
  await warning(page).waitFor()
  assert.match(await warning(page).textContent(),/черновик/)
  await command(page,'close-current')
  assert.equal(await complete(page),false)
  await page.evaluate(()=>window.repair())
  assert.equal(await page.evaluate(()=>window.leave('quit')),true)
  assert.ok(await page.evaluate(()=>localStorage.getItem('zipply_composer_drafts_v1').includes('Моя запись')))
})

renderer('window commands open one layer, restore keyboard focus and reuse the scale preference',async page=>{
  await boot(page)
  await command(page,'find-chat')
  await page.locator('#task-query').waitFor()
  await page.keyboard.press('Escape')
  await command(page,'new-project')
  await page.locator('#sidebar-project-creator').waitFor()
  await command(page,'close-current')
  assert.equal(await page.locator('#sidebar-project-creator').isVisible(),false)
  await preferences(page)
  await command(page,'zoom-in')
  await command(page,'zoom-reset')
  assert.deepEqual(await page.evaluate(()=>window.probe.scale),[110,100])
  await command(page,'close-current')
  await page.locator('#settings-workspace').waitFor({state:'hidden'})
  assert.equal(await page.evaluate(()=>window.probe.closed),undefined)
  await command(page,'shortcuts')
  await page.locator('.shortcuts-dialog').waitFor()
  await command(page,'close-current')
  await command(page,'close-current')
  assert.equal(await page.evaluate(()=>window.probe.closed),true)
})

renderer('both update actions respect busy tasks, cancellation, stale versions and installation failure', async page=>{
  await boot(page)
  await busy(page)
  await page.locator('#update-banner-action').click()
  await warning(page).waitFor()
  await page.keyboard.press('Escape')
  await warning(page).waitFor({state:'hidden'})
  assert.equal(await page.evaluate(()=>window.probe.installs),0)
  await preferences(page)
  const button = page.locator('#settings-update-download')
  await button.click()
  await warning(page).waitFor()
  await page.evaluate(()=>window.probe.requests.forEach(fn=>fn({...window.probe.ready, latestVersion:'3'})))
  await warning(page).locator('.decision-danger').click()
  await page.locator('.settings-status').filter({hasText:'изменилось'}).waitFor()
  assert.equal(await page.evaluate(()=>window.probe.installs),0)
  await button.click()
  await warning(page).locator('.decision-danger').click()
  await page.locator('.settings-status').filter({hasText:'Повторите попытку'}).waitFor()
  assert.equal(await page.evaluate(()=>window.probe.installs),1)
})

renderer('update switches keep confirmed values until an acknowledged save and recover on failure', async page=>{
  await boot(page)
  await preferences(page)
  const auto = page.locator('#settings-update-auto-download')
  await auto.click()
  assert.equal(await auto.getAttribute('aria-checked'),'false')
  assert.equal(await auto.isDisabled(),true)
  await page.evaluate(()=>window.savePreference(false))
  await page.locator('.settings-status').filter({hasText:'Не удалось'}).waitFor()
  assert.equal(await auto.isEnabled(),true)
  assert.equal(await auto.getAttribute('aria-checked'),'false')
  await auto.click()
  await page.evaluate(()=>window.savePreference(true))
  assert.equal(await auto.getAttribute('aria-checked'),'true')
})

renderer('credentials are concealed across tab changes, but their unsaved value survives suspension',async page=>{
  await boot(page)
  await preferences(page)
  await page.locator('#settings-tab-telegram').click()
  const token=page.locator('#settings-telegram-token')
  await token.fill('only-simulated')
  await page.locator('[data-secret-for=settings-telegram-token]').click()
  assert.equal(await token.getAttribute('type'),'text')
  assert.equal(await page.locator('.composer-input').isVisible(),false)
  await command(page,'find-chat')
  await page.locator('#task-query').waitFor()
  await page.keyboard.press('Escape')
  await page.locator('.composer-input').click()
  assert.equal(await token.getAttribute('type'),'password')
  await command(page,'preferences')
  await page.locator('#settings-tab-telegram').click()
  assert.equal(await token.inputValue(),'only-simulated')
  await page.locator('[data-secret-for=settings-telegram-token]').click()
  await page.locator('#settings-tab-themes').click()
  assert.equal(await token.getAttribute('type'),'password')
})

function statusBridge() {
  const state = window.statusData = {
    mode:'degraded',reachable:true,blockRequests:false,services:[{label:'Загрузка',status:'degraded'}],
    message:'Возможны задержки.',announcements:[],checkedAt:1,attemptedAt:2
  }
  const listeners = new Set()
  window.sendStatus = data => listeners.forEach(fn=>fn({...state,...data}))
  window.api.status = {
    getState:async()=>state,
    refresh:()=>new Promise((resolve,reject)=>{
      window.finishRefresh=()=>resolve(state)
      window.failRefresh=()=>reject(Error('private diagnostic'))
    }),
    onStateChanged(fn){listeners.add(fn);return()=>listeners.delete(fn)}
  }
}
async function notices(page){
  await page.addInitScript({ content:'('+bridge.toString()+')();('+statusBridge.toString()+')()' })
  await page.reload()
  await page.locator('#app-status-bar-trigger').waitFor()
}

renderer('simultaneous release and service notices respect the title row, traffic lights, caption and viewport',async page=>{
  await page.evaluate(()=>localStorage.setItem('zipply_theme_v1','system'))
  await notices(page)
  for(const [width,height] of [[1200,780],[820,680],[565,600],[320,340]]){
    await page.setViewportSize({width,height})
    const bar=page.locator('#app-status-bar'),update=page.locator('#update-banner')
    const bounds = await Promise.all([bar,update,page.locator('#chat-status-pill'),page.locator('#window-close')].map(n=>n.boundingBox()))
    const [a,b,title,close]=bounds
    assert.ok(bounds.every(x=>x && x.x>=0 && x.x+x.width<=width))
    assert.ok(a.x+a.width<=b.x || a.y+a.height<=b.y)
    assert.ok(a.y+a.height<=title.y)
    assert.ok(b.x+b.width<=title.x || b.y>=title.y+title.height || b.y+b.height<=title.y)
    assert.ok(b.x+b.width<=close.x || b.y+b.height<=close.y || b.y>=close.y+close.height)
    await page.locator('#window-close').click({trial:true})
    await page.locator('#chat-status-pill').click({trial:true})
    // The release title shows project details on hover, over the second row.
    await page.keyboard.press('Escape')
    await page.mouse.move(2,height-10)
    await page.locator('#update-banner-action').click({trial:true})
  }
  await page.evaluate(()=>probe.requests.forEach(send=>send({...probe.ready, releaseNotes:'## Обновление'})))
  await page.locator('#update-banner-action').click()
  assert.equal(await page.locator('.update-dialog-title').evaluate(n=>getComputedStyle(n).color),'rgb(22, 22, 22)')
  await page.keyboard.press('Escape')
  await page.locator('#update-banner-dismiss').click()
  assert.ok(await page.locator('#update-banner').isHidden())
},{colorScheme:'light'})

renderer('the release banner follows the space left by the file panel and both sidebars', async page => {
  await boot(page)
  await page.evaluate(() => probe.requests.forEach(send => send({
    ...probe.ready, status: 'available', latestVersion: '0.2.9.6', downloadUrl: null,
    releaseUrl: 'https://example.com/download'
  })))
  const work = page.locator('#window-workspace')
  const sidebar = page.locator('#sidebar-workspace')
  await page.setViewportSize({width:1000, height:700})
  if (await sidebar.getAttribute('aria-expanded') === 'true') await sidebar.click()
  await work.click()
  await page.locator('[data-workspace-kind=files]').click()
  for (const width of [1000, 860, 1100, 1400, 1000]) {
    await page.setViewportSize({width,height:700})
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const [notice, title, frame, nav] = await Promise.all(['#update-banner','#chat-status-pill','.workspace-frame','.sidebar-sections']
      .map(selector => page.locator(selector).boundingBox()))
    assert.ok(notice.x + notice.width + 6 <= title.x || notice.y >= title.y + title.height + 4)
    assert.ok(notice.x + notice.width <= frame.x)
    assert.ok(notice.x >= nav.x + nav.width || notice.y >= nav.y + nav.height)
    assert.equal(await page.locator('#update-banner-subtitle').evaluate(el => el.scrollWidth <= el.clientWidth + 1),true)
    await page.locator('#update-banner-action').click({trial:true})
    await sidebar.click()
  }
  await page.locator('#update-banner-dismiss').click()
  assert.ok(await page.locator('#update-banner').isHidden())
})

renderer('service dialog can retry after failure, ignores stale replies and rejects malformed announcement actions',async page=>{
  await notices(page)
  await page.locator('#app-status-bar-trigger').click()
  const retry=page.locator('#app-status-dialog-refresh')
  await retry.click()
  assert.ok(await retry.isDisabled())
  await page.evaluate(()=>failRefresh())
  const message=page.locator('#app-status-dialog .app-status-failure')
  await message.waitFor()
  assert.doesNotMatch(await message.innerText(),/private/)
  await retry.click()
  await page.evaluate(()=>{
    sendStatus({mode:'operational',title:'Всё работает',announcements:[
      {id:'notice',title:'Обновление',ctaLabel:'Подробнее',ctaUrl:'file:///server',dismissible:true}
    ]})
    finishRefresh()
  })
  assert.equal(await page.locator('#app-status-dialog-title').innerText(),'Всё работает')
  await page.keyboard.press('Escape')
  assert.ok(await page.locator('#app-status-bar-cta').isHidden())
  await page.locator('#app-status-bar-dismiss').click()
  assert.ok(await page.locator('#app-status-bar').isHidden())
})

renderer('a background save can be retried without resending the turn or changing the visible draft', async page=>{
  await boot(page)
  await page.evaluate(()=>{
    const workspace = window.api.workspace
    const save = workspace.saveSession
    window.probe.attempts = []
    workspace.saveSession = async session=>{
      if(session.id!=='B') return save(session)
      if(!window.recovering) return {success:false, error:'disk offline'}
      window.probe.attempts.push(session.id)
      await new Promise(resolve=>{ window.completeRetry = resolve })
      return save(session)
    }
  })
  await busy(page)
  const input = page.locator('.composer-input')
  await input.fill('Не отправлять')
  await page.evaluate(()=>{
    const { requestId } = window.probe.calls[0]
    window.emitToRenderer({type:'token',requestId,content:'Сделано'})
    window.emitToRenderer({type:'done',requestId})
  })
  const notice = page.locator('.chat-persistence-notice')
  const retry = notice.getByRole('button',{name:'Повторить'})
  await retry.waitFor()
  assert.match(await notice.innerText(),/Test B/)
  const row = page.locator('[data-chat-id=B] .sidebar-chat-button')
  await page.waitForFunction(()=>document.querySelector('[data-chat-id=B] .sidebar-chat-button')?.ariaLabel.includes('не сохранён'))
  await page.evaluate(()=>{window.recovering=true})
  await retry.press('Enter')
  await page.keyboard.press('Enter')
  assert.equal(await notice.locator('button').getAttribute('aria-disabled'),'true')
  assert.deepEqual(await page.evaluate(()=>window.probe.attempts),['B'])
  await page.evaluate(()=>window.completeRetry())
  await notice.waitFor({state:'detached'})
  assert.doesNotMatch(await row.getAttribute('aria-label'), /не сохранён/)
  assert.equal(await input.textContent(),'Не отправлять')
  assert.equal(await page.locator('.sidebar-chat-button[aria-current=true]').innerText().then(s=>s.includes('Test A')),true)
  assert.equal(await page.evaluate(()=>window.probe.calls.length),1)
  assert.ok(await page.evaluate(()=>JSON.parse(sessionStorage.getItem('saved-B')).messages.some(m=>m.content==='Сделано')))
})
