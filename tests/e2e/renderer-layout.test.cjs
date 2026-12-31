const {renderer, chat, systemTheme} = require('./renderer-fixture.cjs')
const assert = require('node:assert/strict')

const widths = [256, 285, 290, 291, 300, 320, 380, 400, 401, 470, 471, 500, 501, 580, 581, 607, 608, 609,
  679, 680, 681, 699, 700, 721, 740, 786, 823, 824, 825, 975, 1000, 1087, 1088, 1089, 1240, 1280, 1440, 1920]

async function measure(page, width) {
  await page.setViewportSize({width, height: width <= 290 ? 240 : 610})
  return page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const issues = []
    const modal = document.body.hasAttribute('data-work-open') && innerWidth < 630
    const visible = [...document.querySelectorAll([
      '.composer-field > button', '.composer-input', '.composer-meta button', '.chat-status-pill',
      '#sidebar-workspace', '.window-controls button', '.workspace-add-tab', '.workspace-tab[aria-selected=true]'
    ].join(','))].filter(el => el.checkVisibility({opacityProperty:true}) && el.getBoundingClientRect().width &&
       !el.closest('[inert]') && !(modal && el.closest('.composer, .chat-status')) )
    const name = el => el?.id || el?.classList[0]
    for (const [i, node] of visible.entries()) {
      const r = node.getBoundingClientRect()
      if (r.x < -1 || r.y < -1 || r.bottom > innerHeight + 1 || r.right > innerWidth + 1)
        issues.push('cut: ' + name(node))
      const target = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
      if (!node.contains(target)) issues.push(name(node) + ' covered by ' + name(target))
      for (const next of visible.slice(i+1)) {
        const b = next.getBoundingClientRect()
        if (Math.min(b.right,r.right) - Math.max(b.x,r.x) > 1 && Math.min(b.bottom,r.bottom) - Math.max(b.y,r.y) > 1)
          issues.push(name(node) + ' overlaps ' + name(next))
      }
    }
    const root = document.body
    if (root.scrollWidth > innerWidth + 1) issues.push('overflow: ' + root.scrollWidth)
    const sheet = !document.querySelector('#workspace-backdrop').hidden
    if (!sheet) {
      const t = document.querySelector('.chat-status-title').getBoundingClientRect()
      if (t.width < 1) issues.push('title: ' + t.width)
      if (document.querySelector('.composer-input').getBoundingClientRect().width < 80) issues.push('input')
    }
    if (root.hasAttribute('data-work-open') && !visible.some(el=>el.matches('.workspace-tab[aria-selected="true"]')))
      issues.push('missing active tab')
    return {issues, sheet, open:root.hasAttribute('data-sidebar-open')}
  })
}

for (const platform of ['darwin','win32']) {
  renderer('layout boundaries and hit targets with long task names, platform metrics ' + platform, async page => {
    await page.addInitScript(platform=>{ window.api.platform = platform }, platform)
    await page.evaluate(() => sessionStorage.setItem('saved-A', JSON.stringify({
      id:'A', createdAt:2, updatedAt:5, folderPath:'C:\\Только тесты\\Заметки — шаг 2',
      title:'Подключение и проверка модуля «LongProjectName» '.repeat(5),
      messages:[{role:'assistant',id:'msg',content:'Ответ'}]
    })))
    await page.reload()
    await chat(page,'A')
    assert.equal(await page.locator('html').getAttribute('data-platform'), platform)
    await page.locator('.composer-input').fill('Измени оформление')
    await page.mouse.move(2, 2)
    await page.locator('#sidebar-workspace').click()
    for (const work of [false, true]) {
      if (work) {
        await page.locator('#window-workspace').click()
        await page.locator('.workspace-card-picker button').filter({hasText:'Субагенты'}).first().click()
        await page.mouse.move(3,3)
      }
      const failures = []
      for (const w of widths) {
        const {issues,sheet,open} = await measure(page,w)
        if (sheet !== (work && w < 630)) issues.push('wrong sheet mode')
        if (open) issues.push('sidebar unexpectedly reopened')
        if (issues.length) failures.push({w,issues})
      }
      assert.deepEqual(failures,[])
    }
  }, {colorScheme: platform === 'darwin' ? 'light' : 'dark'})
}

renderer('a drawer contains focus, including search, and its dismissal returns to the opener', async page=>{
  await chat(page,'A')
  await page.setViewportSize({width:540,height:540})
  await page.locator('#sidebar-backdrop').waitFor()
  const toggle = page.locator('#sidebar-workspace')
  const active = () => page.evaluate(() => document.activeElement?.id)
  await toggle.focus()
  await page.locator('.composer-input').evaluate(node => node.focus())
  assert.equal(await active(), 'sidebar-workspace')
  await page.keyboard.press('Shift+Tab')
  assert.equal(await active(),'sidebar-profile')
  await page.keyboard.press('Tab')
  assert.equal(await active(), 'sidebar-workspace')
  await page.keyboard.press('Control+k')
  assert.equal(await active(),'task-query')
  await page.keyboard.press('Escape')
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
  await page.keyboard.press('Escape')
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(await active(), 'sidebar-workspace')
  await page.locator('.composer-input').fill('Можно продолжить')
  await page.locator('#window-workspace').click()
  await page.locator('#workspace-backdrop').waitFor()
  await page.locator('#window-workspace').focus()
  await page.keyboard.press('Control+k')
  assert.equal(await active(),'task-query')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  assert.equal(await active(),'sidebar-workspace')
  assert.equal(await page.locator('#window-workspace').getAttribute('aria-expanded'), 'false')
  assert.equal(await page.locator('.composer-input').textContent(),'Можно продолжить')
})

// Sample rendered pixels, including fractional CSS strokes at 2x. A second
// highlight, shadow blur or heavier border is visible in the neighboring samples.
async function borders(page) {
  const png = await page.screenshot()
  return page.evaluate(async data => {
    const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0))
    const image = await createImageBitmap(new Blob([bytes], {type:'image/png'}))
    const ctx = new OffscreenCanvas(image.width,image.height).getContext('2d',{willReadFrequently:true})
    ctx.drawImage(image, 0, 0)
    image.close()
    const sample = s => {
      const r = document.querySelector(s).getBoundingClientRect()
      const x = Math.round((r.x + r.width / 2) * devicePixelRatio)
      const top = Math.round(r.y * devicePixelRatio)
      const bottom = Math.round(r.bottom * devicePixelRatio) - 1
      return [top,bottom].map((y,i)=>[-1,0,1,2].map(dy=>ctx.getImageData(x,y+(i?-dy:dy),1,1).data[0]))
    }
    return ['.composer-field','.chat-status-pill','.composer-add','.composer-mic','.composer-file'].map(sample)
  },png.toString('base64'))
}

for(const scale of [1,2]) {
  renderer('chat field and title are borderless and preserve attachment edges at '+scale+'x', async page => {
    await chat(page,'A')
    assert.ok(await page.locator('.composer-send').isDisabled())
    await page.evaluate(() => {
      window.api.workspace.saveAttachment = async (_, name, bytes) => ({attachment:{
        id: 'data', name, path: '.zipply/uploads/00000001-1111-1111-1111-111111111111.md',
        kind:'text', size:bytes.byteLength
      }})
    })
    await page.locator('#composer-file-input').setInputFiles({
      name:'Сценарии.md', mimeType:'text/markdown', buffer:Buffer.from('Пример')
    })
    await page.locator('.composer-file[data-status="ready"]').waitFor()
    await page.mouse.move(0,0)
    const expected = [[16,36,36,36], [16,33,33,33],
      [36,36,36,36], [36,36,36,36], [36,28,28,28]]
    const samples = await borders(page)
    for (const [i, edges] of samples.entries()) for (const side of edges) {
      for (const [j, value] of side.entries())
        assert.ok(Math.abs(value - expected[i][j]) <= 1, JSON.stringify(samples))
    }
    await page.locator('.composer-input').fill('Действие')
    const color = el=>getComputedStyle(el).backgroundColor
    assert.equal(await page.locator('.composer-send').evaluate(color),'rgb(10, 132, 255)')
    await systemTheme(page)
    await page.emulateMedia({ colorScheme:'light' })
    await page.waitForFunction(()=>document.documentElement.dataset.scheme==='light')
    assert.equal(await page.locator('.composer-field').evaluate(color),'rgb(238, 238, 238)')
    await page.emulateMedia({ contrast:'more' })
    await page.waitForFunction(()=>document.documentElement.hasAttribute('data-contrast'))
    assert.ok((await borders(page))[0].every(side=>side[1]<180))
    await page.emulateMedia({ colorScheme:'dark', contrast:'no-preference' })
    await page.waitForFunction(()=>!document.documentElement.hasAttribute('data-contrast'))
  }, {deviceScaleFactor:scale,viewport:{width:980,height:600}})
}

renderer('Tab shows focus on the field and the project row, a pointer clears only the keyboard ring', async page=>{
  await chat(page,'B')
  const field = page.locator('.composer-field')
  const input = page.locator('.composer-input')
  const ring = () => field.evaluate(n=>{
    const css = getComputedStyle(n)
    return css.outlineStyle === 'none' ? '0px' : css.outlineWidth
  })
  await input.click()
  assert.equal(await ring(),'0px')
  await page.keyboard.press('Shift+Tab')
  assert.ok(await page.locator('.composer-add:focus').isVisible())
  await page.keyboard.press('Tab')
  assert.ok(await input.evaluate(n=>document.activeElement===n))
  assert.equal(await ring(),'2px')
  await input.click()
  assert.equal(await ring(),'0px')
  const row = page.locator('[data-chat-id=B] .sidebar-chat-button')
  const fill = () => row.evaluate(n=>getComputedStyle(n).backgroundColor)
  await row.click()
  const pointer = await fill()
  assert.notEqual(pointer,'rgba(0, 0, 0, 0)')
  await row.focus()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Shift+Tab')
  assert.equal(await fill(),pointer)
  assert.equal(await row.evaluate(n=>getComputedStyle(n).outlineWidth),'2px')
})

renderer('reversing a panel transition preserves all title bar hit targets on every frame', async page=>{
  await chat(page,'B')
  const failures = await page.evaluate(async () => {
    const box = selector => document.querySelector(selector).getBoundingClientRect()
    const issues = []
    const frames = async delay => {
      document.querySelector('#window-workspace').click()
      const start = performance.now()
      do {
        const tools = box('#window-workspace')
        const title = box('.chat-status-pill')
        const left = box('#sidebar-workspace').right
        const caption = box('#window-minimize').left
        if (tools.right > caption + .5 || title.right > tools.left + .5 || left > title.left + .5)
          issues.push({left, title:[title.left, title.right], tools:[tools.left, tools.right], caption})
        await new Promise(resolve => requestAnimationFrame(resolve))
      } while (performance.now() - start < delay)
    }
    await frames(48)
    await frames(32)
    await frames(285)
    await frames(285)
    if (document.body.hasAttribute('data-work-open')) issues.push('workspace still open')
    return issues
  })
  assert.deepEqual(failures,[])
}, {reducedMotion:'no-preference'})

renderer('typing keeps the caret clear of both actions and does not move the send target', async page=>{
  await chat(page,'B')
  const input = page.locator('.composer-input')
  const send = page.locator('.composer-send')
  const mic = page.locator('.composer-mic')
  const rest = await mic.boundingBox()
  const sendRest = await send.boundingBox()
  assert.ok(await send.isDisabled())
  for (const text of ['Сообщение','', 'Вторая попытка']) await input.fill(text)
  await page.waitForFunction(()=>!document.querySelector('.composer-field').getAnimations({subtree:true})
    .some(a=>a.playState === 'running' && a instanceof CSSTransition))
  const ready = await send.boundingBox()
  const moved = await mic.boundingBox()
  const editor = await input.boundingBox()
  assert.equal(sendRest.x,ready.x)
  assert.equal(rest.x,moved.x)
  assert.ok(moved.x + moved.width < ready.x)
  assert.ok(editor.x + editor.width <= moved.x)
  await input.fill('')
  await page.waitForFunction(x=>document.querySelector('.composer-mic').getBoundingClientRect().x === x,rest.x)
  assert.ok(await send.isDisabled())
}, {reducedMotion:'no-preference'})

renderer('a narrow editor keeps the microphone in place and stop separate during a request', async page=>{
  await chat(page,'B')
  const input = page.locator('.composer-input')
  const mic = page.locator('.composer-mic')
  const send = page.locator('.composer-send')
  await page.locator('#sidebar-workspace').click()
  await page.setViewportSize({width:430,height:600})
  assert.ok(await mic.isVisible())
  const empty = await input.boundingBox()
  await input.fill('Обнови код')
  assert.ok(await send.isVisible())
  assert.equal(await mic.isVisible(),true)
  assert.equal((await input.boundingBox()).width,empty.width)
  await page.setViewportSize({width:610,height:600})
  assert.ok(await mic.isVisible())
  await page.setViewportSize({width:430,height:600})
  await send.click()
  await page.locator('.composer-send[data-stop]').waitFor()
  assert.ok(await mic.isVisible())
  await input.fill('Добавь тест')
  const stop = await page.locator('.composer-stop-extra').boundingBox()
  const draft = await input.boundingBox()
  assert.ok(stop && draft.x + draft.width <= stop.x)
  assert.ok(stop.x + stop.width < (await send.boundingBox()).x)
  assert.equal(await mic.isVisible(),false)
})

renderer('coarse pointers can reach the small composer symbols without changing the icon size', async page=>{
  await chat(page,'B')
  await page.locator('.composer-input').fill('Работа')
  for (const selector of ['.composer-add','.composer-mic','.composer-send']) {
    const found = await page.locator(selector).evaluate(node=>{
      const b = node.getBoundingClientRect()
      const cx = b.x + b.width / 2, cy = b.y + b.height / 2
      return [[-21,0],[21,0],[0,-21],[0,21]].every(([x,y])=>node.contains(document.elementFromPoint(cx+x,cy+y)))
    })
    assert.ok(found,selector)
  }
}, {hasTouch:true})

renderer('chat actions slide vertically as one unit and skip motion when requested', async page => {
  await chat(page, 'B')
  const sample = () => page.evaluate(() => {
    const field = document.querySelector('.composer-field').getBoundingClientRect()
    const pop = document.querySelector('#composer-actions')
    document.querySelector('.composer-add').click()
    const motion = pop.getAnimations().find(a => a.transitionProperty === '--composer-actions-offset')
    const duration = motion.effect.getTiming().duration
    const frames = [0, .5, .99].map(progress => {
      motion.currentTime = duration * progress
      const box = pop.getBoundingClientRect()
      return {
        offset: Math.round(box.y - field.y),
        aligned: box.x === field.x && box.width === field.width,
        opaque: getComputedStyle(pop).opacity === '1',
        movingRows: pop.querySelector('.composer-action-list').getAnimations({subtree:true}).length
      }
    })
    return {duration, frames}
  })
  const open = await sample()
  await page.waitForFunction(() => !document.querySelector('#composer-actions').getAnimations().length)
  const closed = await sample()
  assert.equal(open.duration, 380)
  assert.equal(closed.duration, 280)
  for (const f of [...open.frames, ...closed.frames]) {
    assert.ok(f.aligned && f.opaque)
    assert.equal(f.movingRows, 0)
  }
  assert.equal(open.frames[0].offset, 0)
  assert.ok(open.frames[1].offset < 0 && open.frames[1].offset > open.frames[2].offset)
  assert.equal(closed.frames[0].offset, -184)
  assert.ok(closed.frames[1].offset > -184 && closed.frames[1].offset < closed.frames[2].offset)
  await page.locator('#composer-actions').waitFor({ state:'hidden' })
  await page.emulateMedia({reducedMotion:'reduce'})
  await page.locator('.composer-add').click()
  assert.equal(await page.locator('#composer-actions').evaluate(n => n.getAnimations({subtree:true}).length), 0)
  await page.keyboard.press('Escape')
  assert.ok(await page.locator('.composer-add:focus').isVisible())
}, {reducedMotion:'no-preference'})

renderer('reply actions keep menu focus and reuse a request without clearing or sending the draft', async page => {
  await chat(page, 'B')
  const more = page.locator('[data-message-action=more]')
  await more.press('Enter')
  assert.equal(await more.getAttribute('aria-expanded'), 'true')
  await page.keyboard.press('Escape')
  assert.ok(await more.evaluate(el => document.activeElement === el))
  const input = page.locator('.composer-input')
  await input.fill('Черновик')
  await page.locator('[data-message-action=repeat]').click()
  assert.equal(await input.innerText(), 'Черновик\nQuestion B')
  assert.ok(await input.evaluate(el => document.activeElement === el))
  assert.equal(await page.locator('.chat-turn').count(), 1)
  assert.equal(await page.evaluate(() => window.probe.calls.length), 0)
})

renderer('documents and plan use their original rows and stay accessible when the tray fills', async page=>{
  await chat(page,'B')
  await page.evaluate(()=>{
    let count = 0
    window.api.workspace.saveAttachment = async (_,name,bytes)=>{
      const id = 'file-' + ++count
      return {attachment:{id,name,path:'.zipply/uploads/'+id+'.md',kind:'text',size:bytes.byteLength}}
    }
  })
  const add = names => page.locator('#composer-file-input').setInputFiles(names.map(name=>({
    name,mimeType:'text/markdown',buffer:Buffer.from('Текст')
  })))
  await add(['Сценарии.md'])
  const file = page.locator('.composer-file[data-status="ready"]').first()
  await file.waitFor()
  await page.locator('.composer-add').click()
  await page.locator('#composer-plan').click()
  const plan = page.locator('#composer-plan-chip')
  const box = await file.boundingBox()
  const chosen = await plan.boundingBox()
  assert.equal(box.height,44)
  assert.equal(chosen.height,28)
  assert.equal(chosen.y+chosen.height+10,box.y)
  assert.match(await file.getAttribute('title'),/Сценарии.md.*Б.*открывает файл/s)
  await add(Array.from({length:8},(_,i)=>'Длинное имя документа '+i+'.md'))
  await page.locator('#sidebar-workspace').click()
  await page.setViewportSize({width:286,height:360})
  await page.locator('.composer-file[data-status="ready"]').nth(8).waitFor()
  const tray = page.locator('.composer-attachments')
  assert.ok(await tray.evaluate(el=>el.scrollHeight>el.clientHeight&&el.scrollWidth<=el.clientWidth+1))
  await tray.evaluate(el=>el.scrollTop=el.scrollHeight)
  assert.ok(await plan.evaluate(el=>{
    const b = el.getBoundingClientRect()
    return el.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2))
  }))
  await plan.click()
  assert.ok(!await plan.isVisible())
  assert.equal(await page.locator('.composer-file').count(),9)
})
