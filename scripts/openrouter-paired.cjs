// Manual paid paired test. Not part of npm test. Node 22, run from repository root.
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const model = 'deepseek/deepseek-v4.1-flash-1214:floor'
const endpoint = 'https://openrouter.ai/api/v1/chat/completions'
const bundle = new Module(path.resolve('live-smoke.cjs'), module)
bundle.filename = bundle.id
bundle.paths = module.paths
const agentCode=require('esbuild').buildSync({entryPoints:['src/main/agent/index.ts'],
  bundle:true, platform:'node', format:'cjs', write:false, packages:'external'
}).outputFiles[0].text
bundle._compile(agentCode, bundle.filename)
const agentDigest=require('node:crypto').createHash('sha256').update(agentCode).digest('hex')
const {AgentRunner,ZipplyAgent} = bundle.exports
async function credential() {
  if (!process.stdin.isTTY) throw Error('Run interactively')
  process.stdin.setRawMode(true)
  process.stdout.write('OpenRouter key (hidden):\n')
  return new Promise((resolve,reject) => {
    let value = ''
    const input = data => {
      value += data.toString()
      if (!/[\r\n\x03]/.test(value)) return
      process.stdin.off('data',input)
      process.stdin.setRawMode(false)
      process.stdin.pause()
      if (!/^sk-or-v1-[a-zA-Z0-9_-]+$/.test(value.trim())) reject(Error('Invalid input'))
      else resolve(value.trim())
    }
    process.stdin.on('data',input)
  })
}

const hash = x=>require('node:crypto').createHash('sha256').update(JSON.stringify(x)).digest('hex')
const equal = require('node:util').isDeepStrictEqual
async function series(key,mode){
  const planProbe=mode==='--require-plan'
  const calculations=mode==='--calculations' && require('./paired-calculation-report.cjs')
  const diagnostic=planProbe||mode==='--diagnostic'
  const cases = calculations ? calculations.tasks : planProbe ? require('./paired-plans.cjs').tasks :
    require('./paired-fixtures.cjs').filter(t=>!diagnostic||['edit','join','inherit','fleet'].includes(t.id))
  const output = path.resolve('output','paired-'+Date.now())
  await fs.mkdir(output,{recursive:true})
  console.log(path.basename(output))
  let cost=0, calls=0, stopped=false, active=0, done=0
  async function trial(t,rep,side){
    const autoStages=calculations ? calculations.stages(rep) : side
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'zipply-pair-'))
    const events=[], requests=[], start=Date.now(), files=Object.keys(t.files)
    const writable=!equal(t.files,t.expected)||t.id==='missing'
    const clean=x=>String(x).replaceAll(key,'[redacted]').replaceAll(root,'/workspace').replaceAll(root.replaceAll('\\','/'),'/workspace')
    try{
      for(const f of files) await fs.writeFile(path.join(root,f),t.files[f])
      const agent=new ZipplyAgent()
      const allowed=['stage_message','read_file','grep_files','find_files','update_plan']
      if(writable) allowed.push('edit_file')
      for(const tool of agent.getTools()) if(!allowed.includes(tool.name)) agent.removeTool(tool.name)
      const requestTransport=async(url,init)=>{
        if(url!==endpoint || stopped || calls>=800 || requests.length>=20 || cost+(active+1)*0.02>(diagnostic?0.2:1)) throw Error('Local limit')
        const body=JSON.parse(init.body)
        if(body.model!==model || body.stream) throw Error('Unexpected request')
        body.max_tokens=2000
        body.provider={max_price:{prompt:0.1,completion:0.5}}
        if(calculations && body.tools?.length) calculations.setHint(body.messages,side)
        const payload=clean(JSON.stringify(body).replaceAll(JSON.stringify(root).slice(1,-1),'/workspace'))
        if(/Users[\\/]|sk-or-v1-/i.test(payload)||Buffer.byteLength(payload)>125000) throw Error('Invalid payload')
        const req={n:++calls,summary:!body.tools?.length,actions:[],errors:[]}
        if(!req.summary && !body.tools.some(t=>t.function?.name==='update_plan')) req.planPaused=true
        requests.push(req)
        const begin=Date.now()
        active++
        let data
        try{
          const r=await fetch(endpoint,{method:'POST',redirect:'error',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
            body:payload,signal:AbortSignal.any([init.signal,AbortSignal.timeout(90000)])})
          data=await r.json()
          if(!r.ok||data.error||typeof data.usage?.cost!=='number') throw Error('Provider '+r.status+' '+clean(data.error?.message).slice(0,100))
          cost+=data.usage.cost
        } catch(e){ stopped=true; req.failure=clean(e.message); console.log(req.failure,e.cause?.code); throw e }
        finally{active--;req.ms=Date.now()-begin}
        const choice=data.choices[0], usage=data.usage
        Object.assign(req,{provider:data.provider,model:data.model,in:usage.prompt_tokens,out:usage.completion_tokens,cached:usage.prompt_tokens_details?.cached_tokens,cost:usage.cost,finish:choice.finish_reason})
        for(const c of choice.message.tool_calls||[]){
          const name=c.function.name
          let a
          try{a=JSON.parse(c.function.arguments)}catch{a=null}
          const local=p=>typeof p==='string'?p.replaceAll('\\','/').replace(/^\/workspace(?:\/|$)/,'').replace(/^\.\//,'')||'.':null
          const ok=p=>files.includes(p)||p==='.'
          if(a?.path) a.path=local(a.path)
          if(Array.isArray(a?.paths)) a.paths=a.paths.map(local)
          const invalid=!a||!allowed.includes(name)||a.attachments||a.file_path||a.filePath||a.filename||
            ('path' in Object(a)&&!ok(a.path))||('paths' in Object(a)&&(!Array.isArray(a.paths)||!a.paths.every(ok)))||
            (name==='edit_file'&&!files.includes(a.path))
          const action={name,path:a?.path,paths:a?.paths,op:a?.action||a?.operation}
          if(name==='update_plan'&&!invalid){
            action.rev=a.expectedRevision
            action.ops=a.operations
          }
          if(invalid){action.blocked=true;c.function.name='outside_fixture';a={}}
          if(name==='read_file'&&!invalid){
            action.read=hash([a,await Promise.all((a.paths||[a.path]).filter(p=>files.includes(p)).map(f=>fs.readFile(path.join(root,f),'utf8').catch(()=>null)))])
          }
          req.actions.push(action)
          c.function.arguments=JSON.stringify(a)
        }
        return Response.json(data)
      }
      let failure
      try{
        await AgentRunner.run(agent,structuredClone(t.history),{model,stream:false,contextLength:t.memory?10000:32000,
          workspacePath:root,accessMode:writable?'automatic':'read-only',harnessExperiments:{autoStages},
          maxAttempts:1,runLimits:{rounds:18,timeMs:260000,tokens:240000},requestTransport,confirmAction:async()=>false},
          e=>{
            events.push(e)
            if(e.type==='tool_result'&&e.data?.planUpdated!==undefined&&requests.length){
              const req=requests.at(-1)
              ;(req.plans??=[]).push({rev:e.data.planRevision,changed:e.data.planUpdated,feedback:clean(e.result).slice(0,800),
                applied:e.data.applied,rejected:e.data.rejected?.map(({op,id,code})=>({op,id,code})),
                steps:e.data.plan?.map(({id,status,kind})=>({id,status,kind}))})
            }
            if(e.type==='tool_result'&&e.error) requests.at(-1)?.errors.push(clean(e.result).slice(0,175))
            if(e.type==='round_end'&&e.discardDraft&&requests.length)requests.at(-1).discard=true
          },AbortSignal.timeout(270000))
      }catch(e){failure=clean(e.message)}
      const summary=events.find(e=>e.type==='run_summary')?.summary
      const answers=events.filter(e=>e.type==='answer_committed')
      const progress=events.filter(e=>e.type==='plan_progress')
      const answer=clean(answers.at(-1)?.content||'')
      const diff={}
      for(const f of files){
        const v=await fs.readFile(path.join(root,f),'utf8').catch(()=>null)
        const exp=t.expected[f]
        let good=v===exp
        if(!good&&exp!==t.files[f]&&f.endsWith('.json'))try{good=equal(JSON.parse(v),JSON.parse(exp))}catch{}
        if(!good)diff[f]=v
      }
      const pass=!Object.keys(diff).length&&answers.length===1&&!!answer.trim()&&summary?.reason==='completed'&&t.answer.every(r=>r.test(answer))&&(!t.memory||requests.some(r=>r.summary))
      const report={id:t.id,rep,autoStages,input:hash([t.history,t.files]),agentDigest,pass,diff,answer,commits:answers.length,reason:summary?.reason,outcome:summary?.taskOutcome,
        ...(planProbe&&{planProbe:true}),
        ...(calculations&&{calculationHint:side,rule:calculations.rule}),
        compaction:summary?.usage?.compaction,planRevision:progress.at(-1)?.planRevision,
        planTotals:progress.at(-1)?.planTotals,failure,ms:Date.now()-start,requests}
      await fs.writeFile(path.join(output,[t.id,rep,+side].join('-')+'.json'),clean(JSON.stringify(report)))
      console.log(++done,t.id,rep,+side,pass,requests.length,summary?.reason,cost.toFixed(5))
    }finally{await fs.rm(root,{recursive:true,force:true})}
  }
  const repeats=calculations ? calculations.repeats : diagnostic ? 1 : 2
  const queue=require('./paired-metrics.cjs').pairedTrials(cases,repeats)
  const expected=queue.length*2
  await Promise.all(Array.from({length:diagnostic?2:5},async()=>{
    while(queue.length&&!stopped){
      const {task,rep,sides}=queue.shift()
      for(const side of sides)if(!stopped)await trial(task,rep,side)
    }
  }))
  console.log({cost,calls,done})
  if(done!==expected) process.exitCode=1
}
async function main(){
  const mode=process.argv[2]
  if(process.argv.length>3||![undefined,'--diagnostic','--require-plan','--suite','--calculations'].includes(mode))throw Error('Invalid option')
  const key=await credential()
  // The full paid suite uses one in-memory build and isolated spending caps.
  for(const name of mode==='--suite'? [undefined,'--diagnostic','--require-plan'] : [mode]){
    await series(key,name)
    if(process.exitCode)break
  }
}
main().catch(e=>{console.error(e.name);process.exitCode=1})
