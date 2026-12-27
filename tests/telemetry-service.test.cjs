const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { buildSync } = require('esbuild')
const Module = require('node:module')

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

function makeMemoryStorage() {
  const map = new Map()
  return {
    get(key) {
      return map.has(key) ? { exists: true, value: map.get(key) } : { exists: false, value: null }
    },
    set(key, value) {
      if (value === null) map.delete(key)
      else map.set(key, String(value))
    }
  }
}

test('scrubReportText redacts tokens, emails, and user home directories', () => {
  const { scrubReportText } = load('src/main/services/TelemetryService.ts')
  const raw =
    'Bearer zpa_abc1234567890 dtx-secretkey12345 C:\\Users\\john\\proj /home/alice/x.js user@example.com'
  const clean = scrubReportText(raw, 500)
  assert.ok(!clean.includes('zpa_abc1234567890'))
  assert.ok(!clean.includes('dtx-secretkey12345'))
  assert.ok(!clean.includes('john'))
  assert.ok(!clean.includes('alice'))
  assert.ok(!clean.includes('user@example.com'))
  assert.ok(clean.includes('[redacted]'))
  assert.ok(clean.includes('[user]'))
})

test('persists scrubbed crashes synchronously with cap, invokes onFatalCrash once, and flushes on next start', async () => {
  const { TelemetryService } = load('src/main/services/TelemetryService.ts')
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zipply-tel-'))
  try {
    const storage = makeMemoryStorage()
    const fatalCalls = []
    const service = new TelemetryService({
      appVersion: '0.2.2',
      isPackaged: true,
      storage,
      userDataDir: tmpDir,
      authService: {
        hasTokens: () => true,
        createAuthorizedFetch: () => async () => Response.json({ ok: true })
      },
      onFatalCrash: (err) => fatalCalls.push(err.message)
    })

    // Write 12 crashes to verify max-10 directory cap.
    for (let i = 0; i < 12; i++) {
      service.persistCrashSync(new Error(`Crash #${i} in C:\\Users\\alice\\secret Bearer zpa_token123456789`))
    }
    const crashDir = path.join(tmpDir, 'pending-crashes')
    const filesAfterCap = fs.readdirSync(crashDir).filter((f) => f.endsWith('.json'))
    assert.equal(filesAfterCap.length, 10)
    const sample = fs.readFileSync(path.join(crashDir, filesAfterCap[0]), 'utf8')
    assert.ok(!sample.includes('alice'))
    assert.ok(!sample.includes('zpa_token123456789'))

    // Re-entrancy guard prevents duplicate fatal exits; crash report persisted synchronously before callback.
    service.handleFatalException(new Error('Fatal boom'))
    service.handleFatalException(new Error('Recursive boom'))
    assert.deepEqual(fatalCalls, ['Fatal boom'])
    assert.equal(fs.readdirSync(crashDir).filter((f) => f.endsWith('.json')).length, 10)

    // Add one corrupt and one expired file; verify transient 500 keeps remaining files.
    fs.writeFileSync(path.join(crashDir, 'crash-000-corrupt.json'), '{broken', 'utf8')
    fs.writeFileSync(
      path.join(crashDir, 'crash-001-expired.json'),
      JSON.stringify({ kind: 'auto_crash', title: 'Old', message: 'Old', context: { queuedAt: 1000 } }),
      'utf8'
    )
    const sentPayloads = []
    let failNext = true
    const nextService = new TelemetryService({
      appVersion: '0.2.2',
      isPackaged: true,
      storage,
      userDataDir: tmpDir,
      authService: {
        hasTokens: () => true,
        createAuthorizedFetch: () => async (_url, init) => {
          if (failNext) return new Response('err', { status: 500 })
          sentPayloads.push(JSON.parse(String(init.body)))
          return Response.json({ ok: true })
        }
      }
    })
    assert.equal(await nextService.flushPendingCrashes(), 0)
    // Corrupt and expired files were removed; 10 valid files remain queued.
    assert.equal(fs.readdirSync(crashDir).filter((f) => f.endsWith('.json')).length, 10)

    failNext = false
    const flushed = await nextService.flushPendingCrashes()
    assert.equal(flushed, 10)
    assert.equal(sentPayloads.length, 10)
    assert.equal(fs.readdirSync(crashDir).filter((f) => f.endsWith('.json')).length, 0)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('opt-out stops persisting crashes and removes queued files instead of uploading', async () => {
  const { TelemetryService } = load('src/main/services/TelemetryService.ts')
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zipply-tel-optout-'))
  try {
    const storage = makeMemoryStorage()
    const crashDir = path.join(tmpDir, 'pending-crashes')
    fs.mkdirSync(crashDir, { recursive: true })
    fs.writeFileSync(path.join(crashDir, 'crash-1.json'), JSON.stringify({ kind: 'auto_crash', title: 'x', message: 'y' }))

    let called = false
    storage.set('zipply_telemetry_enabled_v1', 'false')
    const optedOut = new TelemetryService({
      appVersion: '0.2.2',
      isPackaged: true,
      storage,
      userDataDir: tmpDir,
      authService: {
        hasTokens: () => true,
        createAuthorizedFetch: () => async () => {
          called = true
          return Response.json({ ok: true })
        }
      }
    })
    assert.equal(optedOut.persistCrashSync(new Error('Should not save')), null)
    assert.equal(await optedOut.flushPendingCrashes(), 0)
    assert.equal(called, false)
    assert.equal(fs.readdirSync(crashDir).filter((f) => f.endsWith('.json')).length, 0)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('performance samples are batched, account scoped and dropped on opt-out',async()=>{
  const {TelemetryService}=load('src/main/services/TelemetryService.ts')
  const history=[]
  let id='user-a'
  const service=new TelemetryService({
    appVersion:'0.2.3.3',isPackaged:true,storage:makeMemoryStorage(),
    authService:{
      hasTokens:()=>true,getState:()=>({profile:{id}}),
      createAuthorizedFetch:()=>async(_,init)=>{history.push(JSON.parse(init.body));return Response.json({ok:true})}
    }
  })
  for(let i=0;i<10000;i++)service.recordSample({kind:1,ms:100})
  assert.equal(history.length,0)
  await service.sendHeartbeat()
  assert.equal(history[0].samples.length,13)
  assert.ok(JSON.stringify(history[0]).length<12288)
  id='user-b'
  await service.sendHeartbeat()
  assert.deepEqual(history[1].samples.map(x=>x.kind),[4])
  service.recordSample({kind:3,ms:4242})
  service.setEnabled(false)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(history.at(-1).telemetryEnabled,false)
  assert.equal(history.at(-1).samples,undefined)
  service.dispose()
})

test('boot failure records missing dependency before imports, redacts paths, honors opt-out, uploads next launch', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zipply-boot-'))
  t.after(() => fs.rmSync(root,{recursive:true,force:true}))
  const app = {getPath: () => root, isPackaged: true, getVersion: () => '0.2.6.4'}
  const source = fs.readFileSync('src/main/startup-report.cjs','utf8')
  const boot = require('node:vm').runInNewContext(source + '\nzipplyBootFailure', {
    process, __filename: '/private/user/app.asar/out/main/index.js',
    require: id => id === 'electron' ? { app } : require(id)
  })
  const error = Object.assign(new Error("Cannot find module '@electron-toolkit/utils'\nRequire stack:\n/private/project/index.js"), {
    code:'MODULE_NOT_FOUND', requireStack:['/private/project/index.js']
  })
  error.stack += '\n    at /private/project/index.js:28:15'
  for(let i=0;i<5;i++) boot(error)
  const { TelemetryService } = load('src/main/services/TelemetryService.ts')
  let body
  const reporter = new TelemetryService({
    appVersion: app.getVersion(), isPackaged:true, storage:makeMemoryStorage(), userDataDir:root,
    authService:{ hasTokens:()=>true,createAuthorizedFetch:()=>async (_,req)=>{
      body=JSON.parse(req.body)
      return Response.json({ok:true})
    }}
  })
  assert.equal(await reporter.flushPendingCrashes(),1)
  assert.equal(body.errorCode,'MODULE_NOT_FOUND')
  assert.match(body.message,/@electron-toolkit\/utils/)
  assert.match(body.stack,/index.js:28:15/)
  assert.equal(body.context.inAsar,true)
  assert.doesNotMatch(JSON.stringify(body),/private|project/)
  fs.mkdirSync(path.join(root,'storage'))
  fs.writeFileSync(path.join(root,'storage','zipply_telemetry_enabled_v1.json'),JSON.stringify({value:'false'}))
  boot(error)
  assert.equal(await reporter.flushPendingCrashes(),0)
})

test('queue rollover during a heartbeat does not report the same request twice',async()=>{
  const {TelemetryService}=load('src/main/services/TelemetryService.ts')
  const history=[]
  const service=new TelemetryService({
    appVersion:'0.2.6.7',isPackaged:true,storage:makeMemoryStorage(),
    authService:{
      hasTokens:()=>true,getState:()=>({profile:{id:'test'}}),
      createAuthorizedFetch:()=>async(_,init)=>{
        history.push(JSON.parse(init.body).samples)
        if(history.length===1)service.recordSample({kind:1,task:25})
        return Response.json({ok:true})
      }
    }
  })
  try {
    for(let i=1;i<=24;i++)service.recordSample({kind:1,task:i})
    for(let i=0;i<3;i++)await service.sendHeartbeat()
    assert.deepEqual(history.flat().filter(x=>x.kind===1).map(x=>x.task),Array.from({length:25},(_,i)=>i+1))
  } finally { service.dispose() }
})

test('task outcomes survive a burst of ancillary samples and go in the first heartbeat',async()=>{
  const {TelemetryService}=load('src/main/services/TelemetryService.ts')
  const history=[]
  const service=new TelemetryService({
    appVersion:'test',isPackaged:true,storage:makeMemoryStorage(),
    authService:{
      hasTokens:()=>true,getState:()=>({profile:{id:'test'}}),
      createAuthorizedFetch:()=>async(_,init)=>{
        history.push(JSON.parse(init.body).samples)
        return Response.json({ok:true})
      }
    }
  })
  try {
    service.recordSample({kind:1,task:11,done:1})
    for(let i=1;i<=35;i++)service.recordSample({kind:5,task:22,status:200,request:i})
    service.recordSample({kind:5,task:22,status:502})
    service.recordSample({kind:1,task:22,fail:1})
    for(let i=0;i<30;i++)service.recordSample({kind:3,ms:555})
    await service.sendHeartbeat()
    assert.deepEqual(history[0].slice(0,3).map(x=>[x.kind,x.task]),[[1,11],[1,22],[5,22]])
  } finally { service.dispose() }
})
