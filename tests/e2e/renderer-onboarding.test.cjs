const assert = require('node:assert/strict')
const {renderer} = require('./renderer-fixture.cjs')

function connections(){
  const {api,probe}=window
  const state=window.authState={authMode:'zipply',sessionStatus:'signed_out',profile:null,limits:null,models:[],lastError:null}
  const login = device=>new Promise(resolve=>{
    window.finishLogin=resolve
    window.gateChanged({...state,sessionStatus:'authorizing',deviceFlow:device?{userCode:'H734 LZ20'}:null})
  })
  api.auth={
    getState:async()=>state,
    onStateChanged(fn){window.gateChanged=fn;return()=>{}},
    enterGuestMode:async()=>({...state,authMode:'guest'}),
    cancelSignIn(){window.gateChanged(state)},
    signIn:()=>login(false), signInDevice:()=>login(true)
  }
  const provider=probe.provider={
    authMode:'guest',presetId:'custom',apiMode:'chat_completions',baseUrl:'http://localhost:11500/v1',
    model:'local',fastModel:'mini',voiceModel:'gigaam-v4',models:[],hasKey:false,hasTavilyKey:false
  }
  probe.saves=[]
  api.provider={
    getStatus:async()=>provider,
    async save(input){
      probe.saves.push(input)
      if(probe.reject) throw Error('HTTP 401 Bearer '+input.apiKey)
      return {...provider,baseUrl:input.baseUrl,model:input.model,hasKey:!!input.apiKey}
    },
    importModels:(baseUrl,apiKey)=>new Promise((resolve,reject)=>{
      window.finishImport=()=>resolve({...provider,baseUrl,hasKey:!!apiKey,models:[{id:'one',display_name:'Один',category:'chat'}]})
      window.failImport=()=>reject(Error('HTTP 403 '+apiKey))
    }),
    async setVoiceModel(id){
      probe.voiceSaved.push(id)
      if(probe.reject) throw Error('test-provider-secret')
      return {...provider,voiceModel:id}
    }
  }
}

function voice(){
  const {probe,api}=window
  const item=(id,label,sizeMb,tier='primary')=>({
    id,label,repoId:id,runtimeId:id,installed:false,downloading:false,latencyLabel:'Быстро',languagesLabel:'RU + EN',tier,sizeMb
  })
  const models=[item('gigaam-v4','GigaAM v4',250),item('faster-whisper-large-v3-turbo','Whisper Turbo',1500),
    item('faster-whisper-small','Whisper Small',480,'more')]
  probe.voiceSaved=[];probe.downloads=[];probe.deleted=[]
  window.authState.authMode='guest'
  const listeners=new Set()
  window.progress=event=>listeners.forEach(listener=>listener(event))
  Object.assign(api.voice,{
    listSttModels:async()=>structuredClone(models),
    downloadSttModel(id){
      probe.downloads.push(id)
      return new Promise((resolve,reject)=>{
        window.failDownload=()=>reject(Error('private download URL'))
        window.finishDownload=()=>{
          models.find(m=>m.id===id).installed=true
          resolve(structuredClone(models))
        }
      })
    },
    onSttDownloadProgress(fn){listeners.add(fn);return()=>listeners.delete(fn)},
    async deleteSttModel(id){
      probe.deleted.push(id)
      models.find(m=>m.id===id).installed=false
      return structuredClone(models)
    }
  })
}

async function setup(page,mode='auth'){
  const prep = mode==='voice' ? '('+voice.toString()+')()' :
    mode==='local' ? "window.authState.authMode='guest'" :
    mode==='offline' ? "window.api.auth.getState=async()=>{throw Error('opaque auth data')}" : ''
  await page.addInitScript({content:'('+connections.toString()+')();'+prep})
  await page.reload()
}

renderer('sign-in has legible controls in both themes and guest form keeps inputs on error',async page=>{
  await page.evaluate(()=>localStorage.setItem('zipply_theme_v1','system'))
  await setup(page)
  const gate=page.locator('#auth-gate')
  await gate.waitFor()
  for(const [colorScheme,expected] of [['light','rgb(22, 22, 22)'],['dark','rgb(244, 244, 244)']]){
    await page.emulateMedia({colorScheme})
    await page.waitForFunction(t=>getComputedStyle(document.querySelector('#auth-gate-device')).color===t,expected)
    assert.equal(await page.locator('#auth-gate-title').evaluate(n=>getComputedStyle(n).color),colorScheme==='dark'?'rgb(245, 245, 245)':expected)
    assert.equal(await page.locator('.chat-status-pill').isVisible(),true)
  }
  await page.locator('#auth-gate-guest').click()
  const key=page.locator('#auth-guest-api-key'), url=page.locator('#auth-guest-base-url')
  await page.locator('#auth-guest-preset-trigger').click()
  await page.keyboard.press('Escape')
  assert.ok(await key.isVisible())
  await url.fill('file:///not-a-server')
  await page.locator('#auth-guest-submit').click()
  assert.match(await page.locator('#auth-gate-error').innerText(),/https:/)
  assert.equal(await page.evaluate(()=>probe.saves.length),0)
  await url.fill('http://localhost:11434/v1')
  await page.locator('#auth-guest-model').fill('local')
  await key.fill('secret-from-picker')
  await page.evaluate(()=>{probe.reject=true})
  await page.locator('#auth-guest-submit').click()
  const error=await page.locator('#auth-gate-error').innerText()
  assert.match(error,/Доступ отклонён/)
  assert.doesNotMatch(error,/secret-from-picker/)
  assert.equal(await key.inputValue(),'secret-from-picker')
  assert.equal(await key.getAttribute('type'),'password')
  await page.evaluate(()=>{probe.reject=false})
  await page.locator('#auth-guest-submit').click()
  await gate.waitFor({state:'hidden'})
  assert.equal(await key.inputValue(),'')
  assert.equal(await page.evaluate(()=>probe.saves.at(-1).model),'local')
})

renderer('device login, cancellation and a delayed response cannot replace a local connection',async page=>{
  await setup(page)
  await page.locator('#auth-gate-device').click()
  assert.match(await page.locator('#auth-gate-device-code').innerText(),/H734 LZ20/)
  await page.locator('#auth-gate-authorizing-guest').click()
  await page.locator('#auth-guest-model').fill('chosen-local')
  await page.evaluate(()=>finishLogin({...authState,sessionStatus:'authenticated'}))
  assert.ok(await page.locator('#auth-guest-submit').isVisible())
  assert.equal(await page.locator('#auth-guest-model').inputValue(),'chosen-local')
  await page.keyboard.press('Escape')
  await page.locator('#auth-gate-zipply').click()
  await page.locator('#auth-gate-cancel').waitFor()
  await page.evaluate(()=>finishLogin({...authState,sessionStatus:'authenticated',profile:{displayName:'Тест'}}))
  await page.locator('#auth-gate').waitFor({state:'hidden'})
  await page.locator('#sidebar-workspace').click()
  await page.getByText('Тест',{exact:true}).first().waitFor()
  assert.match(await page.locator('#sidebar-profile').innerText(),/Тест/)
})

renderer('sign-in status unavailable still offers a local connection and readable small controls',async page=>{
  await setup(page,'offline')
  assert.doesNotMatch(await page.locator('#auth-gate-error').innerText(),/opaque/)
  await page.locator('#auth-gate-guest').click()
  for(const size of [{width:320,height:300},{width:425,height:550}]){
    await page.setViewportSize(size)
    await page.locator('#auth-guest-preset-trigger').click()
    const b=await page.locator('#auth-guest-preset-select .zipply-dropdown-menu').boundingBox()
    // The top-layer menu must respect bindSettingList's viewport gutters even before the first scroll.
    assert.ok(b && b.x>=8 && b.y>=0 && b.x+b.width<=size.width-8 && b.y+b.height<=size.height,
      JSON.stringify({size,menu:b}))
    await page.keyboard.press('Escape')
  }
  await page.locator('#auth-guest-skip').click()
  await page.locator('#auth-gate').waitFor({state:'hidden'})
  assert.deepEqual(await page.evaluate(()=>probe.saves),[])
})

renderer('provider updates, failed import and save keep the draft, blur remasks, explicit close clears',async page=>{
  await setup(page,'local')
  await page.locator('#sidebar-profile').click()
  await page.locator('#settings-tab-providers').click()
  const key=page.locator('#settings-router-api-key'), tavily=page.locator('#settings-tavily-api-key')
  const url=page.locator('#settings-router-base-url')
  await url.fill('http://localhost:11501/v1')
  await key.fill('test-provider-secret')
  await tavily.fill('test-search-secret')
  await page.locator('[data-secret-for=settings-router-api-key]').click()
  await page.evaluate(()=>{
    window.dispatchEvent(new Event('blur'))
    window.dispatchEvent(new CustomEvent('zipply:provider-changed',{detail:probe.provider}))
    gateChanged(authState)
  })
  assert.equal(await key.getAttribute('type'),'password')
  assert.equal(await key.inputValue(),'test-provider-secret')
  assert.equal(await url.inputValue(),'http://localhost:11501/v1')
  const save=page.locator('#settings-router-save')
  const load=page.locator('#settings-guest-import-models')
  await load.click()
  assert.equal(await save.isDisabled(),true)
  await page.evaluate(()=>failImport())
  const status=page.locator('.settings-status')
  await status.filter({hasText:'Доступ отклонён'}).waitFor()
  assert.doesNotMatch(await status.innerText(),/secret/)
  assert.equal(await key.inputValue(),'test-provider-secret')
  await load.click()
  await page.evaluate(()=>finishImport())
  await status.filter({hasText:'Получено моделей'}).waitFor()
  assert.equal(await key.inputValue(),'')
  assert.equal(await tavily.inputValue(),'test-search-secret')
  await key.fill('test-provider-secret')
  await page.evaluate(()=>{probe.reject=true})
  await save.click()
  await status.filter({hasText:'Доступ отклонён'}).waitFor()
  assert.doesNotMatch(await status.innerText(),/secret/)
  assert.equal(await key.inputValue(),'test-provider-secret')
  await page.locator('#settings-back').click()
  assert.equal(await key.inputValue(),'')
  assert.equal(await tavily.inputValue(),'')
})

renderer('first-run dictation handles arrows, progress, failure, retry and model selection without a second download',async page=>{
  await setup(page,'voice')
  const dialog=page.locator('#stt-onboarding-dialog')
  await dialog.waitFor()
  const language = dialog.getByRole('combobox', { name: 'Язык диктовки' })
  await language.selectOption('en')
  assert.match(await dialog.locator('[aria-checked=true]').innerText(), /Whisper Turbo/)
  await language.selectOption('fr')
  assert.equal(await dialog.locator('[data-model-id="gigaam-v4"]').count(), 0)
  await language.selectOption('ru')
  const selected=dialog.locator('[aria-checked=true]')
  await selected.focus()
  await page.keyboard.press('ArrowDown')
  assert.match(await selected.innerText(),/Whisper Turbo/)
  await page.keyboard.press('Home')
  assert.match(await selected.innerText(),/GigaAM/)
  assert.equal(await dialog.locator('[role=radio][tabindex="0"]').count(),1)
  const confirm=dialog.locator('#stt-onboarding-confirm')
  await confirm.click()
  assert.ok(await confirm.isDisabled())
  await page.evaluate(()=>progress({modelId:'gigaam-v4',percent:25,downloadedMb:63,status:'downloading'}))
  const track = dialog.getByRole('progressbar')
  assert.equal(await track.getAttribute('aria-valuenow'),'25')
  assert.ok(await track.isVisible())
  await page.waitForFunction(() => {
    const bar = document.querySelector('#stt-onboarding-progress [role=progressbar]')
    return bar.clientHeight > 0 && Math.abs(bar.firstElementChild.clientWidth - bar.clientWidth / 4) <= 1
  })
  assert.deepEqual(await page.evaluate(()=>probe.voiceSaved),[])
  await page.evaluate(()=>failDownload())
  await dialog.getByText('Повторить').waitFor()
  assert.doesNotMatch(await dialog.innerText(),/private download/)
  await confirm.click()
  await page.evaluate(()=>{probe.reject=true;finishDownload()})
  await dialog.locator('[role=alert]').filter({hasText:'Модель скачана'}).waitFor()
  await page.evaluate(()=>{probe.reject=false})
  await confirm.click()
  await dialog.waitFor({state:'hidden'})
  assert.deepEqual(await page.evaluate(()=>probe.downloads),['gigaam-v4','gigaam-v4'])
  assert.deepEqual(await page.evaluate(()=>probe.voiceSaved),['gigaam-v4','gigaam-v4'])
  await page.locator('#sidebar-profile').click()
  await page.locator('#settings-tab-voice').click()
  await page.locator('.voice-mini-delete-btn').click()
  await page.keyboard.press('Escape')
  assert.deepEqual(await page.evaluate(()=>probe.deleted),[])
  await page.locator('.voice-mini-delete-btn').click()
  await page.locator('.decision-danger').click()
  assert.deepEqual(await page.evaluate(()=>probe.deleted),['gigaam-v4'])
}, {colorScheme:'light'})

renderer('skipping dictation is reversible, download can finish in background, mic denial preserves typing',async page=>{
  await setup(page,'voice')
  await page.locator('#stt-onboarding-later').click()
  const editor=page.locator('.composer-input')
  await editor.fill('Печатный текст')
  await page.locator('.composer-mic').click()
  await page.locator('#stt-onboarding-desc').filter({hasText:'не скачана'}).waitFor()
  assert.equal(await page.evaluate(()=>probe.media),0)
  await page.locator('#stt-onboarding-confirm').click()
  await page.locator('#stt-onboarding-later').click()
  await page.evaluate(()=>{finishDownload();navigator.mediaDevices.getUserMedia=()=>Promise.reject(new DOMException('refused','NotAllowedError'))})
  await page.waitForFunction(()=>probe.voiceSaved.length===1)
  await page.locator('.composer-mic').click()
  await page.locator('.voice-error').filter({hasText:'Доступ к микрофону запрещён'}).waitFor()
  assert.equal(await editor.innerText(),'Печатный текст')
  assert.equal(await page.evaluate(()=>probe.calls.length),0)
})
