const { after, test } = require('node:test')
const { existsSync } = require('node:fs')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { chromium } = require('playwright-core')

const chrome = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium'
].find(path => path && existsSync(path))
const url = pathToFileURL(join(process.env.ZIPP_RENDER || join(__dirname, '../../out/renderer'), 'index.html')).href
let browser

after(async () => { await browser?.close() })

function installMock() {
  const events = new Set()
  window.emitToRenderer = event => events.forEach(fn => fn(event))
  const msg = (who, role, content) => ({id:who+'-'+role, role, content, ...(role==='user' ? {checkpointId:'cp-'+who, historyLength:0} : {})})
  const sessions = ['A','B'].map((id,i)=>({
    id, title:'Test '+id, createdAt: 10+i, updatedAt: 11+i, folderPath:'C:\\FakeOnly\\'+id,
    messages:[msg(id,'user', 'Question '+id),msg(id,'assistant','Answer '+id)]
  }))
  const s = window.probe = {calls:[], cancel:[], steer:[], previews:[], restore:[], saved:[], tracksStopped:0, escape:[], media:0}
  const safe = o => structuredClone(o)
  Object.defineProperty(navigator,'mediaDevices',{value:{
    getUserMedia: async ()=>{s.media++; return {getTracks:()=>[{stop(){s.tracksStopped++}}]}}
  }})
  class AudioStub {
    sampleRate=16000
    state='running'
    destination={}
    createMediaStreamSource(){return {connect(){}}}
    createAnalyser(){return {fftSize:512,frequencyBinCount:256,getByteFrequencyData(b){b.fill(0)},getByteTimeDomainData(b){b.fill(128)},connect(){}}}
    createGain(){return {gain:{value:0},connect(){},disconnect(){}}}
    createScriptProcessor(){return window.processor = {connect(){},disconnect(){}}}
    async close(){}
  }
  window.AudioContext = AudioStub
  window.api={
    workspace:{
      loadSessions: () => ({ success: true, sessions: sessions.map(item =>
        JSON.parse(sessionStorage.getItem('saved-' + item.id) || 'null') || safe(item)) }),
      saveSession: async session => {
        sessionStorage.setItem('saved-' + session.id, JSON.stringify(session))
        s.saved.push(safe(session))
        return { success: true }
      },
      deleteSession:async()=>({success:true}),create:async()=>({success:true,folderPath:'C:\\FakeOnly\\New'}),
      watch(){}, unwatch(){}, onUpdated(){return ()=>{}}
    },
    agent:{
      chat(history,settings,requestId,provider,sessionId){ s.calls.push({sessionId,requestId}) },
      steer(id){s.steer.push(id)},
      cancel(id){s.cancel.push(s.calls.find(c=>c.requestId===id)?.sessionId || 'unknown')},
      discardSession(){},approve(){}, generateTitle:async()=>null,
      onEvent(fn){events.add(fn);return ()=>events.delete(fn)},removeListeners(){events.clear()}
    },
    changes:{
      previewCheckpoint: (id,folder,cp)=>new Promise(resolve=>{
        s.previews.push([id,cp])
        window.resolvePreview=()=>resolve({data:{available:true,token:'fake-preview',truncated:false,changedFiles:[{path:'example.txt',action:'restore'}]}})
      }),
      restoreCheckpoint:async (id,folder,cp,token)=>{s.restore.push([id,cp,token]);return {data:{restored:1,skipped:[]}}}
    },
    voice:{transcribe:async()=>({text:'Результат'})}
  }
}

function renderer(name, run, opts = {}) {
  test(name, { skip: !chrome && 'Chromium executable unavailable', timeout: 24000 }, async () => {
    browser ??= await chromium.launch({executablePath: chrome, headless: true, args: ['--allow-file-access-from-files']})
    const page = await browser.newPage({
      viewport: { width: 1200, height: 780 }, reducedMotion: 'reduce', colorScheme: 'dark', ...opts
    })
    const errors = []
    page.on('pageerror', e => errors.push(e))
    page.setDefaultTimeout(4800)
    await page.route('**/*', route => /^(?:file|blob|data):/.test(route.request().url()) ? route.continue() : route.abort())
    await page.addInitScript(installMock)
    try {
      await page.goto(url)
      await page.evaluate(() => document.fonts.ready)
      await run(page)
      if (errors.length) throw errors[0]
    } finally { await page.close() }
  })
}

async function chat(page, id) {
  const button = page.locator('[data-chat-id="' + id + '"] .sidebar-chat-button')
  if (!await button.isVisible()) await page.locator('#sidebar-workspace').click()
  await button.click()
  await page.waitForFunction(chatId => document.querySelector('[data-chat-id="' + chatId + '"] .sidebar-chat-button')?.ariaCurrent === 'true', id)
}

async function groups(page, hide = false) {
  const button = page.locator('#window-workspace')
  if (await page.locator('#workspace-panel[data-grouped]').count()) {
    if ((await button.getAttribute('aria-expanded') === 'true') === hide) await button.click()
    return
  }
  await button.click({button:'right'})
  await page.getByRole('menuitem', {name:'Группы вкладок'}).click()
  await page.locator('.workspace-groups').waitFor()
  if (hide) await button.click()
}

async function systemTheme(page) {
  await page.keyboard.press('Control+Comma')
  await page.locator('#settings-tab-themes').click()
  await page.locator('[data-theme-option=system]').click()
  await page.locator('#settings-back').click()
}

module.exports = { renderer, chat, installMock, groups, systemTheme }
