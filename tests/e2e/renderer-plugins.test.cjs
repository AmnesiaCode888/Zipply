const assert = require('node:assert/strict')
const { renderer } = require('./renderer-fixture.cjs')

function bridge(){
  const {probe,api}=window
  probe.servers=[]
  probe.imports=[]
  probe.toggles=[]
  probe.deletes=[]
  probe.forms=[]
  api.mcp={
    list: async ()=>({servers:structuredClone(probe.servers)}),
    importJson:async raw=>{
      probe.imports.push(JSON.parse(raw))
      if (probe.fail) throw new Error('redacted-connection-key')
      const added=Object.entries(JSON.parse(raw).mcpServers).map(([name,config],i)=>({
        ...config,name,id:name,transport:config.url?'http':'stdio',env:[],headers:[],
        args:config.args||[],enabled:!config.disabled,createdAt:i,updatedAt:i
      }))
      probe.servers.push(...added)
      return {snapshot:{servers:structuredClone(probe.servers)},importedIds:added.map(s=>s.id),warnings:[]}
    },
    toggleServer:async(id,enabled)=>{
      probe.toggles.push([id,enabled])
      if(probe.fail)throw new Error('redacted-connection-key')
      const server=probe.servers.find(s=>s.id===id)
      server.enabled=enabled
      return structuredClone(server)
    },
    saveServer:async payload=>{
      probe.forms.push(payload)
      return {...payload,id:payload.name,env:[],headers:[],args:payload.args??[],createdAt:1,updatedAt:2}
    },
    deleteServer:async id=>{probe.deletes.push(id);return {ok:!probe.fail}}
  }
}

async function setup(page){
  await page.addInitScript(bridge)
  await page.reload()
  await page.locator('#sidebar-plugins').click()
  await page.locator('#plugins-json-btn').click()
}
const field=p=>p.locator('#plugins-json-input')
const review=p=>p.locator('#plugins-json-preview')
const add=p=>p.locator('#plugins-json-submit')
const card=p=>p.locator('.plugins-server-card')
const confirm=p=>p.locator('.decision-dialog button').last().click()
const fail=(page,flag)=>page.evaluate(value=>{window.probe.fail=value},flag)
const url='https://demo:fake-pass@api.example.org/mcp?token=fake-secret'
const mixed={
  local:{command:'npx',args:['-y','@demo/tools','--auth-token','fake-auth-token'],enabled:true,trustPolicy:'trust',
    env:{SAMPLE_TOKEN:'not-in-preview'}},
  remote:{url,headers:{Authorization:'Bearer fake-bearer'}}
}

renderer('JSON review conceals keys, preserves valid configuration, and never enables a server implicitly',async page=>{
  await setup(page)
  await field(page).fill(JSON.stringify({servers:mixed}))
  const preview=await review(page).innerText()
  assert.match(preview,/npx -y @demo\/tools/)
  assert.match(preview,/https:\/\/api\.example\.org\/mcp/)
  assert.doesNotMatch(preview,/fake-|not-in-preview/)
  await add(page).click()
  await card(page).first().waitFor()
  assert.equal(await card(page).count(),2)
  const {imports,toggles}=await page.evaluate(()=>window.probe)
  assert.deepEqual(toggles,[])
  const data=imports[0].mcpServers
  assert.deepEqual(data.local.args,mixed.local.args)
  assert.deepEqual(data.local.env,mixed.local.env)
  assert.deepEqual(data.remote.headers,mixed.remote.headers)
  assert.equal(data.remote.url,url)
  for(const entry of Object.values(data)) {
    assert.equal(entry.disabled,true)
    assert.equal(entry.enabled,false)
    assert.equal(entry.trustPolicy,'ask')
  }
  assert.equal(await field(page).inputValue(),'')
  assert.doesNotMatch((await card(page).allTextContents()).join(' '),/fake-|not-in-preview/)
  assert.equal(await card(page).first().locator('.plugins-server-test').isDisabled(),true)
})

renderer('broken JSON, duplicate names and updates between preview and submit cannot overwrite connections',async page=>{
  await setup(page)
  await field(page).fill('{')
  assert.equal(await add(page).isDisabled(),true)
  assert.match(await review(page).innerText(),/JSON/)
  await field(page).fill(JSON.stringify([{name:'Demo',url},{name:'demo',command:'app'}]))
  assert.equal(await add(page).isDisabled(),true)
  assert.match(await review(page).innerText(),/занято/)
  const raw=JSON.stringify({name:'Demo',url})
  await field(page).fill(raw)
  assert.equal(await add(page).isEnabled(),true)
  await page.evaluate(()=>window.probe.servers.push({name:'demo',id:'existing',url:'https://demo.org/',transport:'http',
    trustPolicy:'ask',enabled:true,headers:[],env:[],args:[]}))
  await add(page).click()
  await review(page).filter({hasText:'занято'}).waitFor()
  assert.deepEqual(await page.evaluate(()=>window.probe.imports),[])
  assert.equal(await add(page).isDisabled(),true)
  assert.equal(await field(page).inputValue(),raw)
  await page.keyboard.press('Escape')
  assert.equal(await field(page).inputValue(),'')
  assert.equal(await card(page).first().getAttribute('data-enabled'),'true')
})

renderer('transport errors preserve the form and cancellation never changes enabled or removed servers',async page=>{
  await setup(page)
  const raw=JSON.stringify({name:'Demo',url})
  await field(page).fill(raw)
  await fail(page,true)
  await add(page).click()
  await review(page).filter({hasText:'Не удалось'}).waitFor()
  assert.equal(await field(page).inputValue(),raw)
  assert.doesNotMatch(await review(page).innerText(),/redacted-/)
  await fail(page,false)
  await add(page).click()
  const toggle=page.locator('.plugins-server-card .settings-switch')
  await toggle.click()
  await page.keyboard.press('Escape')
  assert.deepEqual(await page.evaluate(()=>window.probe.toggles),[])
  await fail(page,true)
  await toggle.click()
  await confirm(page)
  await page.locator('#plugins-status').filter({hasText:'Не удалось изменить'}).waitFor()
  assert.equal(await toggle.getAttribute('aria-checked'),'false')
  await page.locator('.plugins-server-delete').click()
  await confirm(page)
  await page.locator('#plugins-status').filter({hasText:'Не удалось удалить'}).waitFor()
  assert.equal(await card(page).count(),1)
  await fail(page,false)
  await page.locator('.plugins-server-delete').click()
  await confirm(page)
  await card(page).waitFor({state:'detached'})
  assert.deepEqual(await page.evaluate(()=>window.probe.deletes),['Demo','Demo'])
})

renderer('editing a local connection retains quoted arguments, apostrophes, whitespace and empty strings',async page=>{
  await setup(page)
  const args=["D:\\My Project\\Miros's docs\\",'x"y','','--flag']
  await field(page).fill(JSON.stringify({name:'Files',command:'node',args}))
  await add(page).click()
  await card(page).locator('.plugins-server-edit').click()
  await page.locator('#plugins-form-save').click()
  const payload=await page.evaluate(()=>window.probe.forms[0])
  assert.deepEqual(payload.args,args)
  assert.equal(payload.enabled,false)
})

renderer('plugin controls fit small windows with readable fields and one focusable option per segment',async page=>{
  await setup(page)
  await page.keyboard.press('Escape')
  await page.locator('.plugins-preset-btn[data-preset-id=postgres]:visible').click()
  const group=page.getByRole('radiogroup',{name:'Политика доверия MCP'})
  await group.getByRole('radio').first().focus()
  await page.keyboard.press('ArrowRight')
  assert.equal(await group.locator('[tabindex="0"]').getAttribute('data-value'),'read_only_auto')
  for(const [width,height] of [[880,580],[463,501],[320,300],[256,240]]){
    await page.setViewportSize({width,height})
    const bad=await page.evaluate(()=>[...document.querySelectorAll('.plugins-content,.plugins-editor-surface,.plugins-segments,.plugins-command-row,.plugins-kv-row')]
      .filter(n=>n.offsetHeight&&n.scrollWidth>n.clientWidth+1).map(n=>[n.className,n.clientWidth,n.scrollWidth]))
    assert.deepEqual(bad,[],width+' '+JSON.stringify(bad))
  }
})
