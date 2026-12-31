// Run from Desktop with: node tests/integration/managed-recovery.cjs <ZipplyWorker directory>
// The Worker runs in workerd with temporary D1 and R2. All external fetches go
// to the controlled upstream below. No deployment, credentials or paid requests.
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createHash, randomBytes, randomUUID } = require('node:crypto')
const desktop = path.resolve(__dirname, '../..')
const worker = path.resolve(process.argv[2])
const workerRequire = Module.createRequire(path.join(worker, 'package.json'))
const { Miniflare, Response: WorkerResponse, convertV4MiniflareOptions } = workerRequire('miniflare')
const { unstable_splitSqlQuery: splitSql } = workerRequire('wrangler')
const esbuild = require('esbuild')
const origin = 'http://localhost:8787'
const model = 'test-chat'
const flash = 'deepseek-v4.1-flash-1214-uncensored'
const credit = 1_000_000_000
const charge = 1_716_000 // 1,000 input + 100 output at $1/$2 per million, 43% markup.
const summary = ['Objective','Requirements','Decisions','Work State','Next Move','Relevant Files','Important Context']
  .map(title => '## ' + title + '\nPrivate handoff').join('\n')
const finished = 'Готово.'
const history = [{role:'user', content:'Old request'}, {role:'assistant', content:'Old response'},
  {role:'user', content:'Continue the task'}]
const prompt = [{role:'user', content:'Give an example'}]
const digest = value => createHash('sha256').update(value).digest('base64url')
let mf, db, agent, upstream, usagePage
const select = async (q, ...args) => (await db.prepare(q).bind(...args).all()).results
const run = async (q, ...args) => db.prepare(q).bind(...args).run()

function loadDesktop() {
  const file = path.join(desktop, 'managed-recovery.bundle.cjs')
  const mod = new Module(file, module)
  mod.filename = file
  mod.paths = Module.createRequire(file).resolve.paths('esbuild')
  const imports = ['agent/core/RunJournal', 'services/AgentRunService', 'ipc/AgentInteractionBroker']
  const result = esbuild.buildSync({
    stdin:{contents:imports.map(name => 'export * from "./src/main/' + name + '.ts"').join('\n'),resolveDir:desktop},
    bundle:true,platform:'node',format:'cjs',packages:'external',write:false
  })
  mod._compile(result.outputFiles[0].text, file)
  return mod.exports
}

before(async () => {
  agent = loadDesktop()
  const bundle = esbuild.buildSync({
    entryPoints:[path.join(worker,'src/index.ts')], bundle:true,platform:'browser',format:'esm',
    external:['cloudflare:*'],write:false
  })
  mf = new Miniflare(convertV4MiniflareOptions({
    name:'recovery',
    modules:true,script:bundle.outputFiles[0].text,compatibilityDate:'2026-12-01',
    d1Databases:['DB'], r2Buckets:['CONTEXT_CACHE','AVATARS'],
    ratelimits:{API_LIMIT:{namespace_id:'8374201',simple:{limit:240,period:60}}},
    durableObjects:{TURNS:{className:'TurnOwner',useSQLite:true}},
    bindings:{TURN_RECOVERY:'1',ORIGIN:origin,LOCAL_SIGNUP:'true',AI_TEST_KEY:'test-upstream'},
    outboundService:async request => {
      if (request.method === 'GET' && usagePage && new URL(request.url).pathname.endsWith('/me/usage'))
        return WorkerResponse.json({usage:{recent:usagePage()}})
      assert.equal(request.method, 'POST')
      assert.equal(new URL(request.url).pathname.endsWith('/chat/completions'), true)
      return upstream(await request.json(),new URL(request.url).hostname)
    }
  }))
  db = await mf.getD1Database('DB')
  const directory = path.join(worker,'migrations')
  const files = (await fs.readdir(directory)).filter(f => f.endsWith('.sql')).sort()
  for (const file of files) {
    const statements = splitSql(await fs.readFile(path.join(directory,file),'utf8'))
    if (statements.length) await db.batch(statements.map(s => db.prepare(s)))
  }
  const catalog = {
    version:1,
    providers:[{id:'p1',adapter:'openai',secret:'AI_TEST_KEY',enabled:true,timeoutMs:60000,budgetUsd:null}],
    models:[{id:model, name:'Test Flash',enabled:true,context:1048576,maxOutput:32768,
      endpoints:['chat/completions'],tools:true,structured:true,price:{mode:'markup',percent:43}}],
    routes:[{id:'test-route',model,upstream:'test-model',provider:'p1',priority:0,weight:1,enabled:true,
      parameters:[],concurrency:4,rates:{input:'1',output:'2',cached:'0',cacheWrite:'0'}}]
  }
  // Match the routes in the local gateway audit. Image messages must
  // bypass the text-only primary without falling back to another model.
  for (const adapter of ['compute_cheap','dotex']) catalog.providers.push({...catalog.providers[0],id:adapter,adapter})
  for (const [id,input,output,cached] of [[flash,'0.20','0.76','0.026'],['qwen4-35b','0.10','0.32','0.015'],
    ['kimi-k3.1-pro','2.80','5.60','0.28']]) {
    catalog.models.push({...catalog.models[0],id,price:{mode:'margin',percent:30}})
    catalog.routes.push({...catalog.routes[0],model:id,id:id+'-dotex',provider:'dotex',priority:1,
      upstream:id===flash?'deepseek-v4.1-flash':id,rates:{input,output,cached,cacheWrite:'0'}})
  }
  catalog.routes.push({...catalog.routes[0],model:flash,id:'deepseek-cc',provider:'compute_cheap',
    upstream:flash,rates:{input:'0.0938',output:'0.375',cached:'0.003',cacheWrite:'0'}})
  await db.batch([
    db.prepare('DELETE FROM catalog_active'), db.prepare('DELETE FROM catalog_versions'),
    db.prepare("INSERT INTO catalog_versions VALUES(1,?,'local',?)").bind(JSON.stringify(catalog),Date.now()),
    db.prepare('INSERT INTO catalog_active VALUES(1,1)')
  ])
})
after(async () => { await mf?.dispose() })

async function accountFixture() {
  const account = randomUUID(), grant = randomUUID(), key = randomUUID(), now = Date.now()
  const access = 'zpa_' + randomBytes(32).toString('base64url')
  await db.batch([
    db.prepare('INSERT INTO accounts(id,created) VALUES(?,?)').bind(account,now),
    db.prepare("INSERT INTO wallet_ledger(id,account,operation,kind,delta_nano,reason,created) VALUES(?,?,?,'credit',?,'test',?)")
      .bind(account,account,account,credit,now),
    db.prepare("INSERT INTO api_keys(id,account,hash,prefix,name,scopes,models,rpm,tpm,concurrency,created) VALUES(?,?,?,'oauth:zipply-code','Test','[\"models\",\"inference\",\"balance\",\"usage\",\"limits\"]',NULL,120,2500000,8,?)")
      .bind(key,account,'oauth-grant:'+grant,now),
    db.prepare("INSERT INTO oauth_grants(id,account,client_id,api_key_id,scope,last_seen,created) VALUES(?,?,'zipply-code',?,'profile:read limits:read code:api offline_access',?,?)")
      .bind(grant,account,key,now,now),
    db.prepare("INSERT INTO oauth_tokens(token_hash,grant_id,family_id,kind,expires,created) VALUES(?,?,?,'access',?,?)")
      .bind(digest(access),grant,randomUUID(),now+3600000,now)
  ])
  return {account,access}
}

function reply(text, usage = true, reason = 'stop') {
  const frame = value => 'data: ' + JSON.stringify(value) + '\n\n'
  const output = frame({choices:[{index:0,delta:{content:text},finish_reason:reason}]}) +
    (usage ? frame({choices:[],usage:{prompt_tokens:1000,completion_tokens:100}}) : '') + 'data: [DONE]\n\n'
  return new WorkerResponse(output,{headers:{'content-type':'text/event-stream'}})
}

async function fixture(t, provider, intercept, disconnect, modelId = model, turnRecovery = false) {
  const {account,access} = await accountFixture()
  const temp = await fs.mkdtemp(path.join(os.tmpdir(),'zipply-recovery-check-'))
  t.after(() => fs.rm(temp,{recursive:true,force:true,maxRetries:3}))
  const journal = new agent.RunJournalStore(temp)
  const sessionId = randomUUID()
  const calls = [], events = [], sent = []
  let beforeLookup
  const broker = new agent.AgentInteractionBroker()
  const sender = {id: 18,isDestroyed:()=>false,once(){},removeListener(){},send(_, event){
    events.push(event)
    if (event.type==='question_request') broker.resolveQuestion(event.questionId,null)
  }}
  const tick = async () => {
    await run('UPDATE billing_requests SET created=0 WHERE account=?',account)
    await (await mf.getWorker()).scheduled({cron:'* * * * *'})
  }
  const wallet = async () => {
    const [balance] = await select('SELECT balance_nano,reserved_nano FROM wallets WHERE account=?',account)
    const debits = await select('SELECT delta_nano FROM wallet_ledger WHERE account=? AND delta_nano<0',account)
    return {...balance,debits:debits.map(d => d.delta_nano)}
  }
  upstream = (request,host) => provider(request,sent.push(request),host)
  const requestTransport = async (url, init) => {
    const headers = new Headers(init.headers)
    headers.set('Authorization','Bearer '+access)
    const call = {method:init.method,key:headers.get('idempotency-key')}
    calls.push(call)
    if (call.method === 'GET') await beforeLookup?.()
    const pending = mf.dispatchFetch(url,{method:init.method,headers,body:init.body})
    if (disconnect && calls.length === 1) return disconnect(pending)
    const result = await pending
    call.status = result.status
    // Buffering a broken stream would drop every already delivered delta.
    if (!intercept && call.method === 'POST' && result.ok && result.headers.get('content-type')?.includes('event-stream')) {
      return new Response(result.body,{headers:result.headers,status:result.status})
    }
    const raw = await result.text()
    if (call.method === 'GET') call.operation = JSON.parse(raw)
    if (!result.ok && process.env.DEBUG_RECOVERY) console.log(call.status,raw.slice(0,200))
    const response = new Response(raw,{headers:result.headers,status:result.status})
    return intercept?.({call,calls,response,tick,wallet}) ?? response
  }
  const execute = async (messages = prompt, resume = false, settings = {}) => {
    const service = new agent.AgentRunService(broker, {getChatConfig:()=>({
      authMode:'zipply',baseUrl:origin+'/api/code',model:modelId,cacheAccount:account,requestTransport,turnRecovery
    })},journal)
    const record = resume && await journal.load(sessionId)
    await service.execute(sender,{sessionId,requestId:randomUUID(),history:messages,
      settings:{workspacePath:temp,...settings,...(record ? {taskState:record.taskState} : {})},
      ...(record ? {resume:{record,reconciliation:await journal.reconcileDiskState(record)}} : {})})
    return journal.load(sessionId)
  }
  const tokens = () => events.filter(e => e.type === 'token').map(e => e.content).join('')
  const errors = () => events.filter(e => e.type === 'error').map(e => e.message)
  return {account,execute,calls,sent,events,wallet,tick,tokens,errors,journal,sessionId,requestTransport,
    beforeLookup:fn=>{beforeLookup=fn}}
}

const loseFirst = ({calls,response}) => calls.length === 1 ? new Response(null,{status:502}) : response
const settled = n => ({balance_nano:credit-n*charge,reserved_nano:0,debits:Array(n).fill(-charge)})

test('turn-v2 recovers after 53 prior actions with the client offline beyond 30 seconds',async t=>{
  const prior = [...prompt]
  for (let i=0;i<26;i++) {
    const tools = Array.from({length:i===25?3:2},(_,j)=>({type:'function',id:'read-'+i+'-'+j,
      function:{name:'read_file',arguments:JSON.stringify({path:'test-'+i+'-'+j+'.txt'})}}))
    prior.push({role:'assistant',content:'',tool_calls:tools},
      ...tools.map(c=>({role:'tool',tool_call_id:c.id,name:'read_file',content:'done'})))
  }
  let disconnected = false
  const f = await fixture(t,async ()=>{
    const data = await reply(finished).text()
    const stream = new ReadableStream({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode(': ping\n\n'))
        await new Promise(resolve=>setTimeout(resolve,35000))
        controller.enqueue(new TextEncoder().encode(data))
        controller.close()
      }
    })
    return new WorkerResponse(stream,{headers:{'content-type':'text/event-stream'}})
  },undefined,async pending=>{
    const response = await pending
    disconnected = true
    await response.body.cancel()
    throw new TypeError('network disconnected')
  },model,true)
  const start = Date.now()
  f.beforeLookup(()=>{if(Date.now()-start < 36000) throw new TypeError('offline')})
  await f.execute(prior)
  assert.equal(disconnected,true)
  assert.deepEqual(f.errors(),[])
  assert.equal(f.tokens(),finished)
  assert.equal(f.sent.length,1)
  assert.equal(f.events.filter(e=>e.type==='tool_start').length,0)
  assert.deepEqual(await f.wallet(),settled(1))
})

test('turn-v2 survives subscriber cancellation before first output',async t=>{
  const f = await fixture(t, async () => {
    await new Promise(resolve=>setTimeout(resolve,300))
    return reply(finished)
  },undefined,async pending=>{
    const response = await pending
    assert.equal(response.status,200)
    await response.body.cancel()
    throw new TypeError('network disconnected')
  },model,true)
  await f.execute()
  assert.deepEqual(f.errors(),[])
  assert.equal(f.tokens(),finished)
  assert.equal(f.sent.length,1)
  assert.deepEqual(await f.wallet(),settled(1))
})

test('turn-v2 recovers an encrypted tool group without another generation for that step',async t=>{
  let round = 0
  const f = await fixture(t, request => {
    if (round++) return reply(finished)
    const tools = [0,1].map(index=>({index,id:'read-'+index,type:'function',
      function:{name:'read_file',arguments:JSON.stringify({path:'test-'+index+'.txt'})}}))
    return new WorkerResponse('data: '+JSON.stringify({choices:[{index:0,delta:{tool_calls:tools},finish_reason:'tool_calls'}]})+
      '\n\ndata: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":100}}\n\ndata: [DONE]\n\n',
      {headers:{'content-type':'text/event-stream'}})
  },loseFirst,undefined,model,true)
  const saved = []
  const update = f.journal.updateProgress.bind(f.journal)
  f.journal.updateProgress = async (...args) => {
    await update(...args)
    if (args[1].pendingBatch) saved.push(await f.journal.load(f.sessionId))
  }
  await f.execute()
  assert.ok(saved.some(r=>r.pendingOperation && r.pendingBatch?.started.length === 0))
  assert.ok(saved.some(r=>r.pendingOperation && r.pendingBatch?.completed.length === 2))
  assert.deepEqual(f.calls[1]?.operation?.turn?.toolCalls.map(c=>c.id),['read-0','read-1'])
  assert.equal(f.calls[1].operation.answer,undefined)
  assert.deepEqual(f.errors(),[])
  assert.equal(f.sent.length,2)
  assert.deepEqual(await f.wallet(),settled(2))
})

test('turn-v2 restart skips a saved result and blocks an ambiguous side effect',async t=>{
  const tools = [0,1].map(index=>({index,id:'read-'+index,type:'function',
    function:{name:'read_file',arguments:JSON.stringify({path:'test-'+index+'.txt'})}}))
  const f = await fixture(t,(_,round) => round > 1 ? reply(finished) :
    new WorkerResponse('data: '+JSON.stringify({choices:[{index:0,delta:{tool_calls:tools},finish_reason:'tool_calls'}]})+
      '\n\ndata: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":100}}\n\ndata: [DONE]\n\n',
      {headers:{'content-type':'text/event-stream'}}),loseFirst,undefined,model,true)
  let snapshot
  const update = f.journal.updateProgress.bind(f.journal)
  f.journal.updateProgress = async (...args) => {
    await update(...args)
    if (!snapshot && args[1].pendingBatch) snapshot = await f.journal.load(f.sessionId)
  }
  await f.execute()
  assert.ok(snapshot)
  snapshot.pendingBatch.started = ['read-0']
  await f.journal.writeUnsafe(snapshot)
  await f.execute(snapshot.history,true)
  assert.match(f.errors().at(-1),/Неизвестен результат/)
  assert.equal(f.sent.length,2)
  snapshot.pendingBatch.completed = ['read-0']
  snapshot.history.push({role:'assistant',content:'',tool_calls:[tools[0]]},
    {role:'tool',name:'read_file',tool_call_id:'read-0',content:'already done'})
  await f.journal.writeUnsafe(snapshot)
  f.events.length = 0
  await f.execute(snapshot.history,true)
  assert.deepEqual(f.errors(),[])
  assert.equal(f.sent.length,3)
  assert.equal(f.events.filter(e=>e.type==='tool_start').length,1)
  assert.equal(f.tokens(),finished)
})

test('turn-v2 restores cumulative tool arguments over 64 KiB only for the owner and supported version',async t=>{
  const args = JSON.stringify({path:'test.txt',content:'ф'.repeat(36000)})
  const frame = (part,finish_reason) => 'data: '+JSON.stringify({choices:[{index:0,finish_reason,
    delta:{tool_calls:[{index:0,id:'edit',type:'function',function:{name:'write_file',arguments:part}}]}}]})+'\n\n'
  const f = await fixture(t,()=>new WorkerResponse(frame(args.slice(0,20),null)+frame(args,'tool_calls')+
    'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":100}}\n\ndata: [DONE]\n\n',
    {headers:{'content-type':'text/event-stream'}}),undefined,undefined,model,true)
  const headers = {'Idempotency-Key':randomUUID(),'X-Zipply-Recover':'turn-v2','X-Zipply-Task':'auto:'+randomUUID(),
    'X-Zipply-Budget':'auto','X-Zipply-Wallet':'balance','Content-Type':'application/json'}
  const response = await f.requestTransport(origin+'/api/code/task/chat/completions',{
    method:'POST',headers,body:JSON.stringify({model,messages:prompt,stream:true})})
  assert.equal(response.status,200)
  await response.text()
  const lookup = (client,h=headers)=>client.requestTransport(origin+'/api/code/operation',{method:'GET',headers:h})
  const status = await (await lookup(f)).json()
  assert.equal(status.turn?.toolCalls?.[0]?.argumentsJson?.length,args.length)
  assert.equal(status.turn.toolCalls[0].argumentsJson,args)
  const old = await (await lookup(f,{...headers,'X-Zipply-Recover':'text'})).json()
  assert.equal(old.answer,undefined)
  assert.equal(old.turn,undefined)
  const other = await fixture(t,()=>reply(finished))
  assert.equal((await lookup(other)).status,404)
  assert.equal(f.sent.length,1)
  await run('DELETE FROM operation_answer_parts WHERE request=?',status.id)
  assert.equal((await lookup(f)).status,503)
  assert.deepEqual(await f.wallet(),settled(1))
})

test('turn-v2 explicit stop interrupts an active provider stream',async t=>{
  let finish
  const f = await fixture(t,()=>new WorkerResponse(new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(': ping\n\n'))
      finish = () => {try { c.close() } catch {}}
    }
  }),{headers:{'content-type':'text/event-stream'}}),undefined,undefined,model,true)
  const headers = {'Idempotency-Key':randomUUID(),'X-Zipply-Recover':'turn-v2','X-Zipply-Task':'auto:'+randomUUID(),
    'X-Zipply-Budget':'auto','X-Zipply-Wallet':'balance','Content-Type':'application/json'}
  const response = await f.requestTransport(origin+'/api/code/task/chat/completions',{
    method:'POST',headers,body:JSON.stringify({model,messages:prompt,stream:true})})
  assert.equal(response.status,200)
  const done = response.text().catch(()=>null)
  try {
    const stop = await f.requestTransport(origin+'/api/code/operation/cancel',{method:'POST',headers})
    assert.equal(stop.status,200)
    await Promise.race([done,new Promise((_,reject)=>setTimeout(()=>reject(new Error('stop timed out')),3000).unref())])
    const check = await f.requestTransport(origin+'/api/code/operation',{method:'GET',headers})
    const status = await check.json()
    assert.equal(status.answer,undefined)
    assert.equal(status.turn,undefined)
    assert.equal(f.sent.length,1)
  } finally { finish?.() }
})

test('turn-v2 durable cancellation wins before dispatch and does not affect a fresh key',async t=>{
  const f = await fixture(t,()=>reply(finished),undefined,undefined,model,true)
  const key = randomUUID()
  const headers = {'Idempotency-Key':key,'X-Zipply-Recover':'turn-v2','X-Zipply-Task':'auto:'+randomUUID()}
  for (let i=0;i<2;i++) {
    const res = await f.requestTransport(origin+'/api/code/operation/cancel',{method:'POST',headers})
    assert.equal(res.status,200)
    assert.equal((await res.json()).accepted,true)
  }
  const rejected = await f.requestTransport(origin+'/api/code/task/chat/completions',{
    method:'POST',headers,body:JSON.stringify({model,messages:prompt,stream:true})})
  assert.equal(rejected.status,409)
  assert.equal(f.sent.length,0)
  await f.execute()
  assert.equal(f.tokens(),finished)
  assert.deepEqual(await f.wallet(),settled(1))
})

test('a response lost after billing is restored by its original key with one debit',async t => {
  const f = await fixture(t,()=>reply(finished),loseFirst)
  const record = await f.execute()
  assert.deepEqual(f.errors(),[])
  assert.equal(record.status,'completed')
  assert.equal(f.tokens(),finished)
  assert.equal(f.sent.length,1)
  assert.deepEqual(f.calls.map(c=>c.method),['POST','GET'])
  assert.equal(f.calls[1].key,f.calls[0].key)
  assert.equal(f.calls[1].operation.status,'confirmed')
  assert.deepEqual(await f.wallet(),settled(1))
})

test('managed Kimi streams keep the connection alive without rendering or billing a ping',async t=>{
  let wire
  const f=await fixture(t,async ()=>{
    const response=reply(finished)
    return new WorkerResponse(': ping\n\n: do not forward metadata\n\n'+await response.text(),{headers:response.headers})
  },async ({response})=>{
    wire=await response.clone().text()
    return response
  },undefined,'kimi-k3.1-pro')
  const record=await f.execute()
  assert.equal(record.status,'completed')
  assert.match(wire,/^: ping\n\ndata:/)
  assert.doesNotMatch(wire,/metadata/)
  assert.equal(f.tokens(),finished)
  assert.equal(f.sent.length,1)
  assert.equal((await f.wallet()).debits.length,1)
})

for (const withUsage of [true,false]) {
  test('a broken stream with partial text cannot take the instant-release path, usage='+withUsage,async t=>{
    let before
    const f=await fixture(t,()=>new WorkerResponse('data: '+JSON.stringify({
      choices:[{index:0,delta:{content:'Partial'}}],
      ...(withUsage?{usage:{prompt_tokens:1000,completion_tokens:100}}:{})
    })+'\n\n',{headers:{'content-type':'text/event-stream'}}))
    f.beforeLookup(async ()=>{
      before=await f.wallet()
      if (!withUsage) await f.tick()
    })
    const record=await f.execute()
    assert.equal(f.sent.length,1)
    assert.equal(f.tokens(),'Partial')
    assert.notEqual(record.status,'completed')
    assert.deepEqual(f.calls.map(c=>c.method),['POST','GET'])
    assert.equal(f.calls[1].operation.retrySafe,undefined)
    assert.equal(f.calls[1].operation.answer,undefined)
    assert.equal(f.calls[1].operation.status,withUsage?'confirmed':'released')
    const [attempt] = await select('SELECT error_code,upstream_status,first_output_at FROM inference_attempts WHERE request_id=?',f.calls[1].operation.id)
    assert.equal(attempt.error_code,'stream_aborted')
    assert.equal(attempt.upstream_status,200)
    assert.ok(attempt.first_output_at>0)
    if (withUsage) assert.deepEqual(before,settled(1))
    else assert.ok(before.reserved_nano>0)
    await f.tick()
    assert.deepEqual(await f.wallet(),settled(withUsage?1:0))
  })
}

const picture = [{role:'user',content:[
  {type:'text',text:'image.png'},
  {type:'image_url',image_url:{url:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='}},
  {type:'text',text:'Что на картинке?'}
]}]
for (const id of [flash,'qwen4-35b','kimi-k3.1-pro']) {
  test('an unpriced failed '+id+' call releases the $1 wallet immediately without a new generation',async t=>{
    const delays=[]
    t.mock.method(require('node:timers/promises'),'setTimeout',async ms=>{delays.push(ms)})
    let route
    const f=await fixture(t,(_,i,host)=>{
      route=host
      return new WorkerResponse(null,{status:502})
    },undefined,undefined,id)
    const record = await f.execute(id===flash?picture:prompt)
    assert.equal(route,'dotex.chat',f.errors().join(' '))
    assert.equal(f.sent.length,1)
    if (id===flash) assert.match(JSON.stringify(f.sent[0].messages),/image_url/)
    assert.equal(f.calls[0].status,502)
    assert.deepEqual(f.calls.map(c=>c.method),['POST','GET'])
    assert.equal(f.calls[1].operation.status,'released')
    assert.equal(f.calls[1].operation.retrySafe,undefined)
    const [attempt] = await select('SELECT client_version,image_count,streamed,request_kind,upstream_status FROM inference_attempts WHERE request_id=?',f.calls[1].operation.id)
    assert.match(attempt.client_version,/^\d+(?:\.\d+){1,3}/)
    assert.deepEqual(attempt,{client_version:attempt.client_version,image_count:id===flash?1:0,streamed:1,request_kind:'chat',upstream_status:502})
    assert.match(f.errors().join(' '),/Ответ прервался/)
    assert.equal(record.pendingOperation,f.calls[0].key)
    assert.deepEqual(delays,[])
    assert.deepEqual(await f.wallet(),settled(0))
    await f.tick()
    assert.deepEqual(await f.wallet(),settled(0))
  })
}

test('a provider pause stops image-only routes before the hold while text on the other provider still works',async t=>{
  await run("INSERT INTO provider_outages(provider,adapter,opened_at) VALUES('dotex','dotex',?)",Date.now())
  t.after(()=>run("DELETE FROM provider_outages WHERE provider='dotex'"))
  const [before] = await select('SELECT count(*) n FROM billing_requests')
  const blocked = await fixture(t,()=>reply(finished),undefined,undefined,flash)
  await blocked.execute(picture)
  assert.equal(blocked.sent.length,0)
  assert.deepEqual(blocked.calls.map(c=>c.status),[503])
  assert.match(blocked.errors().join(' '),/изображениями.+списаний нет/)
  assert.deepEqual(await blocked.wallet(),settled(0))
  assert.deepEqual(await select('SELECT count(*) n FROM billing_requests'),[before])
  let host
  const text = await fixture(t,(_,i,h)=>{host=h;return reply(finished)},undefined,undefined,flash)
  await text.execute()
  assert.equal(text.sent.length,1)
  assert.notEqual(host,'dotex.chat')
  assert.equal(text.tokens(),finished)
})

test('while the first request is still in flight, only status reads reach the Worker',async t => {
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  let now=0, completed
  t.mock.method(performance,'now',()=>now)
  t.mock.method(require('node:timers/promises'),'setTimeout',async ms=>{
    now+=ms
    if (now>=90000) {
      finish.resolve()
      await completed
    }
  })
  const f=await fixture(t,async ()=>{
    started.resolve()
    await finish.promise
    return reply(finished)
  },undefined,async pending=>{
    completed=pending.then(response=>response.text())
    await Promise.race([started.promise,completed.then(()=>{throw Error('Request was not admitted')})])
    throw new TypeError('Connection reset after admission')
  })
  try {
    const record=await f.execute()
    assert.equal(record.status,'completed',f.errors().join(' '))
    assert.equal(f.sent.length,1)
    assert.equal(f.tokens(),finished)
    assert.equal(f.calls[1].operation.status,'reserved')
    assert.ok(f.calls.slice(1).every(c=>c.method==='GET' && c.key===f.calls[0].key))
    assert.equal(f.calls.at(-1).operation.status,'confirmed')
    assert.ok(f.events.some(e=>e.type==='operation_wait'))
    assert.deepEqual(await f.wallet(),settled(1))
  } finally {
    finish.resolve()
    await completed
  }
})

test('a 502 mentioning the context window cannot bypass paid-operation recovery',async t => {
  const f=await fixture(t,()=>reply(finished),({calls,response})=>calls.length===1
    ? Response.json({error:{message:'context length exceeded'}},{status:502}) : response)
  await f.execute(history)
  assert.deepEqual(f.errors(),[])
  assert.equal(f.tokens(),finished)
  assert.deepEqual(f.calls.map(c=>c.method),['POST','GET'])
  assert.deepEqual(await f.wallet(),settled(1))
})

for (const missing of ['summary','reply']) {
  test('completed '+missing+' is restored with missing usage even if the hold closes before recovery',async t => {
    const f=await fixture(t,(_,i)=>i===1 ? reply(missing==='summary'?summary:finished,false) : reply(finished),
      async ({calls,tick,response})=>{
        if (calls.length>1) return response
        if (missing==='reply') await tick()
        return new Response(null,{status:502})
      })
    const record = missing==='summary'?await f.execute(history,false,{maxHistoryMessages:2}):await f.execute()
    assert.equal(record.status,'completed',f.errors().join(' '))
    assert.equal(f.tokens(),finished)
    assert.equal(f.calls[1].operation.status,missing==='summary'?'reserved':'released')
    assert.deepEqual(f.calls.map(c=>c.method),missing==='summary'?['POST','GET','POST']:['POST','GET'])
    await f.tick()
    assert.deepEqual(await f.wallet(),settled(missing==='summary'?1:0))
  })
}

for (const followUp of [true,false]) {
  test('269 recorded tool calls, lost second summary chunk, follow-up='+followUp,async t => {
    let now=0, offline=true
    t.mock.method(performance,'now',()=>now)
    t.mock.method(require('node:timers/promises'),'setTimeout',async ms=>{now+=ms})
    const large = [{role:'user',content:'Inspect the repository'}]
    for (let i=0;i<269;i++) {
      const id='call_'+i
      large.push({role:'assistant',content:'',tool_calls:[{type:'function',id,function:{name:'read_file',arguments:JSON.stringify({path:'test-'+i+'.txt'})}}]},
        {role:'tool',name:'read_file',tool_call_id:id,content:'Observation '+i+' '+String(i).padStart(3,'0').repeat(380)})
    }
    const f=await fixture(t,(request,n)=>reply(request.tools ? finished : summary+' '+n),({calls,response})=>{
      if (offline && calls.length>=2) return new Response(null,{status:502})
      return response
    })
    // A virtual hour elapses in milliseconds. Offline GETs must not hit
    // the real-time workerd rate limiter while the client clock is mocked.
    f.beforeLookup(()=>{if(offline) throw new TypeError('offline')})
    const config={contextLength:65536}
    const record=await f.execute(large,false,config)
    assert.equal(record.status,'error',f.errors().join(' '))
    assert.equal(record.pendingOperation,f.calls[1]?.key)
    assert.ok(record.pendingSummary)
    assert.equal(Object.keys(record.compactionSummaries).length,1)
    assert.equal(f.sent.length,2)
    assert.equal(f.tokens(),'')
    assert.deepEqual(await f.wallet(),settled(2))
    offline=false
    const next=followUp ? [...large,{role:'user',content:'Write instructions to continue the task'}] : large
    const end=await f.execute(next,!followUp,config)
    assert.equal(end.status,'completed',f.errors().join(' '))
    assert.equal(f.tokens(),finished)
    const inputs=f.sent.slice(0,-1).map(request=>digest(JSON.stringify(request.messages)))
    assert.equal(new Set(inputs).size,inputs.length)
    assert.ok(f.calls.filter(c=>c.method==='GET').every(c=>c.key===record.pendingOperation))
    const result=JSON.stringify(f.sent.at(-1).messages)
    assert.match(result,/Private handoff/)
    assert.match(result,/Observation 268 /)
    if (followUp) assert.match(result,/Write instructions/)
    assert.deepEqual(await f.wallet(),settled(f.sent.length))
  })
}

test('a provider refusal with the real 30 second Retry-After can recover a lost replacement',async t => {
  const f = await fixture(t,(_,i)=>i === 1 ? WorkerResponse.json({error:{code:'restarting'}},{status:503}) : reply(finished),
    ({calls,response})=>calls.length===2 ? new Response(null,{status:502}) : response,undefined,flash)
  await f.execute(picture)
  assert.deepEqual(f.errors(),[])
  assert.equal(f.calls[0].status,503)
  assert.equal(f.tokens(),finished)
  assert.equal(f.sent.length,2)
  assert.deepEqual(f.calls.map(c=>c.method),['POST','POST','GET'])
  assert.notEqual(f.calls[1].key,f.calls[0].key)
  assert.equal(f.calls[1].key,f.calls[2].key)
  const wallet = await f.wallet()
  assert.equal(wallet.debits.length,1)
  assert.ok(wallet.debits[0]<0)
  assert.equal(wallet.balance_nano,credit+wallet.debits[0])
  assert.equal(wallet.reserved_nano,0)
})

test('recovery of an interrupted stream does not expose inline reasoning',async t => {
  const f = await fixture(t,()=>reply('<think>Private reasoning</think>'+finished),loseFirst)
  await f.execute()
  assert.deepEqual(f.errors(),[])
  assert.equal(f.tokens(),finished)
  assert.equal(f.sent.length,1)
  assert.deepEqual(await f.wallet(),settled(1))
})

test('an incomplete paid summary does not trigger a second silent charge',async t => {
  const f = await fixture(t,()=>reply('## Objective\nHalf',true,'length'))
  const record = await f.execute(history,false,{maxHistoryMessages:2})
  assert.equal(record.status,'error')
  assert.deepEqual(record.history,history)
  assert.equal(f.tokens(),'')
  assert.equal(f.sent.length,1)
  assert.deepEqual(await f.wallet(),settled(1))
})

test('multiple retries of a paid summary keep a single key before the answer is available',async t => {
  let now=0, offline=true
  t.mock.method(performance,'now',()=>now)
  t.mock.method(require('node:timers/promises'),'setTimeout',async ms=>{now+=ms})
  const f = await fixture(t,request=>reply(request.tools ? finished : summary),({response})=>{
    if (offline) return new Response(null,{status:502})
    return response
  })
  f.beforeLookup(()=>{if(offline) throw new TypeError('offline')})
  const config = {maxHistoryMessages:2}
  let next = history
  for (const content of ['Where is it?', 'Continue the work please']) {
    const record = await f.execute(next,false,config)
    assert.equal(record.pendingOperation,f.calls[0].key)
    assert.ok(record.pendingSummary)
    assert.equal(f.sent.length,1)
    assert.equal(f.tokens(),'')
    assert.deepEqual(await f.wallet(),settled(1))
    next = [...next,{role:'user',content}]
  }
  offline=false
  const record = await f.execute(next,false,config)
  assert.equal(record.status,'completed')
  assert.equal(f.tokens(),finished)
  assert.equal(f.sent.length,2)
  assert.equal(f.calls.filter(c=>c.method==='POST').length,2)
  assert.match(JSON.stringify(f.sent.at(-1).messages),/Where is it\?/)
  assert.match(JSON.stringify(f.sent.at(-1).messages),/Continue the work please/)
  assert.deepEqual(await f.wallet(),settled(2))
})

for (const kind of ['resubmit','reordered fields','typed again','different picture']) {
  test('a pending operation after restart, '+kind, async t => {
    let now=0, offline=true
    t.mock.method(performance,'now',()=>now)
    t.mock.method(require('node:timers/promises'),'setTimeout',async ms=>{now+=ms})
    const f = await fixture(t,()=>reply(finished),({response})=>{
      if (offline) return new Response(null,{status:502})
      return response
    },undefined,flash)
    f.beforeLookup(()=>{if(offline) throw new TypeError('offline')})
    const record=await f.execute(picture)
    assert.equal(f.sent.length,1)
    const firstWallet = await f.wallet()
    assert.equal(firstWallet.debits.length,1)
    assert.equal(record.pendingOperation,f.calls[0].key)
    assert.equal(f.tokens(),'')
    offline=false
    const copy = {content:structuredClone(picture[0].content),role:'user',name:undefined}
    if (kind==='different picture') copy.content[1].image_url.url = 'https://example.test/other.png'
    const next=await f.execute(kind==='resubmit' ? picture : kind==='reordered fields' ? [copy] : [...picture,copy])
    assert.equal(next.status,'completed',f.errors().join(' '))
    assert.equal(f.tokens(),finished)
    if (kind==='different picture') {
      assert.equal(f.sent.length,2)
      assert.notEqual(f.calls.at(-1).key,record.pendingOperation)
      assert.equal((await f.wallet()).debits.length,2)
      return
    }
    assert.equal(f.sent.length,1)
    assert.equal(f.calls.at(-1).key,record.pendingOperation)
    assert.deepEqual(await f.wallet(),firstWallet)
  })
}

test('a saved answer with no usage is readable during the hold and release is idempotent',async t => {
  const f = await fixture(t,()=>reply(finished,false),loseFirst)
  await f.execute()
  assert.deepEqual(f.errors(),[])
  assert.equal(f.tokens(),finished)
  assert.equal(f.sent.length,1)
  assert.equal(f.calls[1].operation.status,'reserved')
  assert.ok((await f.wallet()).reserved_nano > 0)
  assert.equal((await f.wallet()).balance_nano,credit)
  await f.tick()
  await f.tick()
  assert.deepEqual(await f.wallet(),settled(0))
})

test('an ambiguous upstream failure closes at zero and is never automatically repeated',async t => {
  const f = await fixture(t,()=>new WorkerResponse(null,{status:502}),async ({call,tick,response})=>{
    if (call.method === 'POST') await tick()
    return response
  })
  await f.execute()
  assert.equal(f.sent.length,1)
  assert.deepEqual(f.calls.map(c=>c.method),['POST','GET'])
  assert.equal(f.calls[1].operation.status,'released')
  assert.equal(f.calls[1].operation.retrySafe,undefined)
  assert.match(f.errors().join(' '),/Ответ прервался/)
  assert.deepEqual(await f.wallet(),settled(0))
})

for (const mode of ['resume','resubmit','typed again']) {
  test('a settled zero-debit interruption needs only one user action on '+mode,async t=>{
    const f=await fixture(t,(_,i)=>i===1
      ? new WorkerResponse('data: {"choices":[{"index":0,"delta":{"content":"Partial"}}]}\n\n',
          {headers:{'content-type':'text/event-stream'}})
      : reply(finished))
    f.beforeLookup(f.tick)
    const first=await f.execute()
    assert.equal(first.pendingOperation,f.calls[0].key)
    assert.equal(f.calls[1].operation.next_action,'ask_before_retry')
    assert.deepEqual(await f.wallet(),settled(0))

    const messages=mode==='typed again' ? [...prompt,...prompt] : prompt
    assert.equal(first.partialText,'Partial')
    assert.equal(f.sent.length,1)
    const end=await f.execute(messages,mode==='resume')
    assert.equal(f.events.some(e=>e.type==='question_request'),false)
    assert.equal(end.status,'completed',f.errors().join(' '))
    assert.equal(f.tokens(),'Partial'+finished)
    assert.equal(f.sent.length,2)
    assert.ok(f.calls.slice(1,-1).every(c=>c.method==='GET' && c.key===first.pendingOperation))
    assert.notEqual(f.calls.at(-1).key,first.pendingOperation)
    assert.deepEqual(await f.wallet(),settled(1))
  })
}

test('turn-v2 waits for a verified zero-token 503 receipt before replacing the request once',async t=>{
  let now=0, lookups=0, receipts=0
  t.mock.method(performance,'now',()=>now)
  t.mock.method(require('node:timers/promises'),'setTimeout',async ms=>{now+=ms})
  const id=randomUUID()
  usagePage=()=>{
    receipts++
    return [{id,inputTokens:'0',cachedTokens:'0',outputTokens:'0',costNanocredits:'0',debitedNanocredits:'0'}]
  }
  t.after(()=>{usagePage=undefined})
  const f=await fixture(t,(_,i)=>i===1
    ? new WorkerResponse(null,{status:503,headers:{'x-compute-cheap-request-id':id}})
    : reply(finished),undefined,undefined,flash,true)
  f.beforeLookup(async ()=>{
    if (++lookups!==2) return
    assert.equal(f.sent.length,1)
    await run('UPDATE inference_reconcile_queue SET due_at=0 WHERE attempt_id IN (SELECT id FROM inference_attempts WHERE provider_call_id=?)',id)
    await (await mf.getWorker()).scheduled({cron:'* * * * *'})
  })
  const record=await f.execute()
  assert.equal(receipts,1)
  assert.equal(record.status,'completed',f.errors().join(' '))
  assert.equal(f.tokens(),finished)
  assert.equal(f.sent.length,2)
  assert.deepEqual(f.calls.map(c=>c.method),['POST','GET','GET','POST'])
  assert.equal(f.calls[1].operation.retrySafe,undefined)
  assert.equal(f.calls[2].operation.retrySafe,true)
  assert.equal(f.calls[2].operation.charge_nano,0)
  assert.notEqual(f.calls[0].key,f.calls[3].key)
  const wallet=await f.wallet()
  assert.equal(wallet.debits.length,1)
  assert.ok(wallet.debits[0]<0)
  assert.equal(wallet.reserved_nano,0)
})

test('an explicit refusal lost in transit permits one replacement and only one debit',async t => {
  const waits = []
  t.mock.method(require('node:timers/promises'),'setTimeout',async ms=>{waits.push(ms)})
  const f = await fixture(t,(_,i)=>i === 1 ? new WorkerResponse(null,{status:429}) : reply(finished),loseFirst)
  await f.execute()
  assert.deepEqual(f.errors(),[])
  assert.equal(f.tokens(),finished)
  assert.equal(f.sent.length,2)
  assert.deepEqual(f.calls.map(c=>c.method),['POST','GET','POST'])
  assert.equal(f.calls[1].operation.retrySafe,true)
  assert.ok(f.calls[1].operation.retryAfterMs>0)
  assert.deepEqual(waits,[f.calls[1].operation.retryAfterMs])
  assert.notEqual(f.calls[2].key,f.calls[0].key)
  assert.deepEqual(await f.wallet(),settled(1))
})

for (const followUp of [false,true]) {
  test('a restarted summary is recovered once, follow-up='+followUp,async t => {
    let now = 0, offline = true
    t.mock.method(performance,'now',()=>now)
    t.mock.method(require('node:timers/promises'),'setTimeout',async ms=>{now+=ms})
    const f = await fixture(t,request=>reply(request.tools ? finished : summary),({response})=>{
      if (offline) return new Response(null,{status:502})
      return response
    })
    f.beforeLookup(()=>{if(offline) throw new TypeError('offline')})
    const config = {maxHistoryMessages:2}
    const record = await f.execute(history,false,config)
    assert.equal(record.status,'error')
    assert.ok(record.pendingSummary)
    assert.equal(record.pendingOperation,f.calls[0].key)
    assert.equal(f.sent.length,1)
    assert.equal(f.tokens(),'')
    assert.deepEqual(await f.wallet(),settled(1))
    offline = false
    const next = followUp ? [...history,{role:'user',content:'Write instructions to continue the task'}] : history
    const end = await f.execute(next,!followUp,config)
    assert.equal(end.status,'completed',f.errors().join(' '))
    assert.equal(f.tokens(),finished)
    assert.equal(f.sent.length,2)
    assert.match(JSON.stringify(f.sent.at(-1).messages),/Private handoff/)
    if (followUp) assert.match(JSON.stringify(f.sent.at(-1).messages),/Write instructions/)
    assert.equal(f.calls.filter(c=>c.method==='POST').length,2)
    assert.ok(f.calls.slice(1,-1).every(c=>c.method==='GET' && c.key===f.calls[0].key))
    assert.deepEqual(await f.wallet(),settled(2))
  })
}


test('pausing before token one, preview and manual resume leave exactly one debit',async t=>{
  const f=await fixture(t,()=>reply(finished),undefined,undefined,model,true)
  const setBalance=amount=>run('UPDATE wallets SET balance_nano=? WHERE account=?',amount,f.account)
  await setBalance(1)
  const paused=await f.execute(prompt)
  assert.equal(f.sent.length,0)
  assert.equal(f.events.find(e=>e.type==='error')?.fundingPaused,true)
  assert.ok(paused.fundingPause)
  assert.equal(f.journal.isResumable(paused),true)
  const quote=async(body=paused.fundingPause.payload)=>{
    const r=await f.requestTransport(origin+'/api/code/quote',{method:'POST',
      headers:{'content-type':'application/json'},body})
    assert.equal(r.status,200)
    return r.json()
  }
  assert.equal((await quote()).decision,'exhausted')
  const expired=JSON.parse(paused.fundingPause.full ?? paused.fundingPause.payload)
  delete expired.zipply_cache
  expired.messages.push({role:'user',content:[{type:'image_url',image_url:{url:'zipply-cache:00000000-0000-0000-0000-000000000000'}}]})
  assert.equal((await quote(JSON.stringify(expired))).decision,'exhausted')
  await setBalance(credit)
  const ready=await quote()
  assert.equal(ready.decision,'ready')
  assert.deepEqual(await f.wallet(),settled(0))
  assert.equal(f.sent.length,0)
  const resumed=await f.execute(prompt,true)
  assert.equal(resumed.fundingPause,undefined)
  assert.equal(f.sent.length,1)
  assert.equal(f.sent[0].max_tokens??f.sent[0].max_completion_tokens,ready.output)
  assert.equal(f.tokens(),finished)
  assert.deepEqual(await f.wallet(),settled(1))
})
