// Manual paid smoke test. Not part of npm test. Node 22, run from repository root.
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const model = 'deepseek/deepseek-v4.1-flash-1214:floor'
const endpoint = 'https://openrouter.ai/api/v1/chat/completions'
const bundle = new Module(path.resolve('live-smoke.cjs'), module)
bundle.filename = bundle.id
bundle.paths = module.paths
bundle._compile(require('esbuild').buildSync({entryPoints:['src/main/agent/index.ts'],
  bundle:true, platform:'node', format:'cjs', write:false, packages:'external'
}).outputFiles[0].text, bundle.filename)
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
async function main(){
  const key = await credential()
  let cost = 0, calls = 0, stopped = false
  const quick = process.argv.includes('--quick')
  const limit = quick ? 6 : 20
  for (const test of quick ? ['lookup','edit'] : ['lookup','edit','memory']) {
    if (stopped || cost >= 0.1 || calls >= limit) break
    const root = await fs.mkdtemp(path.join(os.tmpdir(),'zipply-smoke-'))
    const events = [], requests = []
    const start = Date.now()
    const files = ['api.json','web.json']
    try {
      for (const [i,f] of files.entries()) await fs.writeFile(path.join(root,f), JSON.stringify({region:['Lynx','Ibis'][i],port:[7153,8241][i],format:'json'}))
      const agent = new ZipplyAgent()
      const allowed = ['stage_message','read_file','grep_files','find_files','update_plan']
      if (test === 'edit') allowed.push('edit_file')
      for (const t of agent.getTools()) if(!allowed.includes(t.name)) agent.removeTool(t.name)
      const history = test === 'memory' ? [
        {role:'user', content:'Для итогового ответа обязательно сохрани код ORCHID-47. Условие действует до конца диалога.'},
        {role:'assistant',content:'Черновик исследования.\n'+Array.from({length:730},(_,i)=>'Sample '+i+': irrelevant archived example row.').join('\n')},
        {role:'user', content:'Ответь одной строкой. Дай код из первого сообщения и имя региона из web.json. Ничего не меняй.'}
      ] : [{role:'user', content: test === 'lookup' ? 'Найди в файлах проекта какой регион использует порт 7153. Назови регион и имя файла. Ничего не меняй.' :
        'В api.json и web.json измени значение format на csv, сохрани все прочие поля. Перечитай оба файла и сообщи результат кратко.'}]
      if (quick) history[0].content += ' Используй только относительные пути. Это одна простая операция без плана и сообщений о ходе работы. Группируй независимые вызовы в один раунд.'
      const requestTransport = async (url,init) => {
        if (url !== endpoint || stopped || calls >= limit || cost >= 0.1) throw Error('Local limit')
        const body = JSON.parse(init.body)
        if (body.model !== model || body.stream || init.body.length > 90000) throw Error('Unexpected request')
        body.max_tokens = 1400
        body.provider = {max_price:{prompt:0.1,completion:0.5}}
        const payload = JSON.stringify(body).replaceAll(JSON.stringify(root).slice(1,-1),'/workspace').replaceAll(root.replaceAll('\\','/'),'/workspace')
        if (/Users[\\/]|sk-or-v1-/i.test(payload)) throw Error('Private path in input')
        calls++
        const r = await fetch(endpoint,{method:'POST',redirect:'error',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
          body:payload,signal:AbortSignal.any([init.signal,AbortSignal.timeout(60000)])})
        const data = await r.json()
        if (!r.ok || data.error || typeof data.usage?.cost !== 'number'){
          stopped=true
          console.log('Provider',r.status, String(data.error?.message || 'Usage missing').replaceAll(key,'[redacted]').slice(0,200))
          throw Error('Provider stopped')
        }
        cost += data.usage.cost
        const msg = data.choices[0].message
        const actions = msg.tool_calls || []
        requests.push({model:data.model, in:data.usage.prompt_tokens,out:data.usage.completion_tokens,cost:data.usage.cost,
          actions:actions.map(c=>c.function.name),summary:!body.tools?.length})
        for(const c of actions){
          const a = JSON.parse(c.function.arguments)
          const local = p => typeof p === 'string' ? p.replace(/^\/workspace(?:\/|$)/,'').replaceAll('\\','/') || '.' : p
          if (a.path) a.path = local(a.path)
          if (Array.isArray(a.paths)) a.paths = a.paths.map(local)
          c.function.arguments = JSON.stringify(a)
          const valid = files.concat(files.map(f=>'./'+f))
          if(!allowed.includes(c.function.name) || a.attachments || a.file_path || a.filePath || a.filename ||
            (a.path && !valid.includes(a.path) && !['.','./'].includes(a.path)) ||
            (a.paths && !a.paths.every(p=>valid.includes(p))) ||
            (c.function.name==='edit_file' && !valid.includes(a.path))) throw Error('Outside fixture')
        }
        return Response.json(data)
      }
      await AgentRunner.run(agent,history,{model,stream:false,contextLength:test==='memory'?10000:32000,
        workspacePath:root,accessMode:test==='edit'?'automatic':'read-only',harnessExperiments:{autoStages:quick},
        maxAttempts:1,runLimits:{rounds:quick && test==='lookup'?2:12,timeMs:110000,tokens:75000},
        requestTransport,confirmAction:async()=>false},e=>events.push(e),AbortSignal.timeout(115000))
      const summary=events.find(e=>e.type==='run_summary')?.summary
      const answers=events.filter(e=>e.type==='answer_committed')
      const answer=answers.at(-1)?.content || ''
      const disk=await Promise.all(files.map(async(f,i)=>{
        const value=JSON.parse(await fs.readFile(path.join(root,f),'utf8'))
        return value.region===['Lynx','Ibis'][i] && value.port===[7153,8241][i] && value.format===(test==='edit'?'csv':'json') && Object.keys(value).length===3
      }))
      const pass=disk.every(Boolean) && answers.length===1 && summary?.reason==='completed' && (test==='edit' ||
        (test==='lookup' ? /Lynx/i.test(answer)&&/api\.json/i.test(answer) : /ORCHID-47/.test(answer)&&/Ibis/i.test(answer)&&requests.some(r=>r.summary)))
      console.log(JSON.stringify({test,pass,disk,requests,elapsed:Date.now()-start,reason:summary?.reason,outcome:summary?.taskOutcome,
        error:summary?.message?.replaceAll(key,'[redacted]').slice(0,160),answers:answers.length,answer:answer.slice(0,280),failures:events.filter(e=>e.type==='tool_result'&&e.error).map(e=>e.result.slice(0,120))}))
      if(!pass)process.exitCode=1
    }finally{
      if(path.dirname(root)===path.resolve(os.tmpdir()) && path.basename(root).startsWith('zipply-smoke-'))await fs.rm(root,{recursive:true,force:true})
      console.log({calls,cost})
    }
  }
}
main().catch(e=>{console.error(e.name, 'Smoke test interrupted');process.exitCode=1})
