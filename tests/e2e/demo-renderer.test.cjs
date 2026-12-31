const { after, test } = require('node:test')
const assert = require('node:assert/strict')
const { existsSync } = require('node:fs')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { chromium } = require('playwright-core')

const browserPath = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium'
].find(candidate => candidate && existsSync(candidate))
const rendererUrl = pathToFileURL(join(process.env.ZIPP_RENDER || join(__dirname, '../../out/renderer'), 'index.html')).href
let browser


after(async () => {
  await browser?.close()
})

async function showHistory(page) {
  const button = page.locator('#sidebar-workspace')
  if (await button.getAttribute('aria-expanded') !== 'true') await button.click()
}

function rendererTest(name, run) {
  test(name, { skip: !browserPath && 'Chromium executable is unavailable', timeout: 15000 }, async context => {
    browser ??= await chromium.launch({
      executablePath: browserPath,
      args: ['--allow-file-access-from-files'],
      ignoreDefaultArgs: ['--hide-scrollbars']
    })
    const page = await browser.newPage({ viewport: { width: 960, height: 700 }, reducedMotion: 'reduce', colorScheme:'dark' })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    try {
      await run(page, context)
      assert.deepEqual(errors, [])
    } finally {
      await page.close()
    }
  })
}


async function sendMessage(page, text) {
  const input = page.locator('.composer-input')
  await input.fill(text)
  await input.press('Enter')
}

rendererTest('the empty chat groups real shortcuts with input until the first message', async page => {
  await page.goto(rendererUrl)
  await page.evaluate(() => document.fonts.ready)
  const starters = page.locator('.composer-starters')
  const field = page.locator('.composer-field')
  const first = await field.boundingBox()
  assert.ok(first.y < 400 && first.y > 260)
  await page.locator('#starter-project').click()
  await page.locator('#project-create-close').click()
  assert.equal(await page.evaluate(() => document.activeElement.id), 'starter-project')
  const chooser = page.waitForEvent('filechooser')
  await page.locator('#starter-file').click()
  assert.equal(await (await chooser).element().getAttribute('id'), 'composer-file-input')
  await sendMessage(page, 'Давай начнём')
  await page.locator('.chat-message-user').waitFor()
  assert.equal(await starters.isVisible(), false)
  assert.ok((await field.boundingBox()).y > 580)
})

rendererTest('the access menu leaves space for the greeting and stays inside a narrow chat column', async page => {
  await page.setViewportSize({ width: 960, height: 640 })
  await page.goto(rendererUrl)
  await page.locator('#composer-access-trigger').click()
  await page.waitForFunction(() => {
    const welcome = document.querySelector('.chat-welcome-content').getBoundingClientRect()
    const menu = document.querySelector('#composer-access-menu').getBoundingClientRect()
    return welcome.height > 0 && welcome.bottom < menu.top
  })
  await page.keyboard.press('Escape')
  await page.locator('#sidebar-workspace').click()
  await page.locator('#window-workspace').click()
  await page.locator('#composer-access-trigger').click()
  const menu = await page.locator('#composer-access-menu').boundingBox()
  const panel = await page.locator('.workspace-frame').boundingBox()
  assert.ok(menu && panel && menu.x + menu.width <= panel.x)
})

rendererTest('service notices leave the header accessible and maintenance blocks background typing', async page => {
  await page.addInitScript(() => {
    const state = { mode: 'operational', reachable: false, blockRequests: false, services: [],
      announcements: [], checkedAt: null, attemptedAt: Date.now(), error: 'offline' }
    window.api = { status: {
      getState: async () => state,
      refresh: async () => state,
      onStateChanged: fn => { window.showMaintenance = () => fn({
        ...state, mode: 'maintenance', reachable: true, blockRequests: true,
        message: 'В данный момент проводятся плановые технические работы. Приложение скоро будет доступно.',
        services: ['Zipply API', 'Загрузка моделей'].map(label => ({ label, status: 'maintenance' }))
      }) }
    } }
  })
  await page.goto(rendererUrl)
  await page.locator('#app-status-bar').waitFor()
  assert.equal(await page.locator('#app-status-bar-dismiss').isVisible(), false)
  await page.locator('#chat-status-pill').click({ trial: true })
  await page.locator('#sidebar-profile').click()
  await page.locator('#settings-back').click()
  await page.setViewportSize({ width: 320, height: 300 })
  await page.locator('.composer-input').fill('черновик')
  await page.evaluate(() => window.showMaintenance())
  await page.keyboard.press('Enter')
  assert.equal(await page.locator('.chat-message-user').count(), 0)
  assert.equal(await page.locator('#maintenance-overlay').evaluate(el => el.contains(document.activeElement)), true)
  await page.locator('#maintenance-retry').click({ trial: true })
  await page.locator('#maintenance-bypass').click()
  assert.equal(await page.locator('.composer-input').innerText(), 'черновик')
})

rendererTest('failed attachment prevents repeated Enter from sending an incomplete message', async page => {
  await page.goto(rendererUrl)
  const field = page.locator('.composer-input')
  await field.fill('Проверь файл')
  await page.locator('#composer-file-input').setInputFiles({
    name: 'large.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(11 * 1024 * 1024)
  })
  const failed = page.locator('.composer-file[data-status="error"]')
  await failed.locator('.icon-warning').waitFor()
  assert.match(await failed.locator('[role=status]').innerText(), /10 МБ/)
  const cardStyle = () => failed.evaluate(node => {
    const style = getComputedStyle(node)
    return [style.backgroundColor, style.boxShadow, style.borderWidth]
  })
  const before = await cardStyle()
  assert.deepEqual(before, ['rgb(28, 28, 28)', 'none', '0px'])
  await failed.hover()
  assert.deepEqual((await cardStyle()).slice(1), before.slice(1))
  await field.press('Enter')
  await field.press('Enter')
  assert.equal(await page.locator('.chat-message-user').count(), 0)
  assert.equal(await field.innerText(), 'Проверь файл')
  assert.equal(await page.locator('.composer-send').isDisabled(), true)
  await page.locator('.composer-file button').last().click()
  await field.press('Enter')
  await page.locator('.chat-message-user').waitFor()
})

rendererTest('a new message fades in with its full height already reserved', async page => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto(rendererUrl)
  await page.evaluate(() => document.fonts.ready)
  await page.locator('.composer-input').fill('Первая строка\nВторая строка\nТретья строка')

  const result = await page.evaluate(() => {
    document.querySelector('.composer-send').click()
    const entry = document.querySelector('.chat-entry')
    const animation = entry.getAnimations()[0]
    animation.pause()
    animation.currentTime = 0
    const start = { height: entry.offsetHeight, opacity: Number(getComputedStyle(entry).opacity) }
    animation.finish()
    return { start, endHeight: entry.offsetHeight, endOpacity: Number(getComputedStyle(entry).opacity) }
  })

  assert.ok(result.start.height > 48)
  assert.equal(result.start.height, result.endHeight)
  assert.equal(result.start.opacity, 0)
  assert.equal(result.endOpacity, 1)
})

rendererTest('a long tool description keeps its line breaks while the stage opens and closes', async page => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto(rendererUrl)
  await sendMessage(page, 'Проверка раскрытия карточки')

  const stage = page.locator('.activity-stage').first()
  const result = await stage.evaluate(async stage => {
    const toggle = stage.querySelector('.activity-toggle')
    const details = stage.querySelector('.activity-details')
    const copy = details.querySelector('.activity-message-copy')
    toggle.querySelector('.activity-message-copy').textContent = 'Веб-поиск'
    copy.textContent = 'Длинное описание запроса с несколькими поисковыми фразами. '.repeat(12)
    await document.fonts.ready
    await Promise.all(stage.getAnimations({ subtree: true }).map(animation => animation.finished))

    const sampleTransition = async () => {
      const samples = []
      for (;;) {
        const { width, height } = copy.getBoundingClientRect()
        samples.push({ width, height, visibleHeight: details.getBoundingClientRect().height })
        if (!details.getAnimations().length) return samples
        await new Promise(requestAnimationFrame)
      }
    }

    const collapsedWidth = stage.getBoundingClientRect().width
    toggle.click()
    const opening = await sampleTransition()
    const expandedWidth = stage.getBoundingClientRect().width
    toggle.click()
    const closing = await sampleTransition()
    return { opening, closing, collapsedWidth, expandedWidth, inert: details.inert }
  })

  const expanded = result.opening.at(-1)
  assert.ok(result.expandedWidth > result.collapsedWidth, `the card grows from ${result.collapsedWidth} to ${result.expandedWidth}px`)
  assert.ok(expanded.height > 20, 'the tool description spans multiple lines')
  for (const samples of [result.opening, result.closing]) {
    assert.ok(samples.some(sample => sample.visibleHeight > 0 && sample.visibleHeight < expanded.visibleHeight))
    assert.ok(samples.every(sample => sample.width === expanded.width && sample.height === expanded.height))
  }
  assert.equal(result.closing.at(-1).visibleHeight, 0)
  assert.equal(result.inert, true)
})

rendererTest('the current chat stage shows a working status until it finishes', async page => {
  await page.clock.install()
  await page.goto(rendererUrl)
  await sendMessage(page, 'Show which stage is working')

  const stage = page.locator('.activity-stage').first()
  const status = stage.getByText('В работе', { exact: true })
  const counter = stage.locator('.activity-counter')
  assert.equal(await status.isVisible(), true)
  assert.equal(await status.evaluate(node => getComputedStyle(node, '::before').content), 'none')
  assert.equal(await counter.isVisible(), false)

  await stage.locator('.activity-toggle').click()
  const row = stage.locator('.activity-action').first()
  assert.equal(await stage.getByText('Думаю', { exact: true }).isVisible(), true)
  const thinking = await row.elementHandle()

  await page.clock.fastForward(10_001)
  assert.equal(await stage.locator('.activity-action').count(), 1)
  assert.equal(await row.evaluate((node, original) => node === original, thinking), true)
  assert.notEqual(await row.textContent(), 'Думаю')
  assert.equal(await counter.isVisible(), true)
  assert.equal(await status.isVisible(), true)

  await page.clock.runFor(60_000)
  assert.equal(await stage.locator('.activity-card').getAttribute('data-state'), 'done')
  assert.equal(await status.isVisible(), false)
  assert.equal(await counter.isVisible(), true)
  assert.equal(await stage.locator('.activity-toggle .activity-icon').evaluate(icon => getComputedStyle(icon).opacity), '0')
  const toolIcon = await row.locator('.activity-icon').evaluate(icon => ({
    opacity: getComputedStyle(icon).opacity,
    space: icon.nextElementSibling.getBoundingClientRect().left - icon.getBoundingClientRect().right
  }))
  assert.equal(toolIcon.opacity, '1')
  assert.ok(toolIcon.space > 0)
})

rendererTest('submissions add clarifications to the work in progress', async page => {
  const start = Date.parse('2026-11-28T15:00:00Z')
  await page.clock.install({ time: new Date(start - 60_000) })
  await page.clock.pauseAt(start)
  await page.setViewportSize({ width: 400, height: 300 })
  await page.goto(rendererUrl)
  await page.evaluate(() => {
    const setTimer = window.setTimeout.bind(window)
    Math.random = () => 0.8
    window.setTimeout = (callback, delay, ...args) =>
      setTimer(callback, delay >= 180 && delay <= 10_000 ? 4 : delay, ...args)
  })

  const input = page.locator('.composer-input')
  const turns = page.locator('.chat-turn')
  const messages = page.locator('.chat-message-user')
  const reply = page.locator('.chat-message-assistant')
  assert.equal(await input.getAttribute('placeholder'), 'Напишите сообщение')

  await sendMessage(page, 'First request')
  const stage = page.locator('.activity-stage')
  await stage.locator('.activity-toggle').click()
  const activePlaceholder = await input.getAttribute('placeholder')
  await input.fill('Extra context')
  await page.locator('.composer-send').click()
  assert.equal(await turns.count(), 1)
  assert.deepEqual(await messages.allTextContents(), ['First request', 'Extra context'])
  assert.equal(activePlaceholder, 'Добавьте уточнение…')
  assert.equal(await stage.count(), 1)
  assert.equal(await stage.getByText('Extra context', { exact: true }).count(), 0)
  assert.equal(await stage.locator('.activity-counter').isVisible(), false)
  const covered = await messages.nth(1).evaluate(addition => {
    const composer = document.querySelector('.composer-field')
    return addition.getBoundingClientRect().bottom - composer.getBoundingClientRect().top
  })
  assert.ok(covered <= 1, `the composer covers ${covered}px of the clarification`)

  await page.clock.runFor(450)
  assert.equal(await reply.getAttribute('aria-busy'), 'true')
  await sendMessage(page, 'While streaming')
  assert.equal(await turns.count(), 1)
  assert.deepEqual(await messages.allTextContents(), ['First request', 'Extra context', 'While streaming'])
  assert.equal(await input.getAttribute('placeholder'), 'Добавьте уточнение…')

  await page.clock.runFor(4000)
  assert.equal(await reply.count(), 1)
  assert.equal(await reply.getAttribute('aria-busy'), null)
  assert.equal(await input.getAttribute('placeholder'), 'Напишите сообщение')
  await sendMessage(page, 'Next request')
  assert.equal(await turns.count(), 2)
  assert.equal(await messages.last().textContent(), 'Next request')
})

rendererTest('the empty chat greeting cycles every 3-50s with thinking dots and rewrite animation', async page => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const session = await page.context().newCDPSession(page)
  await session.send('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Kathmandu' })
  await page.addInitScript(() => {
    Math.random = () => 0.5
  })

  const start = Date.parse('2026-11-28T05:49:50+05:45')
  await page.clock.install({ time: new Date(start - 60_000) })
  await page.clock.pauseAt(start)
  await page.goto(rendererUrl)
  await page.evaluate(() => document.fonts.ready)

  const greeting = page.locator('.chat-welcome-content p')
  const copy = greeting.locator('.chat-welcome-copy')
  const waitFiniteAnimations = () =>
    greeting.evaluate(node =>
      Promise.all(
        node
          .getAnimations({ subtree: true })
          .filter(a => a.effect?.getComputedTiming().iterations !== Infinity)
          .map(a => a.finished)
      )
    )

  const opening = await copy.innerText()
  assert.notEqual(opening, '...')

  // Never switches before the 3s lower bound; with Math.random() = 0.5 first delay is 5_000ms.
  await page.clock.runFor(2_999)
  assert.equal(await copy.innerText(), opening)

  await page.clock.runFor(2_000)
  assert.equal(await copy.innerText(), opening)

  await page.clock.runFor(1)
  assert.equal(await greeting.getAttribute('data-state'), 'thinking')
  assert.equal(await copy.innerText(), '...')
  assert.equal(await copy.locator('.chat-welcome-dot').count(), 3)
  assert.ok(await greeting.evaluate(node => node.getAnimations({ subtree: true }).length > 0))
  await waitFiniteAnimations()
  assert.equal(await greeting.locator('.chat-welcome-previous').count(), 0)
  assert.equal(await greeting.innerText(), '...')

  // Thinking pause lasts 2_100ms when Math.random() = 0.5, then rewrites to the next phrase.
  await page.clock.runFor(2_099)
  assert.equal(await copy.innerText(), '...')

  await page.clock.runFor(1)
  const second = await copy.innerText()
  assert.equal(await greeting.getAttribute('data-state'), null)
  assert.notEqual(second, '...')
  assert.notEqual(second, opening)
  assert.ok(await greeting.evaluate(node => node.getAnimations({ subtree: true }).length > 0))
  await waitFiniteAnimations()
  assert.equal(await greeting.locator('.chat-welcome-previous').count(), 0)
  assert.equal(await greeting.innerText(), second)

  // Period change on focus and visibilitychange updates to a new period greeting.
  await page.clock.setSystemTime(new Date('2026-11-28T12:00:00+05:45'))
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await waitFiniteAnimations()
  const dayGreeting = await greeting.innerText()
  assert.notEqual(dayGreeting, second)
  assert.notEqual(dayGreeting, '...')

  await page.clock.setSystemTime(new Date('2026-11-28T18:20:00+05:45'))
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await waitFiniteAnimations()
  const eveningGreeting = await greeting.innerText()
  assert.notEqual(eveningGreeting, dayGreeting)
  assert.notEqual(eveningGreeting, '...')
})

rendererTest('the empty chat greeting still starts cycling when loaded while document.hidden is true', async page => {
  await page.addInitScript(() => {
    Math.random = () => 0.5
    let hidden = true
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
    window.__revealHiddenWindow = () => {
      hidden = false
    }
  })

  const start = Date.parse('2026-11-28T03:00:00+05:45')
  await page.clock.install({ time: new Date(start - 60_000) })
  await page.clock.pauseAt(start)
  await page.goto(rendererUrl)

  const copy = page.locator('.chat-welcome-content p .chat-welcome-copy')
  const opening = await copy.innerText()

  // Simulate Electron BrowserWindow showing without firing visibilitychange/focus.
  await page.evaluate(() => window.__revealHiddenWindow())
  await page.clock.runFor(5_000)
  assert.equal(await copy.innerText(), '...')
  await page.clock.runFor(2_100)
  const next = await copy.innerText()
  assert.notEqual(next, '...')
  assert.notEqual(next, opening)
})

rendererTest('a new timestamp changes only the adjacent entry in a long chat', async (page, context) => {
  await page.clock.setFixedTime(new Date('2026-11-28T15:00:30Z'))
  await page.goto(rendererUrl)
  await page.evaluate(() => {
    const messages = document.querySelector('.chat-messages')
    const history = document.createDocumentFragment()
    for (let index = 0; index < 1000; index++) {
      const turn = document.createElement('article')
      turn.className = 'chat-turn'
      turn.dataset.history = ''
      const entry = document.createElement('div')
      entry.className = 'chat-entry'
      const stamp = document.createElement('time')
      stamp.className = 'activity-meta'
      stamp.dateTime = '2026-11-28T15:00:00.000Z'
      stamp.textContent = '15:00'
      if (index < 999) stamp.ariaHidden = 'true'
      entry.append(stamp)
      turn.append(entry)
      history.append(turn)
    }
    messages.append(history)
    window.historyTimestampChanges = 0
    new MutationObserver(records => {
      window.historyTimestampChanges += records.filter(record => record.target.closest('[data-history]')).length
    }).observe(messages, { subtree: true, attributes: true, attributeFilter: ['aria-hidden'] })
  })

  await sendMessage(page, 'Check the timestamp')
  assert.equal(await page.locator('[data-history] time').last().getAttribute('aria-hidden'), 'true')
  assert.equal(await page.locator('.chat-turn').last().locator('time').getAttribute('aria-hidden'), null)
  const affected = await page.evaluate(() => window.historyTimestampChanges)
  context.diagnostic(`Timestamp mutations in 1000 older entries: ${affected}`)
  assert.equal(affected, 1)
})

rendererTest('a streaming reply reflows when the window narrows between words', async (page, context) => {
  await page.addInitScript(() => {
    const setTimer = window.setTimeout.bind(window)
    const measure = Element.prototype.getBoundingClientRect
    window.replyWordTimers = []
    window.replyMeasurements = 0
    window.setTimeout = (callback, delay, ...args) => {
      if (delay >= 45 && delay <= 79) {
        return window.replyWordTimers.push(() => callback(...args))
      }
      return setTimer(callback, delay >= 180 && delay <= 10_000 ? 0 : delay, ...args)
    }
    Element.prototype.getBoundingClientRect = function () {
      if (this.classList.contains('chat-reply-copy')) window.replyMeasurements++
      return measure.call(this)
    }
  })
  await page.goto(rendererUrl)
  await sendMessage(page, 'Check the streaming reply')
  const stream = page.locator('.chat-reply-stream')
  await stream.waitFor({ state: 'attached' })
  await page.evaluate(async () => {
    for (let index = 0; index < 12; index++) {
      window.replyWordTimers.shift()()
      await Promise.resolve()
    }
  })
  const heights = () => stream.evaluate(wrapper => ({
    wrapper: wrapper.clientHeight,
    text: wrapper.firstElementChild.clientHeight
  }))
  const beforeResize = await heights()
  await page.setViewportSize({ width: 320, height: 450 })
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const afterResize = await heights()
  const measurements = await page.evaluate(() => window.replyMeasurements)
  context.diagnostic(`After reflow: ${JSON.stringify(afterResize)}. Synchronous reply measurements: ${measurements}`)
  assert.ok(afterResize.text > beforeResize.text, 'the narrower window wraps more lines')
  assert.equal(afterResize.wrapper, afterResize.text, 'all streamed lines remain visible')
  assert.equal(measurements, 0, 'streaming words do not force a synchronous geometry read')
})

rendererTest('removing an attachment preserves and focuses the neighboring row', async (page, context) => {
  await page.goto(rendererUrl)
  await page.locator('.composer-add').click()
  await page.locator('#composer-file-input').setInputFiles(Array.from({ length: 300 }, (_, index) => ({
    name: `attachment-${index}.txt`,
    mimeType: 'text/plain',
    buffer: Buffer.alloc(0)
  })))
  const rows = page.locator('.composer-file')
  const neighbor = await rows.nth(151).elementHandle()
  await rows.nth(150).getByRole('button',{name:'Убрать файл attachment-150.txt'}).press('Enter')
  assert.equal(await rows.count(), 299)
  assert.equal(await page.locator('.composer-file-remove:focus').count(), 1)
  const preserved = await rows.nth(150).evaluate((row, original) => row === original, neighbor)
  context.diagnostic(`Original neighboring row preserved: ${preserved}`)
  assert.equal(preserved, true)
  assert.equal(await rows.nth(150).getByRole('button',{name:'Убрать файл attachment-151.txt'}).evaluate(button => button === document.activeElement), true)
})

rendererTest('growing replies keep the chat at the end until the reader scrolls up', async (page, context) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.addInitScript(() => {
    const setTimer = window.setTimeout.bind(window)
    Math.random = () => 0.8
    window.setTimeout = (callback, delay, ...args) =>
      setTimer(callback, delay >= 180 && delay <= 10_000 ? 4 : delay, ...args)
  })
  await page.goto(rendererUrl)
  await page.evaluate(() => {
    const history = document.createDocumentFragment()
    for (let index = 0; index < 80; index++) {
      const turn = document.createElement('article')
      turn.className = 'chat-turn'
      turn.dataset.history = ''
      const entry = document.createElement('div')
      entry.className = 'chat-entry'
      const bubble = document.createElement('div')
      bubble.className = 'chat-message chat-message-user'
      bubble.textContent = `History ${index}`
      entry.append(bubble)
      turn.append(entry)
      history.append(turn)
    }
    document.querySelector('.chat-messages').append(history)
  })
  await sendMessage(page, Array.from({ length: 20 }, (_, index) => `Line ${index}`).join('\n'))

  const latestOverflow = () => page.locator('.chat-turn').last().evaluate(turn =>
    turn.getBoundingClientRect().bottom - document.querySelector('.composer-field').getBoundingClientRect().top
  )
  await page.waitForFunction(() => {
    const replies = document.querySelectorAll('.chat-reply')
    return replies.length === 1 && !document.querySelector('.chat-reply [aria-busy="true"]')
  }, undefined, { timeout: 10000 })
  await page.locator('.chat-messages').evaluate(messages =>
    Promise.allSettled(messages.getAnimations({ subtree: true }).map(animation => animation.finished))
  )
  const overflow = await latestOverflow()
  context.diagnostic(`Newest message bottom relative to composer: ${overflow}px`)
  assert.ok(overflow <= 2, `newest message extends ${overflow}px behind the composer`)

  await sendMessage(page, 'Reply while reading earlier messages')
  await page.mouse.move(300, 220)
  await page.mouse.wheel(0, -3000)
  await page.waitForFunction(() => {
    const newest = document.querySelector('.chat-turn:last-child').getBoundingClientRect()
    const composer = document.querySelector('.composer-field').getBoundingClientRect()
    return newest.bottom - composer.top > 2400
  })
  const visibleHistory = () => page.locator('[data-history]').evaluateAll(turns => {
    const visible = turns.find(turn => turn.getBoundingClientRect().top > 120)
    return visible && { text: visible.textContent, top: visible.getBoundingClientRect().top }
  })
  const reading = await visibleHistory()
  assert.ok(reading)
  await page.waitForFunction(() => document.querySelectorAll('.chat-reply').length === 2 &&
    !document.querySelector('.chat-reply [aria-busy="true"]'), undefined, { timeout: 6000 })
  const afterReply = await visibleHistory()
  assert.equal(afterReply?.text, reading.text)
  assert.ok(Math.abs(afterReply.top - reading.top) <= 2, 'new text leaves earlier messages in place')
})

rendererTest('scrollbar thumbs hide off hover without changing the scrollable width', async page => {
  await page.goto(rendererUrl)
  const input = page.locator('.composer-input')
  await input.fill(Array.from({ length: 24 }, (_, index) => `Line ${index}`).join('\n'))
  const appearance = () => input.evaluate(element => ({
    width: element.clientWidth,
    color: getComputedStyle(element, '::-webkit-scrollbar-thumb').backgroundColor,
    overflows: element.scrollHeight > element.clientHeight
  }))

  await page.mouse.move(5, 5)
  const idle = await appearance()
  assert.equal(idle.overflows, true)
  assert.equal(idle.color, 'rgba(0, 0, 0, 0)')

  await input.hover()
  const hovered = await appearance()
  assert.notEqual(hovered.color, idle.color)
  assert.equal(hovered.width, idle.width)

  await page.mouse.move(5, 5)
  assert.deepEqual(await appearance(), idle)
})

rendererTest('reopening the model catalog positions the selected model before the animation', async page => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto(rendererUrl)
  const trigger = page.locator('.composer-model-trigger')
  const select = page.locator('.model-picker-select')
  const list = page.locator('.model-options')
  const openCatalog = () => select.evaluate(async button => {
    const picker = button.closest('.model-picker')
    const options = picker.querySelector('.model-options')
    const selected = options.querySelector('[aria-pressed="true"]')
    button.click()
    const initial = options.scrollTop
    await Promise.allSettled(picker.getAnimations().map(animation => animation.finished))
    await new Promise(resolve => requestAnimationFrame(resolve))
    const viewport = options.getBoundingClientRect()
    const bounds = selected.getBoundingClientRect()
    return { initial, settled: options.scrollTop, selectionVisible: bounds.top >= viewport.top - 1 &&
      bounds.bottom <= viewport.bottom + 1, selectionFocused: document.activeElement === selected }
  })

  await trigger.click()
  await openCatalog()
  await list.evaluate(options => { options.scrollTop = options.scrollHeight })
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await page.locator('#model-picker').waitFor({ state: 'hidden' })
  await trigger.click()
  assert.deepEqual(await openCatalog(), {
    initial: 0, settled: 0, selectionVisible: true, selectionFocused: true
  })

  await list.getByRole('button', { name: 'Kimi K3.1 Pro', exact: true }).click()
  await page.setViewportSize({ width: 400, height: 300 })
  await openCatalog()
  await list.evaluate(options => { options.scrollTop = 0 })
  await page.keyboard.press('Escape')
  const lowerSelection = await openCatalog()
  assert.ok(lowerSelection.initial > 0)
  assert.ok(Math.abs(lowerSelection.settled - lowerSelection.initial) <= 1)
  assert.ok(lowerSelection.selectionVisible && lowerSelection.selectionFocused)
})

rendererTest('the workspace resize handle keeps a narrow preference across viewport changes and reloads', async page => {
  await page.goto(rendererUrl)
  const toggle = page.locator('#window-workspace')
  const handle = page.locator('.workspace-resizer')
  const frame = page.locator('.workspace-frame')
  await toggle.click()
  assert.equal(await handle.getAttribute('aria-valuemin'), '280')

  await page.setViewportSize({ width: 560, height: 700 })
  await handle.press('Home')
  assert.equal(await handle.getAttribute('aria-valuemin'), '180')
  assert.equal(await handle.getAttribute('aria-valuemax'), '536')
  assert.equal(await handle.getAttribute('aria-valuenow'), '180')
  assert.equal((await frame.boundingBox()).width, 180)

  await page.setViewportSize({ width: 400, height: 700 })
  assert.equal((await frame.boundingBox()).width, 384)
  assert.equal(await handle.isVisible(), false)

  await page.setViewportSize({ width: 960, height: 700 })
  await page.reload()
  await toggle.click()
  assert.equal(await handle.getAttribute('aria-valuenow'), '280')
  assert.equal((await frame.boundingBox()).width, 280)

  await page.setViewportSize({ width: 560, height: 700 })
  await page.waitForFunction(() => document.querySelector('.workspace-resizer').ariaValueNow === '180')
  assert.equal((await frame.boundingBox()).width, 180)
})

rendererTest('the workspace panel grows past half the window and restores its width on a larger display', async page => {
  await page.setViewportSize({ width: 1440, height: 800 })
  await page.goto(rendererUrl)
  const toggle = page.locator('#window-workspace')
  const frame = page.locator('.workspace-frame')
  const composer = page.locator('.composer-field')
  await toggle.click()
  const grip = await page.locator('.workspace-resizer').boundingBox()
  await page.mouse.move(grip.x + 5, grip.y + 100)
  await page.mouse.down()
  await page.mouse.move(grip.x - 550, grip.y + 100, { steps: 5 })
  await page.mouse.up()

  const expanded = await frame.boundingBox()
  assert.equal(expanded.width, 864)
  assert.equal(expanded.x + expanded.width, 1428)
  const field = await composer.boundingBox()
  assert.ok(field.x + field.width <= expanded.x - 16)

  await page.locator('#sidebar-workspace').click()
  assert.ok((await frame.boundingBox()).width >= 720)
  await page.locator('#sidebar-workspace').click()

  await page.setViewportSize({ width: 960, height: 700 })
  await page.reload()
  await toggle.click()
  assert.equal((await frame.boundingBox()).width, 569)
  await page.setViewportSize({ width: 1440, height: 800 })
  assert.equal((await frame.boundingBox()).width, 864)
})

rendererTest('top tabs toggle the cards individually and persist the selected set', async page => {
  await page.goto(rendererUrl)
  const toggle = page.locator('#window-workspace')
  const add = page.getByRole('button', { name: 'Новая вкладка', exact: true })
  const draft = page.getByRole('tabpanel', { name: /^Новая вкладка/ })
  const terminalTab = page.getByRole('tab', { name: 'Терминал', exact: true })
  const filesTab = page.getByRole('tab', { name: 'Файлы', exact: true })
  const terminal = page.getByRole('tabpanel', { name: 'Терминал', exact: true })
  const files = page.getByRole('tabpanel', { name: 'Файлы', exact: true })
  const splitter = page.getByRole('separator', { name: 'Высота панели «Терминал»' })

  await toggle.click()
  await draft.getByRole('button', { name: 'Терминал' }).click()
  await add.click()
  await draft.getByRole('button', { name: 'Файлы' }).click()
  assert.equal(await terminalTab.getAttribute('aria-selected'), 'true')
  assert.equal(await filesTab.getAttribute('aria-selected'), 'true')
  assert.equal(await files.locator('.workspace-card-header').isVisible(), true)
  const startHeight = (await terminal.boundingBox()).height
  await splitter.press('ArrowDown')
  const resizedHeight = (await terminal.boundingBox()).height
  assert.ok(Math.abs(resizedHeight - startHeight - 16) < 1)

  const originalId = await files.getAttribute('id')
  await filesTab.click()
  assert.equal(await filesTab.getAttribute('aria-selected'), 'false')
  assert.equal(await files.isVisible(), false)
  assert.equal(await terminal.isVisible(), true)
  assert.equal(await page.getByRole('tab').count(), 2)
  const background = tab => tab.evaluate(node => getComputedStyle(node).backgroundColor)
  await page.mouse.move(490, 400)
  assert.notEqual(await background(filesTab), await background(terminalTab))
  assert.equal(await terminalTab.evaluate(node => getComputedStyle(node.parentElement, '::before').content), 'none')

  await page.reload()
  await toggle.click()
  assert.equal(await filesTab.getAttribute('aria-selected'), 'false')
  await filesTab.click()
  assert.equal(await files.getAttribute('id'), originalId)
  assert.ok(Math.abs((await terminal.boundingBox()).height - resizedHeight) < 1)

  await terminalTab.click()
  await filesTab.click()
  assert.equal(await page.getByRole('tabpanel').count(), 0)
  assert.equal(await page.getByRole('tab').count(), 2)
  assert.equal(await page.getByText('Нажмите на вкладки сверху, чтобы показать их.').isVisible(), true)
})

rendererTest('showing a fifth card hides the oldest visible card and keeps its tab', async page => {
  await page.goto(rendererUrl)
  const toggle = page.locator('#window-workspace')
  const add = page.getByRole('button', { name: 'Новая вкладка', exact: true })
  const draft = page.getByRole('tabpanel', { name: /^Новая вкладка/ })
  const tabs = page.getByRole('tab')
  const cards = page.getByRole('tabpanel')
  await toggle.click()
  await draft.getByRole('button', { name: 'Терминал' }).click()
  for (const kind of ['Файлы', 'Терминал', 'Файлы']) {
    await add.click()
    await draft.getByRole('button', { name: kind }).click()
  }
  await add.click()
  const fifth = page.getByRole('tab', { name: 'Новая вкладка', exact: true })
  assert.equal(await tabs.count(), 5)
  assert.equal(await fifth.getAttribute('aria-selected'), 'true')
  assert.equal(await cards.count(), 4)
  const first = page.getByRole('tab', { name: 'Терминал', exact: true })
  assert.equal(await first.getAttribute('aria-selected'), 'false')
  const filesTab = page.getByRole('tab', { name: 'Файлы', exact: true })
  await first.click()
  assert.equal(await first.getAttribute('aria-selected'), 'true')
  assert.equal(await fifth.getAttribute('aria-selected'), 'true')
  await draft.getByRole('button', { name: 'Терминал' }).click()
  assert.equal(await cards.count(), 4)
  assert.equal(await filesTab.getAttribute('aria-selected'), 'false')
  await filesTab.press('Delete')
  assert.equal(await tabs.count(), 4)
  await page.setViewportSize({ width: 320, height: 420 })
  assert.equal(await add.isVisible(), true)
  const lastPanel = await page.getByRole('tabpanel', { name: 'Терминал 3' }).boundingBox()
  assert.ok(lastPanel.height > 30)
  assert.ok(lastPanel.width >= 300)
  const edge = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--window-edge-inset')))
  assert.ok(lastPanel.y + lastPanel.height <= page.viewportSize().height - edge + 0.1)
})

rendererTest('workspace cards and tabs animate their size without fading', async page => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto(rendererUrl)
  await page.locator('#window-workspace').click()
  await page.locator('.workspace-add-tab').click()
  const animations = await page.evaluate(() => {
    const card = Array.from(document.querySelectorAll('.workspace-card')).at(-1)
    const tab = Array.from(document.querySelectorAll('.workspace-tab-item')).at(-1)
    return [card, tab].map(element => element.getAnimations().map(animation => ({
      id: animation.id,
      frames: animation.effect.getKeyframes()
    })))
  })
  for (const [index, id] of ['workspace-card-presence', 'workspace-tab-presence'].entries()) {
    const animation = animations[index].find(item => item.id === id)
    assert.ok(animation, `${id} is running`)
    assert.ok(animation.frames.every(frame => !('opacity' in frame)))
  }
})

rendererTest('existing workspace tabs are restored with their previous selection', async page => {
  await page.addInitScript(() => {
    localStorage.setItem('zipply_workspace_tabs_v2', JSON.stringify({
      tabs: [
        { id: 'terminal', kind: 'terminal', weight: 1 },
        { id: 'files', kind: 'files', weight: 1 },
        { id: 'draft', kind: null, weight: 1 }
      ],
      openIds: ['files', 'draft']
    }))
  })
  await page.goto(rendererUrl)
  await page.locator('#window-workspace').click()
  assert.deepEqual(await page.getByRole('tab').allTextContents(), ['Файлы', 'Новая вкладка', 'Терминал'])
  assert.equal(await page.getByRole('tab', { name: 'Терминал' }).getAttribute('aria-selected'), 'false')
  assert.equal(await page.getByRole('tabpanel', { name: 'Файлы' }).isVisible(), true)
})

rendererTest('selecting animates the card and dragging preserves the order of selected and unselected tabs', async page => {
  await page.setViewportSize({ width: 1440, height: 820 })
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.addInitScript(() => localStorage.setItem('zipply_workspace_width_v1', '500'))
  await page.goto(rendererUrl)
  await page.locator('#window-workspace').click()
  const add = page.getByRole('button', { name: 'Новая вкладка', exact: true })
  const draft = page.getByRole('tabpanel', { name: /^Новая вкладка/ })
  const tabs = page.getByRole('tab')
  const cards = page.getByRole('tabpanel')
  const settle = () => page.evaluate(async () => {
    await Promise.allSettled(document.getAnimations().map(animation => animation.finished))
  })
  await page.waitForFunction(() => document.querySelector('#workspace-panel').clientHeight > 200)
  await draft.getByRole('button', { name: 'Терминал' }).click()
  for (const kind of ['Файлы', 'Терминал']) {
    await add.click()
    await draft.getByRole('button', { name: kind }).click()
  }
  await settle()
  const filesTab = page.getByRole('tab', { name: 'Файлы', exact: true })
  assert.equal(await filesTab.evaluate(button => {
    const card = document.getElementById(button.getAttribute('aria-controls'))
    button.click()
    return card.isConnected && card.inert && card.getAnimations().length > 0
  }), true)
  await settle()
  assert.equal(await tabs.count(), 3)
  assert.deepEqual(await cards.evaluateAll(nodes => nodes.map(node => node.querySelector('h2').textContent)), ['Терминал', 'Терминал 2'])

  const first = page.getByRole('tabpanel', { name: 'Терминал', exact: true })
  const draggedTab = page.getByRole('tab', { name: 'Терминал 2', exact: true })
  const source = await draggedTab.boundingBox()
  const target = await first.boundingBox()
  await page.mouse.move(source.x + 9, source.y + source.height / 2)
  await page.mouse.down()
  await page.mouse.move(target.x + 35, target.y + 60, { steps: 6 })
  const preview = page.locator('.workspace-drag-preview')
  assert.equal(await preview.textContent(), 'Терминал 2')
  await page.mouse.up()
  await settle()
  assert.equal(await preview.count(), 0)
  assert.deepEqual(await tabs.allTextContents(), ['Терминал 2', 'Терминал', 'Файлы'])
  assert.equal(await filesTab.getAttribute('aria-selected'), 'false')

  await filesTab.click()
  await settle()
  assert.deepEqual(await cards.evaluateAll(nodes => nodes.map(node => node.querySelector('h2').textContent)), ['Терминал 2', 'Терминал', 'Файлы'])
})

rendererTest('workspace tabs highlight consistently and give the close button clear square geometry', async page => {
  await page.goto(rendererUrl)
  await page.locator('#window-workspace').click()
  const add = page.getByRole('button', { name: 'Новая вкладка', exact: true })
  const draft = page.getByRole('tabpanel', { name: /^Новая вкладка/ })
  await draft.getByRole('button', { name: 'Терминал' }).click()
  await add.click()
  assert.equal(await page.evaluate(() => document.activeElement?.matches(':focus-visible')), false)
  await draft.getByRole('button', { name: 'Файлы' }).click()

  const filesTab = page.getByRole('tab', { name: 'Файлы', exact: true })
  await filesTab.click()
  await page.mouse.move(490, 400)
  const idleBg = await filesTab.evaluate(node => getComputedStyle(node).backgroundColor)
  await filesTab.hover()
  const hoverBg = await filesTab.evaluate(node => getComputedStyle(node).backgroundColor)
  assert.notEqual(hoverBg, idleBg)

  const layout = await filesTab.evaluate(node => {
    const label = node.querySelector('span').getBoundingClientRect()
    const dismiss = node.parentElement.querySelector('.workspace-tab-dismiss').getBoundingClientRect()
    return { width: dismiss.width, height: dismiss.height, gap: dismiss.left - label.right }
  })
  assert.equal(layout.width, layout.height)
  assert.ok(layout.width >= 20)
  assert.ok(layout.gap >= 2)

  const terminalTab = page.getByRole('tab', { name: 'Терминал', exact: true })
  await terminalTab.press('Delete')
  assert.equal(await filesTab.evaluate(node => node === document.activeElement && node.matches(':focus-visible')), true)

  await add.click()
  await page.getByRole('button', { name: 'Закрыть вкладку «Новая вкладка»', exact: true }).click()
  assert.equal(await filesTab.evaluate(node => node === document.activeElement && !node.matches(':focus-visible')), true)
})

rendererTest('sidebar section highlights only when expanded and matches workspace card surface', async page => {
  await page.goto(rendererUrl)
  const sidebarToggle = page.locator('#sidebar-workspace')
  const sidebarBody = page.locator('.sidebar-body')
  await page.mouse.move(490, 400)
  assert.equal(await sidebarToggle.evaluate(node => getComputedStyle(node).backgroundColor), 'rgba(0, 0, 0, 0)')

  await page.locator('#window-workspace').click()
  const cardBg = await page.getByRole('tabpanel', { name: /^Новая вкладка/ }).evaluate(node => getComputedStyle(node).backgroundColor)

  await sidebarToggle.click()
  await page.mouse.move(490, 400)
  assert.notEqual(await sidebarToggle.evaluate(node => getComputedStyle(node).backgroundColor), 'rgba(0, 0, 0, 0)')
  assert.equal(await sidebarBody.evaluate(node => getComputedStyle(node).backgroundColor), cardBg)
  assert.deepEqual(await page.locator('.sidebar-new-chat').evaluate(node => {
    const style = getComputedStyle(node)
    return { background: style.backgroundColor, shadow: style.boxShadow }
  }), { background: 'rgba(0, 0, 0, 0)', shadow: 'none' })
})

rendererTest('chat history uses local dates, rolls over during rename and hides empty groups', async page => {
  await page.clock.install({ time: new Date(2026, 11, 28, 23, 58) })
  await page.addInitScript(() => {
    const sessions = ['Макет', 'Шрифты', 'Импорт', 'Иконки'].map((title, index) => {
      const date = new Date()
      date.setDate(date.getDate() - [0, 0, 1, 5][index])
      date.setHours(8 - index, 0, 0, 0)
      return {
        id: 'chat-' + index, title, createdAt: 1, updatedAt: date.getTime(),
        messages: [{ id: 'm' + index, role: 'user', content: title }]
      }
    })
    window.api = {
      workspace: {
        initializeSessions: async () => ({ sessions, errors: [] }),
        saveSession: async () => ({ success: true })
      }
    }
  })
  await page.goto(rendererUrl)
  await page.locator('#sidebar-workspace').click()
  const list = page.locator('.sidebar-chat-list')
  const labels = () => list.locator('h3, .sidebar-chat-title').allTextContents()
  const first = list.locator('[data-chat-id="chat-0"] button')
  await first.waitFor()
  assert.deepEqual(await labels(), ['Сегодня', 'Макет', 'Шрифты', 'Вчера', 'Импорт', 'Ранее', 'Иконки'])
  await first.press('F2')
  const rename = list.getByRole('textbox', { name: 'Название чата' })
  await rename.fill('Новый макет')
  assert.equal(await first.isVisible(), false)
  await page.clock.fastForward(3 * 60_000)
  assert.deepEqual(await list.getByRole('heading').allTextContents(), ['Вчера', 'Ранее'])
  assert.ok(await rename.evaluate(node => document.activeElement === node))
  await rename.press('Enter')
  assert.deepEqual(await labels(), ['Сегодня', 'Новый макет', 'Вчера', 'Шрифты', 'Ранее', 'Импорт', 'Иконки'])
  assert.equal(await first.getAttribute('aria-current'), 'true')
})

rendererTest('opening history preserves the scroll position and a new chat reveals its row', async page => {
  await page.addInitScript(() => {
    const sessions = Array.from({ length: 60 }, (_, i) => ({
      id: 'chat-' + i, title: 'Тема ' + i, createdAt: 1, updatedAt: i === 59 ? Date.now() : 1, messages: []
    }))
    window.api = { workspace: { initializeSessions: async () => ({ sessions, errors: [] }) } }
  })
  await page.goto(rendererUrl)
  await page.locator('#sidebar-workspace').click()
  const list = page.locator('.sidebar-chat-list')
  const last = list.locator('.sidebar-chat-button').last()
  await last.scrollIntoViewIfNeeded()
  const position = await list.evaluate(node => node.scrollTop)
  assert.ok(position > 0)
  await last.click()
  assert.equal(await list.evaluate(node => node.scrollTop), position)
  await page.locator('.sidebar-new-chat').click()
  assert.equal(await list.evaluate(node => node.scrollTop), 0)
  assert.equal(await list.locator('[aria-current=true]').textContent(), 'Новый чат')
  assert.equal(await list.getByRole('heading').first().textContent(), 'Сегодня')
  // The next visible chat can differ from the next record in storage.
  await list.locator('[aria-current=true]').click({ button: 'right' })
  await page.locator('.zipply-context-menu .zipply-menu-item', { hasText: 'Удалить' }).click()
  await page.locator('.decision-dialog').getByRole('button', { name: 'Удалить' }).click()
  assert.equal(await list.locator('[aria-current=true]').textContent(), 'Тема 59')
})

rendererTest('chat sidebar grows into free space and respects a saved width', async page => {
  await page.goto(rendererUrl)
  await page.locator('#sidebar-workspace').click()
  const width = async () => (await page.locator('.sidebar-body').boundingBox()).width
  assert.equal(await width(), 216)
  await page.setViewportSize({ width: 1220, height: 744 })
  assert.equal(await width(), 258)
  const title = page.locator('.sidebar-chat-title').first()
  const before = await title.boundingBox()
  await title.hover()
  assert.equal((await title.boundingBox()).width, before.width)
  await page.locator('.sidebar-resizer').press('ArrowLeft')
  assert.equal(await width(), 246)
  await page.reload()
  await page.locator('#sidebar-workspace').click()
  assert.equal(await width(), 246)
})

rendererTest('stub chats switch messages, run in background, rename, create new, and delete cleanly', async page => {
  await page.clock.install()
  await page.goto(rendererUrl)
  await page.locator('#sidebar-workspace').click()

  const items = page.locator('.sidebar-chat-item')
  const buttons = page.locator('.sidebar-chat-button')
  const input = page.locator('.composer-input')
  const newChat = page.locator('.sidebar-new-chat')
  assert.equal(await newChat.isEnabled(), true)
  assert.equal(await items.count(), 4)

  // Switch to a seeded demo chat and expand its stage card.
  await buttons.first().click()
  assert.equal(await buttons.first().getAttribute('aria-current'), 'true')
  assert.equal(await page.locator('.chat-welcome').isVisible(), false)
  assert.equal(await page.locator('.chat-message-user').count(), 1)
  assert.equal(await page.locator('.chat-message-assistant').count(), 1)
  await page.locator('.activity-toggle').first().click()
  assert.equal(await page.locator('.activity-toggle').first().getAttribute('aria-expanded'), 'true')

  // Create a new chat and start a live turn, then switch away while it runs.
  await newChat.click()
  assert.equal(await page.locator('.chat-welcome').isVisible(), true)
  assert.equal(await items.count(), 5)
  await sendMessage(page, 'Проверь работу фоновых чатов')
  assert.equal(await buttons.first().locator('.sidebar-chat-title').textContent(), 'Новый чат')
  assert.equal(await items.first().getAttribute('data-working'), '')
  assert.equal(await input.getAttribute('placeholder'), 'Добавьте уточнение…')

  await buttons.nth(1).click()
  assert.equal(await input.getAttribute('placeholder'), 'Напишите сообщение')
  assert.equal(await items.first().getAttribute('data-working'), '')
  const workingTitleLeft = await buttons.first().locator('.sidebar-chat-title').evaluate(node => node.getBoundingClientRect().left)
  const idleTitleLeft = await buttons.nth(1).locator('.sidebar-chat-title').evaluate(node => node.getBoundingClientRect().left)
  assert.equal(workingTitleLeft, idleTitleLeft)
  await items.first().hover()
  assert.equal(await items.first().locator('.sidebar-chat-indicator').evaluate(node => getComputedStyle(node).opacity), '1')
  await page.mouse.move(490, 400)

  await buttons.first().click()
  assert.equal(await input.getAttribute('placeholder'), 'Добавьте уточнение…')
  await page.clock.runFor(2_000)
  assert.equal(await buttons.first().locator('.sidebar-chat-title').textContent(), 'Проверь работу фоновых чатов')
  await page.clock.runFor(360_000)
  assert.equal(await items.first().getAttribute('data-working'), null)
  assert.equal(await input.getAttribute('placeholder'), 'Напишите сообщение')

  // Rename via context menu and delete chat via context menu.
  await buttons.first().click({ button: 'right' })
  await page.locator('.zipply-context-menu .zipply-menu-item', { hasText: 'Переименовать' }).click()
  const rename = page.locator('.sidebar-chat-rename')
  await rename.fill('Переименованный чат')
  await rename.press('Enter')
  assert.equal(await buttons.first().locator('.sidebar-chat-title').textContent(), 'Переименованный чат')

  await buttons.first().click({ button: 'right' })
  await page.locator('.zipply-context-menu .zipply-menu-item', { hasText: 'Удалить' }).click()
  await page.locator('.decision-dialog').getByRole('button', { name: 'Удалить' }).click()
  assert.equal(await items.count(), 4)
  assert.equal(await buttons.first().getAttribute('aria-current'), 'true')
})

rendererTest('opening the workspace creates a default tab and closing the last tab closes the panel', async page => {
  await page.goto(rendererUrl)
  const toggle = page.locator('#window-workspace')
  const panel = page.locator('#workspace-panel')
  const tabs = page.getByRole('tab')
  const draft = page.getByRole('tabpanel', { name: /^Новая вкладка/ })

  await toggle.click()
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(await tabs.count(), 1)
  assert.equal(await tabs.first().textContent(), 'Новая вкладка')
  assert.equal(await draft.isVisible(), true)

  await page.getByRole('button', { name: 'Закрыть вкладку «Новая вкладка»', exact: true }).click()
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(await panel.isVisible(), false)
  assert.equal(await tabs.count(), 0)

  await page.reload()
  await toggle.click()
  assert.equal(await tabs.count(), 1)
  await tabs.first().press('Delete')
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(await toggle.evaluate(node => node === document.activeElement), true)
})

rendererTest('context menus open at the pointer even near the bottom edge and switches have no artificial delay', async page => {
  await page.goto(rendererUrl)
  await showHistory(page)
  await sendMessage(page, 'Проверка меню')
  const chat = page.locator('.sidebar-chat-button').first()
  await chat.waitFor()
  const open = y => chat.evaluate((button, y) => {
    button.dispatchEvent(new MouseEvent('contextmenu', { clientX: 24, clientY: y, bubbles: true }))
    const menu = document.querySelector('.zipply-context-menu')
    const motion = menu.getAnimations().find(a => a.id === 'context-menu-open')
    if (!motion) return null
    motion.pause()
    motion.currentTime = 0
    const offset = new DOMMatrix(getComputedStyle(menu).transform).m42
    motion.finish()
    return offset
  }, y)
  assert.equal(await open(20), null)
  await page.keyboard.press('Escape')
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  assert.ok(await open(20) < 0)
  await page.keyboard.press('Escape')
  assert.ok(await open(695) > 0)
  await page.keyboard.press('Escape')
  await page.locator('#sidebar-profile').click()
  const timings = await page.evaluate(() => {
    const settings = getComputedStyle(document.querySelector('#settings-workspace'))
    const knob = getComputedStyle(document.querySelector('.settings-switch'), '::after')
    return [settings.transitionProperty, knob.transitionDelay]
  })
  assert.match(timings[0], /transform/)
  assert.match(timings[0], /opacity/)
  assert.ok(timings[1].split(',').every(t => parseFloat(t) === 0))
})

rendererTest('new chats start with a temporary title and smoothly roll to the permanent title after two seconds', async page => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const start = Date.parse('2026-11-29T18:00:00Z')
  await page.clock.install({ time: new Date(start - 60_000) })
  await page.goto(rendererUrl)
  await page.locator('#sidebar-workspace').click()

  await page.clock.pauseAt(start)
  await sendMessage(page, 'ку')
  const firstTitle = page.locator('.sidebar-chat-button').first().locator('.sidebar-chat-title')
  assert.equal(await firstTitle.textContent(), 'Новый чат')

  await page.clock.runFor(1_999)
  assert.equal(await firstTitle.textContent(), 'Новый чат')

  await page.clock.runFor(1)
  assert.equal(await firstTitle.locator('.text-reel-track').count(), 1)
  await firstTitle.evaluate(node => Promise.allSettled(node.getAnimations({ subtree: true }).map(a => a.finished)))
  assert.equal(await firstTitle.textContent(), 'Приветствие')

  // Manual rename before the timer settles must not be overwritten.
  await page.locator('.sidebar-new-chat').click()
  await sendMessage(page, 'Настрой цвета')
  assert.equal(await firstTitle.textContent(), 'Новый чат')
  await page.locator('.sidebar-chat-button').first().click({ button: 'right' })
  await page.locator('.zipply-context-menu .zipply-menu-item', { hasText: 'Переименовать' }).click()
  const rename = page.locator('.sidebar-chat-rename')
  await rename.fill('Моё название')
  await rename.press('Enter')
  await page.clock.runFor(2_500)
  assert.equal(await firstTitle.textContent(), 'Моё название')
})

rendererTest('hovering the collapsed left panel shows expand caption and clicking expands the sidebar', async page => {
  await page.goto(rendererUrl)
  const sidebarToggle = page.locator('#sidebar-workspace')
  const expand = page.locator('.sidebar-expand')
  const label = page.locator('.sidebar-expand-label')
  const profileBtn = page.locator('#sidebar-profile')
  const sections = page.locator('.sidebar-sections')

  assert.equal(await sidebarToggle.getAttribute('aria-expanded'), 'false')
  assert.equal(await label.evaluate(node => getComputedStyle(node).opacity), '0')
  assert.equal(await label.evaluate(node => getComputedStyle(node).pointerEvents), 'none')

  const expandBox = await expand.boundingBox()
  const sectionsBox = await sections.boundingBox()
  const profileBox = await profileBtn.boundingBox()
  assert.ok(expandBox && sectionsBox && profileBox)
  assert.ok(expandBox.y >= sectionsBox.y + sectionsBox.height)
  assert.ok(expandBox.y + expandBox.height <= profileBox.y)

  await page.mouse.move(expandBox.x + expandBox.width / 2, expandBox.y + 120)
  assert.equal(await label.evaluate(node => getComputedStyle(node).opacity), '1')
  assert.match(await label.textContent(), /Развернуть панель/)
  const labelBox = await label.boundingBox()
  assert.ok(labelBox && labelBox.x > expandBox.x + expandBox.width)
  assert.ok(Math.abs(labelBox.y + labelBox.height / 2 - (expandBox.y + 120)) <= 4)

  await expand.click()
  assert.equal(await sidebarToggle.getAttribute('aria-expanded'), 'true')
  assert.equal(await page.locator('#sidebar-chats').isVisible(), true)
  assert.equal(await expand.isHidden(), true)

  await page.setViewportSize({ width: 400, height: 700 })
  await sidebarToggle.click()
  assert.equal(await expand.isHidden(), true)
  const backdrop = page.locator('#sidebar-backdrop')
  assert.equal(await backdrop.isHidden(), true)
  await sidebarToggle.click()
  assert.equal(await sidebarToggle.getAttribute('aria-expanded'), 'true')
  assert.equal(await backdrop.isVisible(), true)
  await backdrop.click({ position: { x: 360, y: 300 } })
  assert.equal(await sidebarToggle.getAttribute('aria-expanded'), 'false')
  assert.equal(await backdrop.isHidden(), true)

  await page.setViewportSize({ width: 960, height: 700 })
  assert.equal(await expand.isVisible(), true)
})

rendererTest('avatar profile opens no-caps settings with real Router, 2 model roles, drag-paste safety, and persistence', async page => {
  await page.goto(rendererUrl)
  await page.evaluate(() => localStorage.clear())
  await page.reload()

  const sidebarToggle = page.locator('#sidebar-workspace')
  const profileBtn = page.locator('#sidebar-profile')
  const settingsView = page.locator('#settings-workspace')

  assert.equal(await profileBtn.isVisible(), true)
  await sidebarToggle.click()

  const alignment = await page.evaluate(() => {
    const newChat = document.querySelector('.sidebar-new-chat .ui-icon').getBoundingClientRect()
    const avatar = document.querySelector('.sidebar-profile img').getBoundingClientRect()
    return {
      newChatLeft: Math.round(newChat.left + newChat.width / 2),
      avatarLeft: Math.round(avatar.left + avatar.width / 2)
    }
  })
  assert.equal(alignment.avatarLeft, alignment.newChatLeft)

  await profileBtn.click()
  assert.equal(await settingsView.isVisible(), true)
  assert.equal(await page.evaluate(() => document.body.dataset.section), 'settings')

  const viewBox = await settingsView.boundingBox()
  assert.ok(viewBox && viewBox.width >= 600 && viewBox.height >= 560)
  const uppercaseCount = await settingsView.locator('.settings-card-title').evaluateAll(titles =>
    titles.filter(node => getComputedStyle(node).textTransform !== 'none').length
  )
  assert.equal(uppercaseCount, 0)
  const settingsNav = page.locator('#sidebar-settings-nav')
  const tabLabels = await settingsNav.getByRole('tab').allTextContents()
  assert.equal(tabLabels.length, 9)
  assert.ok(tabLabels.some(label => label.trim() === 'Telegram'))
  assert.equal(tabLabels[0].trim(), 'Аккаунт')
  assert.equal(tabLabels[1].trim(), 'Общие')
  assert.equal(tabLabels[2].trim(), 'Оформление')
  assert.equal(await settingsNav.getByRole('tab', { name: 'Аккаунт' }).getAttribute('aria-selected'), 'true')
  assert.equal(await settingsView.locator('#settings-panel-account').isVisible(), true)

  const accountLayout = await page.evaluate(() => {
    const header = document.querySelector('#settings-panel-account .settings-account-header')
    const avatar = document.querySelector('#settings-account-avatar')
    const footer = document.querySelector('#settings-account-footer')
    return {
      avatarInCard: Boolean(avatar?.closest('.settings-card')),
      headerBottom: header?.getBoundingClientRect().bottom ?? 0,
      footerTop: footer?.getBoundingClientRect().top ?? 0
    }
  })
  assert.equal(accountLayout.avatarInCard, false)
  assert.ok(accountLayout.footerTop > accountLayout.headerBottom)

  await settingsNav.getByRole('tab', { name: 'Оформление' }).click()
  assert.equal(await settingsView.locator('#settings-panel-themes').isVisible(), true)
  assert.equal(await settingsView.locator('#desktop-layout').count(), 0)
  assert.equal(await settingsView.locator('#style-messages').isVisible(), true)
  await settingsView.locator('button[data-accent="#9e3da5"]').click()
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()), '#9e3da5')

  await settingsNav.getByRole('tab', { name: 'Общие' }).click()
  assert.equal(await settingsView.locator('#settings-panel-general').isVisible(), true)
  assert.equal(await settingsView.locator('#settings-panel-general #appearance-picker').count(), 0)

  const autoTitleSwitch = settingsView.getByRole('switch', { name: 'Автоматическое название чатов' })
  assert.equal(await autoTitleSwitch.getAttribute('aria-checked'), 'true')
  await autoTitleSwitch.click()
  assert.equal(await autoTitleSwitch.getAttribute('aria-checked'), 'false')

  await settingsView.locator('.settings-content').evaluate(node => { node.scrollTop = 120 })
  const generalTab = settingsNav.getByRole('tab', { name: 'Общие' })
  await generalTab.focus()
  await page.keyboard.press('ArrowDown')
  const themesTab = settingsNav.getByRole('tab', { name: 'Оформление' })
  assert.equal(await themesTab.getAttribute('aria-selected'), 'true')
  assert.equal(await settingsView.locator('.settings-content').evaluate(node => node.scrollTop), 0)
  await page.keyboard.press('ArrowDown')
  const providersTab = settingsNav.getByRole('tab', { name: 'Модели' })
  assert.equal(await providersTab.getAttribute('aria-selected'), 'true')
  assert.equal(await settingsView.locator('.settings-content').evaluate(node => node.scrollTop), 0)
  assert.equal(await settingsView.locator('#settings-panel-providers').isVisible(), true)
  const connection = settingsView.locator('#settings-provider-selector-card')
  const models = settingsView.locator('#settings-models-card')
  const previousSize = page.viewportSize()
  await page.setViewportSize({ width: 1440, height: 860 })
  const left = await connection.boundingBox()
  const right = await models.boundingBox()
  assert.ok(left.x + left.width < right.x && Math.abs(left.y - right.y) < 1)
  await page.setViewportSize(previousSize)
  assert.ok((await models.boundingBox()).y > (await connection.boundingBox()).y)

  const source = settingsView.locator('#settings-provider-source')
  assert.equal(await source.isVisible(), true)
  assert.equal(await source.getAttribute('data-value'), 'guest')
  await source.locator('#settings-provider-trigger').click()
  assert.equal(await source.getByRole('option', { name: 'Аккаунт Zipply' }).isDisabled(), true)
  await page.keyboard.press('Escape')

  const mainSelect = settingsView.locator('#settings-model-main-select')
  const fastSelect = settingsView.locator('#settings-model-fast-select')
  assert.equal(await mainSelect.getAttribute('data-value'), 'z-ai-glm-5.3-flash')
  assert.equal(await fastSelect.getAttribute('data-value'), 'z-ai-glm-5.3-flash')
  assert.equal(await settingsView.locator('#settings-model-classifier-select').count(), 0)
  assert.equal(await settingsView.locator('#settings-model-embedding-select').count(), 0)
  assert.equal(await settingsView.locator('#settings-model-voice').count(), 0)

  const baseUrlInput = settingsView.locator('#settings-router-base-url')
  await baseUrlInput.fill('http://localhost:11434/v1')
  // Selecting text across input boundary must NOT close non-modal settings.
  const baseBox = await baseUrlInput.boundingBox()
  assert.ok(baseBox)
  await page.mouse.move(baseBox.x + 20, baseBox.y + baseBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(8, 8)
  await page.mouse.up()
  assert.equal(await settingsView.isVisible(), true)

  const setCustomRoleModel = async (selectLocator, customInputSelector, modelId) => {
    await selectLocator.locator('.zipply-select-trigger').click()
    await selectLocator.locator('[role="option"][data-value="__custom__"]').click()
    await settingsView.locator(customInputSelector).fill(modelId)
  }

  // Configure custom OpenAI-compatible guest API, edit models/URL, and verify persistence across reload.
  await setCustomRoleModel(mainSelect, '#settings-model-main-custom', 'openai/gpt-5.4')
  await setCustomRoleModel(fastSelect, '#settings-model-fast-custom', 'gpt-4.1-mini')
  await settingsView.locator('#settings-router-save').click()
  assert.match(await settingsView.locator('.settings-status').textContent(), /Подключения и модели сохранены/)

  await page.locator('#sidebar-settings-nav').getByRole('tab', { name: 'Голос' }).click()
  assert.equal(await settingsView.getByRole('radiogroup', { name: 'Источник распознавания речи' }).count(), 0)
  assert.equal(await settingsView.locator('#settings-local-stt-row').isVisible(), true)
  assert.equal(await settingsView.locator('#settings-tts-soon-card').count(), 0)

  await page.locator('#sidebar-settings-nav').getByRole('tab', { name: 'Агент' }).click()
  assert.equal(await settingsView.locator('#settings-panel-agent').isVisible(), true)
  const autoAccess = settingsView.getByRole('radiogroup', { name: 'Режим доступа' }).getByRole('radio', { name: 'Автоматически' })
  await autoAccess.click()
  await page.locator('.decision-dialog .decision-allow').click()
  const promptField = settingsView.locator('#settings-system-prompt')
  await promptField.fill('Тестовая инструкция')

  await page.reload()
  await profileBtn.click()
  await page.locator('#sidebar-settings-nav').getByRole('tab', { name: 'Модели' }).click()
  assert.equal(await settingsView.locator('#settings-router-base-url').inputValue(), 'http://localhost:11434/v1')
  assert.equal(await settingsView.locator('#settings-model-main-select').getAttribute('data-value'), 'openai/gpt-5.4')
  assert.equal(await settingsView.locator('#settings-model-fast-select').getAttribute('data-value'), 'gpt-4.1-mini')
  await page.locator('#sidebar-settings-nav').getByRole('tab', { name: 'Агент' }).click()
  assert.equal(await settingsView.getByRole('radiogroup', { name: 'Режим доступа' }).getByRole('radio', { name: 'Автоматически' }).getAttribute('aria-checked'), 'true')
  assert.equal(await settingsView.locator('#settings-system-prompt').inputValue(), 'Тестовая инструкция')

  await page.locator('#sidebar-settings-nav').getByRole('tab', { name: 'Система' }).click()
  assert.equal((await settingsView.locator('#settings-app-version').textContent()).trim(), `Zipply ${require('../../package.json').releaseVersion}`)
  await settingsView.locator('#settings-reset').click()
  await page.locator('.decision-dialog .decision-danger').click()
  await page.locator('#sidebar-settings-nav').getByRole('tab', { name: 'Общие' }).click()
  assert.equal(await settingsView.getByRole('switch', { name: 'Автоматическое название чатов' }).getAttribute('aria-checked'), 'true')
  await page.locator('#sidebar-settings-nav').getByRole('tab', { name: 'Агент' }).click()
  assert.equal(await settingsView.getByRole('radiogroup', { name: 'Режим доступа' }).getByRole('radio', { name: 'Автоматически' }).getAttribute('aria-checked'), 'false')
  assert.notEqual(await settingsView.locator('#settings-system-prompt').inputValue(), 'Тестовая инструкция')

  await settingsView.locator('.settings-close').click()
  assert.equal(await settingsView.isVisible(), false)

  // The sidebar back control returns to the current workspace.
  await page.setViewportSize({ width: 1440, height: 860 })
  if (await sidebarToggle.getAttribute('aria-expanded') !== 'true') {
    await sidebarToggle.click()
  }
  await profileBtn.click()
  assert.equal(await settingsView.isVisible(), true)
  await page.locator('#settings-back-sidebar').click()
  assert.equal(await settingsView.isVisible(), false)
  assert.equal(await page.evaluate(() => document.body.dataset.section), 'workspace')

  await page.evaluate(() => localStorage.clear())
})

rendererTest('settings replace the chat in its existing column, with Account first, a stable header, search and an accessible exit', async page => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto(rendererUrl)
  await page.evaluate(() => localStorage.clear())
  await page.reload()

  await page.locator('#sidebar-profile').click()
  const settingsView = page.locator('#settings-workspace')
  await settingsView.waitFor({ state: 'visible' })
  await settingsView.evaluate(node => Promise.allSettled(node.getAnimations({ subtree: true }).map(a => a.finished)))

  const topBarLayout = await page.evaluate(() => {
    const sections = document.querySelector('.sidebar-sections-settings').getBoundingClientRect()
    const exit = document.querySelector('#settings-back-sidebar').getBoundingClientRect()
    const searchWrap = document.querySelector('.sidebar-sections-settings .settings-search-wrap').getBoundingClientRect()
    const searchStyle = getComputedStyle(document.querySelector('.sidebar-sections-settings .settings-search-wrap'))
    return {
      sections,
      exit,
      searchWrap,
      searchShadow: searchStyle.boxShadow,
      searchBorder: searchStyle.borderTopWidth
    }
  })
  assert.ok(topBarLayout.exit.right <= topBarLayout.sections.right)
  assert.ok(topBarLayout.searchWrap.left >= topBarLayout.exit.right)
  assert.ok(topBarLayout.searchWrap.right <= topBarLayout.sections.right)
  assert.ok(topBarLayout.searchWrap.top >= topBarLayout.sections.top)
  assert.equal(topBarLayout.searchBorder, '0px')
  assert.equal(topBarLayout.searchShadow, 'none')

  const profileMetrics = await page.evaluate(() => {
    const header = document.querySelector('#settings-panel-account .settings-account-header')
    const card = document.querySelector('#settings-panel-account #settings-account-activity-card')
    const footer = document.querySelector('#settings-account-footer')
    const btn = document.querySelector('#settings-account-signin')
    const headerBox = header.getBoundingClientRect()
    const cardBox = card.getBoundingClientRect()
    const footerBox = footer.getBoundingClientRect()
    const headerStyle = getComputedStyle(header)
    const cardStyle = getComputedStyle(card)
    const btnStyle = getComputedStyle(btn)
    return {
      headerBorder: headerStyle.borderTopWidth,
      headerShadow: headerStyle.boxShadow,
      headerBottom: headerBox.bottom,
      cardWidth: cardBox.width,
      cardBorder: cardStyle.borderTopWidth,
      cardShadow: cardStyle.boxShadow,
      footerTop: footerBox.top,
      cardBottom: cardBox.bottom,
      btnBorder: btnStyle.borderTopWidth,
      btnShadow: btnStyle.boxShadow
    }
  })
  assert.equal(profileMetrics.headerBorder, '0px')
  assert.equal(profileMetrics.headerShadow, 'none')
  assert.ok(profileMetrics.cardWidth <= 543)
  assert.equal(profileMetrics.cardBorder, '0px')
  assert.equal(profileMetrics.cardShadow, 'none')
  assert.ok(profileMetrics.footerTop >= profileMetrics.cardBottom - 1)
  assert.equal(profileMetrics.btnBorder, '0px')
  assert.equal(profileMetrics.btnShadow, 'none')

  const searchInput = page.locator('#settings-search')
  await searchInput.fill('Гостевой')
  assert.equal(await page.locator('#settings-panel-account .settings-account-header').isVisible(), true)
  assert.equal(await page.locator('#settings-panel-general').isVisible(), false)
  await page.locator('#settings-search-clear').click()
  assert.equal(await page.locator('#settings-panel-account').isVisible(), true)

  // Every tab suppresses duplicate in-panel <h2> headings when not searching and keeps .settings-topbar Y stable.
  const initialTopbarTop = await page.evaluate(() => document.querySelector('.settings-topbar').getBoundingClientRect().top)
  for (const tabName of ['Общие', 'Оформление', 'Модели', 'Голос', 'Агент', 'Терминал', 'Система', 'Аккаунт']) {
    await page.locator('#sidebar-settings-nav').getByRole('tab', { name: tabName }).click()
    const tabMetrics = await page.evaluate(() => {
      const topbar = document.querySelector('.settings-topbar').getBoundingClientRect()
      const activePanel = document.querySelector('.settings-panel:not([hidden])')
      const heading = document.querySelector('#settings-title')
      return {
        topbarTop: topbar.top,
        headingDisplay: heading ? getComputedStyle(heading).display : null,
        panelOpacity: activePanel ? parseFloat(getComputedStyle(activePanel).opacity) : 0
      }
    })
    assert.ok(Math.abs(tabMetrics.topbarTop - initialTopbarTop) <= 0.5, `${tabName} shifted topbar vertically`)
    assert.equal(tabMetrics.headingDisplay, 'none', `${tabName} should hide duplicate panel heading when not searching`)
    assert.ok(tabMetrics.panelOpacity >= 0.7, `${tabName} must never flash blank (opacity=${tabMetrics.panelOpacity})`)
  }
  assert.equal(await page.locator('#composer-model .text-reel-value').textContent(), 'GLM 5.3 Flash')

  // Settings title close button (#settings-back) must sit above any drag strip and close settings cleanly.
  const backHit = await page.evaluate(() => {
    const btn = document.querySelector('#settings-back')
    const rect = btn.getBoundingClientRect()
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
    return {
      width: rect.width,
      height: rect.height,
      hitsBackBtn: Boolean(hit && (hit === btn || btn.contains(hit))),
      hitClass: hit?.className ?? null
    }
  })
  assert.ok(backHit.width === 36 && backHit.height === 36)
  assert.equal(backHit.hitsBackBtn, true, `expected #settings-back hit, got ${backHit.hitClass}`)
  const controlsAudit = await page.evaluate(() => {
    const topbarWrap = document.querySelector('.settings-topbar-wrap')
    const toolbar = document.querySelector('.workspace-toolbar')
    const buttons = ['#settings-back', '#window-minimize', '#window-maximize', '#window-close'].map(sel => {
      const el = document.querySelector(sel)
      const r = el.getBoundingClientRect()
      const stack = document.elementsFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      const top = stack[0]
      const draggingAncestor = stack.some(node => getComputedStyle(node).webkitAppRegion === 'drag')
      return {
        sel,
        hitsTarget: Boolean(top && (top === el || el.contains(top))),
        draggingAncestor,
        ownAppRegion: getComputedStyle(el).webkitAppRegion
      }
    })
    return {
      topbarWrapAppRegion: topbarWrap ? getComputedStyle(topbarWrap).webkitAppRegion : null,
      toolbarAppRegion: toolbar ? getComputedStyle(toolbar).webkitAppRegion : null,
      buttons
    }
  })
  assert.notEqual(controlsAudit.topbarWrapAppRegion, 'drag')
  assert.notEqual(controlsAudit.toolbarAppRegion, 'drag')
  for (const btn of controlsAudit.buttons) {
    assert.equal(btn.hitsTarget, true, `${btn.sel} should be top hit element`)
    assert.equal(btn.draggingAncestor, false, `${btn.sel} must never be overlapped by app-region: drag`)
    assert.equal(btn.ownAppRegion, 'no-drag', `${btn.sel} must explicitly declare no-drag`)
  }
  await page.locator('#settings-back').click()
  await settingsView.waitFor({ state: 'hidden' })
  assert.equal(await page.evaluate(() => document.body.dataset.section), 'workspace')

  // Settings share the chat column and never overlap their navigation.
  await page.locator('#sidebar-workspace').click()
  await page.locator('#sidebar-profile').click()
  await settingsView.waitFor({ state: 'visible' })
  for (const width of [630, 740, 960, 1280]) {
    await page.setViewportSize({ width, height: 720 })
    await settingsView.evaluate(n=>Promise.allSettled(n.getAnimations().map(anim=>anim.finished)))
    const nav = await page.locator('#sidebar-settings-nav').boundingBox()
    const bounds = await settingsView.boundingBox()
    const card = await page.locator('#settings-account-activity-card').boundingBox()
    assert.ok(bounds.x >= nav.x + nav.width && card.x >= bounds.x && card.x + card.width <= width)
    if (width >= 960) {
      assert.equal(card.width, 542)
      assert.ok(Math.abs(card.x - Math.max(bounds.x + 16, (width - card.width) / 2)) <= 1)
    }
  }
  await page.locator('#settings-back').click()
  await settingsView.waitFor({ state: 'hidden' })
  assert.equal(await page.evaluate(() => document.body.dataset.section), 'workspace')
})

rendererTest('chat auto-title calls light-model IPC when enabled and skips when autoTitle is off', async page => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const start = Date.parse('2026-11-29T18:00:00Z')
  await page.clock.install({ time: new Date(start - 60_000) })
  await page.addInitScript(() => {
    window.__titleCalls = []
    window.api = {
      agent: {
        generateTitle: async msg => {
          window.__titleCalls.push(msg)
          return 'ИИ-название от лайт-модели'
        }
      }
    }
  })
  await page.goto(rendererUrl)
  await page.evaluate(() => localStorage.clear())
  await page.reload()
  await page.locator('#sidebar-workspace').click()

  await page.clock.pauseAt(start)
  await sendMessage(page, 'Помоги настроить openrouter роутер')
  const firstTitle = page.locator('.sidebar-chat-button').first().locator('.sidebar-chat-title')
  assert.equal(await firstTitle.textContent(), 'Новый чат')

  await page.clock.runFor(2_050)
  await firstTitle.evaluate(node => Promise.allSettled(node.getAnimations({ subtree: true }).map(a => a.finished)))
  assert.equal(await firstTitle.textContent(), 'ИИ-название от лайт-модели')
  assert.deepEqual(await page.evaluate(() => window.__titleCalls), ['Помоги настроить openrouter роутер'])

  // Disable autoTitle in Settings and verify subsequent chat keeps temporary title.
  await page.locator('#sidebar-profile').click()
  await page.locator('#sidebar-settings-nav').getByRole('tab', { name: 'Общие' }).click()
  await page.locator('#settings-workspace').getByRole('switch', { name: 'Автоматическое название чатов' }).click()
  await page.locator('#settings-workspace .settings-close').click()

  await page.locator('.sidebar-new-chat').click()
  await sendMessage(page, 'Второй диалог без автоназвания')
  await page.clock.runFor(2_500)
  assert.equal(await firstTitle.textContent(), 'Новый чат')
  assert.equal(await page.evaluate(() => window.__titleCalls.length), 1)
  await page.evaluate(() => localStorage.clear())
})

rendererTest('live chat renders stage_message start -> rewrite with hidden empty chevron, streams final answer, and supports steer', async page => {
  await page.addInitScript(() => {
    const listeners = new Set()
    window.__chatCalls = []
    window.__steerCalls = []
    window.__emitAgentEvent = evt => {
      for (const listener of listeners) listener(evt)
    }
    window.api = {
      agent: {
        chat: (history, settings, requestId, agentId, sessionId) => {
          window.__chatCalls.push({ history, settings, requestId, agentId, sessionId })
        },
        steer: (requestId, sessionId, text) => {
          window.__steerCalls.push({ requestId, sessionId, text })
        },
        cancel: () => {},
        discardSession: () => {},
        generateTitle: async () => null,
        onEvent: cb => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        removeListeners: () => listeners.clear()
      }
    }
  })

  await page.goto(rendererUrl)
  await sendMessage(page, 'Проверь конфигурацию')

  await page.waitForFunction(() => window.__chatCalls.length === 1)
  const call = await page.evaluate(() => window.__chatCalls[0])
  assert.equal(call.agentId, 'zipply')
  assert.deepEqual(call.history, [{ role: 'user', content: 'Проверь конфигурацию' }])

  // Emit stage_start -> card renders in 'В работе' without chevron or action rows
  await page.evaluate(requestId => {
    window.__emitAgentEvent({
      type: 'stage_start',
      stageId: 'st-1',
      message: 'Начну с проверки параметров роутера.',
      roundId: 'r1',
      requestId
    })
  }, call.requestId)

  const stages = page.locator('.activity-stage')
  assert.equal(await stages.count(), 1)
  assert.equal(await stages.first().locator('.activity-card').getAttribute('data-state'), 'working')
  assert.equal(await stages.first().locator('.activity-status').textContent(), 'В работе')
  assert.equal(await stages.first().locator('.activity-message-copy').textContent(), 'Начну с проверки параметров роутера.')
  assert.equal(await stages.first().locator('.activity-action').count(), 0)
  assert.equal(await stages.first().locator('.activity-chevron').isVisible(), false)
  await stages.first().locator('.activity-toggle').click()
  assert.equal(await stages.first().locator('.activity-toggle').getAttribute('aria-expanded'), 'false')

  // Rewrite first stage cleanly to outcome -> removes 'В работе', updates text
  await page.evaluate(requestId => {
    window.__emitAgentEvent({
      type: 'stage_rewrite',
      stageId: 'st-1',
      message: 'Параметры роутера проверены.',
      state: 'done',
      roundId: 'r2',
      requestId
    })
    window.__emitAgentEvent({
      type: 'stage_start',
      stageId: 'st-2',
      message: 'Готовлю финальный отчёт.',
      roundId: 'r2',
      requestId
    })
  }, call.requestId)

  await stages.first().evaluate(node => Promise.allSettled(node.getAnimations({ subtree: true }).map(a => a.finished)))
  assert.equal(await stages.first().locator('.activity-card').getAttribute('data-state'), 'done')
  assert.equal(await stages.first().locator('.activity-message-copy').textContent(), 'Параметры роутера проверены.')
  assert.equal(await stages.first().locator('.activity-status').count(), 0)
  assert.equal(await stages.count(), 2)
  assert.equal(await stages.nth(1).locator('.activity-card').getAttribute('data-state'), 'working')

  // Send follow-up while turn is active -> routes via steer
  assert.equal(await page.locator('.composer-input').getAttribute('placeholder'), 'Добавьте уточнение…')
  await sendMessage(page, 'Уточнение по порту')
  await page.waitForFunction(() => window.__steerCalls.length === 1)
  assert.equal(await page.evaluate(() => window.__steerCalls[0].text), 'Уточнение по порту')

  // A new activity after the steer must not be folded into the earlier card.
  await page.evaluate(requestId => {
    window.__emitAgentEvent({
      type: 'stage_rewrite',
      stageId: 'st-2',
      state: 'done',
      roundId: 'r3',
      requestId
    })
    window.__emitAgentEvent({ type: 'steer_applied', content: 'Уточнение по порту', requestId })
    window.__emitAgentEvent({ type: 'tool_start', callId: 'post-steer', toolName: 'read_file', args: { path: 'port.ts' }, roundId: 'r4', requestId })
    window.__emitAgentEvent({ type: 'tool_result', callId: 'post-steer', result: 'ok', requestId })
    window.__emitAgentEvent({ type: 'token', content: 'Всё настроено ', roundId: 'r3', requestId })
    window.__emitAgentEvent({ type: 'token', content: 'корректно.', roundId: 'r3', requestId })
    window.__emitAgentEvent({
      type: 'history',
      messages: [
        { role: 'assistant', content: 'Всё настроено корректно.' }
      ],
      requestId
    })
    window.__emitAgentEvent({ type: 'done', requestId })
  }, call.requestId)

  await page.waitForFunction(() => document.querySelector('.composer-input')?.getAttribute('placeholder') === 'Напишите сообщение')
  assert.equal(await stages.nth(1).locator('.activity-card').getAttribute('data-state'), 'done')
  assert.equal(await stages.count(), 3)
  assert.equal(await stages.last().evaluate(stage => {
    const user = [...document.querySelectorAll('.chat-message-user')].at(-1)
    return Boolean(user.compareDocumentPosition(stage) & Node.DOCUMENT_POSITION_FOLLOWING)
  }), true)
  assert.equal(await page.locator('.chat-reply-copy').textContent(), 'Всё настроено корректно.')
  assert.equal(await page.locator('.chat-reply .chat-message-assistant').getAttribute('aria-busy'), null)

  // Next turn preserves synced backend history
  await sendMessage(page, 'А что насчёт ключа?')
  await page.waitForFunction(() => window.__chatCalls.length === 2)
  const secondHistory = await page.evaluate(() => window.__chatCalls[1].history)
  assert.deepEqual(secondHistory, [
    { role: 'user', content: 'Проверь конфигурацию' },
    { role: 'assistant', content: 'Всё настроено корректно.' },
    { role: 'user', content: 'А что насчёт ключа?' }
  ])
})

rendererTest('live chat displays router error cleanly and closes any working stage card', async page => {
  await page.addInitScript(() => {
    const listeners = new Set()
    window.__chatCalls = []
    window.__emitAgentEvent = evt => {
      for (const listener of listeners) listener(evt)
    }
    window.api = {
      agent: {
        chat: (history, settings, requestId) => {
          window.__chatCalls.push({ history, settings, requestId })
        },
        steer: () => {},
        cancel: () => {},
        discardSession: () => {},
        generateTitle: async () => null,
        onEvent: cb => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        removeListeners: () => listeners.clear()
      }
    }
  })

  await page.goto(rendererUrl)
  await sendMessage(page, 'Тест ошибки')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  const requestId = await page.evaluate(() => window.__chatCalls[0].requestId)

  await page.evaluate(id => {
    window.__emitAgentEvent({ type: 'stage_start', stageId: 'err-stage', message: 'Подключаюсь к роутеру.', requestId: id })
    window.__emitAgentEvent({ type: 'error', message: 'Укажите API-ключ роутера в настройках.', requestId: id })
  }, requestId)

  await page.waitForFunction(() => document.querySelector('.composer-input')?.getAttribute('placeholder') === 'Напишите сообщение')
  assert.equal(await page.locator('.activity-card').first().getAttribute('data-state'), 'done')
  assert.equal(await page.locator('.activity-status').count(), 0)
  assert.equal(await page.locator('.chat-reply .chat-message-assistant').textContent(), 'Укажите API-ключ роутера в настройках.')
})

rendererTest('live chat renders tool_start inside active stage and formats streaming Markdown safely', async page => {
  await page.addInitScript(() => {
    const listeners = new Set()
    window.__chatCalls = []
    window.__emitAgentEvent = evt => {
      for (const listener of listeners) listener(evt)
    }
    window.api = {
      agent: {
        chat: (history, settings, requestId) => {
          window.__chatCalls.push({ history, settings, requestId })
        },
        steer: () => {},
        cancel: () => {},
        discardSession: () => {},
        generateTitle: async () => null,
        onEvent: cb => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        removeListeners: () => listeners.clear()
      }
    }
  })

  await page.goto(rendererUrl)
  await sendMessage(page, 'Найди про Electron')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  const requestId = await page.evaluate(() => window.__chatCalls[0].requestId)

  await page.evaluate(id => {
    window.__emitAgentEvent({
      type: 'stage_start',
      stageId: 'st-web',
      message: 'Ищу сведения про `Electron`.',
      roundId: 'r1',
      requestId: id
    })
    window.__emitAgentEvent({
      type: 'tool_start',
      callId: 'c1',
      toolName: 'web_search',
      args: { query: 'electron 35' },
      displayLabel: 'Ищу в интернете',
      displayTarget: 'electron 35',
      stageId: 'st-web',
      roundId: 'r1',
      requestId: id
    })
    window.__emitAgentEvent({
      type: 'tool_result',
      callId: 'c1',
      result: 'ok',
      data: { toolIcon: 'search' },
      stageId: 'st-web',
      requestId: id
    })
  }, requestId)

  const stage = page.locator('.activity-stage').first()
  assert.equal(await stage.locator('.activity-message-copy code.md-inline-code').textContent(), 'Electron')
  assert.equal(await stage.locator('.activity-action').count(), 1)
  assert.equal(await stage.locator('.activity-chevron').isVisible(), true)
  await stage.locator('.activity-toggle').click()
  assert.equal(await stage.locator('.activity-toggle').getAttribute('aria-expanded'), 'true')
  assert.match(await stage.locator('.activity-action').first().textContent(), /Ищу в интернете electron 35/)

  await page.evaluate(id => {
    window.__emitAgentEvent({
      type: 'stage_rewrite',
      stageId: 'st-web',
      message: 'Нашёл документацию.',
      state: 'done',
      roundId: 'r2',
      requestId: id
    })
    window.__emitAgentEvent({
      type: 'token',
      content: '## Результат\n\nПроверено **успешно*',
      roundId: 'r2',
      requestId: id
    })
  }, requestId)

  const reply = page.locator('.chat-reply-copy')
  const append = async content => {
    await page.evaluate(({ requestId, content }) => {
      window.__emitAgentEvent({ type: 'token', content, roundId: 'r2', requestId })
    }, { requestId, content })
    await page.waitForFunction(chunk => document.querySelector('.chat-reply-copy')?.closest('.chat-message')
      ?.dataset.markdown.endsWith(chunk), content)
  }
  await reply.locator('strong').waitFor()
  assert.equal(await reply.locator('strong').textContent(), 'успешно')
  await append('* с `web_search')
  assert.equal(await reply.locator('code.md-inline-code').textContent(), 'web_search')
  await append('`, *примечание')
  assert.equal(await reply.locator('em').textContent(), 'примечание')
  await append('*.\n\n- Ссылка: [Docs](https://example.com/wiki/Project_(')
  assert.equal(await reply.locator('li').first().textContent(), 'Ссылка: Docs')
  assert.equal(await reply.locator('a.md-link').count(), 0)
  await append('software))')
  const docs = reply.getByRole('link', { name: 'Docs' })
  assert.equal(await docs.getAttribute('href'), 'https://example.com/wiki/Project_(software)')
  await docs.focus()
  await append(' — подробнее.\n- Блок: [Bad](javascript:alert(1))\n- Адрес: https://example.org/a')
  assert.equal(await reply.locator('a.md-link').count(), 1)
  assert.equal(await docs.evaluate(link => link === document.activeElement), true)
  await append('bc.\n\n```ts\nconst x = 1\n```\n\nОборвано: [Черновик](https://example.net')
  assert.equal(await reply.locator('p.md-paragraph').last().textContent(), 'Оборвано: Черновик')
  await page.evaluate(id => window.__emitAgentEvent({ type: 'done', requestId: id }), requestId)
  await page.waitForFunction(() => document.querySelector('.composer-input')?.getAttribute('placeholder') === 'Напишите сообщение')

  assert.equal(await reply.locator('h2.md-heading').textContent(), 'Результат')
  assert.equal(await reply.locator('strong').textContent(), 'успешно')
  assert.equal(await reply.locator('code.md-inline-code').textContent(), 'web_search')
  assert.deepEqual(await reply.locator('a.md-link').evaluateAll(links => links.map(link => link.getAttribute('href'))), [
    'https://example.com/wiki/Project_(software)', 'https://example.org/abc'
  ])
  assert.equal(await reply.locator('p.md-paragraph').last().textContent(), 'Оборвано: [Черновик](https://example.net')
  assert.equal(await reply.locator('pre.md-code-block code').textContent(), 'const x = 1')
  const linkStyle = () => docs.evaluate(link => {
    const { color, textDecorationLine } = getComputedStyle(link)
    return { color, textDecorationLine }
  })
  const baseLinkStyle = await linkStyle()
  assert.equal(baseLinkStyle.textDecorationLine, 'none')
  await docs.hover()
  assert.deepEqual(await linkStyle(), baseLinkStyle)

  // Verify Tavily API key field exists in Settings -> Провайдер и модели
  await page.locator('#sidebar-profile').click()
  await page.locator('#sidebar-settings-nav').getByRole('tab', { name: 'Модели' }).click()
  assert.equal(await page.locator('#settings-tavily-api-key').isVisible(), true)
})

rendererTest('streaming formatting enters once as the markup becomes ready', async page => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.addInitScript(() => {
    let listener
    window.__formatAnimations = []
    const animate = Element.prototype.animate
    Element.prototype.animate = function (frames, options) {
      if (options?.id === 'reply-format-enter') {
        window.__formatAnimations.push(this.matches('.md-code-frame') ? 'CODE_FRAME' : this.tagName)
      }
      return animate.call(this, frames, options)
    }
    window.api = { agent: {
      onEvent: callback => { listener = callback; return () => {} },
      chat: (_, __, requestId) => {
        window.__appendMarkdown = content => listener({ type: 'token', content, requestId })
      }
    } }
  })
  await page.goto(rendererUrl)
  await sendMessage(page, 'Проверь потоковое форматирование')
  const append = async content => {
    await page.evaluate(value => window.__appendMarkdown(value), content)
    await page.waitForFunction(value => document.querySelector('.chat-reply [data-markdown]')?.dataset.markdown.endsWith(value), content)
  }
  const reply = page.locator('.chat-reply-copy')
  const animations = () => page.evaluate(() => window.__formatAnimations)

  const transition = await page.evaluate(() => {
    const waiting = document.querySelector('.chat-pending-card')
    const entry = waiting.closest('.chat-entry')
    window.__appendMarkdown('Начало ответа **')
    const outgoing = entry.querySelector('.chat-pending-outgoing')
    return {
      replyInPlace: Boolean(entry.querySelector('.chat-reply-copy')),
      outgoingHidden: outgoing?.getAttribute('aria-hidden'),
      animated: Boolean(outgoing?.getAnimations().length)
    }
  })
  assert.deepEqual(transition, { replyInPlace: true, outgoingHidden: 'true', animated: true })
  await page.locator('.chat-pending-outgoing').waitFor({ state: 'detached' })
  assert.equal((await reply.textContent()).trim(), 'Начало ответа')
  await append('гот')
  const bold = await reply.locator('strong').elementHandle()
  assert.deepEqual(await animations(), ['STRONG'])
  await append('ово**')
  assert.equal(await reply.locator('strong').evaluate((node, original) => node === original, bold), true)

  await append('\n\n```py')
  assert.equal(await reply.locator('.md-code-frame').count(), 0)
  await append('thon\n')
  assert.equal(await reply.locator('.md-code-header').textContent(), 'Python')
  await append('print(1)\n```\n\n> Цитата')
  assert.deepEqual(await animations(), ['STRONG', 'CODE_FRAME', 'BLOCKQUOTE'])

  await page.emulateMedia({ reducedMotion: 'reduce' })
  await append('\n\n## Заголовок')
  assert.equal(await reply.locator('h2').textContent(), 'Заголовок')
  assert.deepEqual(await animations(), ['STRONG', 'CODE_FRAME', 'BLOCKQUOTE'])
})

rendererTest('responses render nested Markdown, tasks, aligned tables, code, and math at narrow widths', async page => {
  await page.setViewportSize({ width: 410, height: 680 })
  await page.addInitScript(() => {
    let listener
    window.api = { agent: {
      onEvent: callback => { listener = callback; return () => {} },
      chat: (_, __, requestId) => { window.__sendMarkdown = content => {
        listener({ type: 'token', content, requestId })
        listener({ type: 'done', requestId })
      } }
    } }
  })
  await page.goto(rendererUrl)
  await sendMessage(page, 'Проверь форматирование')
  await page.evaluate(content => window.__sendMarkdown(content), [
    '# Документация', '## Пример', '### H3', '#### H4', '##### H5', '###### H6', '',
    '***Жирный курсив***, ~~зачёркнутый~~ и `инлайн-код`.', '',
    '8. Пункт', '   - Вложенный пункт', '     1. Вложенная нумерация', '',
    '- [x] Выполнено', '- [ ] Осталось', '',
    '> Цитата', '>', '> > Вложенная цитата', '',
    '```python', '# Python', 'def hello():', '    print("Zipply")', '```', '',
    '~~~', 'Код без языка', '~~~', '',
    '| Столбец A | Столбец B |', '| :--- | ---: |', '| лево \\| право | **жирный** |',
    `| ${'длинная_ячейка_'.repeat(8)} | Данные |`, '',
    '---', '',
    'Эмодзи: ✅ · Формула: $E=mc^2$ · Сноска[^why]', '',
    'Цена: ($) или ($10) в месяц.', '',
    '$$', '\\frac{a}{b}', '$$', '',
    '[^why]: Текст сноски.', '',
    '[Справка][docs]', '', '[docs]: https://example.com/docs', '',
    '![Рисунок](https://example.com/image.png)', '',
    '<img src=x onerror=alert(1)>', '', '[Опасная ссылка](javascript:alert(1))'
  ].join('\n'))

  const reply = page.locator('.chat-reply-copy')
  assert.equal(await reply.locator('h1, h2, h3, h4, h5, h6').count(), 6)
  assert.equal(await reply.locator('em strong, strong em').textContent(), 'Жирный курсив')
  assert.equal(await reply.locator('s').textContent(), 'зачёркнутый')
  assert.equal(await reply.locator('ol').first().getAttribute('start'), '8')
  assert.match(await reply.locator('ol ul ol li').textContent(), /Вложенная нумерация/u)
  assert.equal(await reply.locator('.task-list-item-checkbox:checked:disabled').count(), 1)
  assert.equal(await reply.locator('.task-list-item-checkbox:not(:checked):disabled').count(), 1)
  assert.match(await reply.locator('blockquote blockquote').textContent(), /Вложенная цитата/u)
  assert.equal(await reply.locator('blockquote blockquote').evaluate(quote => getComputedStyle(quote).backgroundColor), 'rgba(0, 0, 0, 0)')
  assert.equal(await reply.locator('pre .hljs-keyword').textContent(), 'def')
  assert.equal(await reply.locator('.md-code-language').textContent(), 'Python')
  await page.waitForFunction(() => document.querySelector('img.md-code-icon')?.naturalWidth > 0)
  assert.equal(await reply.locator('pre code').last().textContent(), 'Код без языка')
  assert.equal(await reply.locator('tbody td').first().textContent(), 'лево | право')
  assert.equal(await reply.locator('tbody td').last().evaluate(cell => getComputedStyle(cell).textAlign), 'right')
  assert.equal(await reply.locator('.md-table-scroll').evaluate(table => table.scrollWidth > table.clientWidth), true)
  assert.equal(await reply.locator('math').count(), 2)
  assert.equal(await reply.locator('.md-math-block math[display="block"]').count(), 1)
  assert.equal(await reply.locator('.katex-error').count(), 0)
  assert.match(await reply.textContent(), /Цена: \(\$\) или \(\$10\) в месяц\./u)
  assert.equal(await reply.locator('img.apple-emoji').getAttribute('alt'), '✅')
  assert.equal(await reply.locator('.footnote-ref a').evaluate(link => Boolean(document.getElementById(link.hash.slice(1)))), true)
  const backref = reply.getByRole('link', { name: 'Вернуться к тексту' })
  assert.equal(await backref.locator('.icon-revert').isVisible(), true)
  assert.equal(await backref.evaluate(link => Boolean(document.getElementById(link.hash.slice(1)))), true)
  assert.equal(await reply.getByRole('link', { name: 'Справка' }).getAttribute('href'), 'https://example.com/docs')
  assert.equal(await reply.getByRole('link', { name: 'Рисунок' }).getAttribute('href'), 'https://example.com/image.png')
  assert.equal(await reply.locator('img:not(.apple-emoji, .md-code-icon), a[href^="javascript:"]').count(), 0)
  for (const code of await reply.locator('code').all()) {
    const family = await code.evaluate(node => getComputedStyle(node).fontFamily)
    assert.doesNotMatch(family, /monospace|consolas/i)
  }
  assert.equal(await page.locator('.chat-feed').evaluate(feed => feed.scrollWidth <= feed.clientWidth), true)
})

rendererTest('markdown extras, image previews, and code copy work during a live reply', async page => {
  await page.clock.install()
  await page.addInitScript(() => {
    let listener
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.__copiedCode = text } } })
    window.api = { agent: {
      onEvent: callback => { listener = callback; return () => {} },
      chat: (_, __, requestId) => {
        window.__appendMarkdown = content => listener({ type: 'token', content, requestId })
        window.__finishMarkdown = () => listener({ type: 'done', requestId })
      }
    } }
  })
  let imageRequests = 0
  let releaseImage
  const imageReady = new Promise(resolve => { releaseImage = resolve })
  await page.route('https://example.com/markdown-test.png', async route => {
    imageRequests++
    await imageReady
    await route.fulfill({
      contentType: 'image/png',
      body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aPn0AAAAASUVORK5CYII=', 'base64')
    })
  })
  await page.goto(rendererUrl)
  await sendMessage(page, 'Проверь дополнительную разметку')
  const append = async content => {
    await page.evaluate(value => window.__appendMarkdown(value), content)
    await page.waitForFunction(value => document.querySelector('.chat-reply [data-markdown]')?.dataset.markdown.endsWith(value), content)
  }
  const reply = page.locator('.chat-reply-copy')
  await append('<details>\n<summary>Спойлер</summary>\nСкрытый **текст**.')
  const spoiler = reply.locator('.md-spoiler').first()
  const spoilerText = spoiler.locator('.md-spoiler-content')
  const spoilerHeight = () => spoiler.evaluate(node => node.getBoundingClientRect().height)
  const hiddenHeight = await spoilerHeight()
  assert.equal(await spoilerText.isVisible(), false)
  await page.waitForFunction(() => {
    const canvas = document.querySelector('zipply-spoiler-particles')?.shadowRoot?.querySelector('canvas')
    const context = canvas?.getContext('2d')
    return context?.getImageData(0, 0, canvas.width, canvas.height).data.some((value, index) => index % 4 === 3 && value > 0)
  })
  const spoilerButton = spoiler.getByRole('button', { name: 'Спойлер', exact: true })
  const particleLayer = spoiler.locator('zipply-spoiler-particles canvas').first()
  assert.equal(await particleLayer.evaluate(canvas => getComputedStyle(canvas).animationName), 'none')
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  assert.equal(await particleLayer.evaluate(canvas => getComputedStyle(canvas).animationName), 'md-particle-drift')
  const drift = await particleLayer.evaluate(async canvas => {
    const before = getComputedStyle(canvas).transform
    await new Promise(resolve => setTimeout(resolve, 350))
    return { before, after: getComputedStyle(canvas).transform }
  })
  assert.notEqual(drift.before, drift.after)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await spoilerButton.click()
  assert.equal(await spoilerButton.isVisible(), false)
  assert.equal(await spoilerText.evaluate(content => content === document.activeElement), true)
  assert.equal(await spoilerText.isVisible(), true)
  assert.equal(await spoiler.locator('zipply-spoiler-particles').evaluate(node => getComputedStyle(node).opacity), '0')
  assert.equal(await spoilerHeight(), hiddenHeight)
  await append('\n\nВторая строка.\n</details>\n\nТермин\n: Определение')
  assert.equal(await spoiler.locator('.md-spoiler-toggle').getAttribute('aria-expanded'), 'true')
  assert.equal(await spoiler.locator('strong').textContent(), 'текст')
  assert.equal(await reply.locator('dl dd').textContent().then(text => text.trim()), 'Определение')

  const code = '// Комментарий\nconst s = `template ${x}`;\n  console.log(s);'
  await append(['', '', '<mark>Пометка</mark> · H<sub>2</sub>O · x<sup>2</sup> · <u>Линия</u>', '',
    '<mark onclick="alert(1)">Текст</mark>', '', '\\<mark>Экранировано\\</mark>', '',
    'Сноска[^note].', '', '[^note]: Определение сноски.', '',
    '|   |   |', '| - | - |', '|   |   |', '',
    '![Пример](https://example.com/markdown-test.png)', '',
    '```javascript', code, '```'].join('\n'))
  assert.equal(await reply.locator('mark').textContent(), 'Пометка')
  assert.equal(await reply.locator('sub').textContent(), '2')
  assert.equal(await reply.locator('sup:not(.footnote-ref)').textContent(), '2')
  assert.equal(await reply.locator('u').textContent(), 'Линия')
  assert.match(await reply.textContent(), /<mark>Экранировано<\/mark>/u)
  assert.equal(await reply.locator('[onclick]').count(), 0)
  assert.equal(await reply.locator('table tbody td').count(), 2)
  assert.equal(await reply.locator('.footnote-ref a').evaluate(link => Boolean(document.getElementById(link.hash.slice(1)))), true)
  assert.equal(imageRequests, 0)
  await reply.getByRole('button', { name: 'Показать', exact: true }).click()
  const preview = reply.locator('img.md-image-content')
  try {
    assert.equal(await preview.isVisible(), false)
  } finally {
    releaseImage()
  }
  await page.waitForFunction(() => document.querySelector('img.md-image-content')?.naturalWidth > 0)
  assert.equal(await preview.getAttribute('alt'), 'Пример')
  assert.equal(imageRequests, 1)

  const copy = reply.getByRole('button', { name: 'Копировать код' })
  await copy.click()
  assert.equal(await page.evaluate(() => window.__copiedCode), code)
  const codeButton = reply.getByRole('button', { name: 'Скопировано' })
  assert.equal(await codeButton.count(), 1)
  await append('\n\nОтвет продолжается.')
  assert.equal(await preview.isVisible(), true)
  assert.equal(await spoilerText.isVisible(), true)
  await append('\n\n<details>\n<summary>Незавершённый спойлер</summary>\nСкрытый конец ответа.')
  const unfinished = reply.locator('.md-spoiler').last().locator('.md-spoiler-content')
  assert.equal(await unfinished.isVisible(), false)
  await page.evaluate(() => window.__finishMarkdown())
  assert.equal(await unfinished.textContent().then(text => text.trim()), 'Скрытый конец ответа.')
  assert.equal(await unfinished.isVisible(), false)
  const revealedHeight = await spoilerHeight()
  assert.equal(await spoilerButton.isVisible(), false)
  assert.equal(await spoilerText.isVisible(), true)
  assert.equal(await spoilerHeight(), revealedHeight)
  await reply.getByRole('button', { name: 'Скрыть', exact: true }).click()
  assert.equal(await preview.isVisible(), false)
  await page.clock.fastForward(10_000)
  assert.equal(await spoilerText.isVisible(), false)
  assert.equal(await spoilerHeight(), revealedHeight)
  await spoilerButton.click()
  assert.equal(await spoilerText.isVisible(), true)
})

rendererTest('visual blocks stream atomically, stay interactive and restore from chat history', async page => {
  await page.addInitScript(() => {
    let listener
    window.api = {
      agent: {
        onEvent: callback => { listener = callback; return () => {} },
        chat: (_, __, requestId) => {
          window.__appendVisual = content => listener({ type: 'token', content, requestId })
          window.__finishVisual = () => listener({ type: 'done', requestId })
        }
      },
      workspace: {
        loadSessions: () => ({ sessions: JSON.parse(localStorage.getItem('visual-e2e') || '[]') }),
        saveSession: async session => { localStorage.setItem('visual-e2e', JSON.stringify([session])) }
      }
    }
  })
  await page.goto(rendererUrl)
  await sendMessage(page, 'Покажи путь запроса и сравни задержку')
  const append = async content => {
    await page.evaluate(chunk => window.__appendVisual(chunk), content)
    await page.waitForFunction(chunk => document.querySelector('.chat-reply [data-markdown]')?.dataset.markdown.endsWith(chunk), content)
  }
  const diagram = {
    type: 'diagram', title: 'Путь запроса',
    nodes: [{ id: 'a', label: 'Клиент' }, { id: 'b', label: 'Сервер', detail: 'Отвечает клиенту' }],
    edges: [['a', 'b']]
  }
  const chart = {
    type: 'chart', title: 'Задержка', labels: ['До', 'После'], unit: 'мс',
    series: [{ label: 'Основной запрос', values: [120, 75] }, { label: 'Повторный запрос', values: [80, -3] }]
  }
  await append('Путь запроса\n\n```zipply-visual\n' + JSON.stringify(diagram))
  assert.equal(await page.locator('zipply-visual, .md-code-block').count(), 0)
  await append('\n```\n\n')
  const visual = page.locator('zipply-visual')
  await visual.first().getByRole('button', { name: 'Сервер' }).click()
  assert.match(await visual.first().locator('.chat-visual-detail').textContent(), /Отвечает клиенту/u)

  await append('```zipply-visual\n' + JSON.stringify(chart) + '\n```\n\n')
  const tracks = await visual.nth(1).locator('.chat-visual-bar-track').evaluateAll(nodes => nodes.map(node => node.clientWidth))
  assert.equal(new Set(tracks).size, 1)
  const repeated = visual.nth(1).getByRole('button', { name: 'Повторный запрос' })
  await repeated.click()
  assert.equal(await repeated.getAttribute('aria-pressed'), 'false')
  assert.equal(await visual.nth(1).locator('.chat-visual-bar-row:visible').count(), 2)
  const pollSource = { type: 'poll', title: 'Что показать дальше?', options: ['Схему', 'График'] }
  await append('```zipply-visual\n' + JSON.stringify(pollSource) + '\n```\n\n')
  const poll = page.locator('zipply-visual[data-visual-type="poll"]')
  const vote = poll.getByRole('button', { name: 'Голосовать' })
  assert.equal(await vote.isDisabled(), true)
  await poll.getByRole('radio', { name: 'График' }).check()
  await vote.click()
  assert.equal(await poll.getByRole('status').textContent(), 'Голос сохранён')
  await append('Сравнение готово.\n\n```zipply-visual\n{"type":"unknown"}\n```\n\n{"type":"chart","title":"Стоимость ($)","labels":["100","500"],"series":[{"label":"$ в месяц","values":[0.09,0.44]}]}')
  assert.equal(await repeated.getAttribute('aria-pressed'), 'false')
  assert.match(await visual.first().locator('.chat-visual-detail').textContent(), /Отвечает клиенту/u)
  await page.evaluate(() => window.__finishVisual())
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('visual-e2e') || '[]')[0]?.messages.some(msg => msg.content?.includes('Сравнение готово.')))
  assert.equal(await page.locator('.md-code-block').textContent(), '{"type":"unknown"}')

  await page.reload()
  assert.deepEqual(await visual.locator('.chat-visual-header').allTextContents(), ['Путь запроса', 'Задержка', 'Что показать дальше?', 'Стоимость ($)'])
  assert.equal(await poll.getByRole('radio', { name: 'График' }).isChecked(), true)
  await poll.getByRole('button', { name: 'Изменить ответ' }).click()
  await poll.getByRole('radio', { name: 'Схему' }).check()
  await vote.click()
  await page.reload()
  assert.equal(await poll.getByRole('radio', { name: 'Схему' }).isChecked(), true)
  await visual.first().getByRole('button', { name: 'Сервер' }).click()
  assert.match(await visual.first().locator('.chat-visual-detail').textContent(), /Отвечает клиенту/u)
})

rendererTest('chat persistence saves/restores turns across reload, scrollbar/bold styles apply, and expand label does not jitter', async page => {
  await page.addInitScript(() => {
    const STORAGE_KEY = 'zipply_test_sessions_store'
    const listeners = new Set()
    window.__emitAgentEvent = evt => {
      for (const listener of listeners) listener(evt)
    }
    window.__deletedSessions = []
    window.__chatCalls = []
    window.api = {
      workspace: {
        loadSessions: () => {
          try {
            const raw = localStorage.getItem(STORAGE_KEY)
            return { sessions: raw ? JSON.parse(raw) : [], errors: [] }
          } catch {
            return { sessions: [], errors: [] }
          }
        },
        saveSession: async session => {
          const raw = localStorage.getItem(STORAGE_KEY)
          const list = raw ? JSON.parse(raw) : []
          const idx = list.findIndex(item => item.id === session.id)
          if (idx >= 0) list[idx] = session
          else list.unshift(session)
          localStorage.setItem(STORAGE_KEY, JSON.stringify(list))
          return { success: true }
        },
        deleteSession: async sessionId => {
          window.__deletedSessions.push(sessionId)
          const raw = localStorage.getItem(STORAGE_KEY)
          const list = raw ? JSON.parse(raw) : []
          localStorage.setItem(STORAGE_KEY, JSON.stringify(list.filter(item => item.id !== sessionId)))
          return { success: true }
        }
      },
      agent: {
        chat: (history, settings, requestId, agentId, sessionId) => {
          window.__chatCalls.push({ history, requestId, sessionId })
        },
        cancel: () => {},
        onEvent: cb => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        }
      }
    }
  })

  await page.goto(rendererUrl)
  await page.evaluate(() => localStorage.clear())
  await page.reload()

  // 1. Verify collapsed sidebar-expand label does not jitter on pointermove or pointerleave
  const expandBtn = page.locator('.sidebar-expand')
  const expandLabel = page.locator('.sidebar-expand-label')
  const box = await expandBtn.boundingBox()
  assert.ok(box && box.height > 40)
  await page.mouse.move(box.x + box.width / 2, box.y + 50)
  const initialY = await expandBtn.evaluate(el => el.style.getPropertyValue('--expand-label-y'))
  assert.ok(initialY)
  await page.mouse.move(box.x + box.width / 2, box.y + 120)
  const afterMoveY = await expandBtn.evaluate(el => el.style.getPropertyValue('--expand-label-y'))
  assert.equal(afterMoveY, initialY, 'expand label should not jump on pointermove')
  assert.equal(await expandLabel.evaluate(el => getComputedStyle(el).pointerEvents), 'none')
  await page.mouse.move(box.x + box.width + 60, box.y + 120)
  const afterLeaveY = await expandBtn.evaluate(el => el.style.getPropertyValue('--expand-label-y'))
  assert.equal(afterLeaveY, initialY, 'expand label should keep position while fading out')

  // 2. Open sidebar & verify chat-list overflow and no fake demo seeds in persistent mode
  await page.locator('#sidebar-workspace').click()
  const chatListStyles = await page.locator('.sidebar-chat-list').evaluate(el => ({
    overflowX: getComputedStyle(el).overflowX,
    overflowY: getComputedStyle(el).overflowY
  }))
  assert.equal(chatListStyles.overflowX, 'hidden')
  assert.equal(chatListStyles.overflowY, 'auto')
  assert.equal(await page.locator('.sidebar-chat-item').count(), 0)
  assert.equal(await page.locator('.sidebar-chat-date').count(), 0)

  // 3. Send a message, emit stage + tool + markdown reply, and verify bold styling + persistence
  const contextValue = page.locator('#composer-context')
  assert.equal(await contextValue.textContent(), '0%')
  await sendMessage(page, 'Привет, сохрани этот чат')
  const call1 = await page.evaluate(() => window.__chatCalls[0])
  await page.evaluate(requestId => window.__emitAgentEvent({
    type: 'context_status', estimatedTokens: 3000, limit: 100000, compacted: false, requestId
  }), call1.requestId)
  assert.match(await contextValue.textContent(), /^≈3\s*%$/u)
  await page.evaluate(id => {
    window.__emitAgentEvent({ type: 'context_status', estimatedTokens: 3000, promptTokens: 2500, limit: 100000, compacted: false, requestId: id })
    window.__emitAgentEvent({ type: 'stage_start', stageId: 's1', message: 'Проверяю', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'tool_start', callId: 'c1', name: 'web_search', label: 'Ищу', args: { query: 'test' }, stageId: 's1', requestId: id })
    window.__emitAgentEvent({ type: 'tool_result', callId: 'c1', result: 'ok', data: { toolIcon: 'search' }, stageId: 's1', requestId: id })
    window.__emitAgentEvent({ type: 'stage_rewrite', stageId: 's1', message: 'Готово', state: 'done', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'token', content: 'Ответ **жирным** текстом', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({
      type: 'history',
      messages: [
        { role: 'assistant', content: 'Ответ **жирным** текстом' }
      ],
      requestId: id
    })
    window.__emitAgentEvent({ type: 'done', requestId: id })
  }, call1.requestId)

  await page.waitForFunction(() => document.querySelector('.composer-input')?.getAttribute('placeholder') === 'Напишите сообщение')
  assert.match(await contextValue.textContent(), /^2,5\s*%$/u)
  const boldStyles = await page.locator('.chat-reply-copy strong').evaluate(el => ({
    fontWeight: getComputedStyle(el).fontWeight,
    fontSynthesisWeight: getComputedStyle(el).fontSynthesisWeight
  }))
  assert.equal(boldStyles.fontWeight, '600')
  assert.equal(boldStyles.fontSynthesisWeight, 'none')

  // 4. Reload page and verify chat, stage card, markdown reply, and history all survived!
  await page.reload()
  if (await page.locator('#sidebar-workspace').getAttribute('aria-expanded') !== 'true') {
    await page.locator('#sidebar-workspace').click()
  }
  assert.equal(await page.locator('.sidebar-chat-item').count(), 1)
  assert.equal(await page.locator('.chat-message-user').first().textContent(), 'Привет, сохрани этот чат')
  assert.equal(await page.locator('.activity-stage').count(), 1)
  assert.equal(await page.locator('.activity-action').count(), 1)
  assert.equal(await page.locator('.chat-reply .chat-message-assistant strong').textContent(), 'жирным')
  assert.match(await contextValue.textContent(), /^2,5\s*%$/u)

  // Send follow-up after reload and verify restored history is passed to agent
  await sendMessage(page, 'Следующий вопрос')
  const call2 = await page.evaluate(() => window.__chatCalls[0])
  assert.equal(call2.history.length, 3)
  assert.equal(call2.history[0].content, 'Привет, сохрани этот чат')
  assert.equal(call2.history[1].content, 'Ответ **жирным** текстом')
  assert.equal(call2.history[2].content, 'Следующий вопрос')

  await page.locator('.sidebar-new-chat').click()
  await page.evaluate(requestId => window.__emitAgentEvent({
    type: 'context_status', estimatedTokens: 4000, limit: 100000, compacted: false, requestId
  }), call2.requestId)
  assert.equal(await contextValue.textContent(), '0%')
  const firstChat = page.locator(`.sidebar-chat-item[data-chat-id="${call2.sessionId}"]`)
  await firstChat.locator('.sidebar-chat-button').click()
  assert.match(await contextValue.textContent(), /^≈4\s*%$/u)

  // 5. Delete chat via context menu and verify deleteSession was called
  await firstChat.locator('.sidebar-chat-button').click({ button: 'right' })
  await page.locator('.zipply-context-menu .zipply-menu-item', { hasText: 'Удалить' }).click()
  await page.locator('.decision-dialog').getByRole('button', { name: 'Удалить' }).click()
  const deleted = await page.evaluate(() => window.__deletedSessions)
  assert.equal(deleted.length, 1)
  await page.evaluate(() => localStorage.clear())
})

rendererTest('projects organize nested chats, show the active project path in the header, and persist across reload', async page => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async text => { window.__copiedPath = text } }
    })
  })
  await page.goto(rendererUrl)
  await page.evaluate(() => localStorage.clear())
  await page.reload()
  await page.locator('#sidebar-workspace').click()

  // Before creating projects in browser demo, project list is hidden
  assert.equal(await page.locator('.sidebar-project-list').isVisible(), false)

  // Click Новый проект -> opens project creator card where folder path or name+path can be entered
  await page.locator('.sidebar-new-project').click()
  const pathInput = page.locator('#project-create-path')
  await pathInput.waitFor()
  await pathInput.fill('D:\\Projects\\MyApp')
  await pathInput.press('Enter')

  assert.equal(await page.locator('.sidebar-project-item').count(), 1)
  assert.equal(await page.locator('.sidebar-project-button .sidebar-chat-title').textContent(), 'MyApp')
  assert.equal(await page.locator('.project-path').count(), 0)
  const statusPill = page.locator('#chat-status-pill')
  const details = page.locator('#chat-status-details')
  const path = details.locator('.chat-status-path')
  await details.waitFor({ state: 'hidden' })
  await statusPill.hover()
  await details.waitFor()
  assert.equal(await path.textContent(), 'D:\\Projects\\MyApp')
  const copyPath = details.getByRole('button', { name: 'Копировать путь' })
  const pillBox = await statusPill.boundingBox()
  const detailsBox = await details.boundingBox()
  assert.ok(pillBox && detailsBox)
  await page.mouse.move(detailsBox.x + 10, pillBox.y + pillBox.height / 2)
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 150)))
  assert.equal(await statusPill.getAttribute('aria-expanded'), 'true')
  await copyPath.hover()
  await page.waitForFunction(() => document.querySelector('#chat-status-copy').matches(':hover'))
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 450)))
  assert.equal(await statusPill.getAttribute('aria-expanded'), 'true')
  await copyPath.click()
  assert.equal(await page.evaluate(() => window.__copiedPath), 'D:\\Projects\\MyApp')
  await details.getByRole('status').getByText('Путь скопирован').waitFor()
  await page.keyboard.press('Escape')
  await details.waitFor({ state: 'hidden' })
  assert.equal(await statusPill.evaluate(node => node === document.activeElement), true)
  await statusPill.press('Enter')
  await page.mouse.move(0, 0)
  assert.equal(await details.isVisible(), true)

  // Send a message inside project chat, then click Новый чат -> new chat stays in the same project
  await statusPill.press('Enter')
  await sendMessage(page, 'Первый запрос в проекте')
  await page.locator('.sidebar-new-chat').click()
  await details.waitFor({ state: 'hidden' })
  assert.equal(await path.textContent(), 'D:\\Projects\\MyApp')

  // Quick new-chat on collapsed rail also keeps the active project
  await sendMessage(page, 'Второй запрос в проекте')
  await page.locator('#sidebar-workspace').click()
  const quickBox = await page.locator('#sidebar-quick-new-chat').boundingBox()
  assert.ok(quickBox)
  await page.mouse.move(1, quickBox.y + 12)
  await page.locator('#sidebar-quick-new-chat').click()
  assert.equal(await path.textContent(), 'D:\\Projects\\MyApp')
  await page.locator('#sidebar-workspace').click()

  // Clicking the standalone '+' next to Чаты creates a chat outside projects
  await page.locator('#sidebar-new-standalone-chat').click()
  await details.waitFor({ state: 'hidden' })
  assert.equal(await path.textContent(), 'Папка ещё не выбрана')
  const standaloneCountBefore = await page.locator('.sidebar-chat-list .sidebar-chat-item').count()

  // Click open project -> collapses it smoothly and does NOT switch away from active chat
  await page.locator('.sidebar-project-button').click()
  assert.equal(await page.locator('.sidebar-project-item').getAttribute('data-expanded'), null)
  assert.equal(await path.textContent(), 'Папка ещё не выбрана')
  assert.equal(await page.locator('.sidebar-chat-list .sidebar-chat-item').count(), standaloneCountBefore)

  // Click collapsed project -> expands it again; create a chat inside it via '+'
  await page.locator('.sidebar-project-button').click()
  assert.equal(await page.locator('.sidebar-project-item').getAttribute('data-expanded'), '')
  await page.locator('.sidebar-project-row').hover()
  await page.locator('.sidebar-project-action').first().click()
  assert.equal(await path.textContent(), 'D:\\Projects\\MyApp')
  await sendMessage(page, 'Чат внутри проекта')
  assert.equal(await page.locator('.sidebar-project-sublist .sidebar-chat-item').count(), 3)
  assert.equal(await page.locator('.sidebar-project-sublist .sidebar-chat-date').count(), 0)

  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const projectChat = page.locator('.sidebar-project-sublist .sidebar-chat-button').first()
  for (const [title, grows] of [
    ['Длинное название чата внутри рабочего проекта', true],
    ['Чат', false]
  ]) {
    await projectChat.click({ button: 'right' })
    await page.locator('.zipply-context-menu .zipply-menu-item', { hasText: 'Переименовать' }).click()
    const renameChat = page.locator('.sidebar-project-sublist .sidebar-chat-rename')
    await renameChat.fill(title)
    const motion = await renameChat.evaluate(input => {
      const pill = document.querySelector('#chat-status-pill')
      const start = pill.getBoundingClientRect()
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      const transition = pill.getAnimations().find(animation => ['width', 'inline-size'].includes(animation.transitionProperty))
      if (!transition) return null
      transition.pause()
      transition.currentTime = 80
      const middle = pill.getBoundingClientRect()
      transition.finish()
      const end = pill.getBoundingClientRect()
      return {
        widths: [start.width, middle.width, end.width],
        centers: [start, middle, end].map(box => box.x + box.width / 2)
      }
    })
    assert.ok(motion)
    const [start, middle, end] = motion.widths
    assert.ok(grows ? start < middle && middle < end : start > middle && middle > end, JSON.stringify(motion.widths))
    assert.ok(Math.max(...motion.centers) - Math.min(...motion.centers) <= 1)
  }
  await page.emulateMedia({ reducedMotion: 'reduce' })

  // Right-click project -> rename cleanly via context menu
  await page.locator('.sidebar-project-button').click({ button: 'right' })
  await page.locator('.zipply-context-menu .zipply-menu-item', { hasText: 'Переименовать' }).click()
  const renameInput = page.locator('.sidebar-project-row .sidebar-chat-rename')
  await renameInput.fill('RenamedApp')
  await renameInput.press('Enter')
  assert.equal(await page.locator('.sidebar-project-button .sidebar-chat-title').textContent(), 'RenamedApp')

  // Reload and verify project & new name persist
  await page.reload()
  await page.locator('#sidebar-workspace').click()
  assert.equal(await page.locator('.sidebar-project-item').count(), 1)
  assert.equal(await page.locator('.sidebar-project-button .sidebar-chat-title').textContent(), 'RenamedApp')
  await page.evaluate(() => localStorage.clear())
})

rendererTest('hovering collapsed left rail reveals quick new-chat inside top of rail, starts a new chat on click, and hides when expanded', async page => {
  await page.goto(rendererUrl)
  const sidebarToggle = page.locator('#sidebar-workspace')
  const collapsedActions = page.locator('.sidebar-collapsed-actions')
  const expand = page.locator('.sidebar-expand')
  const expandLabel = page.locator('.sidebar-expand-label')
  const quickNewChat = page.locator('#sidebar-quick-new-chat')

  assert.equal(await sidebarToggle.getAttribute('aria-expanded'), 'false')
  assert.equal(await quickNewChat.evaluate(node => getComputedStyle(node).opacity), '0')

  // Send a message so the feed leaves welcome state
  await sendMessage(page, 'Первый запрос перед быстрым новым чатом')
  assert.equal(await page.locator('.chat-welcome').isVisible(), false)
  assert.equal(await page.locator('.chat-message-user').count(), 1)

  // Hover the top-left edge of the collapsed rail: quick new-chat sits directly inside the rail
  const [expandBox, quickBox] = await Promise.all([expand.boundingBox(), quickNewChat.boundingBox()])
  assert.ok(expandBox && quickBox)
  assert.equal(Math.round(quickBox.x), Math.round(expandBox.x))
  assert.equal(Math.round(quickBox.y), Math.round(expandBox.y))
  assert.equal(Math.round(quickBox.width), Math.round(expandBox.width))
  assert.equal(Math.round(quickBox.height), 42)

  await page.mouse.move(1, quickBox.y + 12)
  assert.equal(await quickNewChat.evaluate(node => getComputedStyle(node).opacity), '1')
  await quickNewChat.click()
  assert.equal(await page.locator('.chat-welcome').isVisible(), true)
  assert.equal(await page.locator('.chat-message-user').count(), 0)
  assert.equal(await page.locator('.composer-input').evaluate(node => document.activeElement === node), true)

  // Moving below the top button on the rail still reveals the expand label
  await page.mouse.move(expandBox.x + expandBox.width / 2, expandBox.y + 120)
  assert.equal(await expandLabel.evaluate(node => getComputedStyle(node).opacity), '1')
  assert.equal(await quickNewChat.evaluate(node => getComputedStyle(node).opacity), '1')

  // Expanding the sidebar hides both collapsed rail controls; collapsing restores them
  await sidebarToggle.click()
  assert.equal(await collapsedActions.isHidden(), true)
  assert.equal(await collapsedActions.evaluate(node => node.inert), true)
  await sidebarToggle.click()
  assert.equal(await collapsedActions.isVisible(), true)
  assert.equal(await collapsedActions.evaluate(node => node.inert), false)
})

rendererTest('file tool actions render diff badges, expandable inline diff, and interactive approval cards', async page => {
  await page.addInitScript(() => {
    const listeners = new Set()
    window.__chatCalls = []
    window.__approvalCalls = []
    window.__emitAgentEvent = evt => {
      for (const listener of listeners) listener(evt)
    }
    window.api = {
      agent: {
        chat: (history, settings, requestId, agentId, sessionId) => {
          window.__chatCalls.push({ history, settings, requestId, agentId, sessionId })
        },
        steer: () => {},
        cancel: () => {},
        discardSession: () => {},
        approve: (requestId, approvalId, approved) => {
          window.__approvalCalls.push({ requestId, approvalId, approved })
          return true
        },
        generateTitle: async () => null,
        onEvent: cb => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        removeListeners: () => listeners.clear()
      }
    }
  })

  await page.goto(rendererUrl)
  await sendMessage(page, 'Обнови src/app.ts')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  const requestId = await page.evaluate(() => window.__chatCalls[0].requestId)

  await page.evaluate(id => {
    window.__emitAgentEvent({ type: 'stage_start', stageId: 'fs-st', message: 'Читаю и редактирую файл.', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({
      type: 'tool_start',
      callId: 'c-read',
      toolName: 'read_file',
      displayLabel: 'Читаю',
      displayTarget: 'src/app.ts',
      stageId: 'fs-st',
      roundId: 'r1',
      requestId: id
    })
    window.__emitAgentEvent({
      type: 'tool_result',
      callId: 'c-read',
      result: 'ok',
      data: { toolIcon: 'document' },
      stageId: 'fs-st',
      requestId: id
    })
    window.__emitAgentEvent({
      type: 'tool_start',
      callId: 'c-edit',
      toolName: 'edit_file',
      displayLabel: 'Редактирую',
      displayTarget: 'src/app.ts',
      stageId: 'fs-st',
      roundId: 'r1',
      requestId: id
    })
    window.__emitAgentEvent({
      type: 'tool_result',
      callId: 'c-edit',
      result: 'ok',
      data: {
        toolIcon: 'patch',
        diagnosticsCount: 1,
        diff: {
          additions: 2,
          deletions: 1,
          hunks: [{
            header: '@@ -1,2 +1,3 @@',
            lines: [
              { type: 'del', oldLine: 1, text: 'const x = 1' },
              { type: 'add', newLine: 1, text: 'const x = 2' },
              { type: 'add', newLine: 2, text: 'const y = 3' }
            ]
          }]
        }
      },
      stageId: 'fs-st',
      requestId: id
    })
  }, requestId)

  // Expand stage card to inspect file action row + diff badges + inline diff drawer
  await page.locator('.activity-toggle').click()
  const editRow = page.locator('.activity-action').nth(1)
  assert.equal(await editRow.locator('.activity-diff-stat-add').textContent(), '+2')
  assert.equal(await editRow.locator('.activity-diff-stat-del').textContent(), '-1')
  assert.equal(await editRow.locator('.activity-diag-badge').textContent(), '1')
  assert.equal(await editRow.locator('.activity-diag-badge .icon-warning').count(), 1)
  const addBg = await editRow.locator('.activity-diff-stat-add').evaluate(el => getComputedStyle(el).backgroundColor)
  assert.equal(addBg, 'rgba(0, 0, 0, 0)')
  const fileIcon = editRow.locator('img.activity-file-icon')
  assert.equal(await fileIcon.count(), 1)
  assert.equal(await fileIcon.evaluate(img => img.complete && img.naturalWidth > 0), true)

  // A flex item is blockified by Chromium. Check the icon actually sits beside the filename.
  await page.evaluate(id => {
    window.__emitAgentEvent({
      type: 'tool_start',
      callId: 'c-env',
      toolName: 'write_file',
      displayLabel: 'Записываю файл',
      displayTarget: '.env.example',
      stageId: 'fs-st',
      roundId: 'r1',
      requestId: id
    })
    window.__emitAgentEvent({
      type: 'tool_start',
      callId: 'c-dir',
      toolName: 'list_dir',
      displayLabel: 'Просматриваю папку',
      displayTarget: '.',
      stageId: 'fs-st',
      roundId: 'r1',
      requestId: id
    })
  }, requestId)
  const envRow = page.locator('.activity-action').nth(2)
  assert.ok(await envRow.locator('.activity-file-icon.pack-icon').evaluate(el => {
    const icon = el.getBoundingClientRect()
    const label = el.nextElementSibling.getBoundingClientRect()
    return icon.width > 0 && icon.height > 0 && icon.right <= label.left && icon.top < label.bottom && icon.bottom > label.top
  }))
  const dirRow = page.locator('.activity-action').nth(3)
  assert.equal(await dirRow.locator('.activity-file-icon').count(), 0)

  // Inline file diff opener/drawer must not exist inside timeline action rows
  assert.equal(await editRow.locator('.activity-action-diff-toggle').count(), 0)
  assert.equal(await editRow.locator('.activity-action-diff').count(), 0)

  // Emit approval_request -> click Разрешить -> triggers window.api.agent.approve(..., true)
  await page.evaluate(id => {
    window.__emitAgentEvent({
      type: 'approval_request',
      approvalId: 'appr-1',
      kind: 'file',
      command: 'Удалить файл: src/old.ts',
      target: 'src/old.ts',
      details: 'Необратимое удаление файла с диска.',
      requestId: id
    })
  }, requestId)

  const card1 = page.locator('.approval-card').first()
  assert.equal(await card1.isVisible(), true)
  assert.equal(await card1.getAttribute('data-status'), 'pending')
  await card1.locator('.approval-btn-approve').click()
  assert.equal(await card1.getAttribute('data-status'), 'approved')
  assert.equal(await card1.locator('.approval-card-status').textContent(), 'Разрешено')
  assert.deepEqual(await page.evaluate(() => window.__approvalCalls), [
    { requestId, approvalId: 'appr-1', approved: true }
  ])

  // Cancelling one worker must leave unrelated approvals actionable.
  await page.evaluate(id => {
    window.__emitAgentEvent({
      type: 'approval_request',
      approvalId: 'appr-2',
      kind: 'file',
      command: 'Чтение внешнего файла',
      target: 'C:/temp/secret.txt',
      requestId: id
    })
    window.__emitAgentEvent({ type: 'approval_request', approvalId: 'worker', kind: 'file', command: 'Правка', requestId: id })
    window.__emitAgentEvent({ type: 'approval_cancelled', approvalId: 'worker', requestId: id })
  }, requestId)

  const card2 = page.locator('.approval-card').nth(1)
  assert.equal(await card2.getAttribute('data-status'), 'pending')
  assert.equal(await page.locator('.approval-card').nth(2).getAttribute('data-status'), 'cancelled')
  assert.equal(await page.evaluate(() => window.__approvalCalls.length), 1)
  await page.evaluate(id => window.__emitAgentEvent({ type: 'done', requestId: id }), requestId)
  assert.equal(await card2.getAttribute('data-status'), 'cancelled')
  assert.equal(await card2.locator('.approval-card-status').textContent(), 'Отменено')
})

rendererTest('compact approval cards deduplicate target path and composer security switcher syncs with settings', async page => {
  await page.addInitScript(() => {
    const listeners = new Set()
    window.__chatCalls = []
    window.__approvalCalls = []
    window.__emitAgentEvent = evt => {
      for (const listener of listeners) listener(evt)
    }
    window.api = {
      agent: {
        chat: (history, settings, requestId, agentId, sessionId) => {
          window.__chatCalls.push({ history, settings, requestId, agentId, sessionId })
        },
        steer: () => {},
        cancel: () => {},
        discardSession: () => {},
        approve: (requestId, approvalId, approved) => {
          window.__approvalCalls.push({ requestId, approvalId, approved })
          return true
        },
        generateTitle: async () => null,
        onEvent: cb => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        removeListeners: () => listeners.clear()
      }
    }
  })

  await page.goto(rendererUrl)
  await sendMessage(page, 'Создай ReminderBot.csproj')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  const requestId = await page.evaluate(() => window.__chatCalls[0].requestId)

  // Compact approval card with command+target shows each once; empty command shows only target box once
  await page.evaluate(id => {
    window.__emitAgentEvent({
      type: 'approval_request',
      approvalId: 'appr-write',
      kind: 'file',
      command: 'Запись файла',
      target: 'ReminderBot\\ReminderBot.csproj',
      details: '25 стр. · 612 симв.',
      requestId: id
    })
    window.__emitAgentEvent({
      type: 'approval_request',
      approvalId: 'appr-dedup',
      kind: 'file',
      command: '',
      target: 'src/unique-target.ts',
      requestId: id
    })
  }, requestId)

  const cardWrite = page.locator('.approval-card').nth(0)
  assert.equal(await cardWrite.locator('.approval-card-command').textContent(), 'Запись файла')
  assert.equal(await cardWrite.locator('.approval-card-target').textContent(), 'ReminderBot\\ReminderBot.csproj')
  assert.equal(await cardWrite.locator('.approval-card-details').textContent(), '25 стр. · 612 симв.')
  const writeBox = await cardWrite.boundingBox()
  assert.ok(writeBox && writeBox.height < 220, `expected compact approval card height, got ${writeBox?.height}`)

  const cardDedup = page.locator('.approval-card').nth(1)
  assert.equal(await cardDedup.locator('.approval-card-command').count(), 0)
  assert.equal(await cardDedup.locator('.approval-card-target').textContent(), 'src/unique-target.ts')

  await page.evaluate(id => {
    window.__emitAgentEvent({ type: 'done', requestId: id })
  }, requestId)
  assert.equal(await cardWrite.getAttribute('data-status'), 'cancelled')

  // Compact context indicator displays percentage only without text label, and access icon stays monochrome
  assert.equal((await page.locator('#composer-context-trigger').textContent()).trim(), '0%')

  // Inline composer security switcher updates UI and syncs bidirectionally with settings
  const accessTrigger = page.locator('#composer-access-trigger')
  const accessMenu = page.locator('#composer-access-menu')
  const metaColor = await page.locator('.composer-meta').evaluate(el => getComputedStyle(el).color)
  assert.equal(await accessTrigger.getAttribute('data-access-mode'), 'confirm')
  assert.equal(await accessTrigger.locator('.icon-lock').evaluate(el => getComputedStyle(el).color), metaColor)
  await accessTrigger.click()
  assert.equal(await accessTrigger.getAttribute('aria-expanded'), 'true')
  assert.equal(await accessTrigger.evaluate(el => getComputedStyle(el).outlineStyle), 'none')
  assert.equal(await accessMenu.evaluate(el => getComputedStyle(el).opacity), '1')
  await accessMenu.locator('[data-access-mode="automatic"]').click()
  await page.locator('.decision-dialog .decision-allow').click()
  assert.equal(await accessTrigger.getAttribute('aria-expanded'), 'false')
  assert.equal(await accessTrigger.getAttribute('data-access-mode'), 'automatic')
  assert.equal(await accessTrigger.locator('.icon-lock').evaluate(el => getComputedStyle(el).color), metaColor)
  assert.equal(await page.locator('#composer-access-label').textContent(), 'Автоматически')
  assert.equal(
    await page.locator('[data-setting="accessMode"] [data-value="automatic"]').getAttribute('aria-checked'),
    'true'
  )

  // Reverse sync: changing radio in Settings updates composer access trigger immediately
  await page.locator('[data-setting="accessMode"] [data-value="read-only"]').evaluate(el => el.click())
  assert.equal(await accessTrigger.getAttribute('data-access-mode'), 'read-only')
  assert.equal(await page.locator('#composer-access-label').textContent(), 'Только чтение')
})

rendererTest('standalone live chat auto-creates a dedicated workspace folder without showing project-path header', async page => {
  await page.addInitScript(() => {
    const listeners = new Set()
    window.__createdWorkspaces = []
    window.__chatCalls = []
    window.__savedSessions = []
    window.__emitAgentEvent = evt => {
      for (const listener of listeners) listener(evt)
    }
    window.api = {
      workspace: {
        loadSessions: () => ({ sessions: [], errors: [] }),
        defaultDir: 'C:/Users/demo/Zipply/workspaces',
        create: async (sessionId, title) => {
          const folderPath = `C:/Users/demo/Zipply/workspaces/${sessionId}`
          window.__createdWorkspaces.push({ sessionId, title, folderPath })
          return new Promise(resolve => {
            window.__finishWorkspaceCreation = () => resolve({ success: true, folderPath })
          })
        },
        saveSession: async session => {
          window.__savedSessions.push(session)
          return { success: true }
        },
        deleteSession: async () => ({ success: true })
      },
      agent: {
        chat: (history, settings, requestId, agentId, sessionId) => {
          window.__chatCalls.push({ history, settings, requestId, agentId, sessionId })
        },
        steer: () => {},
        cancel: () => {},
        discardSession: () => {},
        approve: () => {},
        generateTitle: async () => null,
        onEvent: cb => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        removeListeners: () => listeners.clear()
      }
    }
  })

  await page.goto(rendererUrl)
  await sendMessage(page, 'Создай тестовый файл в моей папке чата')
  await page.waitForFunction(() => window.__finishWorkspaceCreation)
  assert.equal(await page.locator('.chat-message-user').textContent(), 'Создай тестовый файл в моей папке чата')
  assert.equal(await page.locator('.chat-pending-card').isVisible(), true)
  assert.equal(await page.evaluate(() => window.__chatCalls.length), 0)
  await page.evaluate(() => window.__finishWorkspaceCreation())
  await page.waitForFunction(() => window.__chatCalls.length === 1)

  const state = await page.evaluate(() => ({
    created: window.__createdWorkspaces,
    chatCall: window.__chatCalls[0],
    hasLegacyPath: Boolean(document.querySelector('.project-path'))
  }))

  assert.equal(state.created.length, 1)
  assert.equal(state.chatCall.settings.workspacePath, state.created[0].folderPath)
  assert.equal(state.hasLegacyPath, false)

  await page.evaluate(id => window.__emitAgentEvent({ type: 'done', requestId: id }), state.chatCall.requestId)
  await page.waitForFunction(() => document.querySelector('.composer-input')?.getAttribute('placeholder') === 'Напишите сообщение')
})

rendererTest('failed tool error icons persist as icon-close and streamed replies are preserved across rounds', async page => {
  await page.addInitScript(() => {
    const listeners = new Set()
    window.__chatCalls = []
    window.__emitAgentEvent = evt => {
      for (const listener of listeners) listener(evt)
    }
    const storageKey = 'failed-tool-e2e-sessions'
    window.__memStore = JSON.parse(localStorage.getItem(storageKey) || '{}')
    window.api = {
      workspace: {
        loadSessions: () => ({ success: true, sessions: Object.values(window.__memStore) }),
        saveSession: s => {
          window.__memStore[s.id] = s
          localStorage.setItem(storageKey, JSON.stringify(window.__memStore))
          return Promise.resolve({ success: true })
        },
        deleteSession: id => { delete window.__memStore[id]; return Promise.resolve({ success: true }) },
        create: id => Promise.resolve({ success: true, folderPath: `C:\\Work\\${id}` })
      },
      agent: {
        chat: (history, settings, requestId) => { window.__chatCalls.push({ requestId }) },
        steer: () => {},
        cancel: () => {},
        discardSession: () => {},
        approve: () => {},
        generateTitle: async () => null,
        onEvent: cb => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        removeListeners: () => listeners.clear()
      }
    }
  })

  await page.goto(rendererUrl)
  await sendMessage(page, 'Сделай задачу')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  const requestId = await page.evaluate(() => window.__chatCalls[0].requestId)

  await page.evaluate(id => {
    window.__emitAgentEvent({ type: 'stage_start', stageId: 's1', message: 'Читаю файл.', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'tool_start', callId: 'c-err', toolName: 'read_file', displayLabel: 'Читаю', displayTarget: 'missing.ts', stageId: 's1', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'tool_result', callId: 'c-err', result: 'Файл не найден', error: true, stageId: 's1', requestId: id })
    window.__emitAgentEvent({ type: 'stage_rewrite', stageId: 's1', message: 'Готово.', state: 'done', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'token', content: 'Первый фрагмент.', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'round_end', roundId: 'r1', hasToolCalls: false, requestId: id })
    window.__emitAgentEvent({ type: 'done', requestId: id })
  }, requestId)

  await page.waitForFunction(() => document.querySelector('.composer-input')?.getAttribute('placeholder') === 'Напишите сообщение')
  assert.equal(await page.locator('.activity-action').first().evaluate(el => el.dataset.toolStatus), 'error')
  assert.equal(await page.locator('.chat-reply-copy').textContent(), 'Первый фрагмент.')

  await page.reload()
  await page.locator('.activity-toggle').click()
  const restoredIconClass = await page.locator('.activity-action .activity-icon > .pack-icon[data-visible]').first().getAttribute('class')
  assert.ok(restoredIconClass.includes('icon-close'), `expected icon-close, got ${restoredIconClass}`)
})

rendererTest('Файлы tab browses tree, previews/edits files with diagnostics, and inspects/reverts/commits diffs in Изменения', async page => {
  await page.addInitScript(() => {
    const listeners = new Set()
    const files = {
      'src/app.ts': 'export const value = 1\nconsole.log(value)\n',
      'README.md': '# Hello Zipply\n'
    }
    window.__workspaceCalls = []
    window.__changesCalls = []
    let staged = false
    let committed = false
    window.api = {
      workspace: {
        loadSessions: () => ({ success: true, sessions: [] }),
        saveSession: () => Promise.resolve({ success: true }),
        deleteSession: () => Promise.resolve({ success: true }),
        create: id => Promise.resolve({ success: true, folderPath: `C:\\Work\\${id}` }),
        listFiles: async (folderPath, relativePath) => {
          window.__workspaceCalls.push({ op: 'listFiles', folderPath, relativePath })
          if (relativePath === '.' || !relativePath) {
            return {
              data: [
                { name: 'src', path: 'src', kind: 'directory' },
                { name: 'README.md', path: 'README.md', kind: 'file' }
              ]
            }
          }
          if (relativePath === 'src') {
            return {
              data: [{ name: 'app.ts', path: 'src/app.ts', kind: 'file' }]
            }
          }
          return { data: [] }
        },
        readPreview: async (folderPath, relativePath) => {
          window.__workspaceCalls.push({ op: 'readPreview', folderPath, relativePath })
          const text = files[relativePath]
          return text !== undefined ? { data: { kind: 'text', text, size: text.length } } : { error: 'Not found' }
        },
        writeText: async (folderPath, relativePath, expected, content) => {
          window.__workspaceCalls.push({ op: 'writeText', folderPath, relativePath, expected, content })
          files[relativePath] = content
          return { data: true }
        },
        diagnostics: async (folderPath, relativePath, _runServer, sourceText) => {
          const text = sourceText ?? files[relativePath] ?? ''
          return {
            data: {
              supported: true,
              items: text.includes('ERR') ? [{ line: 1, column: 1, category: 'Error', message: 'Bad symbol' }] : []
            }
          }
        },
        cancelDiagnostics: () => {},
        revealFile: async (folderPath, relativePath) => {
          window.__workspaceCalls.push({ op: 'revealFile', folderPath, relativePath })
          return { data: true }
        },
        openFolder: async folderPath => {
          window.__workspaceCalls.push({ op: 'openFolder', folderPath })
          return { success: true }
        },
        watch: () => {},
        unwatch: () => {},
        onUpdated: cb => {
          window.__changesUpdateListeners = window.__changesUpdateListeners || new Set()
          window.__changesUpdateListeners.add(cb)
          return () => window.__changesUpdateListeners.delete(cb)
        }
      },
      changes: {
        getSummary: async () => {
          if (committed) {
            return {
              data: {
                mode: 'git',
                folderPath: 'C:\\Work\\s1',
                branch: 'main',
                gitInstalled: true,
                hasGitFolder: true,
                entries: [],
                totals: { files: 0, added: 0, removed: 0 }
              }
            }
          }
          return {
            data: {
              mode: 'git',
              folderPath: 'C:\\Work\\s1',
              branch: 'main',
              gitInstalled: true,
              hasGitFolder: true,
              entries: [
                {
                  id: `${staged ? 'staged' : 'unstaged'}:src/app.ts`,
                  path: 'src/app.ts',
                  status: 'modified',
                  scope: staged ? 'staged' : 'unstaged',
                  added: 1,
                  removed: 1,
                  isBinary: false,
                  touchedByChat: true
                }
              ],
              totals: { files: 1, added: 1, removed: 1 }
            }
          }
        },
        getFileDiff: async (_sid, _fp, filePath, scope, status) => ({
          data: {
            path: filePath,
            scope,
            status,
            kind: 'text',
            hunks: [{
              id: 'h0',
              index: 0,
              header: '@@ -1,2 +1,2 @@',
              oldStart: 1,
              oldLines: 2,
              newStart: 1,
              newLines: 2,
              lines: [
                { type: 'del', oldLine: 1, text: 'export const value = 0' },
                { type: 'add', newLine: 1, text: 'export const value = 1' },
                { type: 'context', oldLine: 2, newLine: 2, text: 'console.log(value)' }
              ]
            }]
          }
        }),
        stage: async (_fp, paths) => {
          staged = true
          window.__changesCalls.push({ op: 'stage', paths })
          return { data: true }
        },
        unstage: async () => ({ data: true }),
        discard: async () => ({ data: true }),
        discardAll: async () => ({ data: { discarded: 1 } }),
        revertHunk: async (_sid, _fp, filePath, scope, hunkIndex) => {
          window.__changesCalls.push({ op: 'revertHunk', filePath, scope, hunkIndex })
          return { data: true }
        },
        commit: async (_fp, message) => {
          committed = true
          window.__changesCalls.push({ op: 'commit', message })
          return { data: { sha: 'abc1234' } }
        },
        initRepo: async () => ({ data: true }),
        watch: () => {},
        unwatch: () => {},
        onUpdated: cb => {
          window.__changesUpdateListeners = window.__changesUpdateListeners || new Set()
          window.__changesUpdateListeners.add(cb)
          return () => window.__changesUpdateListeners.delete(cb)
        }
      },
      agent: {
        chat: () => {},
        steer: () => {},
        cancel: () => {},
        discardSession: () => {},
        approve: () => {},
        generateTitle: async () => null,
        onEvent: cb => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        removeListeners: () => listeners.clear()
      }
    }
  })

  await page.goto(rendererUrl)
  // Trigger chat start so active session gets workspace folder C:\Work\<id>
  await sendMessage(page, 'Привет')
  await page.waitForFunction(() => window.__workspaceCalls.length === 0)

  // Open right panel and choose "Файлы"
  await page.locator('#window-workspace').click()
  const draft = page.getByRole('tabpanel', { name: /^Новая вкладка/ })
  await draft.getByRole('button', { name: 'Файлы' }).click()

  const filesPanel = page.getByRole('tabpanel', { name: 'Файлы', exact: true })
  await filesPanel.locator('.ws-tree-row', { hasText: 'src' }).click()
  await filesPanel.locator('.ws-tree-row', { hasText: 'app.ts' }).waitFor()

  // Verify TS file icon and modified status marker in tree
  const appRow = filesPanel.locator('.ws-tree-row', { hasText: 'app.ts' })
  assert.equal(await appRow.locator('img.ws-file-icon').count(), 1)
  assert.equal(await appRow.locator('.ws-tree-status').textContent(), 'M')

  // Open file -> edit -> save
  await appRow.click()
  await filesPanel.locator('.ws-code-pre').waitFor()
  assert.ok((await filesPanel.locator('.ws-code-pre').textContent()).includes('export const value = 1'))
  assert.ok((await filesPanel.locator('.ws-code-pre .hljs-keyword').count()) > 0)
  // Neutral dark code background (no bluish cast) and matched line-height between gutter and code
  const codeMetrics = await filesPanel.evaluate(() => {
    const body = document.querySelector('.ws-viewer-body')
    const gutter = document.querySelector('.ws-code-gutter')
    const pre = document.querySelector('.ws-code-pre')
    return {
      bg: body ? getComputedStyle(body).backgroundColor : '',
      gutterLH: gutter ? getComputedStyle(gutter).lineHeight : '',
      preLH: pre ? getComputedStyle(pre).lineHeight : ''
    }
  })
  assert.equal(codeMetrics.bg, 'rgb(20, 20, 20)')
  assert.equal(codeMetrics.gutterLH, codeMetrics.preLH)
  await filesPanel.getByRole('button', { name: 'Редактировать файл' }).click()
  const editor = filesPanel.locator('.ws-editor')
  await editor.fill('export const value = 2 // ERR\nconsole.log(value)\n')
  await filesPanel.getByRole('button', { name: /^Файлы и изменения/ }).click()
  await filesPanel.getByRole('button', { name: /^Изменения/ }).click()
  await filesPanel.getByRole('button', { name: 'Файлы', exact: true }).click()
  assert.equal(await editor.inputValue(), 'export const value = 2 // ERR\nconsole.log(value)\n')
  await filesPanel.getByRole('button', { name: 'Сохранить (Ctrl+S)' }).click()
  await filesPanel.locator('.ws-diag-pill[data-has-errors="true"]').waitFor()
  assert.equal(await filesPanel.locator('.ws-diag-pill').textContent(), '1')
  assert.equal(await filesPanel.locator('.ws-diag-pill .icon-warning').isVisible(), true)

  // Back to tree, open README.md -> defaults to Норм (rendered Markdown) with Raw toggle
  await filesPanel.getByRole('button', { name: 'К списку файлов' }).click()
  await filesPanel.locator('.ws-tree').waitFor()
  await filesPanel.locator('.ws-tree-row', { hasText: 'README.md' }).click()
  await filesPanel.locator('.ws-markdown-preview').waitFor()
  assert.ok((await filesPanel.locator('.ws-markdown-preview h1').textContent()).includes('Hello Zipply'))
  await filesPanel.getByRole('button', { name: 'Raw', exact: true }).click()
  await filesPanel.locator('.ws-code-pre').waitFor()
  await filesPanel.getByRole('button', { name: 'Норм', exact: true }).click()
  await filesPanel.locator('.ws-markdown-preview').waitFor()
  await filesPanel.getByRole('button', { name: 'К списку файлов' }).click()

  // Switch sub-tab to Изменения inside Файлы
  const changesSubTab = filesPanel.getByRole('button', { name: /^Изменения/ })
  assert.equal(await changesSubTab.locator('.ws-count-badge').textContent(), '1')
  await changesSubTab.click()

  // Verify branch pill, change entry, unified diff hunk, revert hunk, stage, and commit
  await filesPanel.locator('.ws-hunk').waitFor()
  assert.equal(await filesPanel.locator('.ws-mode-pill').textContent(), 'main')
  assert.equal(await filesPanel.locator('.ws-diff-add').count(), 1)
  assert.equal(await filesPanel.locator('.ws-diff-del').count(), 1)

  await filesPanel.getByRole('button', { name: 'Откатить фрагмент' }).click()
  await page.locator('.decision-dialog .decision-danger').click()
  await page.waitForFunction(() => window.__changesCalls.some(c => c.op === 'revertHunk'))

  // Header top region drags window while right panel stays non-draggable; commit input keeps focus across refreshes
  const dragCheck = await page.evaluate(() => {
    const hdr = getComputedStyle(document.querySelector('.window-header'), '::before')
    const panel = getComputedStyle(document.querySelector('.workspace-panel'))
    return {
      headerEvents: hdr.pointerEvents,
      headerRegion: hdr.getPropertyValue('-webkit-app-region'),
      panelRegion: panel.getPropertyValue('-webkit-app-region')
    }
  })
  assert.equal(dragCheck.headerEvents, 'auto')
  assert.equal(dragCheck.headerRegion, 'drag')
  assert.equal(dragCheck.panelRegion, 'no-drag')

  const commitInput = filesPanel.locator('.ws-commit-input')
  await commitInput.click()
  await commitInput.type('feat: keep focus')
  await page.evaluate(() => {
    for (const cb of window.__changesUpdateListeners || []) cb({ folderPath: 'C:\\Work\\s1' })
  })
  await page.waitForTimeout(220)
  assert.equal(await commitInput.evaluate(el => document.activeElement === el), true)
  assert.equal(await commitInput.inputValue(), 'feat: keep focus')
  assert.equal(await filesPanel.getByRole('button', { name: 'Коммит' }).isDisabled(), false)

  await filesPanel.getByRole('button', { name: 'Подготовить все' }).click()
  await page.waitForFunction(() => window.__changesCalls.some(c => c.op === 'stage'))

  await commitInput.fill('feat: update app')
  await filesPanel.getByRole('button', { name: 'Коммит' }).click()
  await page.locator('.decision-dialog .decision-allow').click()
  await page.waitForFunction(() => window.__changesCalls.some(c => c.op === 'commit' && c.message === 'feat: update app'))
  await filesPanel.locator('.ws-empty-state', { hasText: 'Рабочее дерево чистое' }).waitFor()
  await filesPanel.locator('.ws-inline-notice', { hasText: /Коммит .* создан/ }).waitFor()
})

rendererTest('clicking file in timeline opens Файлы tab directly, wide panel splits viewer left and tree right, and CRUD works', async page => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(() => {
    localStorage.setItem('zipply_workspace_width_v1', '640')
    const listeners = new Set()
    const files = {
      'src/main.ts': 'const greeting: string = "hi"\n',
      'nested/deep.txt': 'deep target'
    }
    window.__chatCalls = []
    window.__emitAgentEvent = evt => {
      for (const listener of listeners) listener(evt)
    }
    window.api = {
      workspace: {
        loadSessions: () => ({ success: true, sessions: [] }),
        saveSession: async session => {
          window.__savedImageSession = session
          return { success: true }
        },
        deleteSession: () => Promise.resolve({ success: true }),
        create: id => Promise.resolve({ success: true, folderPath: `C:\\Work\\${id}` }),
        selectFolder: async () => 'D:/Фото',
        listFiles: async (_fp, rel) => {
          if (_fp === 'D:/Фото') {
            if (rel === 'locked') return { error: 'Доступ запрещён' }
            return { data: [
              { name: 'locked', path: 'locked', kind: 'directory' },
              ...Array.from({ length: 270 }, (_, i) => ({ name: i + '.txt', path: i + '.txt', kind: 'file' }))
            ] }
          }
          if (rel === '.' || !rel) {
            return {
              data: [
                { name: 'nested', path: 'nested', kind: 'directory' },
                { name: 'src', path: 'src', kind: 'directory' },
                ...Object.keys(files).filter(k => !k.includes('/')).map(name => ({ name, path: name, kind: 'file' }))
              ]
            }
          }
          if (rel === 'src' || rel === 'nested') {
            const prefix = `${rel}/`
            return {
              data: Object.keys(files).filter(k => k.startsWith(prefix)).map(p => ({ name: p.slice(prefix.length), path: p, kind: 'file' }))
            }
          }
          return { data: [] }
        },
        readPreview: async (_fp, rel) => {
          if (rel === 'shot.gif' && _fp === 'D:/Фото') {
            const bytes = Uint8Array.from(atob('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='), c => c.charCodeAt(0))
            return { data: { kind: 'image', mime: 'image/gif', bytes, size: bytes.length } }
          }
          const text = files[rel]
          return text !== undefined ? { data: { kind: 'text', text, size: text.length } } : { error: 'Not found' }
        },
        writeText: async (_fp, rel, _exp, content) => { files[rel] = content; return { data: true } },
        createFile: async (_fp, rel, content = '') => { files[rel] = content; return { data: rel } },
        createDir: async () => ({ data: 'docs' }),
        renameEntry: async (_fp, oldP, newP) => { files[newP] = files[oldP]; delete files[oldP]; return { data: newP } },
        deleteEntry: async (_fp, rel) => { delete files[rel]; return { data: true } },
        diagnostics: async () => ({ data: { supported: true, items: [] } }),
        cancelDiagnostics: () => {},
        revealFile: async () => ({ data: true }),
        openFolder: async () => ({ success: true }),
        watch: () => {},
        unwatch: () => {},
        onUpdated: cb => {
          window.__changesUpdateListeners = window.__changesUpdateListeners || new Set()
          window.__changesUpdateListeners.add(cb)
          return () => window.__changesUpdateListeners.delete(cb)
        }
      },
      agent: {
        chat: (history, settings, requestId) => { window.__chatCalls.push({ requestId }) },
        steer: () => {},
        cancel: () => {},
        discardSession: () => {},
        approve: () => {},
        generateTitle: async () => null,
        onEvent: cb => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        removeListeners: () => listeners.clear()
      }
    }
  })

  await page.goto(rendererUrl)
  await sendMessage(page, 'Покажи файл')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  const requestId = await page.evaluate(() => window.__chatCalls[0].requestId)

  await page.evaluate(id => {
    window.__emitAgentEvent({ type: 'stage_start', stageId: 's1', message: 'Читаю файл.', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'tool_start', callId: 'c1', toolName: 'read_file', displayLabel: 'Читаю', displayTarget: 'src/main.ts', stageId: 's1', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'tool_result', callId: 'c1', result: 'ok', data: { toolIcon: 'document' }, stageId: 's1', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'tool_start', callId: 'img', toolName: 'read_file', displayLabel: 'Читаю', displayTarget: 'D:/Фото/shot.gif', stageId: 's1', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'tool_result', callId: 'img', result: 'ok', data: { toolIcon: 'image', isImage: true, filePath: 'D:/Фото/shot.gif' }, requestId: id })
    window.__emitAgentEvent({ type: 'stage_rewrite', stageId: 's1', message: 'Прочитал файл.', state: 'done', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'done', requestId: id })
  }, requestId)

  await page.locator('.activity-toggle').click()
  await page.waitForFunction(() => window.__savedImageSession?.messages.some(message =>
    message.blocks?.some(block => block.tool?.imagePaths?.[0] === 'D:/Фото/shot.gif')))
  const summary = page.locator('.activity-images summary')
  const chevron = summary.locator('.icon-chevron')
  assert.equal(await summary.evaluate(el => getComputedStyle(el).listStyleType), 'none')
  assert.match(await chevron.evaluate(el => getComputedStyle(el).maskImage), /^url\(/)
  await summary.press('Enter')
  await page.locator('.activity-images img').click()
  await page.locator('dialog.media-lightbox[open]').waitFor()
  await page.locator('.media-lightbox-zoom-group .icon-minus').waitFor()
  await page.locator('.media-lightbox-zoom-group .icon-add').waitFor()
  await page.keyboard.press('Escape')
  await page.locator('.activity-action-file-link', { hasText: 'shot.gif' }).click()
  await page.locator('.ws-folder-bar button[aria-label$="D:/Фото"]', { hasText: 'Фото' }).waitFor()
  await page.locator('.activity-action-file-link', { hasText: 'src/main.ts' }).click()

  const filesPanel = page.getByRole('tabpanel', { name: 'Файлы', exact: true })
  await filesPanel.locator('.ws-code-pre').waitFor()
  const codeFont = await filesPanel.locator('.ws-code-pre').evaluate(node => {
    const cs = getComputedStyle(node)
    return { size: cs.fontSize, family: cs.fontFamily }
  })
  assert.equal(codeFont.size, '12px')
  assert.doesNotMatch(codeFont.family, /JetBrains Mono|Cascadia Code/u)
  // Wide split: viewer on the left, file tree visible simultaneously on the right
  const viewerBox = await filesPanel.locator('.ws-files-viewer-pane').boundingBox()
  const treeBox = await filesPanel.locator('.ws-files-tree-pane').boundingBox()
  assert.ok(viewerBox && treeBox && treeBox.width > 120 && viewerBox.x < treeBox.x, 'expected side-by-side layout with viewer left and tree right')

  // Recursive search finds nested file in collapsed folder and clears cleanly
  const searchInput = filesPanel.getByRole('searchbox', { name: 'Фильтр файлов по имени' })
  await searchInput.fill('deep.txt')
  await filesPanel.locator('.ws-tree-row', { hasText: 'deep.txt' }).waitFor()
  await filesPanel.getByRole('button', { name: 'Очистить поиск' }).click()
  assert.equal(await searchInput.inputValue(), '')

  await filesPanel.locator('.ws-folder-bar button').first().click()
  await filesPanel.locator('.ws-tree-row', { hasText: 'locked' }).click()
  await filesPanel.getByText('Доступ запрещён').waitFor()
  await filesPanel.getByText('Показать ещё…').click()
  await filesPanel.getByText('269.txt', { exact: true }).waitFor()
  await filesPanel.locator('.ws-folder-bar button').last().click()
  await filesPanel.locator('.ws-tree-row', { hasText: 'nested' }).waitFor()

  // Create notes.md via + Файл inline prompt, write full Markdown torture-test syntax and check Норм preview
  await filesPanel.getByRole('button', { name: 'Создать файл' }).click()
  await filesPanel.locator('.ws-inline-prompt input').fill('notes.md')
  await filesPanel.locator('.ws-inline-prompt button[type="submit"]').click()
  await filesPanel.locator('.ws-editor').waitFor()
  const mdSample = [
    '---',
    'title: "Test"',
    'license: MIT',
    '---',
    '',
    '[К разделу](#1-раздел)',
    '',
    '# 1. Раздел',
    '',
    '==выделено== · H~2~O · mc^2^ · <kbd>Ctrl</kbd> · <ins>вставка</ins> · <del>старое</del> · <small>мелко</small> · <abbr title="HyperText">HTML</abbr>', '',
    'Цена: $0.15 за 1M токенов (~150 токенов) ≈ $0.00002 → **~2–4¢ за 1000 сообщений**',
    '',
    '<details open><summary>Открытый блок</summary>',
    'Видно сразу',
    '</details>'
  ].join('\n')
  await filesPanel.locator('.ws-editor').fill(mdSample)
  await filesPanel.getByRole('button', { name: 'Сохранить (Ctrl+S)' }).click()
  await filesPanel.getByRole('button', { name: 'Выйти из редактирования' }).click()

  const preview = filesPanel.locator('.ws-markdown-preview')
  await preview.waitFor()
  assert.equal(await preview.locator('.md-frontmatter').count(), 1)
  assert.equal(await preview.locator('hr.md-hr').count(), 0)
  assert.equal(await preview.locator('mark').textContent(), 'выделено')
  assert.equal(await preview.locator('sub').textContent(), '2')
  assert.equal(await preview.locator('sup').textContent(), '2')
  assert.equal(await preview.locator('kbd').textContent(), 'Ctrl')
  assert.equal(await preview.locator('ins').textContent(), 'вставка')
  assert.equal(await preview.locator('del').textContent(), 'старое')
  assert.equal(await preview.locator('small').textContent(), 'мелко')
  assert.equal(await preview.locator('abbr').getAttribute('title'), 'HyperText')
  assert.equal(await preview.locator('sub').count(), 1)
  assert.equal(await preview.locator('strong', { hasText: '~2–4¢ за 1000 сообщений' }).textContent(), '~2–4¢ за 1000 сообщений')
  assert.equal(await preview.locator('.md-spoiler[data-revealed] .md-spoiler-content').isVisible(), true)
  const heading = preview.locator('[id="1-раздел"]')
  assert.equal(await heading.count(), 1)
  const anchor = preview.locator('a.md-link', { hasText: 'К разделу' })
  assert.equal(await anchor.getAttribute('target'), null)
  assert.equal(decodeURIComponent(await anchor.getAttribute('href')), '#1-раздел')
  await anchor.click()
})

rendererTest('right panel Терминал view attaches to AI sessions from timeline, creates shells, streams ANSI output, and forwards input/signals', async page => {
  page.setDefaultTimeout(2500)
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(() => {
    const agentListeners = new Set()
    const termListeners = new Set()
    const sessions = [
      {
        id: 'ai-term-1',
        origin: 'ai',
        title: 'npm test',
        command: 'npm test',
        cwd: 'C:\\Work\\proj',
        shell: 'PowerShell',
        tty: true,
        status: 'exited',
        exitCode: 0,
        signal: null,
        startedAt: 100
      }
    ]
    const buffers = {
      'ai-term-1': '\x1b[32mPASS\x1b[0m all checks\r\n'
    }
    window.__chatCalls = []
    window.__termWrites = []
    window.__termSignals = []
    window.__emitAgentEvent = evt => {
      for (const l of agentListeners) l(evt)
    }
    const emitTerm = (sessionId, event) => {
      for (const l of termListeners) l({ sessionId, workspace: 'C:\\Work\\proj', event })
    }
    window.api = {
      workspace: {
        loadSessions: () => ({ success: true, sessions: [] }),
        saveSession: () => Promise.resolve({ success: true }),
        deleteSession: () => Promise.resolve({ success: true }),
        create: id => Promise.resolve({ success: true, folderPath: 'C:\\Work\\proj' }),
        watch: () => {},
        unwatch: () => {},
        onUpdated: cb => {
          window.__changesUpdateListeners = window.__changesUpdateListeners || new Set()
          window.__changesUpdateListeners.add(cb)
          return () => window.__changesUpdateListeners.delete(cb)
        }
      },
      terminal: {
        list: async () => sessions.map(s => ({ ...s })),
        getAiLog: async () => '',
        create: async (sessionId, _ws, _cols, _rows, shell) => {
          const created = {
            id: 'user-term-1',
            origin: 'user',
            title: 'PowerShell',
            command: '',
            cwd: 'C:\\Work\\proj',
            shell: shell || 'PowerShell',
            tty: true,
            status: 'running',
            exitCode: null,
            signal: null,
            startedAt: 200
          }
          sessions.push(created)
          buffers[created.id] = 'Previous output\r\nPS C:\\Work\\proj> '
          emitTerm(sessionId, { type: 'session_created', session: created })
          return { ...created, rawBuffer: buffers[created.id], rawCursor: buffers[created.id].length }
        },
        attach: async (_sid, id) => {
          const s = sessions.find(item => item.id === id)
          const raw = buffers[id] || ''
          return { ...s, rawBuffer: raw, rawCursor: raw.length }
        },
        write: (sessionId, id, chars) => {
          window.__termWrites.push({ id, chars })
          buffers[id] = (buffers[id] || '') + chars
          emitTerm(sessionId, {
            type: 'session_output',
            terminalId: id,
            chunk: chars,
            cursor: buffers[id].length
          })
        },
        resize: () => {},
        signal: async (_sid, id, signal) => {
          window.__termSignals.push({ id, signal })
          return { ok: true }
        },
        close: async (sessionId, id) => {
          const idx = sessions.findIndex(s => s.id === id)
          if (idx !== -1) sessions.splice(idx, 1)
          emitTerm(sessionId, { type: 'session_closed', terminalId: id })
          return { ok: true }
        },
        onEvent: cb => {
          termListeners.add(cb)
          return () => termListeners.delete(cb)
        }
      },
      agent: {
        chat: (_h, _s, requestId) => { window.__chatCalls.push({ requestId }) },
        steer: () => {},
        cancel: () => {},
        discardSession: () => {},
        approve: () => {},
        generateTitle: async () => null,
        onEvent: cb => {
          agentListeners.add(cb)
          return () => agentListeners.delete(cb)
        },
        removeListeners: () => agentListeners.clear()
      }
    }
  })

  await page.goto(rendererUrl)
  await sendMessage(page, 'Запусти тесты')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  const requestId = await page.evaluate(() => window.__chatCalls[0].requestId)

  await page.evaluate(id => {
    window.__emitAgentEvent({ type: 'stage_start', stageId: 's1', message: 'Запускаю тесты.', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'tool_start', callId: 'c1', toolName: 'terminal', displayLabel: 'Выполняю команду', displayTarget: 'npm test', stageId: 's1', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'tool_result', callId: 'c1', result: 'ok', data: { toolIcon: 'terminal', terminalSessionId: 'ai-term-1' }, stageId: 's1', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'stage_rewrite', stageId: 's1', message: 'Тесты пройдены.', state: 'done', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'done', requestId: id })
  }, requestId)

  await page.locator('.activity-toggle').click()
  await page.locator('.activity-action-file-link', { hasText: 'npm test' }).click()

  const termPanel = page.getByRole('tabpanel', { name: 'Терминал', exact: true })
  const screen = termPanel.locator('.ws-term-screen')
  await screen.waitFor()
  await page.waitForFunction(() => document.querySelector('.xterm-rows')?.textContent?.includes('PASS all checks'))

  // xterm replaces spans during the first fit. Locate and sample the live glyph in one frame.
  const passColor = await page.waitForFunction(() => {
    const cell = [...document.querySelectorAll('.ws-term-screen .xterm-rows span')].find(el=>el.textContent.includes('PASS'))
    return cell && getComputedStyle(cell).color
  })
  assert.equal(await passColor.jsonValue(), 'rgb(38, 188, 104)')
  assert.equal(await termPanel.locator('.ws-term-origin-badge').textContent(), 'AI')

  // Create new interactive user terminal, focus screen directly (no bottom composer bar), type, Ctrl+C, clear, close
  assert.equal(await termPanel.locator('.ws-term-composer').count(), 0)
  await termPanel.getByRole('button', { name: 'Создать терминал' }).click()
  await page.waitForFunction(() => document.querySelectorAll('.ws-term-chip').length === 2)

  await screen.getByText('Previous output', { exact: true }).waitFor()
  await screen.click()
  await page.keyboard.type('hi')
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => window.__termWrites.some(w => w.id === 'user-term-1' && w.chars === 'h') &&
    window.__termWrites.some(w => w.id === 'user-term-1' && w.chars === '\r') &&
    document.querySelector('.xterm-rows')?.textContent?.includes('hi'))
  assert.match(await screen.locator('.xterm-rows').textContent(), /PS C:\\Work\\proj> hi/)

  assert.match(await screen.locator('.xterm-rows').textContent(), /Previous output/)

  await termPanel.getByRole('button', { name: 'Прервать (Ctrl+C)' }).click()
  await page.waitForFunction(() => window.__termSignals.some(s => s.id === 'user-term-1' && s.signal === 'SIGINT'))

  await termPanel.getByRole('button', { name: 'Очистить экран' }).click()
  await page.waitForFunction(() => !document.querySelector('.xterm-rows')?.textContent?.includes('Previous output'))

  // Verify toolbar buttons never overlap each other horizontally
  const buttonBoxes = await termPanel.locator('.ws-term-tools button:visible').evaluateAll(els =>
    els.map(el => {
      const r = el.getBoundingClientRect()
      return { left: r.left, right: r.right, width: r.width, height: r.height }
    })
  )
  assert.equal(buttonBoxes.length, 4)
  for (let i = 1; i < buttonBoxes.length; i++) {
    assert.ok(buttonBoxes[i].left >= buttonBoxes[i - 1].right, `button ${i} overlaps previous`)
  }

  await termPanel.getByRole('button', { name: 'Закрыть терминал PowerShell' }).click()
  await page.waitForFunction(() => document.querySelectorAll('.ws-term-chip').length === 1)
})

rendererTest('right panel Терминал restores saved AI terminal history after app restart', async page => {
  page.setDefaultTimeout(2500)
  await page.addInitScript(() => {
    window.api = {
      workspace: {
        loadSessions: () => ({
          success: true,
          sessions: [{ id: 'chat-restarted-1', title: 'Restored', createdAt: 1, updatedAt: 2, folderPath: 'C:\\Work\\proj', messages: [] }]
        }),
        saveSession: () => Promise.resolve({ success: true }),
        deleteSession: () => Promise.resolve({ success: true }),
        create: () => Promise.resolve({ success: true, folderPath: 'C:\\Work\\proj' }),
        watch: () => {},
        unwatch: () => {},
        onUpdated: cb => {
          window.__changesUpdateListeners = window.__changesUpdateListeners || new Set()
          window.__changesUpdateListeners.add(cb)
          return () => window.__changesUpdateListeners.delete(cb)
        }
      },
      terminal: {
        list: async () => [],
        getAiLog: async sid => (sid === 'chat-restarted-1' ? '$ echo "after-restart"\r\n\x1b[32mRESTORED_OK\x1b[0m\r\n' : ''),
        create: async () => { throw new Error('should not auto-create over history') },
        attach: async () => { throw new Error('should not attach synthetic history') },
        write: () => {},
        resize: () => {},
        signal: async () => ({ ok: true }),
        close: async () => ({ ok: true }),
        onEvent: () => () => {}
      }
    }
  })

  await page.goto(rendererUrl)
  await showHistory(page)
  await page.locator('.sidebar-chat-button', { hasText: 'Restored' }).click()
  await page.locator('#window-workspace').click()
  await page.locator('.workspace-card-picker button', { hasText: 'Терминал' }).click()

  const termPanel = page.getByRole('tabpanel', { name: 'Терминал', exact: true })
  await page.waitForFunction(() => document.querySelector('.xterm-rows')?.textContent?.includes('RESTORED_OK'))
  assert.equal(await termPanel.locator('.ws-term-chip-title').textContent(), 'История')
  for (const selector of ['.ws-terminal-notice', '.ws-term-empty']) {
    assert.match(await termPanel.locator(selector).evaluate(node => getComputedStyle(node).fontFamily), /^Inter\b/)
  }
  assert.equal(await termPanel.locator('.ws-term-origin-badge').textContent(), 'AI')
})

rendererTest('Файлы opens images (blob under CSP), videos, and SQLite databases, and Терминал scrolls overflow tabs', async page => {
  await page.addInitScript(() => {
    // 1x1 transparent PNG bytes
    const pngBytes = new Uint8Array([
      137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196,
      137, 0, 0, 0, 11, 73, 68, 65, 84, 8, 215, 99, 96, 0, 2, 0, 0, 5, 0, 1, 226, 38, 5, 155, 0, 0, 0, 0, 73, 69, 78, 68,
      174, 66, 96, 130
    ])
    const sessions = Array.from({ length: 8 }, (_, idx) => ({
      id: `s-${idx}`,
      origin: idx === 0 ? 'user' : 'ai',
      title: `Session-${idx}-PowerShell`,
      command: '',
      cwd: 'C:\\Work\\proj',
      shell: 'PowerShell',
      tty: true,
      status: idx === 0 ? 'running' : 'exited',
      exitCode: idx === 0 ? null : -1073741510,
      signal: null,
      startedAt: 100 + idx
    }))
    window.__sqliteQueries = []
    window.api = {
      workspace: {
        loadSessions: () => ({
          success: true,
          sessions: [{ id: 'chat-media-1', title: 'MediaDB', createdAt: 1, updatedAt: 2, folderPath: 'C:\\Work\\proj', messages: [] }]
        }),
        saveSession: () => Promise.resolve({ success: true }),
        deleteSession: () => Promise.resolve({ success: true }),
        create: () => Promise.resolve({ success: true, folderPath: 'C:\\Work\\proj' }),
        watch: () => {},
        unwatch: () => {},
        onUpdated: cb => {
          window.__emitWsUpdated = () => cb({ folderPath: 'C:\\Work\\proj' })
          return () => { delete window.__emitWsUpdated }
        },
        listFiles: async () => ({
          data: [
            { name: 'data.sqlite', path: 'data.sqlite', kind: 'file' },
            { name: 'shot.png', path: 'shot.png', kind: 'file' },
            { name: 'clip.mp4', path: 'clip.mp4', kind: 'file' }
          ]
        }),
        readPreview: async (_fp, rel) => {
          if (rel === 'shot.png') return { data: { kind: 'image', mime: 'image/png', bytes: pngBytes, size: pngBytes.byteLength } }
          if (rel === 'clip.mp4') return { data: { kind: 'video', mime: 'video/mp4', bytes: new Uint8Array([0, 0, 0, 24]), size: 4 } }
          if (rel === 'data.sqlite') {
            return {
              data: {
                kind: 'sqlite',
                size: 4096,
                tables: [
                  { name: 'users', type: 'table', rowCount: 2, columns: [{ name: 'id', type: 'INTEGER', pk: true, notnull: true }, { name: 'name', type: 'TEXT', pk: false, notnull: true }] },
                  { name: 'logs', type: 'table', rowCount: 1, columns: [{ name: 'msg', type: 'TEXT', pk: false, notnull: false }] }
                ],
                initialTable: 'users',
                initialData: { columns: ['id', 'name'], rows: [[1, 'Alice'], [2, null]], totalRows: 2, truncated: false, elapsedMs: 1 }
              }
            }
          }
          return { error: 'unknown' }
        },
        querySqlite: async (_fp, _rel, req) => {
          window.__sqliteQueries.push(req)
          if (req.sql) return { data: { columns: ['count'], rows: [[42]], totalRows: 1, truncated: false, elapsedMs: 2 } }
          return { data: { columns: ['msg'], rows: [['boot ok']], totalRows: 1, truncated: false, elapsedMs: 1 } }
        }
      },
      terminal: {
        list: async () => sessions.map(s => ({ ...s })),
        getAiLog: async () => '',
        create: async () => { throw new Error('unused') },
        attach: async (_sid, id) => ({ ...sessions.find(s => s.id === id), rawBuffer: `attached ${id}\r\n`, rawCursor: 12 }),
        write: () => {},
        resize: () => {},
        signal: async () => ({ ok: true }),
        close: async () => ({ ok: true }),
        onEvent: () => () => {}
      }
    }
  })

  await page.goto(rendererUrl)
  await page.locator('#sidebar-workspace').click()
  await page.locator('.sidebar-chat-button', { hasText: 'MediaDB' }).click()
  await page.locator('#window-workspace').click()
  await page.locator('.workspace-card-picker button', { hasText: 'Файлы' }).click()

  const filesPanel = page.getByRole('tabpanel', { name: 'Файлы', exact: true })
  // 1. Open photo and verify blob: image loads past CSP even if a background watcher refresh fires mid-click
  const shotRow = filesPanel.locator('.ws-tree-row', { hasText: 'shot.png' })
  await page.evaluate(() => {
    const row = Array.from(document.querySelectorAll('.ws-tree-row')).find(el => el.textContent?.includes('shot.png'))
    row?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
    window.__emitWsUpdated?.()
  })
  // Row must remain connected during pressed pointer (first click is never swallowed by DOM replacement)
  assert.equal(await shotRow.count(), 1)
  await shotRow.dispatchEvent('pointerup', { bubbles: true, button: 0 })
  await shotRow.click()
  const img = filesPanel.locator('.ws-media-preview img')
  await img.waitFor()
  await page.waitForFunction(() => document.querySelector('.ws-media-preview img')?.complete)
  assert.equal(await img.evaluate(el => el.naturalWidth), 1)
  await filesPanel.getByRole('button', { name: 'К списку файлов' }).click()

  // 2. Open video and verify blob: video element mounts cleanly
  await filesPanel.locator('.ws-tree-row', { hasText: 'clip.mp4' }).click()
  const video = filesPanel.locator('.ws-media-preview video')
  await video.waitFor()
  assert.match(await video.getAttribute('src'), /^blob:/)
  await filesPanel.getByRole('button', { name: 'К списку файлов' }).click()

  // 3. Open SQLite DB, browse table, switch table, view schema, run custom SQL
  await filesPanel.locator('.ws-tree-row', { hasText: 'data.sqlite' }).click()
  await filesPanel.locator('.ws-sql-table').waitFor()
  assert.match(await filesPanel.locator('.ws-sql-table').textContent(), /Alice.*NULL/)
  await filesPanel.locator('.ws-sql-table-chip', { hasText: 'logs' }).click()
  await page.waitForFunction(() => document.querySelector('.ws-sql-table')?.textContent?.includes('boot ok'))
  await filesPanel.getByRole('button', { name: 'Схема', exact: true }).click()
  assert.match(await filesPanel.locator('.ws-sql-table').textContent(), /msg.*TEXT/)
  await filesPanel.locator('.ws-sql-input').fill('SELECT COUNT(*) AS count FROM users')
  await filesPanel.getByRole('button', { name: 'Запрос', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.ws-sql-table')?.textContent?.includes('42'))

  // 4. Open Терминал card with 8 sessions -> check scroll arrows appear, mouse wheel/arrow scrolls strip, and -1073741510 renders cleanly as ^C
  await page.locator('.workspace-add-tab').click()
  const panels = page.locator('.workspace-card')
  await panels.last().locator('.workspace-card-picker button', { hasText: 'Терминал' }).click()
  const termPanel = page.getByRole('tabpanel', { name: 'Терминал', exact: true })
  await termPanel.locator('.ws-term-chip').first().waitFor()
  assert.equal(await termPanel.locator('.ws-term-exit-code').first().textContent(), '^C')
  const rightArrow = termPanel.getByRole('button', { name: 'Прокрутить вкладки вправо' })
  await page.waitForFunction(() => {
    const strip = document.querySelector('.ws-term-sessions')
    return strip && strip.scrollWidth > strip.clientWidth
  })
  assert.equal(await rightArrow.isVisible(), true)
  const beforeScroll = await termPanel.locator('.ws-term-sessions').evaluate(el => el.scrollLeft)
  await rightArrow.click()
  await page.waitForFunction(prev => (document.querySelector('.ws-term-sessions')?.scrollLeft ?? 0) > prev, beforeScroll)
})

async function setupPersistentAgent(page, withJournal = false) {
  await page.addInitScript(withJournal => {
    const readSaved = () => {
      try {
        return JSON.parse(localStorage.getItem('__mock_saved_sessions') || '[]')
      } catch {
        return []
      }
    }
    const writeSaved = list => {
      localStorage.setItem('__mock_saved_sessions', JSON.stringify(list))
    }
    const listeners = new Set()
    window.__chatCalls = []
    window.__emitAgentEvent = evt => {
      for (const l of listeners) l(evt)
    }
    window.api = {
      workspace: {
        loadSessions: () => ({ success: true, sessions: readSaved() }),
        saveSession: s => {
          const saved = readSaved()
          const idx = saved.findIndex(item => item.id === s.id)
          if (idx === -1) saved.push(s)
          else saved[idx] = s
          writeSaved(saved)
          return Promise.resolve({ success: true })
        },
        deleteSession: () => Promise.resolve({ success: true }),
        create: () => Promise.resolve({ success: true, folderPath: 'C:\\Work\\proj' }),
        watch: () => {},
        unwatch: () => {},
        onUpdated: cb => {
          window.__changesUpdateListeners = window.__changesUpdateListeners || new Set()
          window.__changesUpdateListeners.add(cb)
          return () => window.__changesUpdateListeners.delete(cb)
        }
      },
      agent: {
        chat: (history, settings, requestId) => { window.__chatCalls.push({ history, requestId, settings }) },
        steer: () => {},
        cancel: () => {},
        discardSession: () => {},
        approve: () => {},
        generateTitle: async () => null,
        onEvent: cb => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        removeListeners: () => listeners.clear()
      }
    }
    if (withJournal) {
      window.api.agent.getJournal = async () => JSON.parse(localStorage.getItem('__journal'))
      window.api.agent.resume = () => { window.__continued = true }
    }
  }, withJournal)

  await page.goto(rendererUrl)
}

rendererTest('phased responses keep one commentary and one final answer with their original ids after reload', async page => {
  page.setDefaultTimeout(3500)
  await setupPersistentAgent(page)
  await sendMessage(page, 'Сравни конфигурации')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  const notes = [
    { role: 'assistant', phase: 'commentary', isProgressUpdate: true, itemId: 'r1:note', roundId: 'r1', content: 'Порт сервера совпадает в обоих файлах.' },
    { role: 'assistant', phase: 'final_answer', itemId: 'r2:answer', roundId: 'r2', content: 'Различается только адрес сервера.' }
  ]
  await page.evaluate(messages => {
    const emit = event => window.__emitAgentEvent({ ...event, requestId: window.__chatCalls[0].requestId })
    const [note, answer] = messages
    for (let i = 0; i < 2; i++) emit({ type: 'assistant_commentary', ...note })
    emit({ type: 'token', roundId: 'r1', content: 'Ошибочный черновик' })
    emit({ type: 'round_end', roundId: 'r1', hasToolCalls: false, discardDraft: true })
    emit({ type: 'token', roundId: 'r2', content: answer.content })
    emit({ type: 'round_end', roundId: 'r2', hasToolCalls: false })
    emit({ type: 'history', messages })
    emit({ type: 'answer_committed', ...answer })
    emit({ type: 'done' })
  }, notes)
  const assertTimeline = async () => {
    // The live stream and the restored Markdown use different containers.
    const final = page.getByText(notes[1].content, { exact: true })
    await final.first().waitFor()
    assert.equal(await final.count(), 1)
    assert.deepEqual(await page.locator('.activity-commentary').allTextContents(), [notes[0].content])
    assert.equal(await page.getByText('Ошибочный черновик').count(), 0)
  }
  await assertTimeline()
  await page.waitForFunction(() => localStorage.getItem('__mock_saved_sessions')?.includes('r2:answer'))
  await page.reload()
  if (!await page.getByText(notes[1].content, { exact: true }).count()) {
    if (await page.locator('#sidebar-workspace').getAttribute('aria-expanded') !== 'true') await page.locator('#sidebar-workspace').click()
    await page.locator('.sidebar-chat-button').first().click()
  }
  await assertTimeline()
  await sendMessage(page, 'Продолжай')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  assert.deepEqual(await page.evaluate(() => window.__chatCalls[0].history.filter(m => m.phase)), notes)
})

rendererTest('automatic stages stay on their side of a user correction after reload', async page => {
  page.setDefaultTimeout(3500)
  await setupPersistentAgent(page)
  await sendMessage(page, 'Проверь проект')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  const emit = events => page.evaluate(events => {
    for (const event of events) window.__emitAgentEvent({ ...event, requestId: window.__chatCalls[0].requestId })
  }, events)
  const tool = id => [
    { type: 'tool_start', callId: id, toolName: 'read_file', displayLabel: 'Читаю', displayTarget: id, roundId: id },
    { type: 'tool_result', callId: id, result: 'ok' }
  ]
  await emit(tool('before.ts'))
  await sendMessage(page, 'Начинай правки')
  await emit([
    { type: 'steer_applied', content: 'Начинай правки' },
    ...tool('after.ts'),
    { type: 'token', content: 'Проверка завершена', roundId: 'final' },
    { type: 'round_end', roundId: 'final', hasToolCalls: false },
    { type: 'done' }
  ])
  const order = () => page.locator('.chat-message-user, .activity-stage').evaluateAll(nodes =>
    nodes.map(el => el.classList.contains('activity-stage') ? el.querySelector('.activity-action')?.dataset.toolTarget : el.textContent.trim()))
  const expected = ['Проверь проект', 'before.ts', 'Начинай правки', 'after.ts']
  assert.deepEqual(await order(), expected)
  await page.waitForFunction(() => localStorage.getItem('__mock_saved_sessions')?.includes('after.ts'))
  await page.reload()
  await showHistory(page)
  await page.locator('.sidebar-chat-button').first().click()
  await page.locator('.activity-stage').nth(1).waitFor()
  assert.deepEqual(await order(), expected)
})

rendererTest('partial update_plan results advance the card without accepting the rejected step', async page => {
  await setupPersistentAgent(page)
  await sendMessage(page, 'Сверь правку и результат проверки')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  await page.evaluate(() => {
    const requestId = window.__chatCalls[0].requestId
    const emit = event => window.__emitAgentEvent({ ...event, requestId })
    const plan = [{ id: 'a', text: 'Изменить файл', status: 'completed' },
      { id: 'b', text: 'Проверить синтаксис', status: 'in_progress' }]
    emit({ type: 'tool_start', callId: 'mixed', toolName: 'update_plan' })
    emit({ type: 'tool_result', callId: 'mixed', error: true, result: 'План обновлён частично.', data: {
      plan, planUpdated: true, planRevision: 2, planTotals: { completed: 1, total: 2 },
      applied: [{ op: 'complete', id: 'a' }], rejected: [{ op: 'complete', id: 'b', code: 'evidence_pending' }]
    } })
    emit({ type: 'tool_start', callId: 'rejected', toolName: 'update_plan' })
    emit({ type: 'tool_result', callId: 'rejected', error: true, result: 'Нет подтверждения.', data: {
      planUpdated: false, planRevision: 2, plan: plan.map(step => ({ ...step, status: 'completed' }))
    } })
    emit({ type: 'done' })
  })
  const card = page.locator('.agent-plan')
  await card.waitFor()
  assert.equal(await card.count(), 1)
  assert.equal(await card.locator('li').count(), 2)
  assert.equal(await card.locator('summary > span').getAttribute('data-reel-value'), '1 из 2')
})

rendererTest('the plan counter includes queued steps and survives reload with twelve visible rows', async page => {
  await setupPersistentAgent(page)
  await sendMessage(page, 'Сверь четырнадцать файлов')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  await page.evaluate(() => {
    const requestId = window.__chatCalls[0].requestId
    const emit = event => window.__emitAgentEvent({ ...event, requestId })
    const plan = Array.from({ length: 12 }, (_, i) => ({ id: 's' + i, text: 'Прочитать файл ' + i,
      status: i ? 'pending' : 'in_progress' }))
    emit({ type: 'tool_start', callId: 'p', toolName: 'update_plan', displayLabel: 'Обновляю план' })
    emit({ type: 'tool_result', callId: 'p', result: 'ok', data: { plan, planRevision: 1, planTotals: { completed: 1, total: 13 } } })
    emit({ type: 'plan_progress', planRevision: 2, plan, planTotals: { completed: 2, total: 14 } })
    emit({ type: 'done' })
  })
  const card = page.locator('.agent-plan')
  const checkCard = async () => {
    await card.waitFor()
    assert.equal(await card.locator('li').count(), 12)
    assert.equal(await card.locator('summary > span').getAttribute('data-reel-value'), '2 из 14')
  }
  await checkCard()
  await page.waitForFunction(() => localStorage.getItem('__mock_saved_sessions')?.includes('planTotals'))
  await page.reload()
  if (!await card.count()) {
    if (await page.locator('#sidebar-workspace').getAttribute('aria-expanded') !== 'true') await page.locator('#sidebar-workspace').click()
    await page.locator('.sidebar-chat-button').first().click()
  }
  await checkCard()
})

rendererTest('plan mode applies once, replaces steps, and persists the plan and verification links', async page => {
  await setupPersistentAgent(page)
  page.setDefaultTimeout(4000)
  const chip = page.locator('#composer-plan-chip')
  const plan = page.locator('.agent-plan')
  assert.equal(await chip.isVisible(), false)
  await page.locator('#starter-plan').click()
  assert.equal(await chip.isVisible(), true)
  assert.equal(await page.locator('#composer-plan').getAttribute('aria-pressed'), 'true')
  await chip.click()
  assert.equal(await page.locator('#starter-plan').getAttribute('aria-pressed'), 'false')
  await page.locator('.composer-add').click()
  await page.locator('#composer-plan').click()
  await chip.waitFor()
  await sendMessage(page, 'Разбери проект')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  assert.equal(await page.evaluate(() => window.__chatCalls[0].settings.planMode), true)
  assert.equal(await chip.isVisible(), false)
  await page.evaluate(() => {
    const requestId = window.__chatCalls[0].requestId
    const emit = e => window.__emitAgentEvent({ requestId, ...e })
    for (const n of [1, 2]) {
      const callId = 'plan-' + n
      const steps = [{ text: 'Изучить проект', status: n === 1 ? 'in_progress' : 'completed' },
        { text: 'Перенести обработчик в src/services/authentication/SessionTokenRefreshRequestHandler.ts', status: 'pending' }]
      emit({ type: 'tool_start', callId, toolName: 'update_plan', displayLabel: 'Обновляю план' })
      emit({ type: 'tool_result', callId, result: 'ok', data: { plan: steps, toolIcon: 'plan' } })
    }
    emit({ type: 'token', content: 'План составлен.' })
    emit({ type: 'done' })
  })
  await plan.waitFor()
  assert.equal(await plan.count(), 1)
  assert.equal(await plan.locator('summary > span').textContent(), '1 из 2')
  await page.setViewportSize({ width: 360, height: 640 })
  const pending = plan.locator('li[data-state=pending]')
  await pending.waitFor()
  assert.equal(await pending.getByRole('img', { name: 'Предстоит' }).count(), 1)
  assert.ok(await pending.evaluate(el => {
    const text = el.lastElementChild
    return text.scrollWidth <= text.clientWidth && text.clientHeight > parseFloat(getComputedStyle(text).lineHeight)
  }))
  assert.ok(await plan.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth))
  await page.setViewportSize({ width: 960, height: 700 })
  await page.waitForFunction(() => localStorage.getItem('__mock_saved_sessions')?.includes('Перенести обработчик'))
  await sendMessage(page, 'Проверь результат')
  await page.waitForFunction(() => window.__chatCalls.length === 2)
  assert.equal(await page.evaluate(() => !!window.__chatCalls[1].settings.planMode), false)
  await page.evaluate(() => {
    const requestId = window.__chatCalls[1].requestId
    const emit = e => window.__emitAgentEvent({ requestId, ...e })
    const check = { commandId: 'cmd-1', terminalSessionId: 'terminal-1', toolIcon: 'terminal' }
    emit({ type: 'tool_start', toolName: 'verify', callId: 'v1', displayTarget: 'npm test', displayLabel: 'Проверяю' })
    emit({ type: 'tool_result', callId: 'v1', data: { ...check, status: 'running' }, result: 'running' })
    emit({ type: 'tool_start', toolName: 'terminal', callId: 'v2', displayLabel: 'Читаю терминал' })
    emit({ type: 'tool_result', callId: 'v2', data: { ...check, status: 'exited', exitCode: 0 }, result: 'ok' })
    emit({ type: 'token', content: 'Готово.' })
    emit({ type: 'done' })
  })
  const result = page.locator('[data-tool-label="Проверка пройдена"]')
  await result.locator('button.activity-action-target').waitFor({ state: 'attached' })
  await page.waitForFunction(() => localStorage.getItem('__mock_saved_sessions')?.includes('Проверка пройдена'))
  await page.reload()
  await page.locator('.chat-message-user', { hasText: 'Разбери проект' }).first().waitFor()
  await plan.waitFor()
  assert.equal(await plan.count(), 1)
  assert.equal(await plan.locator('li').count(), 2)
  assert.equal(await plan.locator('summary > span').textContent(), '1 из 2')
  const owner = page.locator('.activity-stage:has(.agent-plan)')
  assert.equal(await owner.locator('.activity-actions > li').count(), 0)
  assert.equal(await owner.locator('.activity-toggle').isVisible(), false)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const panel = plan.locator('.agent-plan-panel')
  await plan.locator('summary').press('Enter')
  assert.ok(await panel.evaluate(el => el.getAnimations().length > 0))
  await plan.locator('summary').press('Enter')
  await panel.evaluate(el => Promise.allSettled(el.getAnimations().map(a => a.finished)))
  assert.equal(await plan.locator('ol').isVisible(), true)
  await plan.locator('summary').press('Enter')
  await plan.locator('ol').waitFor({ state: 'hidden' })
  assert.equal(await result.getAttribute('data-terminal-session-id'), 'terminal-1')
  assert.equal(await result.locator('button.activity-action-target').textContent(), 'npm test')
})

rendererTest('live plan reveals rows in order and only animates changes to existing steps', async page => {
  await setupPersistentAgent(page)
  await sendMessage(page, 'Составь план')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const plan = page.locator('.agent-plan')
  const opening = await page.evaluate(() => {
    const requestId = window.__chatCalls[0].requestId
    window.__progress = plan => window.__emitAgentEvent({ requestId, type: 'plan_progress', plan })
    window.__steps = [
      { id: 'a', text: 'Изучить файл', status: 'in_progress' },
      { id: 'b', text: 'Обновить таблицу', status: 'pending' },
      { id: 'c', text: 'Запустить тесты', status: 'pending' }
    ]
    window.__progress(window.__steps)
    const details = document.querySelector('.agent-plan')
    const motions = details.getAnimations({ subtree: true })
    const resize = motions.find(a => a.id === 'plan-size')
    resize.pause()
    const heights = [0, 170, 600].map(ms => {
      resize.currentTime = ms
      return details.querySelector('.agent-plan-panel').getBoundingClientRect().height
    })
    resize.finish()
    return {
      heights,
      steps: motions.filter(a => a.id === 'plan-step').map(a => a.effect.getTiming().delay),
      header: motions.some(a => a.id === 'plan-heading')
    }
  })
  assert.equal(opening.header, true)
  assert.equal(opening.steps.length, 3)
  assert.ok(opening.steps.every((delay, i, all) => delay > (all[i - 1] ?? 0)))
  const [start, middle, end] = opening.heights
  assert.ok(start === 0 && middle > 0 && middle < end, JSON.stringify(opening.heights))

  const result = await plan.evaluate(async details => {
    const motions = () => details.getAnimations({ subtree: true })
      .filter(motion => motion.effect.getTiming().iterations !== Infinity)
    await Promise.allSettled(motions().map(a => a.finished))
    const last = details.querySelector('li:last-child').lastElementChild
    const [a, b, c] = window.__steps
    const done = { ...a, status: 'completed', result: 'Нашёл заголовки.' }
    const next = [done, { ...b, status: 'in_progress' }, c]
    window.__progress(next)
    const check = motions().find(a => a.id === 'plan-check')
    const ink = motions().find(a => a.id === 'plan-ink')
    const ids = motions().map(a => a.id || a.animationName)
    window.__progress(next)
    const same = motions().find(a => a.id === 'plan-check') === check && motions().find(a => a.id === 'plan-ink') === ink
    const stable = last === details.querySelector('li:last-child').lastElementChild
    await Promise.allSettled(motions().map(a => a.finished))
    window.__progress([c, done, b])
    const moved = last === details.querySelector('li:first-child').lastElementChild
    const replay = motions().some(a => a.id === 'plan-check' || a.id === 'plan-ink')
    return { ids, same, stable, moved, replay }
  })
  for (const id of ['plan-result', 'plan-check', 'plan-ink', 'text-reel-roll']) assert.ok(result.ids.includes(id), id)
  assert.ok(!result.ids.includes('plan-step') && !result.ids.includes('plan-heading'))
  assert.ok(result.same && result.stable && result.moved && !result.replay)
  await plan.locator('summary').press('Enter')
  await plan.locator('ol').waitFor({ state: 'hidden' })
  await plan.evaluate(el => {
    window.__progress(window.__steps)
    if (el.open || el.querySelector('ol').getAnimations({ subtree: true }).length) throw Error('Closed list animated')
  })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await plan.locator('summary').press('Enter')
  await plan.evaluate(el => {
    window.__progress(window.__steps.map(step => ({ ...step, status: 'completed' })))
    if (el.getAnimations({ subtree: true }).length) throw Error('Motion preference ignored')
  })
  assert.equal(await plan.locator('summary > span').textContent(), '3 из 3')
  assert.equal(await plan.locator('ol').isVisible(), true)
})

rendererTest('plan hover is inset and a wrapped step is struck through in reading order', async page => {
  await setupPersistentAgent(page)
  await sendMessage(page, 'Составь план')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const metrics = await page.evaluate(() => {
    const requestId = window.__chatCalls[0].requestId
    const first = { id: 'a', text: 'Проверить все таблицы и формулы в итоговом файле за декабрь и сохранить новую версию отчёта в общей папке', status: 'completed' }
    window.__emitAgentEvent({ requestId, type: 'plan_progress', plan: [first, { id: 'b', text: 'Закрыть отчёт', status: 'pending' }] })
    const plan = document.querySelector('.agent-plan')
    const target = plan.querySelector('.agent-step-title')
    const lines = Math.round(target.offsetHeight / parseFloat(getComputedStyle(target).lineHeight))
    const ink = plan.getAnimations({subtree:true}).find(animation => animation.id === 'plan-ink')
    const frames = ink.effect.getKeyframes()
    const hit = getComputedStyle(plan.querySelector('summary'), '::before')
    return {
      lines, offsets: frames.map(frame => frame.computedOffset),
      insets: [hit.top,hit.bottom,hit.left,hit.right].map(value => parseFloat(value)),
      radius: parseFloat(hit.borderTopLeftRadius),
      outer: parseFloat(getComputedStyle(plan.closest('.activity-card')).borderTopLeftRadius)
    }
  })
  assert.ok(metrics.lines > 1)
  assert.equal(metrics.offsets.length, 2 * metrics.lines)
  assert.ok(metrics.offsets[1] > 0 && metrics.offsets[1] < 1)
  assert.equal(metrics.offsets[1], metrics.offsets[2])
  assert.ok(metrics.insets.every(inset => inset > 0 && inset + metrics.radius === metrics.outer))
  const heading = page.locator('.agent-plan summary')
  await heading.press('Enter')
  await heading.press('Enter')
  await page.waitForFunction(() => {
    const plan = document.querySelector('.agent-plan')
    return plan.open && !plan.hasAttribute('data-closing') && !plan.querySelector('.agent-plan-panel').getAnimations().length
  })
  assert.equal(await page.locator('.agent-plan ol').isVisible(), true)
})

rendererTest('plan progress restores a single compact card with step details on a narrow screen', async page => {
  await setupPersistentAgent(page)
  page.setDefaultTimeout(5000)
  await page.setViewportSize({ width: 360, height: 770 })
  await sendMessage(page, 'Продолжай')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  await page.evaluate(() => {
    const requestId = window.__chatCalls[0].requestId
    const plan = [
      { id: 'a', text: 'Изучить авторизацию', status: 'completed', result: 'Нашёл причину в AuthService.ts' },
      { id: 'b', text: 'Запустить сборку', status: 'blocked', blocker: 'Нет доступа к серверу' },
      { id: 'c', text: 'Проверить выход', status: 'in_progress', nextAction: 'Проверю удаление токена после выхода' }
    ]
    for (let i = 0; i < 2; i++) window.__emitAgentEvent({ requestId, type: 'plan_progress', plan })
    window.__emitAgentEvent({ requestId, type: 'token', content: 'Проверяю выход.' })
    window.__emitAgentEvent({ requestId, type: 'done' })
  })
  const plan = page.locator('.agent-plan')
  await plan.waitFor()
  assert.equal(await plan.count(), 1)
  assert.equal(await plan.locator('.agent-step-detail').count(), 3)
  const planColors = () => plan.evaluate(el => {
    const color = selector => getComputedStyle(el.querySelector(selector)).color
    return {
      count: color('summary > span'),
      done: color('li[data-state=completed]'),
      fill: getComputedStyle(el.querySelector('li[data-state=completed] .agent-step-mark')).backgroundColor,
      stroke: getComputedStyle(el.querySelector('.agent-step-ink'), '::before').backgroundColor,
      check: color('li[data-state=completed] .agent-step-mark'),
      current: color('li[data-state=in_progress] .agent-step-mark'),
      detail: color('li[data-state=completed] .agent-step-detail')
    }
  })
  const initial = await planColors()
  assert.equal(initial.done, 'rgb(170, 170, 170)')
  assert.equal(initial.fill, 'rgb(10, 132, 255)')
  assert.equal(initial.stroke, initial.fill)
  assert.equal(initial.done, initial.count)
  assert.equal(initial.check, 'rgb(255, 255, 255)')
  assert.equal(initial.current, 'rgb(239, 239, 239)')
  assert.match(initial.detail, /^rgb\((\d+), \1, \1\)$/)
  await page.locator('#appearance-custom-color').evaluate(input => {
    input.value = '#20a860'
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })
  const custom = await planColors()
  assert.equal(custom.done, initial.done)
  assert.equal(custom.stroke, custom.fill)
  assert.equal(custom.fill, 'rgb(32, 168, 96)')
  assert.equal(custom.detail, initial.detail)
  await page.locator('.appearance-swatch[data-accent="#0a84ff"]').evaluate(button => button.click())
  assert.deepEqual(await planColors(), initial)
  assert.deepEqual(await plan.getByRole('img').evaluateAll(icons => icons.map(icon => icon.getAttribute('aria-label'))),
    ['Готово', 'Заблокировано', 'В работе'])
  assert.ok(await plan.evaluate(el => {
    const card = el.getBoundingClientRect()
    const marks = [...el.querySelectorAll('li svg')].map(svg => svg.getBoundingClientRect())
    return marks.length === 3 && marks.every(mark => mark.width >= 16 && mark.left - card.left >= 12 &&
      mark.left === marks[0].left && mark.right <= card.right)
  }))
  assert.ok(await plan.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth))
  async function capturePlan(path) {
    if (!path) return
    await plan.evaluate(async el => {
      await new Promise(resolve => requestAnimationFrame(resolve))
      await Promise.allSettled(el.closest('.activity-stage').getAnimations().map(anim => anim.finished))
    })
    const { x, y, width, height } = await plan.boundingBox()
    await page.screenshot({ path, clip: { x: x - 10, y: y - 10, width: width + 20, height: height + 20 } })
  }
  await capturePlan(process.env.PLAN_SCREENSHOT)
  await page.waitForFunction(() => localStorage.getItem('__mock_saved_sessions')?.includes('Нет доступа к серверу'))
  await page.reload()
  await plan.waitFor()
  assert.equal(await plan.locator('summary > span').textContent(), '1 из 3')
  assert.equal(await plan.locator('[data-state=blocked] .agent-step-detail').textContent(), 'Нет доступа к серверу')
  await page.setViewportSize({ width: 960, height: 770 })
  await capturePlan(process.env.PLAN_SCREENSHOT_WIDE)
  assert.ok(await plan.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth))
})

rendererTest('plan updates stay in place across stages and show the full command in a narrow chat', async page => {
  await setupPersistentAgent(page)
  page.setDefaultTimeout(4000)
  await page.setViewportSize({ width: 360, height: 770 })
  await sendMessage(page, 'Запусти проверку по плану')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  const plan = page.locator('.agent-plan')
  await page.evaluate(() => {
    const requestId = window.__chatCalls[0].requestId
    const emit = e => window.__emitAgentEvent({ requestId, stageId: 's1', ...e })
    emit({ type: 'stage_start', message: 'Изучаю проект' })
    emit({ type: 'tool_start', callId: 'p1', toolName: 'update_plan', displayLabel: 'Обновляю план' })
    emit({ type: 'tool_result', callId: 'p1', result: 'ok', data: { plan: [{ text: 'Проверить сборку', status: 'in_progress' }] } })
    emit({ type: 'stage_rewrite', message: 'Проект изучен', state: 'done' })
  })
  await plan.locator('summary').click()
  const command = 'node --test tests/integration/agent/very-long-regression-test-file-name-for-tools.test.cjs'
  await page.evaluate(command => {
    const requestId = window.__chatCalls[0].requestId
    const emit = e => window.__emitAgentEvent({ requestId, stageId: 's2', ...e })
    emit({ type: 'stage_start', message: 'Запускаю тесты' })
    emit({ type: 'tool_start', callId: 'v', toolName: 'verify', displayLabel: 'Проверяю', displayTarget: command })
    emit({ type: 'tool_result', callId: 'v', result: 'ok', data: { terminalSessionId: 't', status: 'exited', exitCode: 0 } })
    emit({ type: 'tool_start', callId: 'p2', toolName: 'update_plan', displayLabel: 'Обновляю план' })
    emit({ type: 'tool_result', callId: 'p2', result: 'ok', data: { plan: [{ text: 'Проверить сборку', status: 'completed' }] } })
    emit({ type: 'done' })
  }, command)
  assert.equal(await plan.count(), 1)
  assert.equal(await page.locator('.activity-stage').first().locator('.agent-plan').count(), 1)
  assert.equal(await plan.locator('summary > span').textContent(), '1 из 1')
  await plan.locator('ol').waitFor({ state: 'hidden' })
  const stage = page.locator('.activity-stage').last()
  assert.equal(await stage.locator('.activity-actions > li').count(), 1)
  await stage.locator('.activity-toggle[aria-expanded="false"]').click()
  const link = stage.locator('button.activity-action-target')
  await link.waitFor()
  assert.equal(await link.textContent(), command)
  assert.ok(await link.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth &&
    el.getBoundingClientRect().height > parseFloat(getComputedStyle(el).lineHeight)))
})

rendererTest('checkpoint dialog refreshes the preview and preserves the chat on partial restore', async page => {
  page.setDefaultTimeout(4000)
  await setupPersistentAgent(page)
  await sendMessage(page, 'Проверь файлы')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  await page.evaluate(() => {
    let revision = 0
    window.__restores = []
    window.api.changes = {
      previewCheckpoint: async () => ({ data: { available: true, token: String(++revision), truncated: revision === 1,
        changedFiles: [{path:'example.txt',action:'restore'}] } }),
      restoreCheckpoint: async (_session, _folder, _turn, token) => {
        window.__restores.push(token)
        return { data: { restored: 0, skipped: ['example.txt'] } }
      }
    }
    window.__emitAgentEvent({ type:'done', requestId:window.__chatCalls[0].requestId })
  })
  await page.locator('button[data-message-action="revert"]').first().click()
  const dialog = page.locator('.revert-confirm-dialog')
  await dialog.getByText(/Снимок неполный/).waitFor()
  await dialog.getByText('Обновить список').click()
  await dialog.getByText('Вернуть чат и файлы').click()
  await dialog.locator('.revert-confirm-error').waitFor()
  assert.match(await dialog.locator('.revert-confirm-error').textContent(), /example\.txt/)
  assert.deepEqual(await page.evaluate(() => window.__restores), ['2'])
  assert.equal(await page.locator('.chat-turn').count(), 1)
})

rendererTest('verification header follows retries while keeping failed attempts in the chat', async page => {
  await setupPersistentAgent(page)
  page.setDefaultTimeout(4000)
  for (const retry of [false, true]) {
    await sendMessage(page, retry ? 'Повтори тест' : 'Проверь тесты и сборку')
    await page.waitForFunction(count => window.__chatCalls.length === count, retry ? 2 : 1)
    await page.evaluate(retry => {
      const requestId = window.__chatCalls.at(-1).requestId
      const emit = e => window.__emitAgentEvent({ requestId, ...e })
      const checks = []
      for (const [command, passed] of [['npm test', false], [retry ? 'npm test' : 'npm run build', true]]) {
        const callId = 'c' + checks.length
        emit({ type: 'tool_start', callId, toolName: 'verify', displayLabel: 'Проверяю', displayTarget: command })
        emit({ type: 'tool_result', callId, result: 'exit', data: { status: 'exited', exitCode: passed ? 0 : 1 } })
        checks.push({ sourceCallId: callId, command, toolName: 'verify', passed })
      }
      emit({ type: 'run_summary', summary: { checks, verificationStatus: retry ? 'verified' : 'failed' } })
      emit({ type: 'done' })
    }, retry)
    const stage = page.locator('.activity-stage').last()
    const expected = retry ? 'Проверки пройдены' : 'Ошибка: проверка не прошла'
    await page.locator('.activity-stage[data-stage-title="' + expected + '"]').waitFor()
    assert.equal(await stage.locator('.activity-action[data-tool-status="error"]').count(), 1)
    assert.equal(await stage.locator('.activity-action').count(), 2)
  }
})

rendererTest('intermediate round narration folds into stage details, final answer stays outside, and reload preserves separate bubbles', async page => {
  await setupPersistentAgent(page)
  await sendMessage(page, 'Сделай бота')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  const requestId = await page.evaluate(() => window.__chatCalls[0].requestId)

  await page.evaluate(id => {
    window.__emitAgentEvent({ type: 'stage_start', stageId: 's1', message: 'Создаю бота', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'token', content: 'Пустая папка — создаю с нуля.', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'tool_start', callId: 'c1', toolName: 'write_file', displayLabel: 'Создаю', displayTarget: 'bot.py', stageId: 's1', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'tool_result', callId: 'c1', result: 'ok', stageId: 's1', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'round_end', roundId: 'r1', hasToolCalls: true, requestId: id })

    window.__emitAgentEvent({ type: 'assistant_commentary', content: 'Проверяю тесты.', roundId: 'r2', requestId: id })
    window.__emitAgentEvent({ type: 'round_end', roundId: 'r2', hasToolCalls: true, requestId: id })

    window.__emitAgentEvent({ type: 'stage_rewrite', stageId: 's1', message: 'Бот готов.', state: 'done', roundId: 'r3', requestId: id })
    window.__emitAgentEvent({ type: 'token', content: 'Готово: бот создан в bot.py.', roundId: 'r3', requestId: id })
    window.__emitAgentEvent({ type: 'round_end', roundId: 'r3', hasToolCalls: false, requestId: id })
    window.__emitAgentEvent({ type: 'done', requestId: id })
  }, requestId)

  // Only ONE outer assistant reply (the final summary), while intermediate narration lives inside the expandable stage!
  await page.locator('.chat-reply .chat-message-assistant', { hasText: 'Готово: бот создан' }).waitFor()
  assert.equal(await page.locator('.chat-reply').count(), 1)
  assert.equal(await page.locator('.activity-commentary').count(), 2)
  assert.equal(await page.locator('.activity-action').count(), 1)

  // Expand stage card -> both intermediate thoughts and tool action are visible inside details
  await page.locator('.activity-toggle').click()
  assert.match(await page.locator('.activity-actions').textContent(), /Пустая папка — создаю с нуля\.Создаю bot\.pyПроверяю тесты\./)

  // Now reload a persisted session containing commentary + 2 separate assistant text blocks and ensure they do NOT squash into one bubble
  await page.evaluate(() => {
    window.api.workspace.saveSession({
      id: 'chat-multi-1',
      title: 'Multi',
      createdAt: 10,
      updatedAt: 20,
      folderPath: 'C:\\Work\\proj',
      messages: [
        { id: 'u1', role: 'user', content: 'Сделай бота' },
        {
          id: 'a1',
          role: 'assistant',
          content: 'Первый ответ\n\nВторой ответ',
          blocks: [
            { type: 'text', id: 'b1', content: 'Бот готов.', isActivity: true, roundId: 'stage_1' },
            { type: 'thinking', id: 'b2', content: 'Промежуточная мысль', isActivity: true, roundId: 'stage_1' },
            { type: 'tool', id: 'b3', roundId: 'stage_1', tool: { id: 't1', type: 'file_edit', label: 'Создаю', targetName: 'bot.py', status: 'completed' } },
            { type: 'text', id: 'b4', content: 'Первый ответ', isActivity: false },
            { type: 'text', id: 'b5', content: 'Второй ответ', isActivity: false }
          ]
        }
      ]
    })
  })
  await page.reload()
  await showHistory(page)
  await page.locator('.sidebar-chat-button', { hasText: 'Multi' }).click()
  assert.equal(await page.locator('.chat-reply').count(), 2)
  await page.locator('.activity-toggle').click()
  assert.match(await page.locator('.activity-actions').textContent(), /Промежуточная мысль.*Создаю bot\.py/)
})

rendererTest('manual stop via Escape restores the continue button after reload', async page => {
  page.setDefaultTimeout(4000)
  await setupPersistentAgent(page, true)
  await sendMessage(page, 'Сохрани ответ')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  const requestId = await page.evaluate(() => {
    const requestId = window.__chatCalls[0].requestId
    window.__emitAgentEvent({ type: 'token', content: 'Начало', roundId: 'r1', requestId })
    return requestId
  })
  await page.locator('.composer-input').press('Escape')
  await page.waitForFunction(() => localStorage.getItem('__mock_saved_sessions')?.includes('Начало'))
  await page.evaluate(requestId => {
    localStorage.setItem('__journal', JSON.stringify({ requestId, checkpointId: requestId, manualStop: true, runId: 'saved', canResume: true, partialText: 'Начало' }))
  }, requestId)
  await page.reload()
  await showHistory(page)
  await page.locator('.sidebar-chat-button').first().click()
  await page.locator('.composer-send[data-resume="true"]').click()
  await page.waitForFunction(() => window.__continued)
  assert.equal(await page.evaluate(() => window.__chatCalls.length), 0)
})

rendererTest('retry after a network interruption extends the visible reply exactly once', async page => {
  await setupPersistentAgent(page)
  await page.evaluate(() => {
    window.api.agent.getJournal = async () => window.__journal
    window.api.agent.resume = (sessionId, settings, requestId) => { window.__resumedId = requestId }
  })
  await sendMessage(page, 'Составь список')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  await page.evaluate(() => {
    const requestId = window.__chatCalls[0].requestId
    window.__journal = { requestId, runId:'run-1', pending:true, canResume:true, partialText:'Первый пункт' }
    window.__emitAgentEvent({ type:'token', content:'Первый пункт', roundId:'r1', requestId })
    window.__emitAgentEvent({ type:'round_end', hasToolCalls:false, roundId:'r1', requestId })
    window.__emitAgentEvent({ type:'error', message:'Связь прервалась', requestId })
  })
  await page.locator('.chat-restart-row button').click()
  await page.waitForFunction(() => window.__resumedId)
  await page.evaluate(() => {
    const requestId = window.__resumedId
    window.__emitAgentEvent({ type:'token', content:' и второй.', requestId })
    window.__emitAgentEvent({ type:'done', requestId })
  })
  const reply = page.locator('.chat-reply .chat-message-assistant')
  await reply.filter({ hasText:'Первый пункт и второй.' }).waitFor()
  assert.equal(await reply.count(), 1)
  assert.equal(await page.evaluate(() => window.__chatCalls.length), 1)
})

rendererTest('manual stop resumes the same reply only for the matching journal', async page => {
  await setupPersistentAgent(page)
  await page.evaluate(() => {
    window.__resumes = []
    window.api.agent.getJournal = async () => window.__journal
    window.api.agent.resume = (sessionId, settings, requestId, agent, fallback, expectedRunId) =>
      window.__resumes.push({ requestId, expectedRunId, fallback })
  })
  await sendMessage(page, 'Составь список')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  await page.evaluate(() => {
    const requestId = window.__chatCalls[0].requestId
    window.__journal = { requestId: 'stale', runId: 'run-1', manualStop: true, canResume: true, partialText: 'Первый пункт' }
    window.__emitAgentEvent({ type: 'token', content: 'Первый пункт', roundId: 'r1', requestId })
  })
  const reply = page.locator('.chat-reply .chat-message-assistant')
  await reply.filter({ hasText: 'Первый пункт' }).waitFor()
  const send = page.locator('.composer-send')
  await send.click()
  await page.locator('.composer-send[data-resume="true"]').waitFor()
  assert.equal(await send.getAttribute('aria-label'), 'Продолжить')
  assert.equal(await page.locator('.chat-restart-row').count(), 0)
  await send.click()
  await page.locator('.resume-warning').waitFor()
  assert.equal(await page.evaluate(() => window.__resumes.length), 0)
  await page.evaluate(() => {
    window.__journal.requestId = window.__chatCalls[0].requestId
    window.__journal.active = true
    window.__journalReads = 0
    window.api.agent.getJournal = async () => {
      window.__journalReads++
      return { ...window.__journal, active: window.__journalReads <= 2 }
    }
  })
  await send.click()
  await page.waitForFunction(() => window.__resumes.length === 1)
  assert.equal(await send.getAttribute('data-stop'), 'true')
  assert.ok(await page.evaluate(() => window.__journalReads >= 3))
  assert.equal(await page.evaluate(() => window.__resumes[0].expectedRunId), 'run-1')
  await page.evaluate(() => {
    const requestId = window.__resumes[0].requestId
    window.__emitAgentEvent({ type: 'token', content: ' и второй.', roundId: 'r2', requestId })
    window.__emitAgentEvent({ type: 'done', requestId })
  })
  await reply.filter({ hasText: 'Первый пункт и второй.' }).waitFor()
  assert.equal(await reply.count(), 1)
  assert.equal(await page.evaluate(() => window.__chatCalls.length), 1)
  await page.waitForFunction(() => document.querySelector('.composer-send').disabled)
})

rendererTest('live turn shows interactive question_request options and temporary "Я всё ещё работаю" status on slow progress', async page => {
  await page.addInitScript(() => {
    const listeners = new Set()
    window.__chatCalls = []
    window.__answers = []
    window.__cancelledRequests = []
    window.__emitAgentEvent = evt => {
      for (const l of listeners) l(evt)
    }
    window.api = {
      agent: {
        chat: (_h, _s, requestId) => { window.__chatCalls.push({ requestId }) },
        steer: () => {},
        cancel: requestId => { window.__cancelledRequests.push(requestId) },
        getJournal: async () => ({ requestId: window.__cancelledRequests.at(-1), canResume: true, runId: 'run', manualStop: true }),
        resume: (_session, _settings, requestId) => window.__chatCalls.push({ requestId }),
        discardSession: () => {},
        approve: () => {},
        answer: (requestId, questionId, answer) => { window.__answers.push({ requestId, questionId, answer }) },
        generateTitle: async () => null,
        onEvent: cb => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        removeListeners: () => listeners.clear()
      }
    }
  })

  await page.goto(rendererUrl)
  await sendMessage(page, 'Настрой сервер')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  const requestId = await page.evaluate(() => window.__chatCalls[0].requestId)

  // A long-running action rolls from the initial label to the elapsed status.
  await page.evaluate(id => {
    window.__emitAgentEvent({ type: 'stage_start', stageId: 's1', message: 'Устанавливаю пакеты', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'tool_start', callId: 't1', toolName: 'terminal', displayLabel: 'Выполняю команду', displayTarget: 'npm install', stageId: 's1', roundId: 'r1', requestId: id })
  }, requestId)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const transition = await page.evaluate(async id => {
    const label = document.querySelector('.activity-status-label')
    window.__emitAgentEvent({ type: 'tool_progress', callId: 't1', elapsedSeconds: 6, statusText: 'Я всё ещё работаю', stageId: 's1', requestId: id })
    const track = label.querySelector('.text-reel-track')
    const [animation] = track.getAnimations()
    const [previous, current] = track.children
    animation.pause()
    animation.currentTime = 0
    const startTop = current.getBoundingClientRect().top
    animation.currentTime = 140
    const midTop = current.getBoundingClientRect().top
    animation.finish()
    await animation.finished
    return {
      previous: previous.textContent,
      previousHidden: previous.getAttribute('aria-hidden'),
      current: current.textContent,
      movedWithinLine: midTop < startTop && midTop > label.getBoundingClientRect().top
    }
  }, requestId)
  assert.deepEqual(transition, {
    previous: 'В работе',
    previousHidden: 'true',
    current: 'Я всё ещё работаю',
    movedWithinLine: true
  })
  await page.emulateMedia({ reducedMotion: 'reduce' })

  await page.locator('.activity-status', { hasText: 'Я всё ещё работаю · 6с' }).waitFor()
  assert.equal(await page.locator('.activity-progress-badge').textContent(), '6с')
  assert.equal(await page.locator('.composer-send').getAttribute('data-stop'), 'true')
  assert.equal(await page.locator('.composer-send').isDisabled(), false)

  // Typing a steer temporarily switches .composer-send back to submit mode, clearing restores stop mode
  await page.locator('.composer-input').fill('Уточнение')
  assert.equal(await page.locator('.composer-send').getAttribute('data-stop'), null)
  await page.locator('.composer-input').fill('')
  assert.equal(await page.locator('.composer-send').getAttribute('data-stop'), 'true')

  // Advancing seconds uses slot-reel digits without re-animating .activity-status-label
  await page.evaluate(id => {
    window.__labelBefore = document.querySelector('.activity-status-label')
    window.__emitAgentEvent({ type: 'tool_progress', callId: 't1', elapsedSeconds: 7, statusText: 'Я всё ещё работаю', stageId: 's1', requestId: id })
  }, requestId)
  await page.locator('.activity-status', { hasText: 'Я всё ещё работаю · 7с' }).waitFor()
  const labelReusedCleanly = await page.evaluate(() => {
    const label = document.querySelector('.activity-status-label')
    const reel = document.querySelector('.activity-status-reels .activity-counter-reel')
    return Boolean(label && label === window.__labelBefore && label.getAnimations().length === 0 && reel)
  })
  assert.equal(labelReusedCleanly, true)

  // After ~10s elapsed, status rotates to a varied phrase while still showing slot-reel seconds
  await page.evaluate(id => {
    window.__emitAgentEvent({ type: 'tool_progress', callId: 't1', elapsedSeconds: 10, statusText: 'Я всё ещё работаю', stageId: 's1', requestId: id })
  }, requestId)
  await page.locator('.activity-status', { hasText: '10с' }).waitFor()
  const rotatedPhrase = await page.locator('.activity-status-label').textContent()
  assert.notEqual(rotatedPhrase, 'Я всё ещё работаю')

  // Left status and right time sit cleanly aligned at opposite edges of .activity-footer
  const footerAligned = await page.evaluate(() => {
    const statusRect = document.querySelector('.activity-status').getBoundingClientRect()
    const timeRect = document.querySelector('.activity-footer .activity-meta').getBoundingClientRect()
    return statusRect.right < timeRect.left && Math.abs(statusRect.top - timeRect.top) < 6
  })
  assert.equal(footerAligned, true)

  await page.evaluate(id => {
    window.__emitAgentEvent({ type: 'tool_result', callId: 't1', result: 'ok', stageId: 's1', roundId: 'r1', requestId: id })
  }, requestId)
  await page.locator('.activity-status', { hasText: 'В работе' }).waitFor()
  assert.equal(await page.locator('.activity-progress-badge').count(), 0)

  await page.evaluate(id => {
    window.__emitAgentEvent({
      type: 'question_request',
      questionId: 'q-port',
      question: 'Какой порт использовать?',
      options: ['3000', '8080'],
      requestId: id
    })
  }, requestId)

  const qCard = page.locator('.question-card')
  await qCard.waitFor()
  await qCard.getByRole('button', { name: '8080' }).click()
  assert.equal(await qCard.getAttribute('data-status'), 'answered')
  const answers = await page.evaluate(() => window.__answers)
  assert.equal(answers.length, 1)
  assert.equal(answers[0].questionId, 'q-port')
  assert.equal(answers[0].answer, '8080')

  await page.evaluate(id => {
    window.__emitAgentEvent({ type: 'stage_rewrite', stageId: 's1', message: 'Готово', state: 'done', roundId: 'r2', requestId: id })
    window.__emitAgentEvent({ type: 'token', content: 'Запустил на порту 8080.', roundId: 'r2', requestId: id })
    window.__emitAgentEvent({ type: 'done', requestId: id })
  }, requestId)
  await page.locator('.chat-reply .chat-message-assistant', { hasText: '8080' }).waitFor()
  assert.equal(await page.locator('.composer-send').getAttribute('data-stop'), null)
  assert.equal(await page.locator('.composer-send').isDisabled(), true)

  // Clicking the existing .composer-send in stop mode cancels an active second turn via agent.cancel
  await sendMessage(page, 'Долгая задача')
  await page.waitForFunction(() => window.__chatCalls.length === 2)
  const secondReqId = await page.evaluate(() => window.__chatCalls[1].requestId)
  await page.evaluate(id => {
    window.__emitAgentEvent({ type: 'stage_start', stageId: 's2', message: 'Работаю', roundId: 'r1', requestId: id })
  }, secondReqId)
  assert.equal(await page.locator('.composer-send').getAttribute('data-stop'), 'true')
  await page.locator('.composer-send').click()
  await page.waitForFunction(id => window.__cancelledRequests.includes(id), secondReqId)
  await page.locator('.composer-send[data-resume="true"]').click()
  await page.waitForFunction(() => window.__chatCalls.length === 3)
  assert.equal(await page.getByText('Долгая задача', {exact:true}).count(), 1)
  await page.locator('.composer-input').fill('Уточнение')
  await page.locator('.composer-stop-extra').click()
  await page.waitForFunction(() => window.__cancelledRequests.includes(window.__chatCalls[2].requestId))
  await page.locator('.composer-stop-extra[aria-label="Продолжить"]').click()
  await page.waitForFunction(() => window.__chatCalls.length === 4)
  assert.equal(await page.locator('.composer-input').innerText(), 'Уточнение')
  await page.locator('.composer-input').fill('')
  await page.evaluate(() => {
    window.api.auth = { openTopUp: async () => { window.__topUp = true } }
    window.__emitAgentEvent({ type:'error', topUp:'wallet', message:'API error HTTP 402: insufficient balance', requestId:window.__chatCalls[3].requestId })
  })
  await page.locator('.chat-reply').getByText('Недостаточно средств на балансе.', { exact: true }).waitFor()
  assert.equal(await page.locator('.chat-reply .zipply-topup').count(), 0)
  assert.equal(await page.locator('.composer-send').getAttribute('data-stop'), null)
  assert.equal(await page.locator('.composer-send').isDisabled(), true)
})

rendererTest('answered single question_request collapses into compact toggleable pill and expands to Q&A summary', async page => {
  await page.addInitScript(() => {
    const listeners = new Set()
    window.__chatCalls = []
    window.__answers = []
    window.__emitAgentEvent = evt => {
      for (const l of listeners) l(evt)
    }
    window.api = {
      agent: {
        chat: (_h, _s, requestId) => { window.__chatCalls.push({ requestId }) },
        steer: () => {},
        cancel: () => {},
        discardSession: () => {},
        approve: () => {},
        answer: (requestId, questionId, answer) => { window.__answers.push({ requestId, questionId, answer }) },
        generateTitle: async () => null,
        onEvent: cb => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        removeListeners: () => listeners.clear()
      }
    }
  })

  await page.goto(rendererUrl)
  await sendMessage(page, 'Выбери порт')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  const requestId = await page.evaluate(() => window.__chatCalls[0].requestId)

  await page.evaluate(id => {
    window.__emitAgentEvent({
      type: 'question_request',
      questionId: 'q-single',
      question: 'Какой порт использовать?',
      options: ['3000', '8080'],
      requestId: id
    })
  }, requestId)

  const qCard = page.locator('.question-card')
  await qCard.waitFor()
  const toggleBtn = qCard.locator('.question-card-toggle')
  assert.equal(await toggleBtn.count(), 1)
  assert.equal(await toggleBtn.isDisabled(), true)
  assert.equal(await toggleBtn.getAttribute('aria-expanded'), null)
  assert.equal(await qCard.locator('.question-card-chevron').isVisible(), false)
  const pendingWidth = await qCard.evaluate(el => el.getBoundingClientRect().width)
  assert.ok(pendingWidth >= 400)

  await qCard.getByRole('button', { name: '8080' }).click()
  assert.equal(await qCard.getAttribute('data-status'), 'answered')
  assert.equal(await qCard.getAttribute('data-expanded'), 'false')
  assert.equal(await toggleBtn.isDisabled(), false)
  assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'false')
  assert.equal(await qCard.locator('.question-card-chevron').isVisible(), true)
  assert.equal(await qCard.locator('.question-card-collapse').evaluate(el => el.inert), true)
  assert.equal(await qCard.locator('.question-card-collapse').evaluate(el => el.getBoundingClientRect().height), 0)
  const collapsedWidth = await qCard.evaluate(el => el.getBoundingClientRect().width)
  assert.ok(collapsedWidth < pendingWidth - 100, `expected compact width < ${pendingWidth - 100}, got ${collapsedWidth}`)

  await toggleBtn.click()
  assert.equal(await qCard.getAttribute('data-expanded'), 'true')
  assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'true')
  assert.equal(await qCard.locator('.question-card-collapse').evaluate(el => el.inert), false)
  assert.equal(await qCard.locator('.question-card-collapse').evaluate(el => getComputedStyle(el).transitionDuration), '0s')
  assert.equal(await qCard.locator('.question-card-collapse').evaluate(el => getComputedStyle(el).opacity), '1')
  assert.ok(await qCard.locator('.question-card-collapse').evaluate(el => el.getBoundingClientRect().height) > 20)
  const expandedWidth = await qCard.evaluate(el => el.getBoundingClientRect().width)
  assert.equal(Math.round(expandedWidth), Math.round(pendingWidth))
  assert.equal(await qCard.locator('.question-option-btn').count(), 0)
  assert.equal(await qCard.locator('.question-custom-input').count(), 0)
  assert.equal(await qCard.locator('.approval-card-actions').count(), 0)
  assert.equal(await qCard.locator('.question-summary-prompt').textContent(), 'Какой порт использовать?')
  assert.equal(await qCard.locator('.question-summary-answer').textContent(), '8080')

  await toggleBtn.click()
  assert.equal(await qCard.getAttribute('data-expanded'), 'false')
  assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'false')
  assert.equal(await qCard.locator('.question-card-collapse').evaluate(el => el.inert), true)
  assert.equal(await qCard.locator('.question-card-collapse').evaluate(el => el.getBoundingClientRect().height), 0)
})

rendererTest('batch and skipped question_request cards collapse cleanly and expand to Q&A summary', async page => {
  await page.addInitScript(() => {
    const listeners = new Set()
    window.__chatCalls = []
    window.__answers = []
    window.__emitAgentEvent = evt => {
      for (const l of listeners) l(evt)
    }
    window.api = {
      agent: {
        chat: (_h, _s, requestId) => { window.__chatCalls.push({ requestId }) },
        steer: () => {},
        cancel: () => {},
        discardSession: () => {},
        approve: () => {},
        answer: (requestId, questionId, answer) => { window.__answers.push({ requestId, questionId, answer }) },
        generateTitle: async () => null,
        onEvent: cb => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        removeListeners: () => listeners.clear()
      }
    }
  })

  await page.goto(rendererUrl)
  await sendMessage(page, 'Собери бота')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  const requestId = await page.evaluate(() => window.__chatCalls[0].requestId)

  await page.evaluate(id => {
    window.__emitAgentEvent({
      type: 'question_request',
      questionId: 'q-batch',
      questions: [
        { question: 'Что бот должен делать?', options: ['Эхо-бот', 'Планировщик'] },
        { question: 'На каком стеке?', options: ['Python', 'Node.js'] }
      ],
      requestId: id
    })
  }, requestId)

  const batchCard = page.locator('.question-card[data-question-id="q-batch"]')
  await batchCard.waitFor()
  await batchCard.locator('.question-item').nth(1).locator('.question-custom-input').fill('c#')
  await batchCard.locator('.question-item').nth(0).getByRole('button', { name: 'Планировщик' }).click()

  assert.equal(await batchCard.getAttribute('data-status'), 'answered')
  assert.equal(await batchCard.getAttribute('data-expanded'), 'false')
  assert.equal(await batchCard.locator('.approval-card-status').textContent(), 'Отправлено')
  assert.equal(await batchCard.locator('.question-card-collapse').evaluate(el => el.getBoundingClientRect().height), 0)

  await batchCard.locator('.question-card-toggle').click()
  assert.equal(await batchCard.getAttribute('data-expanded'), 'true')
  assert.deepEqual(
    await batchCard.locator('.question-summary-prompt').allTextContents(),
    ['Что бот должен делать?', 'На каком стеке?']
  )
  assert.deepEqual(
    await batchCard.locator('.question-summary-answer').allTextContents(),
    ['Планировщик', 'c#']
  )

  await page.evaluate(id => {
    window.__emitAgentEvent({
      type: 'question_request',
      questionId: 'q-skip',
      question: 'Нужен Docker?',
      options: ['Да', 'Нет'],
      requestId: id
    })
  }, requestId)

  const skipCard = page.locator('.question-card[data-question-id="q-skip"]')
  await skipCard.waitFor()
  await skipCard.getByRole('button', { name: 'Пропустить' }).click()
  assert.equal(await skipCard.getAttribute('data-status'), 'cancelled')
  assert.equal(await skipCard.getAttribute('data-expanded'), 'false')
  assert.equal(await skipCard.locator('.approval-card-status').textContent(), 'Пропущено')
  assert.equal(await skipCard.locator('.question-card-collapse').evaluate(el => el.getBoundingClientRect().height), 0)

  await skipCard.locator('.question-card-toggle').click()
  assert.equal(await skipCard.locator('.question-summary-prompt').textContent(), 'Нужен Docker?')
  assert.equal(await skipCard.locator('.question-summary-answer').textContent(), 'Пропущено')

  // Long single-question answer stays compact on one header line, while expanded summary keeps full text
  const longOption = 'Эхо-бот (повторяет сообщения, минимальный старт для проверки длинных вариантов)'
  await page.evaluate(({ id, option }) => {
    window.__emitAgentEvent({
      type: 'question_request',
      questionId: 'q-long',
      question: 'Режим запуска?',
      options: [option, 'Другой'],
      requestId: id
    })
  }, { id: requestId, option: longOption })
  const longCard = page.locator('.question-card[data-question-id="q-long"]')
  await longCard.waitFor()
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const pendingLongWidth = await longCard.evaluate(el => el.getBoundingClientRect().width)
  await longCard.getByRole('button', { name: longOption }).click()
  await longCard.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished)))
  const collapsedLongBox = await longCard.evaluate(el => ({
    width: el.getBoundingClientRect().width,
    headerHeight: el.querySelector('.question-card-toggle').getBoundingClientRect().height,
    bodyHeight: el.querySelector('.question-card-collapse').getBoundingClientRect().height
  }))
  assert.ok(collapsedLongBox.width < pendingLongWidth - 80, `expected compact width < ${pendingLongWidth - 80}, got ${collapsedLongBox.width}`)
  assert.ok(collapsedLongBox.headerHeight < 46, `expected single-line header, got ${collapsedLongBox.headerHeight}`)
  assert.equal(collapsedLongBox.bodyHeight, 0)

  await longCard.locator('.question-card-toggle').click()
  await longCard.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished)))
  assert.equal(await longCard.locator('.question-summary-answer').textContent(), longOption)

  // steer_applied cancels and collapses a pending question card
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.evaluate(id => {
    window.__emitAgentEvent({
      type: 'question_request',
      questionId: 'q-steer',
      question: 'Уточнение перед отменой?',
      options: ['А', 'Б'],
      requestId: id
    })
    window.__emitAgentEvent({ type: 'steer_applied', requestId: id })
  }, requestId)
  const steerCard = page.locator('.question-card[data-question-id="q-steer"]')
  await steerCard.waitFor()
  assert.equal(await steerCard.getAttribute('data-status'), 'cancelled')
  assert.equal(await steerCard.getAttribute('data-expanded'), 'false')
  assert.equal(await steerCard.locator('.approval-card-status').textContent(), 'Отменено')

  // Narrow 320px viewport keeps both collapsed and expanded cards inside viewport without overflow
  await page.setViewportSize({ width: 320, height: 568 })
  const phoneFits = await page.evaluate(() => {
    const cards = Array.from(document.querySelectorAll('.question-card'))
    return {
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
      allFit: cards.every(card => {
        const rect = card.getBoundingClientRect()
        return rect.left >= 0 && rect.right <= 320
      })
    }
  })
  assert.equal(phoneFits.overflowX, false)
  assert.equal(phoneFits.allFit, true)
})

rendererTest('parallel tool streaming renders slot diff stats, live header status pill, and streams into Файлы tab', async page => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(() => {
    const listeners = new Set()
    window.__chatCalls = []
    const diskFiles = {}
    window.__setDiskFile = (rel, text) => { diskFiles[rel] = text }
    window.__emitAgentEvent = evt => {
      for (const l of listeners) l(evt)
    }
    window.api = {
      workspace: {
        loadSessions: () => ({ success: true, sessions: [] }),
        saveSession: () => Promise.resolve({ success: true }),
        deleteSession: () => Promise.resolve({ success: true }),
        openFolder: async path => {
          window.__openedFolder = path
          return { success: true }
        },
        create: () => Promise.resolve({ success: true, folderPath: 'C:\\Work\\live' }),
        listFiles: async () => ({
          data: Object.keys(diskFiles).map(rel => ({ name: rel, path: rel, kind: 'file', size: diskFiles[rel].length }))
        }),
        readPreview: async (_ws, rel) => diskFiles[rel] !== undefined
          ? { data: { kind: 'text', text: diskFiles[rel], size: diskFiles[rel].length } }
          : { error: 'Not found' },
        diagnostics: async () => ({ data: { supported: false, items: [] } }),
        watch: () => {},
        unwatch: () => {},
        onUpdated: cb => {
          window.__changesUpdateListeners = window.__changesUpdateListeners || new Set()
          window.__changesUpdateListeners.add(cb)
          return () => window.__changesUpdateListeners.delete(cb)
        }
      },
      agent: {
        chat: (_h, _s, requestId) => { window.__chatCalls.push({ requestId }) },
        steer: () => {},
        cancel: () => {},
        discardSession: () => {},
        approve: () => {},
        answer: () => {},
        generateTitle: async () => null,
        onEvent: cb => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        removeListeners: () => listeners.clear()
      }
    }
  })

  await page.goto(rendererUrl)
  const pillState = page.locator('.chat-status-pill .chat-status-state')
  assert.equal(await pillState.textContent(), 'Зипли отдыхает')
  assert.equal(await pillState.getAttribute('data-state'), 'idle')
  const [pillBox, composerBox] = await Promise.all([
    page.locator('#chat-status-pill').boundingBox(),
    page.locator('.composer > form').boundingBox()
  ])
  assert.ok(pillBox && composerBox)
  assert.ok(Math.abs((pillBox.x + pillBox.width / 2) - (composerBox.x + composerBox.width / 2)) <= 6)
  const headerMask = await page.evaluate(() => ({
    pillBg: getComputedStyle(document.querySelector('#chat-status-pill')).backgroundColor,
    feedMask: getComputedStyle(document.querySelector('#chat-feed')).maskImage
  }))
  assert.equal(headerMask.pillBg, 'rgb(33, 33, 33)')
  assert.match(headerMask.feedMask, /linear-gradient/)

  await sendMessage(page, 'Напиши 4 файла параллельно')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  const requestId = await page.evaluate(() => window.__chatCalls[0].requestId)

  // The waiting message uses the same surface and typography as the reply.
  const pendingCard = page.locator('.chat-pending-card')
  const pendingText = pendingCard.locator('.chat-pending-text')
  const elapsed = pendingCard.locator('.chat-pending-elapsed')
  const messageStyle = element => {
    const { backgroundColor, borderRadius, padding, fontFamily, fontSize, lineHeight } = getComputedStyle(element)
    const inset = element.getBoundingClientRect().left - element.closest('.chat-entry').getBoundingClientRect().left
    return { backgroundColor, borderRadius, padding, fontFamily, fontSize, lineHeight, inset }
  }
  assert.equal(await pendingText.textContent(), 'Готовлю ответ…')
  assert.equal(await elapsed.isHidden(), true)
  const pendingStyle = await pendingCard.evaluate(messageStyle)
  const pendingEntry = await page.locator('.chat-entry', { has: pendingCard }).elementHandle()
  await page.evaluate(id => {
    window.__emitAgentEvent({ type: 'reasoning', content: 'Анализирую структуру…', roundId: 'r1', requestId: id })
  }, requestId)
  assert.equal(await pendingText.textContent(), 'Готовлю ответ…')

  await page.locator('#chat-status-pill').hover()
  await page.locator('#chat-status-open').click()
  assert.equal(await page.evaluate(() => window.__openedFolder), 'C:\\Work\\live')
  await page.keyboard.press('Escape')

  // Stream 4 parallel files before tool_start -> placeholder morphs into stage card + slot diffs + live header pill
  await page.evaluate(id => {
    const files = [
      { callId: 'p1', path: 'app.ts', content: 'line1\nline2', add: 2 },
      { callId: 'p2', path: 'db.ts', content: 'db1\ndb2\ndb3', add: 3 },
      { callId: 'p3', path: 'api.ts', content: 'api1', add: 1 },
      { callId: 'p4', path: 'ui.ts', content: 'ui1\nui2\nui3\nui4', add: 4 }
    ]
    for (const f of files) {
      window.__emitAgentEvent({
        type: 'tool_call_stream',
        callId: f.callId,
        toolName: 'write_file',
        targetPath: f.path,
        previewContent: f.content,
        additions: f.add,
        deletions: 0,
        roundId: 'r1',
        requestId: id
      })
    }
  }, requestId)

  await page.locator('.activity-action').nth(3).waitFor()
  assert.equal(await page.locator('.chat-pending-card').count(), 0)
  assert.equal(await page.locator('.activity-stage').first().evaluate((stage, entry) => stage.parentElement === entry, pendingEntry), true)
  assert.equal(await page.locator('.chat-pending-outgoing').count(), 0)
  assert.equal(await page.locator('.activity-action').count(), 4)
  assert.equal(await page.locator('.activity-action[data-streaming="true"]').count(), 4)
  assert.equal(await pillState.textContent(), 'Пишет файлы…')
  assert.equal(await pillState.getAttribute('data-state'), 'working')
  assert.equal(await page.locator('.activity-action').first().locator('.activity-diff-stat-add').textContent(), '+2')

  // Incrementally stream more lines into app.ts while simultaneously viewing it inside Файлы tab
  await page.locator('.activity-toggle').click()
  await page.locator('.activity-action-file-link', { hasText: 'app.ts' }).click()
  const filesPanel = page.getByRole('tabpanel', { name: 'Файлы', exact: true })
  await filesPanel.locator('.ws-live-badge', { hasText: /LIVE \+2/ }).waitFor()
  assert.match(await filesPanel.locator('.ws-code-pre').textContent(), /line2/)
  assert.equal(await filesPanel.locator('.ws-tree-live-badge', { hasText: '+2' }).count(), 1)
  await filesPanel.locator('.ws-tree').evaluate(tree => { window.__originalLiveTree = tree })

  await page.evaluate(id => {
    window.__emitAgentEvent({
      type: 'tool_call_stream',
      callId: 'p1',
      toolName: 'write_file',
      targetPath: 'app.ts',
      previewContent: 'line1\nline2\nline3\nline4\nline5',
      additions: 5,
      deletions: 0,
      roundId: 'r1',
      requestId: id
    })
  }, requestId)

  await filesPanel.locator('.ws-live-badge', { hasText: /LIVE \+5/ }).waitFor()
  await page.waitForFunction(() => Array.from(document.querySelectorAll('.ws-tree-live-badge')).some(badge => badge.textContent === '+5'))
  assert.equal(await filesPanel.locator('.ws-tree').evaluate(tree => tree === window.__originalLiveTree), true)
  assert.match(await filesPanel.locator('.ws-code-pre').textContent(), /line5/)
  assert.equal(await page.locator('.activity-action').first().locator('.activity-diff-stat-add').textContent(), '+5')

  // Transition to tool_start and tool_result must reuse the exact same 4 rows without duplicating count
  await page.evaluate(id => {
    for (const f of [
      { callId: 'p1', path: 'app.ts', text: 'line1\nline2\nline3\nline4\nline5', add: 5 },
      { callId: 'p2', path: 'db.ts', text: 'db1\ndb2\ndb3', add: 3 },
      { callId: 'p3', path: 'api.ts', text: 'api1', add: 1 },
      { callId: 'p4', path: 'ui.ts', text: 'ui1\nui2\nui3\nui4', add: 4 }
    ]) {
      window.__setDiskFile(f.path, f.text)
      window.__emitAgentEvent({
        type: 'tool_start',
        callId: f.callId,
        toolName: 'write_file',
        args: { path: f.path },
        displayLabel: 'Создаю',
        displayTarget: f.path,
        roundId: 'r1',
        requestId: id
      })
      window.__emitAgentEvent({
        type: 'tool_result',
        callId: f.callId,
        result: 'ok',
        data: { toolIcon: 'edit', diff: { additions: f.add, deletions: 0 } },
        requestId: id
      })
    }
  }, requestId)
  assert.equal(await page.locator('.activity-action').count(), 4)
  await page.evaluate(id => {
    window.__emitAgentEvent({
      type: 'stage_start', stageId: 'search', roundId: 'r2', requestId: id,
      message: 'Сейчас сверю последние изменения в документации и подробно разберу все результаты поиска.'
    })
  }, requestId)
  assert.equal(await pillState.textContent(), 'Работает…')
  await page.evaluate(id => {
    window.__emitAgentEvent({
      type: 'tool_start', callId: 'search', toolName: 'web_search', stageId: 'search', roundId: 'r2', requestId: id,
      args: {}, displayTarget: 'Длинный поисковый запрос'
    })
  }, requestId)
  assert.equal(await pillState.textContent(), 'Ищет в интернете…')
  await page.evaluate(id => {
    window.__emitAgentEvent({ type: 'tool_result', callId: 'search', result: 'ok', requestId: id })
    window.__emitAgentEvent({ type: 'stage_rewrite', stageId: 'search', state: 'done', requestId: id })
    window.__emitAgentEvent({ type: 'token', content: 'Все 4 файла созданы.', roundId: 'r3', requestId: id })
  }, requestId)
  assert.equal(await pillState.textContent(), 'Отвечает…')
  await page.evaluate(id => window.__emitAgentEvent({ type: 'done', requestId: id }), requestId)

  const reply = page.locator('.chat-reply .chat-message-assistant', { hasText: 'Все 4 файла созданы.' })
  await reply.waitFor()
  assert.deepEqual(await reply.evaluate(messageStyle), pendingStyle)
  assert.equal(await page.locator('.activity-action').count(), 5)
  assert.equal(await page.locator('.activity-action[data-streaming="true"]').count(), 0)
  assert.equal(await pillState.textContent(), 'Зипли отдыхает')
  assert.equal(await pillState.getAttribute('data-state'), 'idle')
})

rendererTest('streaming commentary during a working stage renders directly in stage details without creating a temporary outer reply bubble', async page => {
  await page.addInitScript(() => {
    const ls = new Set()
    window.__chatCalls = []
    window.__emitAgentEvent = evt => {
      for (const l of ls) l(evt)
    }
    window.api = {
      agent: {
        chat: (_h, _s, requestId) => { window.__chatCalls.push({ requestId }) },
        steer: () => {},
        cancel: () => {},
        discardSession: () => {},
        approve: () => {},
        generateTitle: async () => null,
        onEvent: cb => {
          ls.add(cb)
          return () => ls.delete(cb)
        },
        removeListeners: () => ls.clear()
      }
    }
  })

  await page.goto(rendererUrl)
  await sendMessage(page, 'Проверь файлы')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  const requestId = await page.evaluate(() => window.__chatCalls[0].requestId)

  // Start a working stage and stream intermediate commentary tokens BEFORE any tool call arrives
  await page.evaluate(id => {
    window.__emitAgentEvent({ type: 'stage_start', stageId: 's1', message: 'Анализирую код', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'token', content: 'Сначала читаю ', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'token', content: 'конфигурацию.', roundId: 'r1', requestId: id })
  }, requestId)

  await page.locator('.activity-commentary', { hasText: 'Сначала читаю конфигурацию.' }).waitFor()
  // Critical: NO temporary outer .chat-reply bubble should appear while streaming inside a working stage
  assert.equal(await page.locator('.chat-reply').count(), 0)

  // Tool call arrives in the same round, then stage closes and final answer streams normally
  await page.evaluate(id => {
    window.__emitAgentEvent({ type: 'tool_start', callId: 'c1', toolName: 'read_file', displayLabel: 'Читаю', displayTarget: 'config.ts', stageId: 's1', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'tool_result', callId: 'c1', result: 'ok', stageId: 's1', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'round_end', roundId: 'r1', hasToolCalls: true, requestId: id })
    window.__emitAgentEvent({ type: 'stage_rewrite', stageId: 's1', message: 'Код изучен.', state: 'done', roundId: 'r2', requestId: id })
    window.__emitAgentEvent({ type: 'token', content: 'Готово: всё проверено.', roundId: 'r2', requestId: id })
    window.__emitAgentEvent({ type: 'round_end', roundId: 'r2', hasToolCalls: false, requestId: id })
    window.__emitAgentEvent({ type: 'done', requestId: id })
  }, requestId)

  await page.locator('.chat-reply .chat-message-assistant', { hasText: 'Готово: всё проверено.' }).waitFor()
  assert.equal(await page.locator('.chat-reply').count(), 1)
  assert.equal(await page.locator('.activity-commentary').count(), 1)
  assert.equal(await page.locator('.activity-action').count(), 1)
})

rendererTest('adding a new tool while stage details are open smoothly animates details height', async page => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.addInitScript(() => {
    const ls = new Set()
    window.__chatCalls = []
    window.__emitAgentEvent = evt => {
      for (const l of ls) l(evt)
    }
    window.api = {
      agent: {
        chat: (_h, _s, requestId) => { window.__chatCalls.push({ requestId }) },
        steer: () => {},
        cancel: () => {},
        discardSession: () => {},
        approve: () => {},
        generateTitle: async () => null,
        onEvent: cb => {
          ls.add(cb)
          return () => ls.delete(cb)
        },
        removeListeners: () => ls.clear()
      }
    }
  })

  await page.goto(rendererUrl)
  await sendMessage(page, 'Запусти шаги')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  const requestId = await page.evaluate(() => window.__chatCalls[0].requestId)

  await page.evaluate(id => {
    window.__emitAgentEvent({ type: 'stage_start', stageId: 's1', message: 'Выполняю шаги', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'tool_start', callId: 'c1', toolName: 'read_file', displayLabel: 'Читаю', displayTarget: 'a.ts', stageId: 's1', roundId: 'r1', requestId: id })
    window.__emitAgentEvent({ type: 'tool_result', callId: 'c1', result: 'ok', stageId: 's1', roundId: 'r1', requestId: id })
  }, requestId)

  const stage = page.locator('.activity-stage').first()
  await stage.locator('.activity-toggle').click()
  const samples = await stage.evaluate(async (stageEl, id) => {
    const details = stageEl.querySelector('.activity-details')
    // ResizeObserver can replace the opening animation as the first tool settles.
    // Wait for the actual panel to reach a stable height across two frames.
    await document.fonts.ready
    let previousHeight = -1
    for (;;) {
      await new Promise(requestAnimationFrame)
      const height = details.getBoundingClientRect().height
      if (height > 0 && height === previousHeight && !details.getAnimations().length) break
      previousHeight = height
    }
    const beforeHeight = details.getBoundingClientRect().height

    window.__emitAgentEvent({ type: 'tool_start', callId: 'c2', toolName: 'edit_file', displayLabel: 'Редактирую', displayTarget: 'b.ts', stageId: 's1', roundId: 'r1', requestId: id })
    const heights = []
    for (;;) {
      heights.push(details.getBoundingClientRect().height)
      if (!details.getAnimations().length) break
      await new Promise(requestAnimationFrame)
    }
    return { beforeHeight, heights, finalHeight: details.getBoundingClientRect().height }
  }, requestId)

  assert.ok(samples.finalHeight > samples.beforeHeight, `expected height to grow from ${samples.beforeHeight} to ${samples.finalHeight}`)
  assert.ok(
    samples.heights.some(h => h > samples.beforeHeight && h < samples.finalHeight),
    `expected intermediate animated heights between ${samples.beforeHeight} and ${samples.finalHeight}, got ${JSON.stringify(samples.heights)}`
  )

  const reversing = await stage.evaluate(async (stageEl, id) => {
    const toggle = stageEl.querySelector('.activity-toggle')
    const details = stageEl.querySelector('.activity-details')
    const height = () => details.getBoundingClientRect().height
    const heightAnimation = () => details.getAnimations().find(animation =>
      animation.effect.getKeyframes().some(frame => 'blockSize' in frame)
    )
    toggle.click()
    await Promise.all(details.getAnimations().map(animation => animation.finished))
    toggle.click()
    const opening = heightAnimation()
    opening.pause()
    opening.currentTime = 80
    window.__emitAgentEvent({ type: 'tool_start', callId: 'c3', toolName: 'read_file', displayLabel: 'Читаю', displayTarget: 'more.ts', stageId: 's1', roundId: 'r1', requestId: id })
    const growing = heightAnimation()
    growing.pause()
    growing.currentTime = 35
    const beforeClose = height()
    toggle.click()
    const closing = heightAnimation()
    closing.pause()
    closing.currentTime = 0
    const start = height()
    closing.currentTime = 80
    const middle = height()
    closing.finish()
    return { beforeClose, start, middle, end: height() }
  }, requestId)
  assert.ok(Math.abs(reversing.start - reversing.beforeClose) < 1, JSON.stringify(reversing))
  assert.ok(reversing.middle < reversing.start, JSON.stringify(reversing))
  assert.equal(reversing.end, 0)
})

async function openLiveTimeline(page, text) {
  await page.addInitScript(() => {
    let listener
    let requestId
    window.__cancelCalls = 0
    window.__timelineEvents = events => {
      for (const event of events) listener?.({ roundId: 'r1', ...event, requestId })
    }
    window.api = { agent: {
      chat: (_history, _settings, id) => { requestId = id },
      onEvent: callback => { listener = callback; return () => { listener = undefined } },
      cancel: () => { window.__cancelCalls++ }
    } }
  })
  await page.goto(rendererUrl)
  await sendMessage(page, text)
  return events => page.evaluate(value => window.__timelineEvents(value), events)
}

rendererTest('closing a scrolled 20-tool stage preserves its scroll position during collapse animation', async page => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const emit = await openLiveTimeline(page, 'Запусти 20 тулок')
  const events = [{ type: 'stage_start', stageId: 's1', message: 'Выполняю шаги' }]
  for (let i = 1; i <= 20; i++) {
    events.push(
      { type: 'tool_start', stageId: 's1', callId: `c${i}`, toolName: 'read_file', displayLabel: 'Читаю', displayTarget: `file${i}.ts` },
      { type: 'tool_result', stageId: 's1', callId: `c${i}`, result: 'ok' }
    )
  }
  await emit(events)

  const stage = page.locator('.activity-stage').first()
  await stage.locator('.activity-toggle').click()

  const result = await stage.evaluate(async stageEl => {
    const toggle = stageEl.querySelector('.activity-toggle')
    const details = stageEl.querySelector('.activity-details')
    const actions = stageEl.querySelector('.activity-actions')
    await Promise.all(details.getAnimations().map(animation => animation.finished))

    details.scrollTop = details.scrollHeight
    const beforeScrollTop = details.scrollTop
    const beforeActionsTop = actions.getBoundingClientRect().top

    toggle.click()
    const closing = details.getAnimations().find(animation =>
      animation.effect.getKeyframes().some(frame => 'blockSize' in frame)
    )
    closing.pause()
    closing.currentTime = 0
    const startScrollTop = details.scrollTop
    const startActionsTop = actions.getBoundingClientRect().top

    closing.currentTime = 85
    const midScrollTop = details.scrollTop
    const midActionsTop = actions.getBoundingClientRect().top

    closing.finish()
    return {
      beforeScrollTop,
      beforeActionsTop,
      startScrollTop,
      startActionsTop,
      midScrollTop,
      midActionsTop,
      endHeight: details.getBoundingClientRect().height
    }
  })

  assert.ok(result.beforeScrollTop > 100, `expected scrollable details, got scrollTop=${result.beforeScrollTop}`)
  assert.equal(result.startScrollTop, result.beforeScrollTop)
  assert.equal(result.midScrollTop, result.beforeScrollTop)
  assert.ok(Math.abs(result.startActionsTop - result.beforeActionsTop) < 1, JSON.stringify(result))
  assert.ok(Math.abs(result.midActionsTop - result.beforeActionsTop) < 1, JSON.stringify(result))
  assert.equal(result.endHeight, 0)
})

rendererTest('a streamed tool moves to its execution stage and cancellation clears live indicators', async page => {
  const emit = await openLiveTimeline(page, 'Проверь последние новости')
  await emit([
    { type: 'stage_start', stageId: 's1', message: 'Нахожу источники' },
    { type: 'tool_call_stream', callId: 'fetch', toolName: 'web_fetch' }
  ])
  const preview = await page.locator('.activity-action').elementHandle()
  await emit([
    { type: 'stage_rewrite', stageId: 's1', state: 'done' },
    { type: 'stage_start', stageId: 's2', message: 'Читаю источники' },
    { type: 'tool_start', stageId: 's2', callId: 'fetch', toolName: 'web_fetch', displayTarget: 'https://example.test/news' },
    { type: 'tool_start', stageId: 's2', callId: 'terminal', toolName: 'terminal' },
    { type: 'tool_progress', callId: 'terminal', elapsedSeconds: 8 }
  ])
  const stages = page.locator('.activity-stage')
  assert.equal(await stages.first().locator('.activity-action').count(), 0)
  const stage = stages.last()
  assert.equal(await stage.locator('.activity-action').first().evaluate((node, original) => node === original, preview), true)
  assert.match(await stage.locator('.activity-status').textContent(), /8с/)

  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await emit([{ type: 'tool_call_stream', callId: 'read', toolName: 'web_fetch' }])
  await stage.locator('.activity-toggle').click()
  assert.match(await stage.locator('.activity-status').textContent(), /8с/)
  assert.equal(await stage.locator('.activity-action[data-streaming]').count(), 1)
  assert.equal(await stage.locator('.activity-progress-badge').count(), 1)

  await page.locator('.composer-send').click()
  await page.waitForFunction(() => window.__cancelCalls === 1 && !document.querySelector('.composer-send').dataset.stop)
  assert.equal(await stage.locator('.activity-card').getAttribute('data-state'), 'done')
  assert.equal(await stage.locator('.activity-action[data-streaming], .activity-progress-badge').count(), 0)
})

rendererTest('an answer after an ungrouped search is readable while it streams', async page => {
  const emit = await openLiveTimeline(page, 'Какие есть новости?')
  await emit([
    { type: 'tool_call_stream', callId: 'search', toolName: 'web_search' },
    { type: 'round_end', hasToolCalls: true },
    { type: 'tool_start', callId: 'search', toolName: 'web_search' },
    { type: 'tool_result', callId: 'search', result: 'ok' },
    { type: 'token', roundId: 'r2', content: 'Вот первые результаты.' }
  ])
  const reply = page.locator('.chat-reply .chat-message-assistant')
  await reply.getByText('Вот первые результаты.').waitFor()
  assert.equal(await reply.getAttribute('aria-busy'), 'true')
  assert.equal(await page.locator('.activity-commentary').count(), 0)
  await emit([{ type: 'round_end', roundId: 'r2', hasToolCalls: false }, { type: 'done' }])
  assert.equal(await reply.count(), 1)
  assert.equal(await reply.getAttribute('aria-busy'), null)
})

rendererTest('replacing the waiting card grows the entry from its previous height', async page => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await openLiveTimeline(page, 'Проверь последние новости')
  const heights = await page.evaluate(() => {
    const entry = document.querySelector('.chat-pending-card').closest('.chat-entry')
    const height = () => entry.getBoundingClientRect().height
    const previous = height()
    const message = 'Сравниваю источники и проверяю даты публикаций. '.repeat(9)
    window.__timelineEvents([{ type: 'stage_start', stageId: 's1', message }])
    const growth = entry.getAnimations().find(animation =>
      animation.effect.getKeyframes().some(frame => 'blockSize' in frame)
    )
    growth.pause()
    growth.currentTime = 0
    const start = height()
    growth.currentTime = 100
    const middle = height()
    growth.finish()
    return { previous, start, middle, end: height() }
  })
  assert.equal(heights.start, heights.previous)
  assert.ok(heights.start < heights.middle && heights.middle < heights.end, JSON.stringify(heights))
})

rendererTest('subagent card displays timeline actions, mailbox, collapsed preview, incremental updates, and scroll preservation', async page => {
  await page.addInitScript(() => {
    let listener
    let requestId
    window.__cancelledSubagents = []
    window.__emitSubagentEvents = events => {
      for (const event of events) listener?.({ ...event, requestId })
    }
    window.api = {
      agent: {
        chat: (_history, _settings, id) => { requestId = id },
        cancel: () => {},
        cancelSubagent: (reqId, agentId) => { window.__cancelledSubagents.push([reqId, agentId]) },
        onEvent: cb => { listener = cb; return () => { listener = undefined } }
      }
    }
  })

  await page.goto(rendererUrl)
  await sendMessage(page, 'Изучи архитектуру команды')
  const emit = events => page.evaluate(list => window.__emitSubagentEvents(list), events)

  // Add filler entries so the feed scrolls and test upward scroll preservation
  await emit([
    { type: 'stage_start', stageId: 's0', message: 'Подготовка', roundId: 'r0' },
    { type: 'token', roundId: 'r0', content: 'Строка контекста\n\n'.repeat(30) },
    { type: 'round_end', roundId: 'r0', hasToolCalls: false },
    {
      type: 'subagent_update',
      agent: {
        id: 'ag-1',
        parentId: 'parent',
        rootRunId: 'run-1',
        depth: 1,
        role: 'explorer',
        roleLabel: 'Исследователь',
        name: 'Архитектура',
        task: 'Изучает агентный цикл и передачу контекста',
        color: 2,
        status: 'waiting_reply',
        currentActivity: 'Читаю AgentRunner.ts',
        activities: [
          { id: 'act-1', kind: 'tool', text: 'Читаю · AgentRunner.ts', toolName: 'read_file', label: 'Читаю', target: 'src/main/agent/core/AgentRunner.ts', toolIcon: 'document', status: 'completed', detail: 'Содержимое файла '.repeat(30) },
          { id: 'act-2', kind: 'tool', text: 'Ищу по коду · blackboard', toolName: 'grep_files', label: 'Ищу по коду', target: 'blackboard', toolIcon: 'search', status: 'running' }
        ],
        messages: [
          { id: 'msg-1', fromId: 'ag-1', fromName: 'Архитектура', toId: 'parent', toName: 'Родитель', content: 'Нашёл проблему с общей памятью.', createdAt: 100, delivered: true, deliveredAt: 105 }
        ],
        usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150, estimated: true, complete: false },
        elapsedMs: 1400,
        createdAt: 10,
        updatedAt: 110
      }
    }
  ])

  const card = page.locator('.subagent-card').first()
  await card.waitFor()
  assert.equal(await card.getAttribute('data-card-expanded'), 'false')
  assert.equal(await card.locator('.subagent-toggle').getAttribute('aria-expanded'), 'false')
  assert.equal(await card.locator('.subagent-avatar').getAttribute('data-color'), '2')
  assert.equal(await card.locator('.subagent-name').textContent(), 'Архитектура')
  assert.equal(await card.locator('.subagent-role').textContent(), 'Исследователь')
  assert.equal(await card.locator('.subagent-status').textContent(), 'Ожидает ответа')
  assert.match(await card.locator('.subagent-usage').textContent(), /≈150/)
  assert.match(await card.locator('.activity-toggle .activity-message-copy').textContent(), /Изучает агентный цикл/)
  assert.equal(await card.locator('.activity-toggle').getAttribute('aria-expanded'), 'false')
  assert.equal(await card.locator('.activity-toggle .activity-icon .icon-thinking[data-visible]').count(), 1)

  // Expand subagent card first, then expand activity list: icon switches to last tool icon, tools show, upward scroll stays preserved across updates
  await card.locator('.subagent-toggle').click()
  assert.equal(await card.getAttribute('data-card-expanded'), 'true')
  assert.equal(await card.locator('.subagent-toggle').getAttribute('aria-expanded'), 'true')
  await card.locator('.activity-toggle').click()
  assert.equal(await card.locator('.activity-toggle').getAttribute('aria-expanded'), 'true')
  assert.equal(await card.locator('.activity-toggle .activity-icon .icon-search[data-visible]').count(), 1)
  assert.equal(await card.locator('.activity-actions .activity-action').count(), 2)
  assert.equal(await card.locator('.activity-actions .activity-action-file-link').first().textContent(), 'src/main/agent/core/AgentRunner.ts')
  const firstActionHandle = await card.locator('.activity-actions .activity-action').first().elementHandle()

  const scrollBefore = await page.evaluate(() => {
    const feed = document.getElementById('chat-feed')
    feed.scrollTop = -150
    return feed.scrollTop
  })
  assert.ok(scrollBefore < -50, `expected feed to be scrollable upward, got ${scrollBefore}`)

  await emit([
    {
      type: 'subagent_update',
      agent: {
        id: 'ag-1',
        parentId: 'parent',
        rootRunId: 'run-1',
        depth: 1,
        role: 'explorer',
        roleLabel: 'Исследователь',
        name: 'Архитектура',
        task: 'Изучает агентный цикл и передачу контекста',
        color: 2,
        status: 'running',
        currentActivity: 'Читаю RunJournal.ts',
        activities: [
          { id: 'act-1', kind: 'tool', text: 'Читаю · AgentRunner.ts', toolName: 'read_file', label: 'Читаю', target: 'src/main/agent/core/AgentRunner.ts', toolIcon: 'document', status: 'completed', detail: 'Содержимое файла '.repeat(30) },
          { id: 'act-2', kind: 'tool', text: 'Ищу по коду · blackboard', toolName: 'grep_files', label: 'Ищу по коду', target: 'blackboard', toolIcon: 'search', status: 'completed' },
          { id: 'act-3', kind: 'tool', text: 'Читаю · RunJournal.ts', toolName: 'read_file', label: 'Читаю', target: 'RunJournal.ts', toolIcon: 'document', status: 'running' }
        ],
        messages: [
          { id: 'msg-1', fromId: 'ag-1', fromName: 'Архитектура', toId: 'parent', toName: 'Родитель', content: 'Нашёл проблему с общей памятью.', createdAt: 100, delivered: true, deliveredAt: 105 }
        ],
        usage: { promptTokens: 200, completionTokens: 80, totalTokens: 280, estimated: true, complete: false },
        elapsedMs: 2200,
        createdAt: 10,
        updatedAt: 200
      }
    }
  ])

  assert.equal(await card.locator('.activity-actions .activity-action').count(), 3)
  assert.equal(await card.locator('.activity-actions .activity-action').first().evaluate((el, orig) => el === orig, firstActionHandle), true)
  assert.equal(await card.locator('.activity-toggle .activity-icon .icon-document[data-visible]').count(), 1)
  const scrollAfter = await page.evaluate(() => document.getElementById('chat-feed').scrollTop)
  assert.ok(scrollAfter < -50, `expected scroll to stay scrolled up, got ${scrollAfter}`)

  // Stop button invokes cancelSubagent
  await card.locator('.subagent-stop').click()
  const cancelled = await page.evaluate(() => window.__cancelledSubagents)
  assert.equal(cancelled.length, 1)
  assert.equal(cancelled[0][1], 'ag-1')

  // Narrow viewport check
  await page.setViewportSize({ width: 420, height: 700 })
  const fitsViewport = await card.evaluate(el => el.getBoundingClientRect().right <= window.innerWidth + 1)
  assert.equal(fitsViewport, true)
})

rendererTest('subagent card deduplicates repeated message IDs, clamps long results, and animates smoothly without reduced motion', async page => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.addInitScript(() => {
    let listener
    let requestId
    window.__emitDupEvents = events => {
      for (const event of events) listener?.({ ...event, requestId })
    }
    window.api = {
      agent: {
        chat: (_h, _s, id) => { requestId = id },
        cancel: () => {},
        onEvent: cb => { listener = cb; return () => { listener = undefined } }
      }
    }
  })

  await page.goto(rendererUrl)
  await sendMessage(page, 'Длинный итог')
  const longResult = 'Подробный вывод ревью по каждому файлу. '.repeat(20)
  const snapshot = {
    id: 'dup-1',
    parentId: 'parent',
    rootRunId: 'run-dup',
    depth: 1,
    role: 'reviewer',
    roleLabel: 'Ревьюер',
    name: 'Длинный итог',
    task: 'Проверить сворачивание результата',
    color: 4,
    status: 'completed',
    activities: [],
    messages: [{ id: 'same-msg', fromId: 'dup-1', fromName: 'Длинный итог', toId: 'parent', toName: 'Родитель', content: 'Однократное сообщение', createdAt: 1, delivered: true, deliveredAt: 2 }],
    result: longResult
  }

  await page.evaluate(agent => {
    window.__emitDupEvents([
      { type: 'subagent_update', agent },
      { type: 'subagent_update', agent }
    ])
  }, snapshot)

  const card = page.locator('.subagent-card[data-agent-id="dup-1"]')
  await card.locator('.subagent-toggle').click()
  assert.equal(await card.locator('.subagent-result-body').getAttribute('data-clamped'), 'true')
  await card.locator('.subagent-result-more').click()
  assert.equal(await card.locator('.subagent-result-body').getAttribute('data-clamped'), null)
  assert.equal(await card.locator('.subagent-result-more').textContent(), 'Свернуть')
})

rendererTest('Субагенты workspace tab shows live team summary, tasks, roles, usage, stop controls, and updates on chat switch', async page => {
  page.setDefaultTimeout(2500)
  await page.addInitScript(() => {
    const listeners = new Set()
    window.__chatCalls = []
    window.__cancelledSubagents = []
    window.__emitSubagentEvents = (requestId, events) => {
      for (const event of events) listeners.forEach(l => l({ ...event, requestId }))
    }
    window.api = {
      workspace: {
        loadSessions: () => ({ sessions: [], errors: [] }),
        saveSession: () => Promise.resolve({ success: true }),
        deleteSession: () => Promise.resolve({ success: true }),
        create: (_sid) => Promise.resolve({ success: true, folderPath: 'C:\\Work\\team' })
      },
      agent: {
        chat: (_h, _s, requestId) => { window.__chatCalls.push(requestId) },
        cancel: () => {},
        cancelSubagent: (reqId, agentId) => { window.__cancelledSubagents.push([reqId, agentId]) },
        generateTitle: async () => null,
        onEvent: cb => { listeners.add(cb); return () => listeners.delete(cb) }
      }
    }
  })

  await page.goto(rendererUrl)
  await page.locator('#window-workspace').click()
  const draft = page.getByRole('tabpanel', { name: /^Новая вкладка/ })
  await draft.getByRole('button', { name: 'Субагенты' }).click()
  const agentsPanel = page.getByRole('tabpanel', { name: 'Субагенты', exact: true })
  await agentsPanel.locator('.workspace-agents-empty').waitFor()

  await sendMessage(page, 'Проверь команду')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  const req1 = await page.evaluate(() => window.__chatCalls[0])

  await page.evaluate(id => {
    window.__emitSubagentEvents(id, [
      {
        type: 'subagent_update',
        agent: {
          id: 'a1',
          parentId: 'parent',
          rootRunId: 'r1',
          depth: 1,
          role: 'explorer',
          roleLabel: 'Исследователь',
          name: 'Хранилище',
          task: 'Изучает сохранение истории чата',
          color: 0,
          status: 'running',
          currentActivity: 'Читает chatPersistence.ts',
          activities: [{ id: 't1', kind: 'tool', text: 'Читаю · chatPersistence.ts', toolName: 'read_file', label: 'Читаю', target: 'chatPersistence.ts', status: 'running' }],
          messages: [],
          usage: { promptTokens: 200, completionTokens: 100, totalTokens: 300, estimated: true, complete: false }
        }
      },
      {
        type: 'subagent_update',
        agent: {
          id: 'a2',
          parentId: 'parent',
          rootRunId: 'r1',
          depth: 1,
          role: 'reviewer',
          roleLabel: 'Ревьюер',
          name: 'Отмена',
          task: 'Проверяет отмену и таймауты',
          color: 1,
          status: 'completed',
          currentActivity: 'Работа завершена',
          activities: [],
          messages: [],
          usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150, complete: true },
          result: 'Проверено'
        }
      }
    ])
  }, req1)

  await agentsPanel.locator('.workspace-agent-item').nth(1).waitFor()
  assert.match(await agentsPanel.locator('.workspace-agents-summary').textContent(), /≈450/)
  const firstRow = agentsPanel.locator('.workspace-agent-item').first()
  assert.match(await firstRow.locator('.workspace-agent-name').textContent(), /Хранилище/)
  assert.match(await firstRow.locator('.workspace-agent-role').textContent(), /Исследователь/)
  assert.match(await firstRow.locator('.workspace-agent-main').getAttribute('title'), /Изучает сохранение истории чата/)
  assert.match(await firstRow.locator('.workspace-agent-activity').textContent(), /chatPersistence\.ts/)
  assert.match(await firstRow.locator('.workspace-agent-usage').textContent(), /≈300/)

  // Clicking Stop inside right panel triggers cancelSubagent without error
  await firstRow.locator('.workspace-agent-stop').click()
  const cancelled = await page.evaluate(() => window.__cancelledSubagents)
  assert.deepEqual(cancelled, [[req1, 'a1']])

  await firstRow.locator('.workspace-agent-main').click()
  const focusedInCard = await page.evaluate(() => Boolean(document.activeElement?.closest('.subagent-card[data-agent-id="a1"]')))
  assert.equal(focusedInCard, true)

  // Switching to a new chat clears the right panel to empty state, switching back restores them
  await showHistory(page)
  await page.locator('.sidebar-new-chat').click()
  await agentsPanel.locator('.workspace-agents-empty').waitFor()
  await showHistory(page)
  await page.locator('.sidebar-chat-button', { hasText: 'Проверь команду' }).click()
  await agentsPanel.locator('.workspace-agent-item').nth(1).waitFor()
})

rendererTest('project creator creates project by name and optional path and persists projects', async page => {
  page.setDefaultTimeout(2500)
  await page.addInitScript(() => {
    window.__createdProjects = []
    window.api = {
      platform: 'win32',
      workspace: {
        defaultProjectsDir: 'C:\\Users\\demo\\Zipply\\projects',
        selectFolder: async () => 'D:\\Existing\\Repo',
        createProject: async (name, parentPath) => {
          const folderPath = `${parentPath || 'C:\\Users\\demo\\Zipply\\projects'}\\${name}`
          window.__createdProjects.push({ name, parentPath, folderPath })
          return { success: true, folderPath, name }
        },
        openFolder: async () => ({ success: true })
      }
    }
  })
  await page.goto(rendererUrl)
  await page.evaluate(() => localStorage.clear())
  await page.reload()
  await showHistory(page)
  await page.locator('.sidebar-new-project').click()
  await page.locator('#project-create-name').fill('VectorApp')
  assert.match(await page.locator('#project-create-preview').textContent(), /C:\\Users\\demo\\Zipply\\projects\\VectorApp/)
  await page.locator('#project-create-submit').click()
  await page.locator('.sidebar-project-button', { hasText: 'VectorApp' }).waitFor()
  await page.locator('.sidebar-new-project').click()
  await page.locator('#project-create-name').fill('CustomApp')
  await page.locator('#project-create-path').fill('D:\\Projects')
  assert.match(await page.locator('#project-create-preview').textContent(), /D:\\Projects\\CustomApp/)
  await page.locator('#project-create-submit').click()
  await page.locator('.sidebar-project-button', { hasText: 'CustomApp' }).waitFor()
  assert.deepEqual(await page.evaluate(() => window.__createdProjects.map(p => p.folderPath)), [
    'C:\\Users\\demo\\Zipply\\projects\\VectorApp', 'D:\\Projects\\CustomApp'
  ])
  await page.reload()
  await showHistory(page)
  assert.equal(await page.locator('.sidebar-project-button', { hasText: 'VectorApp' }).count(), 1)
  assert.equal(await page.locator('.sidebar-project-button', { hasText: 'CustomApp' }).count(), 1)
  assert.equal(await page.locator('.sidebar-project-button', { hasText: 'CustomApp' }).getAttribute('title'), 'D:\\Projects\\CustomApp')
  await page.locator('.sidebar-new-project').click()
  await page.locator('#project-create-pick').click()
  assert.equal(await page.locator('.sidebar-project-button', { hasText: 'Repo' }).getAttribute('title'), 'D:\\Existing\\Repo')
})

rendererTest('silent file updates never flicker top status and Agent settings sync without legacy index requests', async page => {
  page.setDefaultTimeout(2500)
  await page.addInitScript(() => {
    window.__legacyCalls = []
    window.__accessModes = []
    window.api = {
      platform: 'win32',
      workspace: {
        defaultProjectsDir: 'C:\\Users\\demo\\Zipply\\projects',
        create: async id => ({ success: true, folderPath: `C:\\Users\\demo\\Zipply\\workspaces\\${id}` }),
        createProject: async name => ({ success: true, folderPath: `C:\\Users\\demo\\Zipply\\projects\\${name}`, name }),
        onUpdated: cb => { window.__emitFileUpdate = cb; return () => {} },
        openFolder: async () => ({ success: true })
      },
      agent: { setAccessMode: mode => window.__accessModes.push(mode) },
      codeContext: new Proxy({}, { get: (_, name) => (...args) => { window.__legacyCalls.push([name, args]) } })
    }
  })
  await page.goto(rendererUrl)
  await page.evaluate(() => localStorage.clear())
  await page.reload()
  await page.locator('#sidebar-workspace').click()
  await page.locator('.sidebar-new-project').click()
  await page.locator('#project-create-name').fill('CleanApp')
  await page.locator('#project-create-submit').click()
  await page.locator('.sidebar-project-button').waitFor()
  await page.locator('#window-workspace').click()
  await page.getByRole('tabpanel', { name: /^Новая вкладка/ }).getByRole('button', { name: 'Файлы' }).click()
  const pill = page.locator('#chat-status-pill')
  assert.equal(await pill.getAttribute('data-state'), 'idle')
  await page.evaluate(() => {
    window.__statusStates = []
    const pill = document.querySelector('#chat-status-pill')
    new MutationObserver(() => window.__statusStates.push(pill.dataset.state)).observe(pill, { attributes: true, attributeFilter: ['data-state'] })
  })
  await page.evaluate(async () => {
    window.__emitFileUpdate({ folderPath: 'C:\\Users\\demo\\Zipply\\projects\\CleanApp' })
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  await page.locator('.sidebar-project-button').click({ button: 'right' })
  await page.locator('.zipply-context-menu .zipply-menu-item', { hasText: 'Новый чат в проекте' }).waitFor()
  assert.equal(await page.locator('.zipply-context-menu .zipply-menu-item', { hasText: /BM25|Векторизовать/i }).count(), 0)
  await page.keyboard.press('Escape')
  await page.locator('.sidebar-new-chat').click()
  await page.locator('#sidebar-new-standalone-chat').click()
  await page.locator('#composer-context-trigger').click()
  await page.locator('#composer-context-details').waitFor({ state: 'visible' })
  assert.equal(await page.locator('#composer-context-vectors-row').count(), 0)
  await page.keyboard.press('Escape')
  assert.equal(await pill.getAttribute('data-state'), 'idle')
  assert.deepEqual(await page.evaluate(() => window.__statusStates.filter(state => state !== 'idle')), [])
  assert.deepEqual(await page.evaluate(() => window.__legacyCalls), [])
  await page.locator('#sidebar-profile').click()
  await page.locator('#sidebar-settings-nav').getByRole('tab', { name: 'Агент' }).click()
  const panel = page.locator('#settings-panel-agent')
  assert.equal((await panel.textContent()).includes('BM25'), false)
  await panel.getByRole('radio', { name: 'Автоматически' }).click()
  await page.locator('.decision-dialog .decision-allow').click()
  assert.equal(await panel.getByRole('radio', { name: 'Автоматически' }).getAttribute('aria-checked'), 'true')
  assert.ok(await page.evaluate(() => window.__accessModes.includes('automatic')))
  await page.reload()
  await page.locator('#sidebar-profile').click()
  await page.locator('#sidebar-settings-nav').getByRole('tab', { name: 'Агент' }).click()
  assert.equal(await panel.getByRole('radio', { name: 'Автоматически' }).getAttribute('aria-checked'), 'true')
  assert.deepEqual(await page.evaluate(() => window.__legacyCalls), [])
})

rendererTest('project creator opens as a borderless centered modal dialog and guards text selection drags', async page => {
  await page.goto(rendererUrl)
  await page.evaluate(() => localStorage.clear())
  await page.reload()
  await page.locator('#sidebar-workspace').click()

  const chatListBefore = await page.locator('.sidebar-chat-list').boundingBox()
  await page.locator('.sidebar-new-project').click()

  const dialog = page.locator('#sidebar-project-creator')
  await dialog.waitFor()
  const nameInput = page.locator('#project-create-name')
  const pathInput = page.locator('#project-create-path')
  await nameInput.waitFor()

  // Opening the modal does not shift sidebar contents and sits centered outside the narrow rail
  const chatListAfter = await page.locator('.sidebar-chat-list').boundingBox()
  const dialogBox = await dialog.boundingBox()
  const sidebarBox = await page.locator('.sidebar').boundingBox()
  assert.ok(chatListBefore && chatListAfter && dialogBox && sidebarBox)
  assert.equal(Math.round(chatListAfter.y), Math.round(chatListBefore.y))
  assert.ok(dialogBox.width >= 360)
  assert.ok(dialogBox.x > sidebarBox.x + 120)

  // Inputs and path row have zero borders and zero focus outline
  await nameInput.focus()
  const inputStyles = await page.evaluate(() => {
    const name = getComputedStyle(document.querySelector('#project-create-name'))
    const path = getComputedStyle(document.querySelector('#project-create-path'))
    const row = getComputedStyle(document.querySelector('.project-dialog-path-row'))
    return {
      nameBorder: name.borderTopWidth,
      nameOutlineStyle: name.outlineStyle,
      pathBorder: path.borderTopWidth,
      pathOutlineStyle: path.outlineStyle,
      rowBorder: row.borderTopWidth
    }
  })
  assert.deepEqual(inputStyles, {
    nameBorder: '0px',
    nameOutlineStyle: 'none',
    pathBorder: '0px',
    pathOutlineStyle: 'none',
    rowBorder: '0px'
  })

  // Dragging text selection from input onto the backdrop must not close the dialog
  await nameInput.fill('demo-app')
  const nameBox = await nameInput.boundingBox()
  assert.ok(nameBox)
  await page.mouse.move(nameBox.x + 20, nameBox.y + nameBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(10, 10)
  await page.mouse.up()
  assert.equal(await dialog.evaluate(el => el.open), true)

  // Clicking directly on backdrop closes the dialog and restores focus to trigger
  await page.mouse.click(10, 10)
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('sidebar-new-project')), true)

  // Escape also closes the dialog and restores focus
  await page.locator('.sidebar-new-project').click()
  await dialog.waitFor()
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('sidebar-new-project')), true)
})

rendererTest('attachments tray, inline chips, paste, messenger media grid, lightbox zoom, mid-run steer, and full revert', async page => {
  const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

  await page.addInitScript(() => {
    const listeners = new Set()
    let uploadSeq = 0
    window.__chatCalls = []
    window.__steerCalls = []
    window.__deletedUploads = []
    window.__emitAgentEvent = evt => {
      for (const listener of listeners) listener(evt)
    }
    window.api = {
      agent: {
        chat: (history, settings, requestId, agentId, sessionId) => {
          window.__chatCalls.push({ history, settings, requestId, agentId, sessionId })
        },
        steer: (requestId, sessionId, payload) => {
          window.__steerCalls.push({ requestId, sessionId, payload })
        },
        cancel: () => {},
        discardSession: () => {},
        generateTitle: async () => null,
        onEvent: cb => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        removeListeners: () => listeners.clear()
      },
      workspace: {
        create: async () => ({ success: true, folderPath: 'C:/tmp/attach-ws' }),
        saveAttachment: async (_folderPath, name, bytes) => {
          uploadSeq++
          const uuid = `${String(uploadSeq).padStart(8, '0')}-1111-1111-1111-111111111111`
          const ext = name.includes('.') ? `.${name.split('.').pop().toLowerCase()}` : ''
          const kind = ext === '.png' ? 'image' : ext === '.zip' ? 'archive' : 'text'
          return {
            attachment: {
              id: `srv-${uploadSeq}`,
              name,
              path: `.zipply/uploads/${uuid}${ext}`,
              kind,
              ...(ext === '.png' ? { mime: 'image/png', width: 1, height: 1 } : {}),
              size: bytes?.byteLength ?? 10
            }
          }
        },
        deleteAttachment: async (_folderPath, relPath) => {
          window.__deletedUploads.push(relPath)
          return { deleted: true }
        },
        saveSession: async () => ({ success: true }),
        deleteSession: async () => ({ success: true }),
        initializeSessions: async () => ({ sessions: [], errors: [] })
      }
    }
  })

  await page.goto(rendererUrl)
  await page.locator('.composer-input').waitFor()

  // 1. Add photo + .ts file via hidden file input -> populates top tray only
  await page.locator('#composer-file-input').setInputFiles([
    { name: 'shot.png', mimeType: 'image/png', buffer: Buffer.from(pngBase64, 'base64') },
    { name: 'app.ts', mimeType: 'text/plain', buffer: Buffer.from('export const ok = true;\n') }
  ])
  await page.waitForFunction(() => document.querySelectorAll('.composer-attachments > .composer-file[data-status="ready"]').length === 2)
  assert.equal(await page.locator('.composer-input .composer-inline-chip').count(), 0)

  // 2. Paste PNG via ClipboardEvent -> adds card to top tray AND inserts inline chip at caret
  await page.evaluate(async b64 => {
    const input = document.querySelector('.composer-input')
    input.focus()
    const bin = atob(b64)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    const file = new File([bytes], 'clipboard.png', { type: 'image/png' })
    const dt = new DataTransfer()
    dt.items.add(file)
    const pasteEvent = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
    input.dispatchEvent(pasteEvent)
  }, pngBase64)

  await page.waitForFunction(() => document.querySelectorAll('.composer-attachments > .composer-file[data-status="ready"]').length === 3)
  assert.equal(await page.locator('.composer-input .composer-inline-chip').count(), 1)
  assert.match(await page.locator('.composer-input .composer-inline-chip').first().textContent(), /clipboard\.png/)

  // 3. Hovering inline chip and clicking × removes only the chip from text; top-tray card remains
  const chip = page.locator('.composer-input .composer-inline-chip').first()
  await chip.hover()
  await chip.locator('.composer-inline-chip-remove').click()
  assert.equal(await page.locator('.composer-input .composer-inline-chip').count(), 0)
  assert.equal(await page.locator('.composer-attachments > .composer-file').count(), 3)

  // 4. Clicking card inserts inline chip; hovering & clicking top-tray × removes card, all its chips, and deletes upload
  const appCard = page.locator('.composer-attachments > .composer-file', { hasText: 'app.ts' })
  await appCard.click()
  assert.equal(await page.locator('.composer-input .composer-inline-chip').count(), 1)
  await appCard.hover()
  await appCard.locator('.composer-file-remove').click()
  assert.equal(await page.locator('.composer-attachments > .composer-file').count(), 2)
  assert.equal(await page.locator('.composer-input .composer-inline-chip').count(), 0)
  await page.waitForFunction(() => window.__deletedUploads.length === 1)

  // 5. Compose context text + inline chip around photo, then send -> multimodal contextual parts & messenger grid
  const composerInput = page.locator('.composer-input')
  await composerInput.fill('Что на ')
  await page.locator('.composer-attachments > .composer-file').first().click()
  assert.equal(await page.locator('.composer-input .composer-inline-chip').count(), 1)
  await page.locator('.composer-send').click()

  await page.waitForFunction(() => window.__chatCalls.length === 1)
  const sentHistory = await page.evaluate(() => window.__chatCalls[0].history[0])
  assert.equal(Array.isArray(sentHistory.content), true)
  const textJoined = sentHistory.content.filter(p => p.type === 'text').map(p => p.text).join('\n')
  assert.match(textJoined, /Что на/)
  assert.match(textJoined, /Вложение-фото #1: "shot\.png"/)
  assert.match(textJoined, /Вложение-фото #2: "clipboard\.png"/)
  assert.equal(sentHistory.content.filter(p => p.type === 'image_url').length, 2)

  // Messenger feed renders photo grid + user bubble with clickable inline chip
  assert.equal(await page.locator('.chat-user-group .chat-user-media[data-count="2"] .chat-media-tile').count(), 2)
  assert.equal(await page.locator('.chat-user-group .chat-message-user .chat-inline-chip').count(), 1)

  // 6. Click photo tile -> opens fullscreen lightbox with zoom & Escape close
  await page.locator('.chat-media-tile').first().click()
  const lightbox = page.locator('.media-lightbox')
  await lightbox.waitFor()
  assert.equal(await lightbox.evaluate(el => el.open), true)
  assert.equal(await lightbox.locator('.media-lightbox-title').textContent(), 'shot.png')
  assert.equal(await lightbox.locator('.media-lightbox-zoom').textContent(), 'Вписать')
  await lightbox.getByRole('button', { name: 'Увеличить' }).click()
  assert.equal(await lightbox.locator('.media-lightbox-zoom').textContent(), '125%')
  await page.keyboard.press('Escape')
  await lightbox.waitFor({ state: 'hidden' })

  // 7. Mid-run empty-text attachment send (ZIP archive) routes via multimodal steer without empty user text bubble
  await page.locator('#composer-file-input').setInputFiles([
    { name: 'bundle.zip', mimeType: 'application/zip', buffer: Buffer.from('PK\x05\x06' + '\0'.repeat(18)) }
  ])
  await page.waitForFunction(() => document.querySelectorAll('.composer-attachments > .composer-file[data-status="ready"]').length === 1)
  assert.equal(await page.locator('.composer-send').isDisabled(), false)
  await page.locator('.composer-send').click()

  await page.waitForFunction(() => window.__steerCalls.length === 1)
  const steerPayload = await page.evaluate(() => window.__steerCalls[0].payload)
  assert.equal(steerPayload.text, '')
  assert.equal(Array.isArray(steerPayload.contentParts), true)
  assert.match(steerPayload.contentParts[0].text, /Вложение-файл #1: "bundle\.zip"/)
  assert.equal(await page.locator('.chat-user-files .chat-file-card').count(), 1)

  // 8. Finish run & click Revert -> restores text, inline chip, and both photos into composer
  const reqId = await page.evaluate(() => window.__chatCalls[0].requestId)
  await page.evaluate(id => window.__emitAgentEvent({ type: 'done', requestId: id }), reqId)

  const revertBtn = page.locator('.chat-turn').first().locator('button[data-message-action="revert"]')
  await revertBtn.click()
  await page.locator('.revert-confirm-dialog').waitFor()
  await page.locator('.revert-confirm-dialog .revert-btn-primary').click()
  await page.locator('.revert-confirm-dialog').waitFor({ state: 'hidden' })

  assert.equal(await page.locator('.chat-turn').count(), 0)
  assert.equal(await page.locator('.composer-attachments > .composer-file').count(), 2)
  assert.equal(await page.locator('.composer-input .composer-inline-chip').count(), 1)
  assert.match(await page.locator('.composer-input').evaluate(el => el.textContent), /Что на/)
})

rendererTest('startup loader follows the arc while waiting for sessions and respects reduced motion', async page => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.addInitScript(() => {
    const sessions = new Promise(resolve => {
      window.__startSessions = () => resolve({ sessions: [], errors: [] })
    })
    window.api = {
      workspace: {
        initializeSessions: () => sessions
      }
    }
  })

  await page.goto(rendererUrl, { waitUntil: 'domcontentloaded' })
  const loader = page.locator('#startup-loader')
  await loader.waitFor({ state: 'visible' })
  await loader.locator('.startup-loader-mark').waitFor({ state: 'visible' })

  assert.equal(await loader.getAttribute('aria-label'), 'Загрузка приложения')
  assert.equal((await loader.textContent()).trim(), '')
  await page.waitForFunction(() => window.__startSessions && document.querySelector('.startup-loader-arc').getAnimations().length)
  const sweep = await loader.locator('.startup-loader-arc').evaluate(el => {
    const [motion] = el.getAnimations()
    motion.pause()
    return [500, 1200].map(ms => {
      motion.currentTime = ms
      return parseFloat(getComputedStyle(el).strokeDashoffset)
    })
  })
  assert.ok(sweep[0] > sweep[1])
  await page.emulateMedia({ reducedMotion: 'reduce' })
  assert.equal(await loader.evaluate(el => el.getAnimations({ subtree: true }).length), 0)
  await page.evaluate(() => window.__startSessions())
  await loader.waitFor({ state: 'detached', timeout: 2500 })
})

rendererTest('phone layout adapts cleanly at 320x568, 320x300, and 640x360 across shell, panels, popovers, and settings', async page => {
  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto(rendererUrl)
  await page.evaluate(() => document.fonts.ready)

  // 1. No horizontal overflow, top pills + status keep a single aligned header row, and composer spans full phone width
  const phoneShell = await page.evaluate(() => {
    const title = document.querySelector('.chat-status-title')
    if (title) title.textContent = 'Тестирование субагентов длинное название'
    const sections = document.querySelector('.sidebar-sections').getBoundingClientRect()
    const controls = document.querySelector('.window-controls').getBoundingClientRect()
    const status = document.querySelector('.chat-status-pill').getBoundingClientRect()
    const composer = document.querySelector('.composer-field').getBoundingClientRect()
    return {
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
      sections,
      controls,
      status,
      composer
    }
  })
  assert.equal(phoneShell.overflowX, false)
  assert.ok(phoneShell.sections.right <= phoneShell.status.left + 1, 'status pill stays right of left section pill')
  assert.ok(phoneShell.status.right <= phoneShell.controls.left + 1, 'status pill does not overlap window controls at 320px')
  assert.ok(Math.abs(phoneShell.status.top - phoneShell.controls.top) <= 2 && phoneShell.status.bottom <= phoneShell.controls.bottom + 2, 'status pill stays aligned in single top row')
  assert.ok(phoneShell.composer.left <= 12 && phoneShell.composer.right >= 308, 'composer uses full 320px phone column')

  await page.locator('#chat-status-pill').click()
  const statusCardBox = await page.locator('.chat-status-card').boundingBox()
  assert.ok(statusCardBox && statusCardBox.x >= 0 && statusCardBox.x + statusCardBox.width <= 320, 'status details card stays within 320px viewport')
  await page.keyboard.press('Escape')

  // 2. Left sidebar & right workspace panel are mutually exclusive overlay sheets without overlapping top-left pills
  const sidebarToggle = page.locator('#sidebar-workspace')
  const workspaceToggle = page.locator('#window-workspace')
  const sidebarBackdrop = page.locator('#sidebar-backdrop')
  const workspaceBackdrop = page.locator('#workspace-backdrop')

  await sidebarToggle.click()
  assert.equal(await sidebarToggle.getAttribute('aria-expanded'), 'true')
  assert.equal(await sidebarBackdrop.isVisible(), true)
  const sidebarBackdropBox = await sidebarBackdrop.boundingBox()
  assert.ok(sidebarBackdropBox && sidebarBackdropBox.y <= 1 && sidebarBackdropBox.height >= 566, 'sidebar backdrop dims full screen above header')
  await sidebarBackdrop.click({ position: { x: 300, y: 20 } })
  assert.equal(await sidebarToggle.getAttribute('aria-expanded'), 'false')
  assert.equal(await sidebarBackdrop.isHidden(), true)

  await workspaceToggle.click()
  assert.equal(await workspaceToggle.getAttribute('aria-expanded'), 'true')
  assert.equal(await workspaceBackdrop.isVisible(), true)
  const rightSheet = await page.evaluate(() => {
    const sections = document.querySelector('.sidebar-sections').getBoundingClientRect()
    const tools = document.querySelector('#workspace-tools').getBoundingClientRect()
    const frame = document.querySelector('.workspace-frame').getBoundingClientRect()
    return { sections, tools, frame }
  })
  assert.ok(rightSheet.frame.width >= 300, 'right panel expands to full phone sheet width')
  assert.ok(rightSheet.tools.top >= rightSheet.sections.bottom, 'workspace tabs do not cover top-left section pill')

  await sidebarToggle.click()
  assert.equal(await sidebarToggle.getAttribute('aria-expanded'), 'true')
  assert.equal(await workspaceToggle.getAttribute('aria-expanded'), 'false')
  assert.equal(await sidebarBackdrop.isVisible(), true)
  assert.equal(await workspaceBackdrop.isHidden(), true)

  await sidebarBackdrop.click({ position: { x: 300, y: 200 } })
  assert.equal(await sidebarToggle.getAttribute('aria-expanded'), 'false')
  assert.equal(await sidebarBackdrop.isHidden(), true)

  // 3. Selecting or creating a chat inside mobile drawer closes the drawer automatically
  await sidebarToggle.click()
  await page.locator('.sidebar-new-chat').click()
  assert.equal(await sidebarToggle.getAttribute('aria-expanded'), 'false')
  assert.equal(await sidebarBackdrop.isHidden(), true)

  // 4. Settings screen gets full width, auto-closes mobile drawer, and has no horizontal overflow at 320px
  await sidebarToggle.click()
  await page.locator('#sidebar-profile').click()
  const settingsView = page.locator('#settings-workspace')
  await settingsView.waitFor({ state: 'visible' })
  assert.equal(await sidebarToggle.getAttribute('aria-expanded'), 'false')
  const settingsLayout = await page.evaluate(() => {
    const view = document.querySelector('#settings-workspace').getBoundingClientRect()
    const topbar = document.querySelector('.settings-topbar').getBoundingClientRect()
    return {
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
      viewLeft: view.left,
      viewWidth: view.width,
      topbarWidth: topbar.width
    }
  })
  assert.equal(settingsLayout.overflowX, false)
  assert.ok(settingsLayout.viewLeft === 0 && settingsLayout.viewWidth === 320, JSON.stringify(settingsLayout))
  assert.ok(settingsLayout.topbarWidth >= 100 && settingsLayout.topbarWidth <= settingsLayout.viewWidth)
  await page.locator('#settings-back').click()
  await settingsView.waitFor({ state: 'hidden' })

  assert.equal(await page.locator('#sidebar-workspace').getAttribute('aria-expanded'), 'false')

  // 6. Minimum Electron size 320x300 keeps composer, actions popover, and model catalog inside viewport bounds
  await page.setViewportSize({ width: 320, height: 300 })
  await page.locator('.composer-add').click()
  const actionsBox = await page.locator('#composer-actions').boundingBox()
  assert.ok(actionsBox && actionsBox.y >= 0 && actionsBox.y + actionsBox.height <= 300 && actionsBox.x + actionsBox.width <= 320)
  await page.keyboard.press('Escape')

  await page.locator('.composer-model-trigger').click()
  await page.locator('.model-picker-select').click()
  const catalogBox = await page.locator('.model-picker').boundingBox()
  assert.ok(catalogBox && catalogBox.y >= 0 && catalogBox.y + catalogBox.height <= 300 && catalogBox.x + catalogBox.width <= 320)
  await page.keyboard.press('Escape')

  // 7. Short landscape phone 640x360 fits cleanly without vertical or horizontal overflow
  await page.setViewportSize({ width: 640, height: 360 })
  const landscapeMetrics = await page.evaluate(() => ({
    overflowX: document.documentElement.scrollWidth > window.innerWidth,
    composerBottom: document.querySelector('.composer-field').getBoundingClientRect().bottom
  }))
  assert.equal(landscapeMetrics.overflowX, false)
  assert.ok(landscapeMetrics.composerBottom <= 360)

  // 8. Composer meta stays non-overlapping and auth-gate fits inside 320x300
  await page.setViewportSize({ width: 320, height: 300 })
  const metaFit = await page.evaluate(() => {
    const ctx = document.querySelector('#composer-context-trigger').getBoundingClientRect()
    const acc = document.querySelector('#composer-access-trigger').getBoundingClientRect()
    const mod = document.querySelector('.composer-model-trigger').getBoundingClientRect()
    return { ctxRight: ctx.right, accLeft: acc.left, accRight: acc.right, modLeft: mod.left, modRight: mod.right }
  })
  assert.ok(metaFit.ctxRight <= metaFit.accLeft + 0.5 && metaFit.accRight <= metaFit.modLeft + 0.5 && metaFit.modRight <= 320)

  await page.evaluate(() => {
    document.body.dataset.authGate = 'true'
    document.querySelector('#auth-gate').hidden = false
  })
  const authBox = await page.locator('.auth-gate-card').boundingBox()
  assert.ok(authBox && authBox.x >= 0 && authBox.x + authBox.width <= 320)
})

rendererTest('user attachment bubble unifies single/many photos, files, and left-aligned caption cleanly', async page => {
  const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

  await page.addInitScript(() => {
    const listeners = new Set()
    let uploadSeq = 0
    window.__chatCalls = []
    window.__emitAgentEvent = evt => {
      for (const listener of listeners) listener(evt)
    }
    window.api = {
      agent: {
        chat: (history, settings, requestId, agentId, sessionId) => {
          window.__chatCalls.push({ history, settings, requestId, agentId, sessionId })
        },
        steer: () => {},
        cancel: () => {},
        discardSession: () => {},
        generateTitle: async () => null,
        onEvent: cb => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        removeListeners: () => listeners.clear()
      },
      workspace: {
        create: async () => ({ success: true, folderPath: 'C:/tmp/attach-unified-ws' }),
        saveAttachment: async (_folderPath, name, bytes) => {
          uploadSeq++
          const uuid = `${String(uploadSeq).padStart(8, '0')}-2222-2222-2222-222222222222`
          const ext = name.includes('.') ? `.${name.split('.').pop().toLowerCase()}` : ''
          const kind = ext === '.png' ? 'image' : ext === '.zip' ? 'archive' : 'text'
          return {
            attachment: {
              id: `uni-${uploadSeq}`,
              name,
              path: `.zipply/uploads/${uuid}${ext}`,
              kind,
              ...(ext === '.png' ? { mime: 'image/png', width: 574, height: 470 } : {}),
              size: bytes?.byteLength ?? 10
            }
          }
        },
        deleteAttachment: async () => ({ deleted: true }),
        saveSession: async () => ({ success: true }),
        deleteSession: async () => ({ success: true }),
        initializeSessions: async () => ({ sessions: [], errors: [] })
      }
    }
  })

  await page.goto(rendererUrl)
  await page.locator('.composer-input').waitFor()

  // 1. Single photo + short text with inline chip -> 3px accent frame, 13px inner corners, static hover, squircle chip
  await page.locator('#composer-file-input').setInputFiles([
    { name: 'hero.png', mimeType: 'image/png', buffer: Buffer.from(pngBase64, 'base64') }
  ])
  await page.waitForFunction(() => document.querySelectorAll('.composer-attachments > .composer-file[data-status="ready"]').length === 1)
  await page.locator('.composer-input').fill('Блаблабла ')
  await page.locator('.composer-attachments > .composer-file').first().click()
  const composerChipStyle = await page.locator('.composer-input .composer-inline-chip').first().evaluate(el => {
    const cs = getComputedStyle(el)
    const lead = el.querySelector('.composer-inline-chip-leading')
    return {
      radius: cs.borderRadius,
      fontSize: cs.fontSize,
      fontWeight: cs.fontWeight,
      shadow: cs.boxShadow,
      leadRadius: lead ? getComputedStyle(lead).borderRadius : ''
    }
  })
  assert.equal(composerChipStyle.radius, '8px')
  assert.equal(composerChipStyle.leadRadius, '5px')
  assert.equal(composerChipStyle.fontSize, '13.5px')
  assert.equal(composerChipStyle.fontWeight, '500')
  assert.equal(composerChipStyle.shadow, 'none')

  await page.locator('.composer-send').click()
  await page.mouse.move(0, 0)
  await page.waitForFunction(() => window.__chatCalls.length === 1)

  const singleTile = page.locator('.chat-user-group').first().locator('.chat-media-tile').first()
  await singleTile.hover()

  const singleMetrics = await page.evaluate(() => {
    const group = document.querySelector('.chat-user-group')
    const media = group.querySelector('.chat-user-media')
    const img = group.querySelector('.chat-media-img')
    const bubble = group.querySelector('.chat-message-user')
    const chip = bubble.querySelector('.chat-inline-chip')
    const chipThumb = chip.querySelector('.chat-inline-chip-thumb')
    const send = document.querySelector('.composer-send')
    const groupStyle = getComputedStyle(group)
    const mediaStyle = getComputedStyle(media)
    const imgStyle = getComputedStyle(img)
    const bubbleStyle = getComputedStyle(bubble)
    const chipStyle = getComputedStyle(chip)
    return {
      groupBg: groupStyle.backgroundColor,
      sendBg: getComputedStyle(send).backgroundColor,
      groupRadius: groupStyle.borderRadius,
      groupOverflow: groupStyle.overflow,
      mediaRadius: mediaStyle.borderRadius,
      mediaBg: mediaStyle.backgroundColor,
      imgTransform: imgStyle.transform,
      imgFilter: imgStyle.filter,
      bubbleBg: bubbleStyle.backgroundColor,
      bubbleRadius: bubbleStyle.borderRadius,
      bubbleAlign: bubbleStyle.textAlign,
      chipRadius: chipStyle.borderRadius,
      chipFontSize: chipStyle.fontSize,
      chipFontWeight: chipStyle.fontWeight,
      chipShadow: chipStyle.boxShadow,
      chipThumbRadius: getComputedStyle(chipThumb).borderRadius,
      groupRect: group.getBoundingClientRect().toJSON(),
      mediaRect: media.getBoundingClientRect().toJSON(),
      bubbleRect: bubble.getBoundingClientRect().toJSON()
    }
  })

  assert.equal(singleMetrics.groupBg, singleMetrics.sendBg)
  assert.equal(singleMetrics.groupRadius, '22px')
  assert.equal(singleMetrics.groupOverflow, 'hidden')
  assert.equal(singleMetrics.mediaRadius, '19px')
  assert.equal(singleMetrics.mediaBg, singleMetrics.groupBg)
  assert.equal(singleMetrics.imgTransform, 'none')
  assert.equal(singleMetrics.imgFilter, 'none')
  assert.equal(singleMetrics.bubbleBg, 'rgba(0, 0, 0, 0)')
  assert.equal(singleMetrics.bubbleRadius, '0px')
  assert.ok(['left', 'start'].includes(singleMetrics.bubbleAlign), `unexpected text-align: ${singleMetrics.bubbleAlign}`)
  assert.equal(singleMetrics.chipRadius, '8px')
  assert.equal(singleMetrics.chipThumbRadius, '5px')
  assert.equal(singleMetrics.chipFontSize, '13.5px')
  assert.equal(singleMetrics.chipFontWeight, '500')
  assert.equal(singleMetrics.chipShadow, 'none')
  assert.ok(Math.abs((singleMetrics.mediaRect.left - singleMetrics.groupRect.left) - 3) <= 0.5)
  assert.ok(Math.abs((singleMetrics.mediaRect.top - singleMetrics.groupRect.top) - 3) <= 0.5)
  assert.ok(Math.abs((singleMetrics.groupRect.width - singleMetrics.mediaRect.width) - 6) <= 0.5)
  assert.ok(Math.abs((singleMetrics.groupRect.width - singleMetrics.bubbleRect.width) - 6) <= 0.5)
  assert.ok(Math.abs(singleMetrics.bubbleRect.top - singleMetrics.mediaRect.bottom) <= 0.5)

  const req1 = await page.evaluate(() => window.__chatCalls[0].requestId)
  await page.evaluate(id => window.__emitAgentEvent({ type: 'done', requestId: id }), req1)

  // 2. Many photos (7) -> 4-tile grid with 2px accent gap and +3 overlay on tile 4, clicking +3 opens Lightbox at 4 / 7
  const sevenImages = Array.from({ length: 7 }, (_, idx) => ({
    name: `pic-${idx + 1}.png`,
    mimeType: 'image/png',
    buffer: Buffer.from(pngBase64, 'base64')
  }))
  await page.locator('#composer-file-input').setInputFiles(sevenImages)
  await page.waitForFunction(() => document.querySelectorAll('.composer-attachments > .composer-file[data-status="ready"]').length === 7)
  await page.locator('.composer-input').fill('Серия фото')
  await page.locator('.composer-send').click()
  await page.waitForFunction(() => window.__chatCalls.length === 2)

  const secondGroup = page.locator('.chat-user-group').nth(1)
  assert.equal(await secondGroup.locator('.chat-user-media').getAttribute('data-count'), '4')
  assert.equal(await secondGroup.locator('.chat-media-tile').count(), 4)
  assert.equal(await secondGroup.locator('.chat-media-tile').nth(3).locator('.chat-media-more').textContent(), '+3')
  const gridStyles = await secondGroup.locator('.chat-user-media').evaluate(el => {
    const cs = getComputedStyle(el)
    return { gap: cs.gap, bg: cs.backgroundColor, radius: cs.borderRadius }
  })
  assert.equal(gridStyles.gap, '2px')
  assert.equal(gridStyles.bg, singleMetrics.groupBg)
  assert.equal(gridStyles.radius, '19px')

  await secondGroup.locator('.chat-media-tile').nth(3).click()
  const lightbox = page.locator('.media-lightbox')
  await lightbox.waitFor()
  assert.equal(await lightbox.locator('.media-lightbox-title').textContent(), 'pic-4.png')
  assert.match(await lightbox.locator('.media-lightbox-meta').textContent(), /4 \/ 7/)
  await page.keyboard.press('Escape')
  await lightbox.waitFor({ state: 'hidden' })

  const req2 = await page.evaluate(() => window.__chatCalls[1].requestId)
  await page.evaluate(id => window.__emitAgentEvent({ type: 'done', requestId: id }), req2)

  // 3. Many files (5) -> 3 visible + collapsible extra drawer inside the same accent bubble
  const fiveFiles = ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.zip'].map(name => ({
    name,
    mimeType: name.endsWith('.zip') ? 'application/zip' : 'text/plain',
    buffer: Buffer.from('test content\n')
  }))
  await page.locator('#composer-file-input').setInputFiles(fiveFiles)
  await page.waitForFunction(() => document.querySelectorAll('.composer-attachments > .composer-file[data-status="ready"]').length === 5)
  await page.locator('.composer-input').fill('Много файлов')
  await page.locator('.composer-send').click()
  await page.waitForFunction(() => window.__chatCalls.length === 3)

  const thirdGroup = page.locator('.chat-user-group').nth(2)
  const toggleBtn = thirdGroup.locator('.chat-files-toggle')
  assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'false')
  assert.match(await toggleBtn.textContent(), /Ещё 2 файла/)
  assert.equal(await thirdGroup.locator('.chat-user-files-extra').evaluate(el => el.inert), true)
  assert.equal(await thirdGroup.locator('.chat-user-files-extra').evaluate(el => el.getBoundingClientRect().height), 0)

  await toggleBtn.click()
  assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'true')
  assert.match(await toggleBtn.textContent(), /Свернуть/)
  assert.equal(await thirdGroup.locator('.chat-user-files-extra').evaluate(el => el.inert), false)
  assert.ok(await thirdGroup.locator('.chat-user-files-extra').evaluate(el => el.getBoundingClientRect().height) > 20)

  // 4. Phone width 320px keeps unified attachment bubbles inside viewport without horizontal overflow
  await page.setViewportSize({ width: 320, height: 568 })
  const phoneOverflow = await page.evaluate(() => {
    const groups = Array.from(document.querySelectorAll('.chat-user-group'))
    return {
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
      allFit: groups.every(g => {
        const rect = g.getBoundingClientRect()
        return rect.left >= 0 && rect.right <= 320
      })
    }
  })
  assert.equal(phoneOverflow.overflowX, false)
  assert.equal(phoneOverflow.allFit, true)
})








rendererTest('assistant can attach stage and reply images/files rendered in unified #202020 surface with lightbox', async page => {
  const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

  await page.addInitScript(b64 => {
    const listeners = new Set()
    const bin = atob(b64)
    const pngBytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) pngBytes[i] = bin.charCodeAt(i)
    window.__emitAgentEvent = evt => {
      for (const listener of listeners) listener(evt)
    }
    window.api = {
      agent: {
        chat: (_history, _settings, requestId) => {
          setTimeout(() => {
            window.__emitAgentEvent({
              type: 'stage_start',
              requestId,
              stageId: 'st-1',
              roundId: 'r1',
              message: 'Готовлю артефакты',
              attachments: [{ id: 'st-f1', name: 'stage.log', path: 'logs/stage.log', kind: 'text', size: 120 }]
            })
            window.__emitAgentEvent({
              type: 'stage_rewrite',
              requestId,
              stageId: 'st-1',
              roundId: 'r1',
              message: 'Артефакты готовы',
              state: 'done'
            })
            window.__emitAgentEvent({
              type: 'assistant_attachments',
              requestId,
              roundId: 'r2',
              attachments: [
                { id: 'ai-img-1', name: 'chart.png', path: 'out/chart.png', kind: 'image', mime: 'image/png', width: 574, height: 470, size: pngBytes.byteLength },
                { id: 'ai-doc-1', name: 'summary.md', path: 'out/summary.md', kind: 'text', size: 42 }
              ]
            })
            window.__emitAgentEvent({ type: 'token', requestId, roundId: 'r2', content: 'Готовый график и отчёт.' })
            window.__emitAgentEvent({ type: 'round_end', requestId, roundId: 'r2', hasToolCalls: false })
            window.__emitAgentEvent({ type: 'done', requestId })
          }, 20)
        },
        steer: () => {},
        cancel: () => {},
        discardSession: () => {},
        generateTitle: async () => null,
        onEvent: cb => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        removeListeners: () => listeners.clear()
      },
      workspace: {
        create: async () => ({ success: true, folderPath: 'C:/tmp/ai-attach-ws' }),
        readAttachmentBytes: async (_folderPath, relativePath) => {
          if (relativePath === 'out/chart.png') return { bytes: pngBytes, mime: 'image/png' }
          return { error: 'not found' }
        },
        saveSession: async () => ({ success: true }),
        deleteSession: async () => ({ success: true }),
        initializeSessions: async () => ({ sessions: [], errors: [] })
      }
    }
  }, pngBase64)

  await page.goto(rendererUrl)
  await page.locator('.composer-input').waitFor()
  await page.locator('.composer-input').fill('Сделай график')
  await page.locator('.composer-send').click()

  await page.locator('.chat-assistant-group').waitFor()
  assert.equal(await page.locator('.chat-stage-attachments .chat-file-card').count(), 1)
  assert.equal(await page.locator('.chat-assistant-group .chat-user-media .chat-media-tile').count(), 1)
  assert.equal(await page.locator('.chat-assistant-group .chat-user-files .chat-file-card').count(), 1)
  assert.match(await page.locator('.chat-assistant-group .chat-message-assistant').textContent(), /Готовый график и отчёт/)

  const aiMetrics = await page.locator('.chat-assistant-group').evaluate(group => {
    const cs = getComputedStyle(group)
    const media = group.querySelector('.chat-user-media')
    const groupRect = group.getBoundingClientRect().toJSON()
    const mediaRect = media.getBoundingClientRect().toJSON()
    return {
      bg: cs.backgroundColor,
      radius: cs.borderRadius,
      mediaRadius: getComputedStyle(media).borderRadius,
      insetLeft: mediaRect.left - groupRect.left,
      insetTop: mediaRect.top - groupRect.top
    }
  })
  assert.equal(aiMetrics.bg, 'rgb(32, 32, 32)')
  assert.equal(aiMetrics.radius, '23px')
  assert.equal(aiMetrics.mediaRadius, '20px')
  assert.ok(Math.abs(aiMetrics.insetLeft - 3) <= 0.5)
  assert.ok(Math.abs(aiMetrics.insetTop - 3) <= 0.5)

  await page.locator('.chat-assistant-group .chat-media-tile').first().click()
  const lightbox = page.locator('.media-lightbox')
  await lightbox.waitFor()
  assert.equal(await lightbox.locator('.media-lightbox-title').textContent(), 'chart.png')
  await page.keyboard.press('Escape')
  await lightbox.waitFor({ state: 'hidden' })
})

rendererTest('video attachments render preview tiles and open the custom Zipply video player in lightbox', async page => {
  await page.goto(rendererUrl)
  const webmBytes = await page.evaluate(async () => {
    const canvas = document.createElement('canvas')
    canvas.width = 64
    canvas.height = 48
    const ctx = canvas.getContext('2d')
    const stream = canvas.captureStream(15)
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm' })
    const chunks = []
    recorder.ondataavailable = e => { if (e.data.size > 0) chunks.push(e.data) }
    recorder.start()
    let frame = 0
    const timer = setInterval(() => {
      ctx.fillStyle = frame++ % 2 === 0 ? '#0088ff' : '#202020'
      ctx.fillRect(0, 0, 64, 48)
    }, 30)
    await new Promise(r => setTimeout(r, 150))
    clearInterval(timer)
    const stopped = new Promise(r => { recorder.onstop = r })
    recorder.stop()
    await stopped
    const buf = await new Blob(chunks, { type: 'video/webm' }).arrayBuffer()
    return Array.from(new Uint8Array(buf))
  })

  await page.addInitScript(vidArr => {
    const listeners = new Set()
    const vidBytes = new Uint8Array(vidArr)
    window.__emitAgentEvent = event => {
      for (const listener of listeners) listener(event)
    }
    window.api = {
      agent: {
        chat: (_history, _settings, requestId) => {
          setTimeout(() => {
            window.__emitAgentEvent({
              type: 'assistant_attachments',
              requestId,
              roundId: 'r1',
              attachments: [
                { id: 'ai-vid-1', name: 'demo.webm', path: 'out/demo.webm', kind: 'video', mime: 'video/webm', size: vidBytes.byteLength }
              ]
            })
            window.__emitAgentEvent({ type: 'token', requestId, roundId: 'r1', content: 'Вот видео.' })
            window.__emitAgentEvent({ type: 'round_end', requestId, roundId: 'r1', hasToolCalls: false })
            window.__emitAgentEvent({ type: 'done', requestId })
          }, 20)
        },
        steer: () => {},
        cancel: () => {},
        discardSession: () => {},
        generateTitle: async () => null,
        onEvent: cb => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        removeListeners: () => listeners.clear()
      },
      workspace: {
        create: async () => ({ success: true, folderPath: 'C:/tmp/ai-video-ws' }),
        readAttachmentBytes: async (_folderPath, relativePath) => {
          if (relativePath === 'out/demo.webm') return { bytes: vidBytes, mime: 'video/webm' }
          return { error: 'not found' }
        },
        saveSession: async () => ({ success: true }),
        deleteSession: async () => ({ success: true }),
        initializeSessions: async () => ({ sessions: [], errors: [] })
      }
    }
  }, webmBytes)

  await page.goto(rendererUrl)
  await page.locator('.composer-input').waitFor()
  await page.locator('.composer-input').fill('Прикрепи видео')
  await page.locator('.composer-send').click()

  await page.locator('.chat-assistant-group .chat-media-tile.is-video').waitFor()
  assert.equal(await page.locator('.chat-assistant-group .chat-media-tile.is-video video').count(), 1)
  assert.equal(await page.locator('.chat-assistant-group .chat-media-play-badge').count(), 1)

  await page.locator('.chat-assistant-group .chat-media-tile.is-video').first().click()
  const lightbox = page.locator('.media-lightbox')
  await lightbox.waitFor()
  assert.equal(await lightbox.locator('.media-lightbox-title').textContent(), 'demo.webm')
  assert.equal(await lightbox.locator('video.media-lightbox-video').count(), 1)
  assert.equal(await lightbox.locator('.media-lightbox-player-bar').count(), 1)
  assert.equal(await lightbox.locator('.media-lightbox-play-btn').count(), 1)
  assert.equal(await lightbox.locator('.media-lightbox-seek').count(), 1)
  assert.equal(await lightbox.locator('.media-lightbox-speed-btn').count(), 1)
  assert.equal(await lightbox.locator('.media-lightbox-zoom-group').isVisible(), false)

  await lightbox.locator('.media-lightbox-speed-btn').click()
  assert.equal(await lightbox.locator('.media-lightbox-speed-btn').textContent(), '1.25×')

  await page.keyboard.press('Escape')
  await lightbox.waitFor({ state: 'hidden' })
})

rendererTest('intermediate assistant_message, stage attachments, inline audio card, and persistence round-trip preserve exact order', async page => {
  const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mP8z8BQzwAEjDAGggAAW2gD/7f6vQAAAABJRU5ErkJggg=='
  const wavBytes = (() => {
    const sampleRate = 8000
    const samples = 800
    const buf = new Uint8Array(44 + samples * 2)
    const view = new DataView(buf.buffer)
    const writeAscii = (offset, text) => {
      for (let i = 0; i < text.length; i++) buf[offset + i] = text.charCodeAt(i)
    }
    writeAscii(0, 'RIFF')
    view.setUint32(4, 36 + samples * 2, true)
    writeAscii(8, 'WAVE')
    writeAscii(12, 'fmt ')
    view.setUint32(16, 16, true)
    view.setUint16(20, 1, true)
    view.setUint16(22, 1, true)
    view.setUint32(24, sampleRate, true)
    view.setUint32(28, sampleRate * 2, true)
    view.setUint16(32, 2, true)
    view.setUint16(34, 16, true)
    writeAscii(36, 'data')
    view.setUint32(40, samples * 2, true)
    return Array.from(buf)
  })()

  await page.addInitScript(({ pngB64, wavArr }) => {
    const listeners = new Set()
    const bin = atob(pngB64)
    const pngBytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) pngBytes[i] = bin.charCodeAt(i)
    const wavBytesArr = new Uint8Array(wavArr)
    const SESSION_KEY = '__zipply_e2e_saved_sessions__'

    window.api = {
      agent: {
        chat: (_history, _settings, requestId) => {
          setTimeout(() => {
            window.__emitAgentEvent = evt => { for (const l of listeners) l(evt) }
            window.__emitAgentEvent({
              type: 'stage_start',
              requestId,
              stageId: 'st-1',
              roundId: 'r1',
              message: 'Собираю логи',
              attachments: [{ id: 'st1-f', name: 'stage1.log', path: 'logs/stage1.log', kind: 'text', size: 64 }]
            })
            window.__emitAgentEvent({
              type: 'tool_start',
              requestId,
              callId: 'c-1',
              toolName: 'read_file',
              displayLabel: 'Читаю',
              displayTarget: 'logs/stage1.log',
              stageId: 'st-1',
              roundId: 'r1',
              args: { path: 'logs/stage1.log' }
            })
            window.__emitAgentEvent({
              type: 'tool_result',
              requestId,
              callId: 'c-1',
              stageId: 'st-1',
              result: 'ok'
            })
            window.__emitAgentEvent({
              type: 'stage_rewrite',
              requestId,
              stageId: 'st-1',
              roundId: 'r1',
              message: 'Логи собраны',
              state: 'done'
            })
            window.__emitAgentEvent({
              type: 'assistant_message',
              requestId,
              roundId: 'r2',
              message: 'Промежуточный отчёт и озвучка.',
              attachments: [
                { id: 'mid-img', name: 'mid.png', path: 'out/mid.png', kind: 'image', mime: 'image/png', width: 2, height: 2, size: pngBytes.byteLength },
                { id: 'mid-aud', name: 'note.wav', path: 'out/note.wav', kind: 'audio', mime: 'audio/wav', size: wavBytesArr.byteLength }
              ]
            })
            window.__emitAgentEvent({
              type: 'stage_start',
              requestId,
              stageId: 'st-2',
              roundId: 'r2',
              message: 'Проверяю артефакт',
              attachments: [{ id: 'st2-f', name: 'check.json', path: 'out/check.json', kind: 'text', size: 32 }]
            })
            window.__emitAgentEvent({
              type: 'tool_start',
              requestId,
              callId: 'c-2',
              toolName: 'read_file',
              displayLabel: 'Читаю',
              displayTarget: 'out/check.json',
              stageId: 'st-2',
              roundId: 'r2',
              args: { path: 'out/check.json' }
            })
            window.__emitAgentEvent({
              type: 'tool_result',
              requestId,
              callId: 'c-2',
              stageId: 'st-2',
              result: 'ok'
            })
            window.__emitAgentEvent({
              type: 'stage_rewrite',
              requestId,
              stageId: 'st-2',
              roundId: 'r2',
              message: 'Проверка завершена',
              state: 'done'
            })
            window.__emitAgentEvent({
              type: 'assistant_attachments',
              requestId,
              roundId: 'r3',
              attachments: [{ id: 'fin-doc', name: 'final.md', path: 'out/final.md', kind: 'text', size: 128 }]
            })
            window.__emitAgentEvent({ type: 'token', requestId, roundId: 'r3', content: 'Финальный итог готов.' })
            window.__emitAgentEvent({ type: 'round_end', requestId, roundId: 'r3', hasToolCalls: false })
            window.__emitAgentEvent({ type: 'done', requestId })
          }, 20)
        },
        steer: () => {},
        cancel: () => {},
        discardSession: () => {},
        generateTitle: async () => null,
        onEvent: cb => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        removeListeners: () => listeners.clear()
      },
      workspace: {
        create: async () => ({ success: true, folderPath: 'C:/tmp/ai-multi-msg-ws' }),
        readAttachmentBytes: async (_folderPath, relativePath) => {
          if (relativePath === 'out/mid.png') return { bytes: pngBytes, mime: 'image/png' }
          if (relativePath === 'out/note.wav') return { bytes: wavBytesArr, mime: 'audio/wav' }
          return { error: 'not found' }
        },
        saveSession: async session => {
          const prev = JSON.parse(localStorage.getItem(SESSION_KEY) || '[]')
          const next = prev.filter(s => s.id !== session.id)
          next.push(session)
          localStorage.setItem(SESSION_KEY, JSON.stringify(next))
          return { success: true }
        },
        deleteSession: async () => ({ success: true }),
        initializeSessions: async () => ({
          sessions: JSON.parse(localStorage.getItem(SESSION_KEY) || '[]'),
          errors: []
        })
      }
    }
  }, { pngB64: pngBase64, wavArr: wavBytes })

  await page.goto(rendererUrl)
  await page.locator('.composer-input').waitFor()
  await page.locator('.composer-input').fill('Запусти по шагам')
  await page.locator('.composer-send').click()

  await page.locator('.chat-turn .chat-reply').nth(1).waitFor()
  const describeTurn = async () => {
    return page.locator('.chat-turn').first().evaluate(turn => {
      return Array.from(turn.children)
        .filter(el => el.classList.contains('chat-entry'))
        .map(entry => {
          if (entry.querySelector('.chat-message-user, .chat-user-group')) return 'user'
          const stage = entry.querySelector('.activity-stage')
          if (stage) {
            return `stage:${stage.dataset.stageTitle}:${stage.querySelectorAll('.activity-action').length}:${stage.querySelectorAll('.chat-file-card').length}`
          }
          const reply = entry.querySelector('.chat-reply')
          if (reply) {
            const text = reply.querySelector('.chat-message-assistant')?.textContent?.trim() || ''
            const imgs = reply.querySelectorAll('.chat-media-tile').length
            const audios = reply.querySelectorAll('.chat-audio-card').length
            const files = reply.querySelectorAll('.chat-file-card').length
            return `reply:${text}:${imgs}:${audios}:${files}`
          }
          return 'other'
        })
    })
  }

  assert.deepEqual(await describeTurn(), [
    'user',
    'stage:Логи собраны:1:1',
    'reply:Промежуточный отчёт и озвучка.:1:1:0',
    'stage:Проверка завершена:1:1',
    'reply:Финальный итог готов.:0:0:1'
  ])

  const audioSrc = await page.locator('.chat-audio-card audio').first().getAttribute('src')
  assert.match(audioSrc || '', /^blob:/)

  await page.reload()
  await page.locator('.chat-turn .chat-reply').nth(1).waitFor()
  assert.deepEqual(await describeTurn(), [
    'user',
    'stage:Логи собраны:1:1',
    'reply:Промежуточный отчёт и озвучка.:1:1:0',
    'stage:Проверка завершена:1:1',
    'reply:Финальный итог готов.:0:0:1'
  ])
})

rendererTest('Files panel opens pdf, csv, xlsx, docx, pptx, ipynb, zip, audio, svg, and external files in-app', async page => {
  page.setDefaultTimeout(2500)
  const SESSION_KEY = 'zipply_sessions_v1'
  await page.addInitScript(({ sessionKey }) => {
    const now = Date.now()
    localStorage.setItem(sessionKey, JSON.stringify([{
      id: 'rich-files-chat',
      title: 'RichFiles',
      folderPath: 'C:/tmp/rich-files-ws',
      createdAt: now,
      updatedAt: now,
      messages: [{ id: 'm1', role: 'user', content: 'hi' }]
    }]))

    const minimalPdf = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n')
    const minimalWav = new Uint8Array([82, 73, 70, 70, 36, 0, 0, 0, 87, 65, 86, 69, 102, 109, 116, 32, 16, 0, 0, 0, 1, 0, 1, 0, 68, 172, 0, 0, 136, 88, 1, 0, 2, 0, 16, 0, 100, 97, 116, 97, 0, 0, 0, 0])

    window.api = {
      workspace: {
        initializeSessions: async () => ({ sessions: JSON.parse(localStorage.getItem(sessionKey) || '[]'), errors: [] }),
        saveSession: async () => ({ success: true }),
        deleteSession: async () => ({ success: true }),
        listFiles: async () => ({
          data: [
            { name: 'report.csv', path: 'report.csv', kind: 'file' },
            { name: 'sheet.xlsx', path: 'sheet.xlsx', kind: 'file' },
            { name: 'doc.docx', path: 'doc.docx', kind: 'file' },
            { name: 'slides.pptx', path: 'slides.pptx', kind: 'file' },
            { name: 'manual.pdf', path: 'manual.pdf', kind: 'file' },
            { name: 'notebook.ipynb', path: 'notebook.ipynb', kind: 'file' },
            { name: 'bundle.zip', path: 'bundle.zip', kind: 'file' },
            { name: 'track.wav', path: 'track.wav', kind: 'file' },
            { name: 'logo.svg', path: 'logo.svg', kind: 'file' }
          ]
        }),
        diagnostics: async () => ({ data: { supported: false, items: [] } }),
        cancelDiagnostics: () => {},
        readPreview: async (_fp, rel) => {
          if (rel === 'report.csv') return { data: { kind: 'text', text: 'Name;Score\nAlice;10\nBob;2\n', size: 28 } }
          if (rel === 'sheet.xlsx') {
            return {
              data: {
                kind: 'spreadsheet',
                format: 'xlsx',
                size: 2048,
                sheets: [{ name: 'Sales', rowCount: 2, colCount: 2 }, { name: 'Summary', rowCount: 1, colCount: 2 }],
                activeSheet: 'Sales',
                data: {
                  sheet: 'Sales',
                  columns: ['A', 'B'],
                  rows: [
                    [{ text: 'Item', kind: 'string' }, { text: 'Qty', kind: 'string' }],
                    [{ text: 'MergedNote', kind: 'string' }, { text: '42', formula: 'SUM(B1:B1)', kind: 'number' }]
                  ],
                  merges: [],
                  totalRows: 2,
                  totalCols: 2,
                  offset: 0,
                  limit: 200,
                  truncated: false,
                  elapsedMs: 1
                }
              }
            }
          }
          if (rel === 'doc.docx') {
            return {
              data: {
                kind: 'docx',
                format: 'docx',
                size: 1024,
                html: '<h1 id="doc-h-1">Quarterly</h1><p>Revenue grew 20%.</p>',
                plainText: 'Quarterly\n\nRevenue grew 20%.',
                images: [],
                headings: [{ level: 1, text: 'Quarterly', id: 'doc-h-1' }],
                stats: { words: 4, chars: 27, paragraphs: 2 }
              }
            }
          }
          if (rel === 'slides.pptx') {
            return {
              data: {
                kind: 'pptx',
                size: 4096,
                slides: [{ index: 1, title: 'Kickoff', texts: ['Agenda item 1'], tables: [], notes: 'Mention roadmap', imageIds: [] }],
                images: []
              }
            }
          }
          if (rel === 'manual.pdf') {
            return { data: { kind: 'pdf', bytes: minimalPdf, size: minimalPdf.byteLength, fallbackText: 'PDF fallback body' } }
          }
          if (rel === 'notebook.ipynb') {
            return {
              data: {
                kind: 'text',
                text: JSON.stringify({
                  cells: [
                    { cell_type: 'markdown', source: ['# Notebook Title'] },
                    { cell_type: 'code', execution_count: 1, source: ['print("hi")'], outputs: [{ output_type: 'stream', name: 'stdout', text: ['hi\n'] }] }
                  ],
                  metadata: { kernelspec: { language: 'python' } }
                }),
                size: 220
              }
            }
          }
          if (rel === 'bundle.zip') {
            return {
              data: {
                kind: 'archive',
                format: 'zip',
                size: 512,
                totalEntries: 1,
                totalUncompressed: 14,
                truncated: false,
                entries: [{ path: 'notes.txt', name: 'notes.txt', dir: false, size: 14, compressedSize: 14, ext: 'txt' }]
              }
            }
          }
          if (rel === 'track.wav') {
            return { data: { kind: 'audio', mime: 'audio/wav', bytes: minimalWav, size: minimalWav.byteLength } }
          }
          if (rel === 'logo.svg') {
            return { data: { kind: 'text', text: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="10"/></svg>', size: 91 } }
          }
          return { error: 'not found' }
        },
        querySpreadsheet: async (_fp, _rel, req) => ({
          data: {
            sheet: req.sheet || 'Summary',
            columns: ['A', 'B'],
            rows: [[{ text: 'Total', kind: 'string' }, { text: '99', kind: 'number' }]],
            merges: [],
            totalRows: 1,
            totalCols: 2,
            offset: 0,
            limit: 200,
            truncated: false,
            elapsedMs: 1
          }
        }),
        readArchiveEntry: async (_fp, _rel, entryPath) => {
          if (entryPath === 'notes.txt') return { data: { kind: 'text', text: 'inside archive', size: 14 } }
          return { error: 'missing' }
        },
        pickAndOpenExternalFile: async () => ({
          data: { token: 'ext-tok-1', name: 'external-note.txt', size: 19 }
        }),
        readExternalPreview: async token => {
          if (token === 'ext-tok-1') return { data: { kind: 'text', text: 'opened from disk', size: 16 } }
          return { error: 'invalid token' }
        }
      }
    }
  }, { sessionKey: SESSION_KEY })

  await page.goto(rendererUrl)
  await page.locator('#sidebar-workspace').click()
  await page.locator('.sidebar-chat-button', { hasText: 'RichFiles' }).click()
  await page.locator('#window-workspace').click()
  await page.locator('.workspace-card-picker button', { hasText: 'Файлы' }).click()

  const filesPanel = page.getByRole('tabpanel', { name: 'Файлы', exact: true })

  // 1. CSV + Таблица/Текст toggle + Fullscreen modal
  await filesPanel.locator('.ws-tree-row', { hasText: 'report.csv' }).click()
  await filesPanel.locator('.ws-sql-table').waitFor()
  assert.match(await filesPanel.locator('.ws-sql-table').textContent(), /Alice.*10/)
  await filesPanel.getByRole('button', { name: 'Текст', exact: true }).click()
  await filesPanel.locator('.ws-code-pre').waitFor()
  await filesPanel.getByRole('button', { name: 'Таблица', exact: true }).click()
  await filesPanel.locator('.ws-sql-table').waitFor()
  await filesPanel.getByRole('button', { name: 'На весь экран' }).click()
  const docModal = page.locator('.doc-lightbox')
  await docModal.waitFor()
  assert.match(await docModal.locator('.ws-sql-table').textContent(), /Alice/)
  await page.keyboard.press('Escape')
  await docModal.waitFor({ state: 'hidden' })
  await filesPanel.getByRole('button', { name: 'К списку файлов' }).click()

  // 2. XLSX + sheet switch + formula badge
  await filesPanel.locator('.ws-tree-row', { hasText: 'sheet.xlsx' }).click()
  await filesPanel.locator('.ws-sql-table').waitFor()
  assert.equal(await filesPanel.locator('.ws-dt-fx').count(), 1)
  await filesPanel.locator('.ws-sql-table-chip', { hasText: 'Summary' }).click()
  await page.waitForFunction(() => document.querySelector('.ws-sql-table')?.textContent?.includes('Total'))
  await filesPanel.getByRole('button', { name: 'К списку файлов' }).click()

  // 3. DOCX + Документ/Текст toggle
  await filesPanel.locator('.ws-tree-row', { hasText: 'doc.docx' }).click()
  await filesPanel.locator('.ws-doc-page').waitFor()
  assert.match(await filesPanel.locator('.ws-doc-page').textContent(), /Revenue grew 20%/)
  await filesPanel.getByRole('button', { name: 'Текст', exact: true }).click()
  await filesPanel.locator('.ws-doc-plain').waitFor()
  await filesPanel.getByRole('button', { name: 'К списку файлов' }).click()

  // 4. PPTX slides + speaker notes
  await filesPanel.locator('.ws-tree-row', { hasText: 'slides.pptx' }).click()
  await filesPanel.locator('.ws-pptx-slide').waitFor()
  assert.match(await filesPanel.locator('.ws-pptx-slide').textContent(), /Kickoff.*Agenda item 1/)
  await filesPanel.locator('.ws-pptx-notes summary').click()
  assert.match(await filesPanel.locator('.ws-pptx-notes').textContent(), /Mention roadmap/)
  await filesPanel.getByRole('button', { name: 'К списку файлов' }).click()

  // 5. PDF viewer toolbar
  await filesPanel.locator('.ws-tree-row', { hasText: 'manual.pdf' }).click()
  await filesPanel.locator('.ws-pdf-toolbar').waitFor()
  await filesPanel.getByRole('button', { name: 'К списку файлов' }).click()

  // 6. Jupyter Notebook + Блокнот/Raw
  await filesPanel.locator('.ws-tree-row', { hasText: 'notebook.ipynb' }).click()
  await filesPanel.locator('.ws-nb-cell').first().waitFor()
  assert.match(await filesPanel.locator('.ws-nb-cells').textContent(), /Notebook Title/)
  await filesPanel.locator('.ws-nb-bar').getByRole('button', { name: 'Raw', exact: true }).click()
  await filesPanel.locator('.ws-nb-raw').waitFor()
  await filesPanel.getByRole('button', { name: 'К списку файлов' }).click()

  // 7. ZIP archive + nested entry preview
  await filesPanel.locator('.ws-tree-row', { hasText: 'bundle.zip' }).click()
  await filesPanel.locator('.ws-zip-list').waitFor()
  await filesPanel.locator('.ws-zip-row', { hasText: 'notes.txt' }).click()
  await filesPanel.locator('.ws-code-pre').waitFor()
  assert.match(await filesPanel.locator('.ws-code-pre').textContent(), /inside archive/)
  await filesPanel.getByRole('button', { name: 'К списку файлов' }).click()

  // 8. Audio player
  await filesPanel.locator('.ws-tree-row', { hasText: 'track.wav' }).click()
  await filesPanel.locator('.ws-audio-card').waitFor()
  assert.match((await filesPanel.locator('.ws-audio-player audio').getAttribute('src')) || '', /^blob:/)
  await filesPanel.locator('.ws-audio-speed-btn').click()
  assert.equal(await filesPanel.locator('.ws-audio-speed-btn').textContent(), '1.25×')
  await filesPanel.getByRole('button', { name: 'К списку файлов' }).click()

  // 9. SVG preview via safe blob: img + Код toggle
  await filesPanel.locator('.ws-tree-row', { hasText: 'logo.svg' }).click()
  const svgImg = filesPanel.locator('.ws-svg-stage img')
  await svgImg.waitFor()
  assert.match((await svgImg.getAttribute('src')) || '', /^blob:/)
  await filesPanel.getByRole('button', { name: 'Код', exact: true }).click()
  await filesPanel.locator('.ws-code-pre').waitFor()
  await filesPanel.getByRole('button', { name: 'К списку файлов' }).click()

  // 10. External file picker ("Открыть файл…")
  await filesPanel.getByRole('button', { name: 'Открыть файл…' }).click()
  await filesPanel.locator('.ws-code-pre').waitFor()
  assert.equal(await filesPanel.locator('.ws-viewer-path').textContent(), 'external-note.txt')
  assert.match(await filesPanel.locator('.ws-code-pre').textContent(), /opened from disk/)
})

rendererTest('chat file cards and composer attachments open inside Zipply by default', async page => {
  await page.addInitScript(() => {
    window.__openCalls = []
    window.__previewCalls = []
    const pdfRel = '.zipply/uploads/11111111-1111-1111-1111-111111111111.pdf'
    const csvRel = '.zipply/uploads/22222222-2222-2222-2222-222222222222.csv'
    const minimalPdf = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n')

    window.api = {
      workspace: {
        create: async () => ({ success: true, folderPath: 'C:/tmp/chat-open-ws' }),
        saveAttachment: async (_fp, name) => ({
          attachment: {
            id: name.endsWith('.pdf') ? 'att-pdf' : 'att-csv',
            name,
            path: name.endsWith('.pdf') ? pdfRel : csvRel,
            kind: name.endsWith('.pdf') ? 'document' : 'text',
            mime: name.endsWith('.pdf') ? 'application/pdf' : 'text/csv',
            size: 64
          }
        }),
        readPreview: async (_fp, rel) => {
          window.__previewCalls.push(rel)
          if (rel === pdfRel) return { data: { kind: 'pdf', bytes: minimalPdf, size: minimalPdf.byteLength, fallbackText: 'PDF text' } }
          if (rel === csvRel) return { data: { kind: 'text', text: 'ColA,ColB\n1,2\n', size: 14 } }
          return { error: 'not found' }
        },
        openAttachment: async (_fp, rel, mode) => {
          window.__openCalls.push({ rel, mode })
          return { opened: true }
        },
        listFiles: async () => ({ data: [] }),
        diagnostics: async () => ({ data: { supported: false, items: [] } }),
        cancelDiagnostics: () => {},
        saveSession: async () => ({ success: true }),
        deleteSession: async () => ({ success: true }),
        initializeSessions: async () => ({ sessions: [], errors: [] })
      }
    }
  })

  await page.goto(rendererUrl)
  await page.locator('.composer-input').waitFor()

  // 1. Attach CSV in composer and double-click its card before sending -> .doc-lightbox opens in-app
  await page.locator('#composer-file-input').setInputFiles({
    name: 'table.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('ColA,ColB\n1,2\n', 'utf8')
  })
  const composerCard = page.locator('.composer-file').first()
  await composerCard.waitFor()
  await page.waitForFunction(() => document.querySelector('.composer-file')?.dataset.status === 'ready')
  const editor = page.locator('.composer-input')
  await editor.fill('Текст черновика')
  await editor.press('ControlOrMeta+a')
  await composerCard.dblclick()
  const docModal = page.locator('.doc-lightbox')
  await docModal.waitFor()
  assert.match(await docModal.locator('.ws-sql-table').textContent(), /ColA.*ColB/)
  await page.keyboard.press('Escape')
  await docModal.waitFor({ state: 'hidden' })
  assert.equal(await editor.innerText(),'Текст черновика')
  assert.equal(await editor.locator('.composer-inline-chip').count(),0)
  const fileButton = composerCard.getByRole('button',{name:'Вставить в текст table.csv'})
  await fileButton.press('Alt+Enter')
  await docModal.waitFor()
  await page.keyboard.press('Escape')
  await docModal.waitFor({state:'hidden'})
  assert.equal(await editor.locator('.composer-inline-chip').count(),0)
  await fileButton.press('Enter')
  assert.equal(await editor.locator('.composer-inline-chip').count(),1)
  await editor.fill('')

  // 2. Attach PDF, send message, click .chat-file-card -> opens in-app with original displayName, not external openAttachment
  await page.locator('#composer-file-input').setInputFiles({
    name: 'AnnualReport.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4\n%%EOF\n', 'utf8')
  })
  await page.waitForFunction(() => document.querySelectorAll('.composer-file[data-status="ready"]').length === 2)
  await page.locator('.composer-send').click()

  const pdfCard = page.locator('.chat-user-files .chat-file-card', { hasText: 'AnnualReport.pdf' })
  await pdfCard.waitFor()
  await pdfCard.click()

  const filesPanel = page.getByRole('tabpanel', { name: 'Файлы', exact: true })
  await filesPanel.locator('.ws-pdf-toolbar').waitFor()
  assert.equal(await filesPanel.locator('.ws-viewer-path').textContent(), 'AnnualReport.pdf')
  assert.deepEqual(await page.evaluate(() => window.__openCalls), [])

  // 3. Right-click .chat-file-card -> "Открыть в программе ОС" triggers openAttachment(..., 'open')
  await pdfCard.click({ button: 'right' })
  await page.locator('.zipply-context-menu button', { hasText: 'Открыть в программе ОС' }).click()
  assert.deepEqual(await page.evaluate(() => window.__openCalls), [
    { rel: '.zipply/uploads/11111111-1111-1111-1111-111111111111.pdf', mode: 'open' }
  ])
})

rendererTest('chunked gigabyte-style CSV paging and inline CSV cell editing with saveFile', async page => {
  const SESSION_KEY = 'zipply_sessions_v1'
  await page.addInitScript(({ sessionKey }) => {
    const now = Date.now()
    window.__savedCsv = []
    localStorage.setItem(sessionKey, JSON.stringify([{
      id: 'csv-edit-chat',
      title: 'CsvEdit',
      folderPath: 'C:/tmp/csv-edit-ws',
      createdAt: now,
      updatedAt: now,
      messages: [{ id: 'm1', role: 'user', content: 'hi' }]
    }]))

    window.api = {
      workspace: {
        initializeSessions: async () => ({ sessions: JSON.parse(localStorage.getItem(sessionKey) || '[]'), errors: [] }),
        saveSession: async () => ({ success: true }),
        deleteSession: async () => ({ success: true }),
        listFiles: async () => ({
          data: [
            { name: 'small.csv', path: 'small.csv', kind: 'file' },
            { name: 'gigantic.csv', path: 'gigantic.csv', kind: 'file' }
          ]
        }),
        diagnostics: async () => ({ data: { supported: false, items: [] } }),
        cancelDiagnostics: () => {},
        readPreview: async (_fp, rel) => {
          if (rel === 'small.csv') {
            return { data: { kind: 'text', text: 'Name,Score\nAlice,10\n', size: 20 } }
          }
          if (rel === 'gigantic.csv') {
            return {
              data: {
                kind: 'csv',
                text: 'id,val\n1,first_chunk\n',
                size: 1_500_000_000,
                truncated: true,
                chunked: true,
                nextOffsetBytes: 524288
              }
            }
          }
          return { error: 'not found' }
        },
        readTextChunk: async (_fp, _rel, req) => {
          if (req.search === 'needle') {
            return {
              data: {
                text: 'id,val\n99999,needle_hit\n',
                offsetBytes: 900_000_000,
                nextOffsetBytes: 900_524_288,
                prevOffsetBytes: 900_000_000,
                totalBytes: 1_500_000_000,
                hasMore: true,
                hasPrev: true,
                matchOffsetBytes: 900_000_010
              }
            }
          }
          return {
            data: {
              text: 'id,val\n2,second_chunk\n',
              offsetBytes: 524288,
              nextOffsetBytes: 1048576,
              prevOffsetBytes: 524288,
              totalBytes: 1_500_000_000,
              hasMore: true,
              hasPrev: true
            }
          }
        },
        writeText: async (_fp, rel, _expected, content) => {
          window.__savedCsv.push({ rel, content })
          return { data: true }
        }
      }
    }
  }, { sessionKey: SESSION_KEY })

  await page.goto(rendererUrl)
  await page.locator('#sidebar-workspace').click()
  await page.locator('.sidebar-chat-button', { hasText: 'CsvEdit' }).click()
  await page.locator('#window-workspace').click()
  await page.locator('.workspace-card-picker button', { hasText: 'Файлы' }).click()

  const filesPanel = page.getByRole('tabpanel', { name: 'Файлы', exact: true })

  // 1. Chunked gigabyte CSV paging & disk search
  assert.equal(await filesPanel.locator('.workspace-card-header').isVisible(), false)
  const tabGeometry = await page.locator('.workspace-tab[aria-selected="true"]').first().evaluate(tab => {
    const bar = tab.closest('.workspace-toolbar')
    const inner = tab.getBoundingClientRect()
    const outer = bar.getBoundingClientRect()
    return {
      top: inner.top - outer.top, left: inner.left - outer.left, bottom: outer.bottom - inner.bottom,
      difference: parseFloat(getComputedStyle(bar).borderRadius) - parseFloat(getComputedStyle(tab).borderRadius)
    }
  })
  assert.equal(tabGeometry.top, tabGeometry.bottom)
  assert.equal(tabGeometry.left, tabGeometry.top)
  assert.equal(tabGeometry.difference, tabGeometry.top)
  await filesPanel.locator('.ws-tree-row', { hasText: 'gigantic.csv' }).click()
  await filesPanel.locator('.ws-chunk-bar').waitFor()
  assert.match(await filesPanel.locator('.ws-sql-table').textContent(), /first_chunk/)
  const nextChunk = filesPanel.getByRole('button', { name: 'След. фрагмент', exact: true })
  assert.equal(await nextChunk.locator('.icon-chevron-right').isVisible(), true)
  await nextChunk.click()
  await page.waitForFunction(() => document.querySelector('.ws-sql-table')?.textContent?.includes('second_chunk'))
  await filesPanel.locator('.ws-chunk-search').fill('needle')
  await filesPanel.getByRole('button', { name: 'Найти', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.ws-sql-table')?.textContent?.includes('needle_hit'))
  await filesPanel.getByRole('button', { name: 'К списку файлов' }).click()

  // 2. Inline CSV cell double-click editing + Save
  await filesPanel.locator('.ws-tree-row', { hasText: 'small.csv' }).click()
  await filesPanel.locator('.ws-sql-table').waitFor()
  const sortByName = filesPanel.locator('.ws-dt-sort-btn', { hasText: 'Name' })
  await sortByName.click()
  assert.equal(await sortByName.innerText(), 'Name')
  assert.equal(await filesPanel.locator('th[aria-sort="ascending"] .icon-chevron-up').isVisible(), true)
  const sortColor = await filesPanel.locator('.ws-dt-sort-dir').evaluate(el => getComputedStyle(el).color)
  assert.equal(sortColor, 'rgb(41, 152, 255)')
  await sortByName.click()
  assert.equal(await filesPanel.locator('th[aria-sort="descending"] .icon-chevron').isVisible(), true)
  await sortByName.click()
  assert.equal(await filesPanel.locator('.ws-dt-sort-dir').count(), 0)
  const scoreCell = filesPanel.locator('.ws-sql-table tbody td.ws-dt-editable', { hasText: '10' })
  const cellBounds = await scoreCell.boundingBox()
  await scoreCell.dblclick()
  const cellInput = filesPanel.locator('.ws-dt-cell-input')
  assert.deepEqual(await scoreCell.boundingBox(), cellBounds)
  const editorBounds = await cellInput.boundingBox()
  assert.ok(editorBounds.x > cellBounds.x && editorBounds.x + editorBounds.width < cellBounds.x + cellBounds.width)
  assert.equal(await scoreCell.evaluate(el => getComputedStyle(el).color), sortColor)
  assert.match(await cellInput.evaluate(el => getComputedStyle(el).boxShadow), /0\.4px inset/)
  await cellInput.fill('123456789012345678901234567890')
  await cellInput.press('Escape')
  assert.deepEqual(await scoreCell.boundingBox(), cellBounds)
  await scoreCell.dblclick()
  await cellInput.fill('42')
  await cellInput.press('Enter')
  assert.equal(await filesPanel.locator('.ws-csv-select').isDisabled(), true)
  await filesPanel.getByText('Alice', { exact: true }).click()
  await filesPanel.locator('.ws-csv-search').fill('missing')
  const options = filesPanel.getByRole('button', { name: 'Действия с таблицей' })
  await options.click()
  const menu = await filesPanel.locator('.ws-csv-options').boundingBox()
  const anchor = await options.boundingBox()
  assert.ok(Math.abs(menu.x + menu.width - anchor.x - anchor.width) < 2)
  assert.equal(await filesPanel.getByRole('button', { name: 'Удалить строку' }).isDisabled(), true)
  await page.keyboard.press('Escape')
  assert.equal(await filesPanel.locator('.ws-csv-options').isVisible(), false)
  await filesPanel.locator('.ws-csv-search').fill('')
  const save = filesPanel.getByRole('button', { name: 'Сохранить', exact: true })
  assert.equal(await save.isEnabled(), true)
  const box = await save.boundingBox()
  const panelBox = await filesPanel.boundingBox()
  assert.ok(box && panelBox && box.x >= panelBox.x && box.x + box.width <= panelBox.x + panelBox.width)
  await page.locator('.composer-send').evaluate(el => {
    const { x, y, width, height } = el.getBoundingClientRect()
    if (!el.contains(document.elementFromPoint(x + width / 2, y + height / 2))) throw Error('Send is covered')
  })
  await save.click()
  await page.waitForFunction(() => (window.__savedCsv || []).length === 1)
  const saved = await page.evaluate(() => window.__savedCsv[0])
  assert.equal(saved.rel, 'small.csv')
  assert.equal(saved.content, 'Name,Score\nAlice,42\n')
  await page.setViewportSize({ width: 320, height: 300 })
  await options.click()
  const narrowMenu = await filesPanel.locator('.ws-csv-options').boundingBox()
  assert.ok(narrowMenu.y >= 0 && narrowMenu.y + narrowMenu.height <= 300)
  await page.keyboard.press('Escape')
  await filesPanel.getByRole('button', { name: 'Добавить строку' }).click()
  assert.equal(await filesPanel.locator('.ws-sql-table tbody tr').count(), 2)
  await options.click()
  await filesPanel.getByRole('button', { name: 'Удалить строку' }).click()
  assert.equal(await filesPanel.locator('.ws-sql-table tbody tr').count(), 1)
})

rendererTest('plugins MCP section opens cleanly, applies quick preset, tests server, imports JSON, adapts to 400px, and returns to chat', async page => {
  await page.addInitScript(() => {
    const store = new Map()
    window.api = {
      mcp: {
        list: async () => ({ servers: [...store.values()] }),
        saveServer: async (input) => {
          const id = input.id || String(input.name || 'mcp').toLowerCase().replace(/[^a-z0-9]+/g, '-')
          const next = {
            id,
            name: input.name || 'Context7',
            enabled: input.enabled ?? true,
            transport: input.transport,
            trustPolicy: input.trustPolicy || 'ask',
            ...(input.url ? { url: input.url } : {}),
            headers: (input.headers || []).map(h => ({ key: h.key, isSecret: Boolean(h.isSecret), hasValue: Boolean(h.value) })),
            ...(input.command ? { command: input.command } : {}),
            args: input.args || [],
            env: [],
            createdAt: 1,
            updatedAt: 2
          }
          store.set(id, next)
          return next
        },
        toggleServer: async (id, enabled) => {
          const cur = store.get(id)
          cur.enabled = enabled
          return cur
        },
        deleteServer: async (id) => ({ ok: store.delete(id) }),
        importJson: async (rawJson) => {
          const parsed = JSON.parse(rawJson)
          const importedIds = []
          for (const [name, cfg] of Object.entries(parsed.mcpServers || {})) {
            const id = name.toLowerCase()
            store.set(id, {
              id,
              name,
              enabled: cfg.enabled && !cfg.disabled,
              transport: cfg.url ? 'http' : 'stdio',
              trustPolicy: 'ask',
              ...(cfg.url ? { url: cfg.url } : {}),
              headers: [],
              ...(cfg.command ? { command: cfg.command } : {}),
              args: cfg.args || [],
              env: [],
              createdAt: 1,
              updatedAt: 2
            })
            importedIds.push(id)
          }
          return { snapshot: { servers: [...store.values()] }, importedIds, warnings: [] }
        },
        testServer: async (id) => {
          const cur = store.get(id)
          cur.lastTest = {
            status: 'connected',
            testedAt: Date.now(),
            serverName: cur.name,
            toolCount: 2,
            tools: [
              { name: 'resolve_library', description: 'Lookup package', readOnlyHint: true },
              { name: 'query_docs', description: 'Read docs', readOnlyHint: true }
            ]
          }
          return cur
        }
      }
    }
  })

  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto(rendererUrl)
  await page.evaluate(() => document.fonts.ready)

  const pluginsBtn = page.locator('#sidebar-plugins')
  await pluginsBtn.click()
  await page.locator('#plugins-workspace').waitFor({ state: 'visible' })
  assert.equal(await page.locator('#plugins-add-btn .icon-add').isVisible(), true)
  assert.equal(await page.locator('#plugins-add-btn').innerText(), 'Добавить')
  assert.equal(await page.evaluate(() => document.body.dataset.section), 'plugins')
  assert.equal(await page.locator('#window-workspace').isVisible(), false)

  // Apply Context7 preset & save (check sliding thumb & animated editor reveal)
  assert.equal(await page.getByRole('button', { name: 'Вставить JSON' }).count(), 1)
  assert.equal(await page.locator('#plugins-empty-state .plugins-preset-btn > .pack-icon').count(), 4)
  await page.locator('#plugins-empty-state .plugins-preset-btn').first().click()
  await page.locator('#plugins-mcp-editor').waitFor({ state: 'visible' })
  await page.waitForFunction(() => document.querySelector('#plugins-mcp-editor .plugins-segments[data-thumb-ready="true"]') !== null)
  const thumbW = await page.evaluate(() => getComputedStyle(document.querySelector('#plugins-mcp-editor .plugins-segment-thumb')).width)
  assert.ok(parseFloat(thumbW) > 20)
  await page.setViewportSize({ width: 320, height: 540 })
  assert.equal(await page.locator('.plugins-header').isVisible(), false)
  assert.equal(await page.locator('#plugins-empty-state').isVisible(), false)
  assert.ok(await page.locator('#plugins-editor-title').evaluate(e => e.scrollHeight <= e.clientHeight && e.scrollWidth <= e.clientWidth))
  assert.ok(await page.locator('.plugins-content').evaluate(e => e.scrollWidth <= e.clientWidth))
  await page.setViewportSize({ width: 960, height: 700 })
  await page.locator('#plugins-form-save').click()
  await page.locator('.plugins-server-card').first().waitFor({ state: 'visible' })

  // Check design tokens: group surface + zero horizontal overflow
  const cardBg = await page.locator('.plugins-server-card').first().evaluate(el => getComputedStyle(el).backgroundColor)
  assert.equal(cardBg, 'rgb(23, 23, 23)')

  // Verify in-place DOM identity across switch toggle & probe
  await page.evaluate(() => { window.__cardNode = document.querySelector('.plugins-server-card') })
  await page.waitForFunction(() => document.querySelector('.plugins-server-card')?.dataset.enabled === 'false')
  assert.equal(await page.locator('.plugins-server-test').first().isDisabled(), true)
  const toggle = page.locator('.plugins-server-card .settings-switch').first()
  await toggle.click()
  await page.locator('.decision-dialog .decision-allow').click()
  await page.waitForFunction(() => document.querySelector('.plugins-server-card')?.dataset.enabled === 'true')
  assert.equal(await page.evaluate(() => window.__cardNode === document.querySelector('.plugins-server-card')), true)
  await toggle.click()
  await page.waitForFunction(() => document.querySelector('.plugins-server-card')?.dataset.enabled === 'false')
  await toggle.click()
  await page.locator('.decision-dialog .decision-allow').click()
  await page.waitForFunction(() => document.querySelector('.plugins-server-card')?.dataset.enabled === 'true')

  // Test server and view discovered tools
  await page.locator('.plugins-server-test').first().click()
  await page.locator('.plugins-server-tools-toggle').first().waitFor({ state: 'visible' })
  assert.equal(await page.locator('.plugins-tool-item').count(), 2)
  assert.equal(await page.evaluate(() => window.__cardNode === document.querySelector('.plugins-server-card')), true)

  // Import JSON config & check sliding thumb shifts
  await page.locator('#plugins-json-btn').click()
  await page.locator('#plugins-json-input').fill(JSON.stringify({
    mcpServers: {
      linear: { url: 'https://mcp.linear.app/mcp' }
    }
  }))
  await page.locator('#plugins-json-preview').filter({ hasText: 'https://mcp.linear.app/mcp' }).waitFor()
  await page.locator('#plugins-json-submit').click()
  await page.waitForFunction(() => document.querySelectorAll('.plugins-server-card').length === 2)
  assert.equal(await page.locator('.plugins-server-card').last().getAttribute('data-enabled'), 'false')

  // Responsive narrow viewport 400x700 should have no horizontal scroll overflow
  await page.setViewportSize({ width: 400, height: 700 })
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
  assert.equal(overflow, false)

  // Return cleanly to chat workspace
  await page.locator('#plugins-back').click()
  await page.locator('.composer-input').waitFor({ state: 'visible' })
  assert.equal(await page.evaluate(() => document.body.dataset.section), 'workspace')
})

rendererTest('chat timeline renders tool_search & mcp__* actions with plugin icon and MCP approval with remember button', async page => {
  await page.addInitScript(() => {
    const listeners = new Set()
    window.__chatCalls = []
    window.__approvalCalls = []
    window.__emitAgentEvent = evt => {
      for (const listener of listeners) listener(evt)
    }
    window.api = {
      agent: {
        chat: (history, settings, requestId, agentId, sessionId) => {
          window.__chatCalls.push({ history, settings, requestId, agentId, sessionId })
        },
        steer: () => {},
        cancel: () => {},
        discardSession: () => {},
        approve: (requestId, approvalId, approved, trustFolder, remember) => {
          window.__approvalCalls.push({ requestId, approvalId, approved, trustFolder, remember })
          return true
        },
        generateTitle: async () => null,
        onEvent: cb => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        removeListeners: () => listeners.clear()
      }
    }
  })

  await page.goto(rendererUrl)
  await sendMessage(page, 'Найди и создай задачу в GitHub')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  const requestId = await page.evaluate(() => window.__chatCalls[0].requestId)

  // Emit stage + tool_search + mcp__* tool execution + MCP approval request
  await page.evaluate(id => {
    window.__emitAgentEvent({
      type: 'stage_start',
      stageId: 'mcp-st',
      label: 'Работаю с GitHub MCP',
      requestId: id
    })
    window.__emitAgentEvent({
      type: 'tool_start',
      callId: 'c-search',
      toolName: 'tool_search',
      displayLabel: 'Поиск MCP-инструментов',
      displayTarget: 'github issue',
      stageId: 'mcp-st',
      roundId: 'r1',
      requestId: id
    })
    window.__emitAgentEvent({
      type: 'tool_result',
      callId: 'c-search',
      result: 'Подключено MCP-инструментов: 2',
      data: { toolIcon: 'search' },
      requestId: id
    })
    window.__emitAgentEvent({
      type: 'tool_start',
      callId: 'c-mcp',
      toolName: 'mcp__github__create_issue',
      displayLabel: 'GitHub · create_issue',
      displayTarget: 'acme/app',
      stageId: 'mcp-st',
      roundId: 'r1',
      requestId: id
    })
    window.__emitAgentEvent({
      type: 'approval_request',
      approvalId: 'appr-mcp-1',
      kind: 'mcp',
      command: 'GitHub · create_issue',
      target: 'acme/app',
      details: 'Создаёт новую задачу в репозитории.',
      serverId: 'github',
      toolId: 'mcp__github__create_issue',
      toolName: 'create_issue',
      rememberKey: 'sha256-deadbeef',
      rememberLabel: 'Запомнить инструмент',
      requestId: id
    })
  }, requestId)

  await page.locator('.activity-action').nth(1).waitFor({ state: 'visible' })
  assert.equal(await page.locator('.activity-action').nth(0).locator('.icon-search').count(), 1)
  assert.equal(await page.locator('.activity-action').nth(1).locator('.icon-plugins').count(), 1)

  const mcpCard = page.locator('.approval-card').first()
  await mcpCard.waitFor({ state: 'visible' })
  assert.equal(await mcpCard.locator('.icon-plugins').count(), 1)
  assert.equal(await mcpCard.locator('.approval-card-title').textContent(), 'Подтвердите действие MCP')
  const rememberBtn = mcpCard.locator('.approval-btn-trust')
  assert.equal(await rememberBtn.textContent(), 'Запомнить инструмент')
  await rememberBtn.click()
  assert.equal(await page.evaluate(() => window.__approvalCalls.length), 0)
  await page.locator('.decision-dialog .decision-allow').click()
  assert.equal(await mcpCard.getAttribute('data-status'), 'approved')
  assert.equal(await mcpCard.locator('.approval-card-status').textContent(), 'Запомнено для инструмента')
  assert.deepEqual(await page.evaluate(() => window.__approvalCalls), [
    {
      requestId,
      approvalId: 'appr-mcp-1',
      approved: true,
      trustFolder: undefined,
      remember: true
    }
  ])

  await page.evaluate(id => {
    window.__emitAgentEvent({
      type: 'tool_result',
      callId: 'c-mcp',
      result: 'Created issue #99',
      data: { toolIcon: 'plugins' },
      requestId: id
    })
    window.__emitAgentEvent({ type: 'done', requestId: id })
  }, requestId)
})

rendererTest('chat status pill keeps non-collapsed width when status updates while settings are open', async page => {
  await page.goto(rendererUrl)
  const pill = page.locator('#chat-status-pill')
  await pill.waitFor({ state: 'visible' })
  const initialBox = await pill.boundingBox()
  assert.ok(initialBox && initialBox.width > 80, `expected initial pill width > 80, got ${initialBox?.width}`)

  // Open settings so .chat-status is hidden (display: none)
  await page.locator('#sidebar-profile').click()
  await page.locator('#settings-workspace').waitFor({ state: 'visible' })

  // Trigger a status change while settings are open (previously measured 0 text width -> 40px pill)
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('zipply:auth-gate-changed', {
      detail: { locked: true, view: 'guest' }
    }))
    window.dispatchEvent(new CustomEvent('zipply:auth-gate-changed', {
      detail: { locked: false, view: 'choices' }
    }))
  })

  // Close settings and return to workspace
  await page.locator('#settings-back').click()
  await pill.waitFor({ state: 'visible' })

  const restoredBox = await pill.boundingBox()
  const titleBox = await pill.locator('.chat-status-title').boundingBox()
  assert.ok(restoredBox && restoredBox.width > 80, `expected restored pill width > 80, got ${restoredBox?.width}`)
  assert.ok(titleBox && titleBox.width > 20, `expected visible title width > 20, got ${titleBox?.width}`)
})

rendererTest('account top-up opens the browser and refreshes the wallet on focus', async page => {
  await page.addInitScript(() => {
    const state = {
      authMode:'zipply', sessionStatus:'authenticated', profile:{id:'qa',displayName:'QA'},
      limits:{wallet:{balance:-0.05,available:0,reserved:0}},models:[],avatarVersion:0
    }
    window.__topUps = 0
    window.api = { auth:{
      getState:async()=>state, getAvatar:async()=>null, onStateChanged:()=>()=>{},
      openTopUp:async()=>{ window.__topUps++ },
      refreshProfileAndLimits:async()=>{
        if(window.__topUps) state.limits.wallet.balance = 0.95
        return state
      },
      refreshModels:async()=>state
    }}
  })
  await page.goto(rendererUrl)
  await page.locator('#sidebar-profile').click()
  await page.locator('#settings-account-plan').filter({ hasText: '−$0.05'}).waitFor({timeout:3000})
  await page.locator('#settings-account-topup').click()
  assert.equal(await page.evaluate(()=>window.__topUps),1)
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')))
  await page.locator('#settings-account-plan').filter({ hasText: '$0.95'}).waitFor({timeout:3000})
})

rendererTest('composer popovers have a soft outer shadow, no outline and an unclipped wrapper', async page => {
  await page.goto(rendererUrl)
  for(const width of [960,510,390]){
    await page.setViewportSize({width,height:640})
    for(const name of ['access','context']){
      const trigger = page.locator('#composer-'+name+'-trigger')
      await trigger.click()
      const card = page.locator('.composer-'+name+'-card')
      await card.waitFor()
      const b = await card.boundingBox()
      const t = await trigger.boundingBox()
      assert.ok(b.x >= 0 && b.x+b.width<=width && b.y>=0 && b.y+b.height<t.y)
      const style = await card.evaluate(el => ({
        shadow: getComputedStyle(el).boxShadow,
        border: getComputedStyle(el).borderTopWidth,
        overflow: getComputedStyle(el.parentElement).overflow
      }))
      assert.notEqual(style.shadow, 'none')
      assert.ok(!style.shadow.includes('inset'))
      assert.equal(style.border, '0px')
      assert.equal(style.overflow, 'visible')
      if (name === 'access' && width === 960) {
        const icon = trigger.locator('.icon-lock')
        const before = await icon.evaluate(el=>getComputedStyle(el).maskImage)
        await card.locator('[data-access-mode="unrestricted"]').click()
        await page.locator('.decision-dialog .decision-allow').click()
        assert.notEqual(await icon.evaluate(el=>getComputedStyle(el).maskImage), before)
      }
      await page.keyboard.press('Escape')
    }
  }
})

rendererTest('sidebar usage shows the wallet or live plan limits and links to account settings', async page => {
  await page.addInitScript(() => {
    const state = {
      authMode: 'zipply', sessionStatus: 'authenticated', profile: { id: 'qa', displayName: 'Даня' },
      limits: { wallet: { balance: 0, available: 0, reserved: 0 } }, models: [], avatarVersion: 0
    }
    window.api = { auth: {
      getState: async () => state, getAvatar: async () => null,
      refreshProfileAndLimits: async () => state,
      onStateChanged: callback => {
        window.__setLimits = limits => { state.limits = limits; callback(state) }
        return () => {}
      }
    } }
  })
  await page.goto(rendererUrl)
  const workspace = page.locator('#sidebar-workspace')
  if (await workspace.getAttribute('aria-expanded') === 'false') await workspace.click()
  const trigger = page.locator('#sidebar-usage')
  const card = page.locator('#usage-card')
  await trigger.click({ timeout: 3000 })
  await card.getByText('$0.00').waitFor({ timeout: 2000 })
  await page.evaluate(() => window.__setLimits({ wallet: { balance: 0.9161, reserved: 0.019, available: 0.8971 } }))
  await card.locator('.usage-available').getByText('$0.92').waitFor()
  assert.deepEqual(await card.locator('strong').allTextContents(), ['$0.92'])
  assert.equal(await card.evaluate(node => node.scrollWidth <= node.clientWidth), true)
  assert.equal(await page.locator('#usage-topup').isVisible(), true)
  await page.keyboard.press('Escape')
  await card.waitFor({ state: 'hidden', timeout: 1500 })
  await trigger.click()
  const setQuota = (status, remainingPercent, resetsAt = '2030-01-01') => page.evaluate(
    win => window.__setLimits({subscription:{planId:'plus',windows:[win]}}),
    {window:'week',status,remainingPercent,resetsAt})
  await setQuota('active',97)
  await card.getByText('97%', { exact: true }).waitFor({ timeout: 2000 })
  assert.equal(await card.locator('progress').evaluate(node => node.value), 97)
  await setQuota('active',2)
  await card.getByText('2%', { exact: true }).waitFor({ timeout: 2000 })
  assert.equal(await card.locator('progress').evaluate(node => node.value), 2)
  const notice = page.locator('#limit-notice')
  assert.equal(await notice.isVisible(),false)
  await page.keyboard.press('Escape')
  await setQuota('exhausted',2)
  await notice.getByText('Не показывать больше').click({ timeout: 2000 })
  await setQuota('exhausted',0)
  assert.equal(await notice.isVisible(),false)
  await setQuota('active',20)
  await setQuota('exhausted',0)
  assert.equal(await notice.isVisible(),true)
  await notice.locator('button').click()
  await setQuota('exhausted',0,'2030-01-08')
  assert.equal(await notice.isVisible(),true)
  await trigger.click()
  await page.evaluate(() => window.__setLimits({ subscription: { planName: 'Pro', windows: [
    { window: 'week', remainingPercent: 65, heldPercent: 12 }, { window: 'cycle', remainingPercent: 75 }
  ] } }))
  await card.getByText('65%', { exact: true }).waitFor({ timeout: 2000 })
  assert.equal(await card.locator('progress').count(), 2)
  assert.equal(await card.getByText(/Временно занято/).count(), 0)
  assert.equal(await page.locator('#usage-topup').isVisible(), false)
  assert.ok((await card.boundingBox()).y + (await card.boundingBox()).height <= (await trigger.boundingBox()).y)
  await page.locator('#usage-settings').click()
  await page.locator('#settings-panel-account').waitFor({ timeout: 2000 })
  assert.equal(await page.locator('#settings-task-budget').count(), 0)
  assert.equal(await page.locator('#settings-wallet-overage input').count(), 0)
  await page.locator('#settings-account-money').click()
  const hint = page.locator('#settings-account-funding')
  await hint.waitFor({state:'visible', timeout:3000})
  assert.match(await hint.textContent(), /автоматически спишут с баланса/)

})

rendererTest('text-only model rejects photos before upload and leaves typed text intact', async page => {
  await setupPersistentAgent(page)
  const input = page.locator('.composer-input')
  await input.fill('Сохрани этот черновик')
  await page.locator('#composer-model').evaluate(el => { el.dataset.modelId = 'glm-5.3' })
  await page.locator('#composer-file-input').setInputFiles({
    name: 'photo.png', mimeType: 'image/png', buffer: Buffer.from('unused')
  })
  const photoWarning = page.locator('.composer-image-warning:not(.model-cost-hint)')
  await photoWarning.filter({ hasText: 'Эта модель принимает только текст.' }).waitFor({timeout:3000})
  assert.match(await input.innerText(), /Сохрани этот черновик/)
  assert.equal(await page.evaluate(() => window.__chatCalls.length), 0)
  await page.locator('#composer-model').evaluate(el => { el.dataset.modelId = 'glm-5.3-flash' })
  assert.equal(await photoWarning.textContent(), '')
})

rendererTest('typing a draft does not quote the entire cold history or announce a false limit', async page => {
  await setupPersistentAgent(page)
  await page.evaluate(() => {
    window.__quotes = []
    window.api.provider = {quoteHistory: async (...args) => { window.__quotes.push(args); return null }}
    document.querySelector('#composer-model').dataset.modelId = 'quote-test'
  })
  await page.locator('.composer-input').fill('я'.repeat(1000))
  await page.waitForTimeout(800)
  assert.deepEqual(await page.evaluate(() => window.__quotes), [])
  assert.equal(await page.locator('.model-cost-hint').getAttribute('data-alert'), null)
  assert.equal(await page.evaluate(() => window.__chatCalls.length), 0)
})

rendererTest('model handoff preserves draft on cancel and sends only the chosen history', async page => {
  page.setDefaultTimeout(4500)
  await setupPersistentAgent(page)
  const setModel = id => page.evaluate(model => { document.querySelector('#composer-model').dataset.modelId = model }, id)
  await setModel('first')
  await sendMessage(page, 'первый запрос')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  await page.evaluate(() => {
    const { requestId } = window.__chatCalls[0]
    window.__emitAgentEvent({ type: 'context_status', modelId: 'first', limit: 60000, estimatedTokens: 11000, compacted: false, requestId })
    window.__emitAgentEvent({ type: 'history', messages: [{ role: 'assistant', content: 'abc'.repeat(2000) }], requestId })
    window.__emitAgentEvent({ type: 'done', requestId })
  })
  await page.evaluate(() => {
    window.api.provider = window.api.provider || {}
    window.api.provider.quoteHistory = async (model, bytes) => {
      if (typeof bytes !== 'number') throw new Error('Expected only the size')
      const wallet = bytes > 4000 ? 5000000 : 0
      return { model, included: true, hasPlan: true, available: 10000000, cash: 0, allowance: 100000000,
        plan: 10000000, wallet, minWallet: wallet, total: 10000000 + wallet, minimum: 5000000 + wallet,
        output: 8192, reference: 25000000 }
    }
  })
  await setModel('second')
  await page.locator('.model-cost-hint:not(:empty)').waitFor()
  assert.match(await page.locator('.model-cost-hint').innerText(), /Новой модели/)
  assert.equal(await page.locator('.model-cost-hint').getAttribute('title'), null)
  await sendMessage(page, 'моя правка')
  await page.locator('.model-handoff').waitFor()
  assert.doesNotMatch(await page.locator('.model-handoff').innerText(), /резерв|оплач|кошел|лимит исчерпан|\$/i)
  await page.locator('.model-handoff button[value="full"]').click()
  await page.locator('.model-handoff .quote-warning').waitFor()
  assert.equal(await page.locator('.model-handoff .quote-warning').innerText(), 'Лимит исчерпан.')
  await page.locator('.model-handoff button[value="short"]').click()
  await page.locator('.model-handoff .quote-warning').waitFor({state:'hidden'})
  await page.keyboard.press('Escape')
  await page.locator('.model-handoff').waitFor({ state: 'detached' })
  assert.equal(await page.locator('.composer-input').innerText(), 'моя правка')
  assert.equal(await page.evaluate(() => window.__chatCalls.length), 1)
  await page.locator('.composer-input').press('Enter')
  await page.locator('.model-handoff button[value="short"]').click()
  assert.equal(await page.evaluate(() => window.__chatCalls.length), 1)
  await page.locator('.model-handoff button[value="confirm"]').click()
  await page.waitForFunction(() => window.__chatCalls.length === 2)
  const history = await page.evaluate(() => window.__chatCalls[1].history)
  assert.equal(history[0].name, 'zipply_context_summary')
  assert.match(history[0].content, /первый запрос/)
  assert.equal(history.at(-1).content, 'моя правка')
  assert.ok(JSON.stringify(history).length < 3000)
})

rendererTest('reconnection keeps the partial answer without inserting messages or restart controls', async page => {
  page.setDefaultTimeout(4500)
  await setupPersistentAgent(page, true)
  await sendMessage(page, 'Дождись ответа')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  await page.evaluate(() => {
    const { requestId } = window.__chatCalls[0]
    window.__emitAgentEvent({ type:'token', content:'Начало текста', roundId:'r1', requestId })
    window.__emitAgentEvent({ type:'operation_wait', summary:false, requestId })
  })
  await page.locator('#chat-status-pill .chat-status-state').filter({hasText:'Переподключение…'}).waitFor()
  await page.getByText('Начало текста', {exact:true}).first().waitFor()
  assert.equal(await page.locator('.chat-restart-row').count(),0)
  assert.equal(await page.locator('.chat-reply').filter({hasText:'Переподключение'}).count(),0)
  await page.evaluate(() => {
    const { requestId } = window.__chatCalls[0]
    window.__emitAgentEvent({ type:'token', content:' и конец.', roundId:'r1', requestId })
    window.__emitAgentEvent({ type:'done', requestId })
  })
  await page.getByText('Начало текста и конец.', {exact:true}).first().waitFor()
  assert.equal(await page.evaluate(() => window.__chatCalls.length),1)
  assert.equal(await page.locator('.chat-restart-row').count(),0)
})

rendererTest('an unsettled request always checks the journal before a model switch or retry', async page => {
  page.setDefaultTimeout(4500)
  await setupPersistentAgent(page, true)
  await page.evaluate(() => { document.querySelector('#composer-model').dataset.modelId = 'first' })
  await sendMessage(page, 'Продолжай работу')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  await page.evaluate(() => {
    const { requestId } = window.__chatCalls[0]
    window.__emitAgentEvent({ type:'error', message:'Операция не завершена.', pendingOperation:true, requestId })
    document.querySelector('#composer-model').dataset.modelId = 'second'
  })
  await page.locator('.chat-restart-row').getByRole('button', { name:'Продолжить', exact:true }).click()
  await page.locator('.chat-restart-row').getByRole('button', { name:'Повторить', exact:true }).waitFor()
  await page.evaluate(() => {
    const { requestId } = window.__chatCalls[0]
    localStorage.setItem('__journal', JSON.stringify({ requestId, canResume:true, runId:'first-run', pending:true }))
  })
  await page.locator('.chat-restart-row button').click()
  await page.waitForFunction(() => window.__continued)
  assert.equal(await page.locator('.model-handoff').count(), 0)
  assert.equal(await page.evaluate(() => window.__chatCalls.length), 1)
})

rendererTest('model handoff works on restart and keeps the full history if requested', async page => {
  page.setDefaultTimeout(4500)
  await setupPersistentAgent(page)
  const setModel = id => page.evaluate(model => { document.querySelector('#composer-model').dataset.modelId = model }, id)
  await setModel('first')
  await sendMessage(page, 'Сохрани это сообщение')
  await page.waitForFunction(() => window.__chatCalls.length === 1)
  await page.evaluate(() => {
    const { requestId } = window.__chatCalls[0]
    window.__emitAgentEvent({ type: 'error', message: 'Network error', requestId })
  })
  await setModel('second')
  await page.locator('.chat-restart-row button').click()
  await page.locator('.model-handoff #model-handoff-detail').filter({ hasText: 'всю историю' }).waitFor()
  assert.equal(await page.locator('.model-handoff [role=radio]').count(), 0)
  await page.locator('.model-handoff button[value="confirm"]').click()
  await page.waitForFunction(() => window.__chatCalls.length === 2)
  const calls = await page.evaluate(() => window.__chatCalls)
  assert.deepEqual(calls[0].history, calls[1].history)
})

rendererTest('release notes render safe Markdown in the update dialog', async page => {
  await page.addInitScript(() => {
    window.api = { updates: {
      getState: async () => ({
        status: 'ready', latestVersion: '0.3.0', downloadUrl: 'https://zipply.my/file.deb', installMode: 'external',
        releaseNotes: [
          '## Что изменилось', '', '- **Быстрее**', '- Убрали `лишнее`', '',
          '[Подробнее](https://zipply.my/) [Опасная](javascript:alert(1))',
          '<img src=x onerror=alert(1)>',
        ].join('\n'),
      }),
    } }
  })
  await page.goto(rendererUrl)
  await page.locator('#update-banner-action').click()
  const notes = page.locator('#update-dialog-notes')
  assert.equal(await notes.locator('h2').textContent(), 'Что изменилось')
  assert.equal(await notes.locator('li strong').textContent(), 'Быстрее')
  assert.equal(await notes.locator('li code').textContent(), 'лишнее')
  assert.equal(await notes.locator('a').count(), 1)
  assert.equal(await notes.locator('a').getAttribute('target'), '_blank')
  assert.equal(await notes.locator('img').count(), 0)
  assert.equal(await page.locator('#update-dialog-install').textContent(), 'Открыть установщик')
})

rendererTest('update banner pauses and resumes the package download', async page => {
  await page.addInitScript(() => {
    const base = { latestVersion:'0.3.0', downloadUrl:'https://zipply.my/file.deb', progressPercent:40 }
    let emit
    window.api = { updates:{
      getState:async () => ({ ...base, status:'downloading' }),
      onStateChanged:listener => {
        emit=listener
        window.__progress = progressPercent => emit({ ...base, status:'downloading', progressPercent })
      },
      pause:async () => emit({ ...base, status:'paused' }),
      download:async () => emit({ ...base, status:'downloading' }),
    } }
  })
  await page.goto(rendererUrl)
  const action = page.locator('#update-banner-download')
  const track = page.locator('.update-progress')
  const position = () => track.evaluate(el => {
    const rect = el.getBoundingClientRect()
    const face = el.querySelector('svg').getBoundingClientRect()
    return (face.left - rect.left) / (rect.width - face.width)
  })
  assert.ok(Math.abs(await position() - .4) < .001)
  await action.filter({ hasText:'Пауза' }).click()
  assert.ok(Math.abs(await position() - .4) < .001)
  await action.filter({ hasText:'Продолжить' }).click()
  await action.filter({ hasText:'Пауза' }).waitFor()
  for (const percent of [0, 85, 100, 103]) {
    await page.evaluate(value => window.__progress(value), percent)
    assert.ok(Math.abs(await position() - Math.min(percent, 100) / 100) < .001)
  }
  await page.evaluate(() => window.__progress(null))
  assert.equal(await page.locator('#update-banner-subtitle').textContent(), '…')
  assert.ok(await track.evaluate(el => el.hasAttribute('data-indeterminate')))
})

rendererTest('offline update checks keep install available and show the last successful check', async page => {
  await page.addInitScript(() => {
    const ready = {
      currentVersion: '0.2.8', latestVersion: '0.3.0', status: 'ready',
      downloadUrl: 'https://zipply.my/file.deb', checkedAt: Date.UTC(2026, 11, 1, 16), installMode: 'external'
    }
    window.__installerOpens = 0
    window.api = { updates: {
      getState: async () => ready,
      check: async () => ({ ...ready, checkError: 'Не удалось проверить обновления на сервере.' }),
      installAndRestart: async () => { window.__installerOpens++; return { ok: true } }
    } }
  })
  await page.goto(rendererUrl)
  await page.locator('#sidebar-profile').click()
  await page.locator('#sidebar-settings-nav').getByRole('tab', { name: 'Система' }).click()
  const checkError = 'Не удалось проверить обновления на сервере.'
  await page.locator('#settings-update-check').click()
  const status = page.locator('#settings-app-version-status')
  await status.filter({ hasText: checkError }).waitFor()
  assert.match(await status.textContent(), /Последняя успешная проверка/)
  assert.equal(await page.locator('.settings-status').textContent(), checkError)
  await page.locator('#settings-update-download').click()
  assert.equal(await page.evaluate(() => window.__installerOpens), 1)
})
