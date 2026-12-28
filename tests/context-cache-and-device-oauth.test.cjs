const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const fs = require('node:fs/promises')
const os = require('node:os')

function load(file) {
  const built = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('media references isolate accounts and hosts and share uploads across live consumers', async () => {
  const { replaceInlineImagesWithCacheRefs: convert } = load('src/main/agent/services/chat/zipplyContextCache.ts')
  const state = { sessions: new Map(), mediaBySha: new Map([['old', { expiresAt: 0, ref: 'expired' }]]) }
  const part = { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'a'.repeat(8192) } }
  let count = 0
  const upload = async (_, { signal }) => {
    const ref = 'zipply-cache:' + ++count
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(!signal.aborted)
    return Response.json({ ref })
  }
  const get = async (account, host, signal) => {
    const result = await convert([{ role: 'user', content: [part, part] }], host, upload, {}, signal, state, account)
    return result[0].content.map(p => p.image_url.url)
  }
  const controller = new AbortController()
  const first = get('a', 'one', controller.signal)
  const second = get('a', 'one')
  controller.abort()
  assert.equal((await first)[0], part.image_url.url)
  assert.deepEqual(await second, ['zipply-cache:1', 'zipply-cache:1'])
  assert.equal((await get('a', 'one'))[0], 'zipply-cache:1')
  assert.equal((await get('a', 'two'))[0], 'zipply-cache:2')
  assert.equal((await get('b', 'two'))[0], 'zipply-cache:3')
  assert.equal(state.mediaBySha.has('old'), false)
})

test('zipplyContextCache sends full once, switches to delta omitting tools, and recovers on 409 cache_miss', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  const { clearZipplyContextCache } = load('src/main/agent/services/chat/zipplyContextCache.ts')
  clearZipplyContextCache()

  const sentBodies = []
  let call = 0
  const transport = async (_url, init) => {
    call++
    const body = JSON.parse(init.body)
    sentBodies.push(body)
    if (call === 3) {
      return Response.json({ error: { code: 'cache_miss' } }, { status: 409 })
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }]
      }),
      {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-zipply-cache-hash': `hash-${call}`,
          'x-zipply-cache-count': String(call === 1 ? 1 : 3),
          'x-zipply-cache-expires-at': String(Date.now() + 72 * 3_600_000)
        }
      }
    )
  }

  const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }]
  const cfg = {
    authMode: 'zipply',
    baseUrl: 'https://api.zipply.my/api/code',
    apiKey: 'zpa_test',
    model: 'anthropic/claude-sonnet-4',
    sessionId: 'cache-test-sess',
    stream: false,
    requestTransport: transport
  }

  await ChatService.chat(cfg, [{ role: 'user', content: 'first' }], tools)
  assert.equal(sentBodies[0].zipply_cache.mode, 'full')
  assert.equal(sentBodies[0].tools.length, 1)
  assert.equal(sentBodies[0].messages.length, 1)

  await ChatService.chat(
    cfg,
    [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'second' }
    ],
    tools
  )
  assert.equal(sentBodies[1].zipply_cache.mode, 'delta')
  assert.equal(sentBodies[1].tools, undefined)
  assert.equal(sentBodies[1].messages.length, 2)

  // Next delta hits 409 cache_miss -> transparently retries full!
  await ChatService.chat(
    cfg,
    [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'second' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'third' }
    ],
    tools
  )
  assert.equal(sentBodies[2].zipply_cache.mode, 'delta')
  assert.equal(sentBodies[3].zipply_cache.mode, 'full')
  assert.equal(sentBodies[3].messages.length, 5)
  assert.equal(sentBodies[3].tools.length, 1)
})

test('ZipplyAuthService.startDeviceSignIn polls pending code and stores OAuth tokens', async () => {
  const { ZipplyAuthService } = load('src/main/services/ZipplyAuthService.ts')
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-device-auth-'))
  const store = new Map()
  let openedUrl = ''
  let polls = 0

  try {
    const service = new ZipplyAuthService({
      userDataDir,
      secrets: { get: k => store.get(k) || '', set: (k, v) => store.set(k, v) },
      storage: { get: k => store.get('s:' + k) || '', set: (k, v) => store.set('s:' + k, v) },
      openExternal: async url => { openedUrl = url },
      apiBaseUrl: 'https://api.zipply.test',
      fetchFn: async url => {
        const u = String(url)
        if (u.endsWith('/api/oauth/device/code')) {
          return Response.json({
            device_code: 'zpd_123456',
            user_code: 'ABCD-2345',
            verification_uri_complete: 'https://web.zipply.test/#device?code=ABCD-2345',
            expires_in: 600,
            interval: 2
          })
        }
        if (u.endsWith('/api/oauth/device/token')) {
          polls++
          if (polls === 1) throw Object.assign(new Error('slow network'), {name:'TimeoutError'})
          if (polls === 2) return Response.json({ error: 'authorization_pending' }, { status: 400 })
          return Response.json({
            access_token: 'zpa_' + 'A'.repeat(43),
            refresh_token: 'zpr_' + 'B'.repeat(43),
            expires_in: 3600,
            scope: 'profile:read limits:read code:api'
          })
        }
        if (u.endsWith('/api/auth/me')) return Response.json({ id: 'u1', email: 'dev@zipply.test' })
        if (u.endsWith('/api/code/models')) return Response.json({ data: [] })
        return new Response('Not Found', { status: 404 })
      }
    })
    const state = await service.startDeviceSignIn()
    assert.equal(openedUrl, 'https://web.zipply.test/#device?code=ABCD-2345')
    assert.equal(polls, 3)
    assert.equal(state.authMode, 'zipply')
    assert.equal(state.sessionStatus, 'authenticated')
    assert.equal(state.deviceFlow, null)
    service.dispose()
  } finally {
    await fs.rm(userDataDir, { recursive: true, force: true })
  }
})

test('balance sends one managed POST per generation without a budget or payment dialog', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  const seen = []
  let prompts = 0
  const config = {
    authMode: 'zipply', model: 'test', baseUrl: 'https://example.test/api/code',
    billing: { id: 'run_interactive', source: 'balance' },
    askUser: async () => { prompts++ },
    requestTransport: async (url, init) => {
      assert.equal(url, config.baseUrl + '/task/chat/completions')
      const headers = new Headers(init.headers)
      assert.equal(headers.get('x-zipply-task'), 'auto:run_interactive')
      assert.equal(headers.get('x-zipply-budget'), 'auto')
      assert.equal(headers.get('x-zipply-wallet'), 'balance')
      seen.push(headers.get('idempotency-key'))
      return Response.json({choices:[{message:{content:'ok'},finish_reason:'stop'}]})
    }
  }
  for (let n=0; n<2; n++) {
    const result = await ChatService.chat(config, [{role:'user',content:'hi'}])
    assert.equal(result.content, 'ok')
  }
  assert.equal(prompts, 0)
  assert.equal(seen.length, 2)
  assert.equal(new Set(seen).size, 2)
  assert.ok(seen.every(Boolean))
})

test('a refused payment cannot prompt the user or retry the POST', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  for (const source of ['balance','plan','overage:account']) {
    let calls = 0, prompts = 0
    const config = {
      authMode:'zipply', model:'test', baseUrl:'https://example.test/api/code',
      billing:{id:'run_interactive', source}, retryBaseDelayMs:0, maxAttempts:3,
      askUser:async () => { prompts++ },
      requestTransport:async (_,init) => {
        calls++
        assert.equal(new Headers(init.headers).get('x-zipply-wallet'),source === 'plan' ? null : source)
        return Response.json({error:{code:'wallet_approval_required',wallet:20200000}}, {status:402})
      }
    }
    await assert.rejects(ChatService.chat(config,[{role:'user',content:'hi'}]), /402/)
    assert.equal(calls,1)
    assert.equal(prompts,0)
  }
})

test('partial stream recovers only missing visible text and never replays tools',async()=>{
  const {ChatService}=load('src/main/agent/services/ChatService.ts')
  const chunks=[]
  const calls=[]
  const cfg={authMode:'zipply',model:'test',baseUrl:'https://example.test/api/code',
    billing: {id:'test-task', source:'balance'},
    requestTransport:async(url,init)=>{
      calls.push(init.method)
      if(init.method==='GET')return Response.json({status:'confirmed',answer:'Hello there'})
      const event={choices:[{delta:{content:'Hello'}}]}
      return new Response('data: '+JSON.stringify(event)+'\n\n',{headers:{'content-type':'text/event-stream'}})
    }}
  const result=await ChatService.chat(cfg,[{role:'user',content:'hi'}],undefined,t=>chunks.push(t))
  assert.equal(result.content,'Hello there')
  assert.deepEqual(result.toolCalls,[])
  assert.equal(chunks.join(''),'Hello there')
  assert.deepEqual(calls,['POST','GET'])
})

test('model warnings distinguish expensive plans, insufficient funds, shorter answers', () => {
  const { modelAdvice } = load('src/shared/modelQuote.ts')
  const base = { included:true, hasPlan:true, available:100000000, allowance:100000000, cash:0,
    reference:5000000, minimum:1000000, total:10000000, plan:10000000, wallet:0, minWallet:0 }
  const advice = patch => modelAdvice({...base,...patch},true)
  assert.equal(advice({}), '')
  assert.match(advice({reference:20000000}), /дорогая для вашего тарифа/)
  assert.match(advice({available:30000000}), /следующие шаги/)
  const short = advice({available:5000000, plan:5000000, wallet:5000000})
  assert.match(short, /остановиться раньше/)
  assert.doesNotMatch(short, /даже на короткий/)
  const low = {available:0, plan:0, minWallet:1000000, wallet:10000000}
  assert.match(advice(low), /не хватит даже на короткий.*прочитать переписку.*кратко/)
  assert.match(advice({...low,cash:10000000}), /доплата.*настройку/)
  assert.match(advice({...low,included:false,cash:10000000}), /не входит в тариф/)
  assert.doesNotMatch(modelAdvice({...base,...low},false), /переписку|кратко/)
})

test('handoff pricing counts UTF-8 bytes of the draft without changing history', () => {
  const { historySize } = load('src/renderer/src/model-handoff.ts')
  const history = Object.freeze([{role:'user', content:'привет'}])
  assert.equal(historySize(history, 'Да👍'), Buffer.byteLength(JSON.stringify(history)+'Да👍'))
})

test('expired or missing cache metadata cannot renew a stale prefix for 72 hours',()=>{
  const cache=load('src/main/agent/services/chat/zipplyContextCache.ts')
  const args={sessionKey:'s',sessionId:'s',messages:[{role:'user',content:'test'}]}
  const full=cache.buildZipplyCacheEnvelope(args)
  const record=headers=>cache.recordZipplyCacheResponse('s','s',new Headers(headers),full.nextLocalPrefixHash,full.nextToolsHash)
  const valid={'x-zipply-cache-hash':'hash','x-zipply-cache-count':'1'}
  for(const stale of [{...valid,'x-zipply-cache-expires-at':String(Date.now()-1)},{}]){
    record(valid)
    assert.equal(cache.buildZipplyCacheEnvelope(args).mode,'delta')
    record(stale)
    assert.equal(cache.buildZipplyCacheEnvelope(args).mode,'full')
  }
})

test('502 after a cached round with released hold never retransmits the paid POST',async()=>{
  const {ChatService}=load('src/main/agent/services/ChatService.ts')
  const calls=[]
  const cfg={authMode:'zipply',model:'test',baseUrl:'https://example.test/api/code',
    billing: {id:'test-task', source:'balance'},retryBaseDelayMs:0,maxAttempts:3,
    sessionId:'cached-retry',stream:false,
    requestTransport:async(url,init)=>{
      calls.push(init.method)
      if(init.method==='GET')return Response.json({status:'released'})
      if(calls.length===1)return Response.json({choices:[{message:{content:'ok'},finish_reason:'stop'}]},
        {headers:{'x-zipply-cache-hash':'hash','x-zipply-cache-count':'1'}})
      assert.equal(JSON.parse(init.body).zipply_cache.mode,'delta')
      return Response.json({error:{code:'upstream_error'}},{status:502})
    }}
  const first=[{role:'user',content:'hi'}]
  await ChatService.chat(cfg,first)
  await assert.rejects(ChatService.chat(cfg,[...first,{role:'assistant',content:'ok'},{role:'user',content:'more'}]),/Резерв снят/)
  assert.deepEqual(calls,['POST','POST','GET'])
})

test('a late operation row recovers the paid response without a second POST', async () => {
  const {ChatService}=load('src/main/agent/services/ChatService.ts')
  const seen=[]
  const cfg={authMode:'zipply',model:'test',baseUrl:'https://example.test/api/code',
    billing:{id:'test-task',source:'balance'},retryBaseDelayMs:0,maxAttempts:3,
    requestTransport:async(_url,init)=>{
      seen.push(init.method)
      if(init.method==='GET') {
        if (seen.length===2) return Response.json({error:{code:'operation_not_found'}},{status:404})
        if (seen.length===3) return Response.json({error:{code:'temporarily_unavailable'}},{status:503})
        return Response.json({status:'confirmed',answer:'Recovered'})
      }
      throw new TypeError('fetch failed')
    }}
  const result=await ChatService.chat(cfg,[{role:'user',content:'hi'}])
  assert.equal(result.content,'Recovered')
  assert.deepEqual(seen,['POST','GET','GET','GET'])
})

test('a known operation survives the old polling limit, replica lag and a dropped connection', async t => {
  const waits = []
  t.mock.method(require('node:timers/promises'), 'setTimeout', async ms => { waits.push(ms) })
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  const calls = []
  const result = await ChatService.chat({
    authMode: 'zipply', model: 'test', baseUrl: 'https://example.test/api/code',
    billing: { id: 'test', source: 'balance' },
    requestTransport: async (_, init) => {
      calls.push([init.method, new Headers(init.headers).get('idempotency-key')])
      if (init.method === 'POST') return new Response('Bad gateway', { status: 502 })
      if (calls.length === 7) return new Response(null, { status: 404 })
      if (calls.length === 8) throw new TypeError('fetch failed')
      if (calls.length === 9) return Response.json({ status: 'confirmed', answer: 'Recovered' })
      return Response.json({ status: 'reserved' })
    }
  }, [{ role: 'user', content: 'hello' }])
  assert.equal(result.content, 'Recovered')
  assert.ok(waits.reduce((sum, ms) => sum + ms, 0) > 27000)
  assert.ok(calls[0][1])
  assert.deepEqual(calls, ['POST', ...Array(8).fill('GET')].map(method => [method, calls[0][1]]))
})

test('a final 404 cannot erase pending status or the original transport failure', async t => {
  t.mock.method(require('node:timers/promises'), 'setTimeout', async () => {})
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  const original = new TypeError('fetch failed')
  let polls = 0
  await assert.rejects(ChatService.chat({
    authMode: 'zipply', model: 'test', baseUrl: 'https://example.test/api/code',
    requestTransport: async (_, init) => {
      if (init.method === 'POST') throw original
      return ++polls === 1 ? Response.json({ status: 'pending' }) : new Response(null, { status: 404 })
    }
  }, [{ role: 'user', content: 'hello' }]), error =>
    error.cause === original && /Проверка статуса остановлена/.test(error.message))
  assert.ok(polls > 6 && polls <= 14)
})

test('cancellation interrupts recovery backoff before the next lookup', async () => {
  const { checkOperation } = load('src/main/services/operationStatus.ts')
  const controller = new AbortController()
  let calls = 0
  const pending = checkOperation(async () => {
    calls++
    setImmediate(() => controller.abort())
    return Response.json({ status: 'pending' })
  }, 'https://example.test', 'key', controller.signal, [0, 1000])
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(calls, 1)
})

test('unresolved operations report a stopped status check without replaying the request', async () => {
  const { checkOperation } = load('src/main/services/operationStatus.ts')
  for (const status of ['pending', 'reserved']) {
    const calls = []
    await assert.rejects(checkOperation(async (_, init) => {
      calls.push([init.method, init.headers['Idempotency-Key']])
      return Response.json({ status })
    }, 'https://example.test/api/code', 'original', new AbortController().signal, [0, 0]),
    /Проверка статуса остановлена\. Повторный запрос не отправлен/)
    assert.deepEqual(calls, [['GET', 'original'], ['GET', 'original']])
  }
})

test('missing operation lookup stays read-only and can be cancelled', async () => {
  const {checkOperation}=load('src/main/services/operationStatus.ts')
  const methods=[]
  const result=await checkOperation(async (_,init)=>{
    methods.push(init.method)
    return Response.json({error:{code:'operation_not_found'}},{status:404})
  },'https://example.test/api/code','key',new AbortController().signal,[0,0,0])
  assert.equal(result,undefined)
  assert.deepEqual(methods,['GET','GET','GET'])
})

test('gateway 429 retries after admission refusal without checking a nonexistent operation',async()=>{
  const {ChatService}=load('src/main/agent/services/ChatService.ts')
  const seen=[]
  const cfg={authMode:'zipply',model:'test',baseUrl:'https://example.test/api/code',
    billing: {id:'test-task', source:'balance'},retryBaseDelayMs:0,maxAttempts:2,stream:false,
    requestTransport:async(_url,init)=>{
      seen.push(init.method)
      if(seen.length===1)return Response.json({error:{code:'rate_limit'}},{status:429,headers:{'retry-after':'0'}})
      return Response.json({choices:[{message:{content:'ok'},finish_reason:'stop'}]})
    }}
  const result=await ChatService.chat(cfg,[{role:'user',content:'hi'}])
  assert.equal(result.content,'ok')
  assert.deepEqual(seen,['POST','POST'])
})

test('background calls without a task cap also check status before any replay', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  const seen = []
  await assert.rejects(ChatService.chat({
    authMode: 'zipply', model: 'test', baseUrl: 'https://example.test/api/code',
    backgroundRequest: true, retryBaseDelayMs: 0, maxAttempts: 2,
    requestTransport: async (_, init) => {
      seen.push(init.method)
      if (init.method === 'GET') return Response.json({status:'confirmed'})
      throw new TypeError('fetch failed')
    }
  }, [{role:'user', content:'hi'}]), /уже оплачен/)
  assert.deepEqual(seen, ['POST','GET'])
})

test('failed media upload falls back to one generation with inline data', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  const seen = []
  const image = 'data:image/png;base64,' + 'b'.repeat(8192)
  const result = await ChatService.chat({
    authMode: 'zipply', model:'test', baseUrl:'https://example.test/api/code', stream:false,
    sessionId:'media-fallback', retryBaseDelayMs:0, maxAttempts:2,
    billing: {id:'media-task', source:'balance'},
    requestTransport: async (url, init) => {
      seen.push(new URL(url).pathname)
      if (url.endsWith('/cache/media')) throw new TypeError('fetch failed')
      assert.ok(init.body.includes(image))
      return Response.json({choices:[{message:{content:'ok'},finish_reason:'stop'}]})
    }
  }, [{role:'user', content:[{type:'image_url',image_url:{url:image}}]}])
  assert.equal(result.content, 'ok')
  assert.deepEqual(seen, ['/api/code/cache/media','/api/code/task/chat/completions'])
})

test('only an unresolved generation stays in the journal for recovery after restart', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  for (const [status, code] of [[402, 'task_budget_exceeded'], [404, 'model_not_found'],
    [429, 'rate_limit'], [409, 'funds_in_use'], [503, 'provider_unavailable']]) {
    const journal = [], methods = []
    const cfg = {
      authMode:'zipply', model:'test', baseUrl:'https://example.test/api/code',
      billing: {id:'journal-test', source:'balance'}, maxAttempts:1, retryBaseDelayMs:0,
      trackOperation:async key => journal.push(key),
      requestTransport:async (_, init) => {
        methods.push(init.method)
        assert.equal(journal.at(-1), new Headers(init.headers).get('idempotency-key'))
        return Response.json({error:{code}}, {status})
      }
    }
    await assert.rejects(ChatService.chat(cfg, [{role:'user', content:'hi'}]))
    assert.deepEqual(methods, ['POST'], code)
    assert.equal(journal.length, 2, code)
    assert.equal(journal.at(-1), null, code)
  }
})

test('gateway status errors do not restart polling or count as generation retries', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  const seen = [], journal = [], retries = []
  const cfg = {
    authMode:'zipply', model:'test', baseUrl:'https://example.test/api/code',
    billing: {id:'journal-test', source:'balance'}, maxAttempts:5, retryBaseDelayMs:0,
    trackOperation:async key => journal.push(key),
    requestTransport:async (_, init) => {
      seen.push(init.method)
      if (init.method === 'GET') return Response.json({status:'disputed'})
      throw new TypeError('fetch failed')
    }
  }
  await assert.rejects(ChatService.chat(cfg, [{role:'user', content:'hi'}],
    undefined, undefined, undefined, undefined, undefined, retry => retries.push(retry)), /сверки/)
  assert.deepEqual(seen, ['POST', 'GET'])
  assert.deepEqual(retries, [])
  assert.equal(journal.length, 1)
  assert.ok(journal[0])
})

test('journal covers only the generation, excluding media uploads', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  const journal = [], events = []
  const cfg = {
    authMode:'zipply', model:'test', baseUrl:'https://example.test/api/code',
    billing: {id:'journal-test', source:'balance'}, sessionId:'journal-test', stream:false,
    trackOperation:async key => journal.push(key),
    requestTransport:async (url, init) => {
      if (url.endsWith('/cache/media')) {
        events.push('media')
        assert.equal(journal.length, 0)
        return Response.json({ref:'zipply-cache:media'})
      }
      events.push('post')
      const headers = new Headers(init.headers)
      assert.equal(journal.at(-1), headers.get('idempotency-key'))
      assert.equal(headers.get('x-zipply-wallet'), 'balance')
      return Response.json({choices:[{message:{content:'ok'},finish_reason:'stop'}]})
    }
  }
  const image = 'data:image/png;base64,' + 'g'.repeat(8192)
  const result = await ChatService.chat(cfg, [{role:'user', content:[{type:'image_url', image_url:{url:image}}]}])
  assert.equal(result.content, 'ok')
  assert.deepEqual(events, ['media', 'post'])
  assert.deepEqual(journal, [journal[0]])
  assert.ok(journal[0])
})

test('failed journal writes prevent the generation from reaching the transport', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  let writes = 0, calls = 0
  await assert.rejects(ChatService.chat({
    authMode:'zipply', model:'test', retryBaseDelayMs:0, maxAttempts:3,
    trackOperation:async () => { writes++; throw new Error('disk full') },
    requestTransport:async () => { calls++; throw new Error('unexpected network') }
  }, [{role:'user', content:'hi'}]), /сохранить состояние/)
  assert.equal(writes, 1)
  assert.equal(calls, 0)
})

test('ambiguous long 503 keeps its key even though Retry-After prevents automatic retry', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  const journal = [], seen = []
  await assert.rejects(ChatService.chat({
    authMode:'zipply', model:'test', retryBaseDelayMs:0, maxAttempts:3,
    trackOperation:async key => journal.push(key),
    requestTransport:async (_,init) => {
      seen.push(init.method)
      return new Response('unavailable',{status:503,headers:{'retry-after':'300'}})
    }
  }, [{role:'user', content:'hi'}]), /503/)
  assert.equal(journal.length, 1)
  assert.ok(journal[0])
  assert.deepEqual(seen, ['POST'])
})

test('managed SSE parse errors recover only text beyond the visible prefix', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  for (const answer of ['Hello world', 'Different answer']) {
    const methods = [], chunks = []
    const result = ChatService.chat({
      authMode: 'zipply', model: 'test', retryBaseDelayMs: 0,
      billing: {id:'prefix', source:'balance'},
      requestTransport: async (_, init) => {
        methods.push(init.method)
        if (init.method === 'GET') return Response.json({status:'confirmed',answer})
        return new Response('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\ndata: invalid\n\n')
      }
    }, [], undefined, text => chunks.push(text))
    if (answer === 'Hello world') {
      assert.equal((await result).content, answer)
      assert.deepEqual(chunks, ['Hello', ' world'])
    } else {
      await assert.rejects(result, /Повреждён/)
      assert.deepEqual(chunks, ['Hello'])
    }
    assert.deepEqual(methods, ['POST','GET'])
  }
})

test('first text latency excludes overlapping user decisions only once', () => {
  const { TurnTiming } = load('src/shared/turnTiming.ts')
  let now = 100
  const timing = new TurnTiming(() => now)
  now += 50
  timing.waiting(true)
  now += 1000
  timing.waiting(true)
  now += 2500
  assert.deepEqual(timing.sample(), {ms:50,approvalMs:3500})
  timing.waiting(false)
  now += 300
  assert.deepEqual(timing.sample(), {ms:350,approvalMs:3500})
})

test('task outcome uses the actual v1 code, never guesses a budget refusal from 402 alone', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  const { runOutcome } = load('src/main/agent/core/runTelemetry.ts')
  for (const [code, outcome] of [
    ['insufficient_balance',5], ['context_budget_exceeded',5],
    ['task_budget_exceeded',4], ['unknown_payment_error',0]
  ]) {
    await assert.rejects(ChatService.chat({
      authMode:'zipply', model:'test', retryBaseDelayMs:0,
      requestTransport: async () => Response.json({error:{code,message:code.replaceAll('_',' ')}}, {status:402})
    }, []), error => {
      assert.equal(error.status,402)
      assert.equal(runOutcome('error',error.message,error),outcome)
      return true
    })
  }
})

test('only an explicit stop marks a manual cancellation and the first abort wins', () => {
  const { runOutcome, stopByUser, RENDERER_INTERRUPTED } = load('src/main/agent/core/runTelemetry.ts')
  const outcome = c => runOutcome('cancelled', '', undefined, c.signal)
  const click = new AbortController()
  stopByUser(click)
  assert.equal(click.signal.reason.name, 'AbortError')
  assert.equal(outcome(click), 9)
  const closed = new AbortController()
  closed.abort(RENDERER_INTERRUPTED)
  stopByUser(closed)
  assert.equal(outcome(closed), 10)
  const replaced = new AbortController()
  replaced.abort()
  assert.equal(outcome(replaced), 0)
  assert.equal(runOutcome('error', '', undefined, click.signal), 0)
  assert.deepEqual(['limit_rounds','limit_tokens','limit_time','no_progress','incomplete']
    .map(reason => runOutcome(reason, '')), [11,12,13,14,15])
})

test('terminal limits require an exact machine code and keep provider failures separate', () => {
  const { runOutcome } = load('src/main/agent/core/runTelemetry.ts')
  const outcome = (status,code) => runOutcome('error','', {status,code})
  assert.equal(outcome(429,'quota_exhausted'),16)
  assert.equal(outcome(429,'rate_limit_exceeded'),17)
  assert.equal(outcome(413,'context_length_exceeded'),18)
  assert.equal(outcome(429,'provider_rate_limit'),19)
  assert.equal(outcome(429,'unknown'),0)
  assert.equal(outcome(503,'quota_exhausted'),0)
})

test('automatic balance recovery reads the original generation key after a lost response without paying again', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  const operations = []
  const answer = await ChatService.chat({
    authMode: 'zipply', model: 'test', baseUrl: 'https://example.test/api/code',
    billing: { id:'run_interactive', source:'balance' }, retryBaseDelayMs:0, maxAttempts:2,
    requestTransport: async (_,init) => {
      const headers = new Headers(init.headers)
      operations.push([init.method,headers.get('idempotency-key')])
      if (init.method === 'GET') return Response.json({status:'confirmed',answer:'Recovered'})
      assert.equal(headers.get('x-zipply-wallet'),'balance')
      throw new TypeError('fetch failed')
    }
  }, [{role:'user',content:'hi'}], undefined, () => {})
  assert.equal(answer.content, 'Recovered')
  assert.ok(operations[0][1])
  assert.deepEqual(operations,[['POST',operations[0][1]],['GET',operations[0][1]]])
})

test('temporarily held funds retry the same unadmitted request', async () => {
  const {ChatService}=load('src/main/agent/services/ChatService.ts')
  const seen=[]
  const result=await ChatService.chat({
    authMode:'zipply',model:'test',billing:{id:'test-task',source:'balance'},maxAttempts:3,retryBaseDelayMs:0,
    requestTransport:async(_,init)=>{
      assert.equal(init.method,'POST')
      seen.push(new Headers(init.headers).get('idempotency-key'))
      if(seen.length<3)return Response.json({error:{code:'funds_in_use'}},{status:409,headers:{'retry-after':'0'}})
      return Response.json({choices:[{message:{content:'ok'},finish_reason:'stop'}]})
    }
  },[{role:'user',content:'hi'}])
  assert.equal(result.content,'ok')
  assert.equal(seen.length,3)
  assert.equal(new Set(seen).size,1)
})

test('explicit closed provider refusal retries under a new key, never for a generic 503', async () => {
  const {ChatService}=load('src/main/agent/services/ChatService.ts')
  const seen=[],journal=[]
  const result=await ChatService.chat({
    authMode:'zipply',model:'test',billing:{id:'test-task',source:'balance'},maxAttempts:2,retryBaseDelayMs:0,
    trackOperation:async key=>journal.push(key),
    requestTransport:async(_,init)=>{
      assert.equal(init.method,'POST')
      seen.push(new Headers(init.headers).get('idempotency-key'))
      if(seen.length===1)return Response.json({error:{code:'provider_unavailable',retrySafe:true}},{status:503,headers:{'retry-after':'0'}})
      return Response.json({choices:[{message:{content:'ok'},finish_reason:'stop'}]})
    }
  },[{role:'user',content:'hi'}])
  assert.equal(result.content,'ok')
  assert.equal(seen.length,2)
  assert.notEqual(seen[0],seen[1])
  assert.deepEqual(journal,[seen[0],null,seen[1]])
})
