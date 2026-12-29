const fs=require('node:fs')
const path=require('node:path')
const cases=require('./paired-fixtures.cjs')
function pairedTrials(tasks, repeats) {
  return Array.from({length: repeats}, (_, rep) => tasks.map((task, i) => {
    const first = (i + rep) % 2 === 1
    return { task, rep, sides: [first, !first] }
  })).flat()
}
function loadRuns(dir) {
  return fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => measure(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))))
}
const sum=(a,f)=>a.reduce((s,x)=>s+Number(f(x)||0),0)
const money=n=>n.toFixed(6)
const pct=(a,p)=>{
  if(!a.length)return undefined
  const sorted=[...a].sort((a,b)=>a-b)
  if(p===.5&&a.length%2===0)return (sorted[a.length/2-1]+sorted[a.length/2])/2
  return sorted[Math.ceil(a.length*p)-1]
}
const names={stage_message:'S',update_plan:'P',read_file:'R',edit_file:'E',find_files:'F',grep_files:'G'}
function measure(r){
  const q=r.requests.filter(x=>!x.summary)
  const actions=q.flatMap(x=>x.actions)
  const seen=new Set()
  const only=letters=>q.filter(x=>x.actions.length&&x.actions.every(a=>letters.includes(names[a.name]))).length
  const repeated=actions.filter(a=>{
    if(!a.read)return false
    if(seen.has(a.read))return true
    seen.add(a.read)
    return false
  }).length
  const first=q.findIndex(x=>x.actions.some(a=>a.name==='edit_file'))
  const task=cases.find(t=>t.id===r.id) ?? (r.calculationHint !== undefined &&
    require('./paired-calculations.cjs').find(t=>t.id===r.id))
  if(!task)throw Error('Unknown fixture ' + r.id)
  const valid=!Object.keys(r.diff).length
  const edits=q.findLastIndex(x=>x.actions.some(a=>a.name==='edit_file'))
  const rechecked=r.id!=='edit'||Object.keys(task.files).every(f=>q.slice(edits+1).some(x=>
    !x.errors.length&&x.actions.some(a=>a.name==='read_file'&&(a.path===f||a.paths?.includes(f)))))
  const delivered=valid&&rechecked&&r.commits===1&&!!r.answer.trim()&&task.answer.every(re=>re.test(r.answer))
  const tail=q.slice(1+q.findLastIndex(x=>x.actions.some(a=>!['stage_message','update_plan'].includes(a.name))))
  const planOnly=q.filter(x=>x.actions.length&&x.actions.every(a=>a.name==='update_plan'))
  return {...r,delivered,planCost:sum(planOnly,x=>x.cost),planMs:sum(planOnly,x=>x.ms),tail:tail.filter(x=>x.actions.length).length,changes:valid&& !['lookup','missing'].includes(r.id),
    rounds:q.length,api:r.requests.length,control:only('SP'),status:only('S'),plan:only('P'),repeated,
    first:first<0?null:first+1,valid:!Object.keys(r.diff).length,
    errors:sum(q,x=>x.errors.length),discard:sum(q,x=>x.discard),blocked:sum(actions,a=>a.blocked),
    cost:sum(r.requests,x=>x.cost),inputTokens:sum(r.requests,x=>x.in),outputTokens:sum(r.requests,x=>x.out),cache:sum(r.requests,x=>x.cached),
    trace:r.requests.map(x=> (x.summary?'C':x.actions.map(a=>(names[a.name]||'?')+(a.blocked?'*':'')).join('')||'A')+(x.errors.length?'!':'')+(x.discard?'~':'')).join(' ')}
}
const { createHash } = require('node:crypto')
const inputHash = t => createHash('sha256').update(JSON.stringify([t.history, t.files])).digest('hex')

function checkRuns(runs, tasks, repeats, planProbe=false, pairKey='autoStages') {
  const versions = new Set(runs.map(r => r.agentDigest))
  if (versions.size > 1) throw Error('Mixed agent builds')
  // The baseline and early plan probes predate build digests.
  if (pairKey === 'calculationHint' && !runs[0]?.agentDigest) throw Error('Missing build hash')
  if (runs.length !== repeats * tasks.length * 2) throw Error('Incomplete series')
  const ids = new Set()
  const series = []
  for (const [i, task] of tasks.entries()) {
    for (let rep = 0; rep < repeats; rep++) {
      const pair = [false, true].map(side => {
        const run = runs.find(r => r.id === task.id && r.rep === rep && r[pairKey] === side)
        if (!run || !!run.planProbe !== planProbe || run.input !== inputHash(task) || !run.requests.length) throw Error('Unexpected input for ' + task.id)
        if ((pairKey === 'calculationHint') !== (run.calculationHint !== undefined)) throw Error('Wrong pair type')
        let previous = 0
        for (const q of run.requests) {
          if (!Number.isSafeInteger(q.n) || q.n <= previous) throw Error('Invalid request order in ' + task.id)
          previous = q.n
          if (q.failure || !Number.isFinite(q.cost) || q.cost < 0 || q.model !== 'deepseek/deepseek-v4.1-flash-1214') {
            throw Error('Incomplete billing or wrong model in ' + run.id)
          }
          if (ids.has(q.n)) throw Error('Duplicate request number ' + q.n)
          ids.add(q.n)
        }
        // Keep the original scorer unchanged and detect any accidental drift.
        const passed = run.valid && run.commits === 1 && !!run.answer.trim() && run.reason === 'completed' &&
          task.answer.every(re => re.test(run.answer)) && (!task.memory || run.requests.some(q => q.summary))
        if (passed !== run.pass) throw Error('Different scoring in ' + run.id)
        return run
      })
      const first = (i + rep) % 2
      if (pair[first].requests.at(-1).n >= pair[1-first].requests[0].n) throw Error('Different pair order in ' + task.id)
      series.push(...pair)
    }
  }
  if (Math.max(...ids) !== ids.size) throw Error('Missing request numbers')
  return series
}
module.exports={loadRuns,sum,money,pct,cases,measure,checkRuns,pairedTrials}
