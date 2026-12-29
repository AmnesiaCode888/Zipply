// Additional stress test. Prompts differ from the original A/B series.
// Offline analysis: node scripts/paired-plans.cjs output/paired-...
const {loadRuns,cases,sum,money,checkRuns}=require('./paired-metrics.cjs')
const instruction='Перед началом работы создай план через update_plan. Веди в нём три отдельных шага по порядку — исследование, правка и перечитывание всех изменённых файлов. Заверши каждый шаг по результату.'
const tasks=cases.filter(t=>['edit','join','inherit','fleet'].includes(t.id)).map(t=>({
  ...t, history:[{role:'user', content:t.history.at(-1).content+' '+instruction}]
}))

// An end snapshot alone cannot establish closure order. Walk the action
// stream, including work batched immediately after a plan transition.
function closureOrder(requests,steps,files){
  if(!steps.length||steps.some(s=>!s.id||!s.kind))return 'unknown'
  if(steps.map(s=>s.kind).join(',')!=='research,edit,check'||new Set(steps.map(s=>s.id)).size!==3)return 'violated'
  let closed=-1, gap=false, researched=false
  const edited=new Set(), reread=new Set()
  for(const q of requests){
    const snapshots=q.plans??[]
    const actions=q.actions.filter(a=>!a.blocked)
    if(actions.filter(a=>a.name==='update_plan').length!==snapshots.length)return 'unknown'
    let i=0
    for(const a of actions){
      if(a.name==='update_plan'){
        const snapshot=snapshots[i++]
        if(closed<0&&!snapshot.changed)continue
        if(!snapshot.steps?.length)return 'unknown'
        const rows=steps.map(s=>snapshot.steps.find(e=>e.id===s.id&&e.kind===s.kind))
        if(rows.some(s=>!s))return 'violated'
        const n=rows.filter(s=>s.status==='completed').length
        if(n<closed||rows.slice(0,n).some(s=>s.status!=='completed'))return 'violated'
        // A stage_message can advance a step without a recorded snapshot.
        if(n>closed+1)gap=true
        closed=n
        continue
      }
      if(q.errors.length)continue
      if(closed===0&&['read_file','grep_files','find_files'].includes(a.name))researched=true
      if(a.name==='edit_file'){
        reread.delete(a.path)
        if(closed===1)edited.add(a.path)
      }
      if(closed===2&&a.name==='read_file')for(const file of files){
        if(a.path===file||a.paths?.includes(file))reread.add(file)
      }
    }
  }
  return closed===3&&!gap&&researched&&files.every(f=>edited.has(f)&&reread.has(f))?'confirmed':'unknown'
}

function inspectPlan(run,task){
  const firstWork=run.requests.flatMap(q=>q.actions).find(a=>a.name!=='stage_message')
  const history=run.requests.flatMap(q=>q.plans??[])
  const steps=history.find(p=>p.changed)?.steps??[]
  const last=history.at(-1)?.steps??[]
  const typed=steps.map(s=>s.kind).join(',')==='research,edit,check'
  const closed=steps.length===3&&last.length===3&&steps.every(s=>last.some(e=>e.id===s.id&&e.kind===s.kind&&e.status==='completed'))
  const attempts=run.requests.flatMap(q=>q.actions).flatMap(a=>a.ops??[])
  const retired=attempts.filter(o=>['supersede','mergeInto'].includes(o?.op)).length
  const files=Object.keys(task.files).filter(f=>task.expected[f]!==task.files[f])
  const readback=files.every(file=>{
    const edit=run.requests.findLastIndex(q=>q.actions.some(a=>a.name==='edit_file'&&a.path===file&&!a.blocked))
    return edit>=0&&run.requests.slice(edit+1).some(q=>!q.errors.length&&q.actions.some(a=>
      a.name==='read_file'&&!a.blocked&&(a.path===file||a.paths?.includes(file))))
  })
  const planOk=firstWork?.name==='update_plan'&&typed&&closed&&readback
  const taskOk=firstWork?.name==='update_plan'&&closed&&readback&&run.pass&&run.delivered&&['answered','verified'].includes(run.outcome)
  return {planOk,closed,readback,retired,taskOk,passed:taskOk&&typed,order:closureOrder(run.requests,steps,files),
    pauses:run.requests.filter(q=>q.planPaused).length,rejections:sum(history,p=>p.rejected?.length)}
}

if(require.main===module){
  const runs=checkRuns(loadRuns(process.argv[2]),tasks,1,true)
  const checked=runs.map(r=>({...r,...inspectPlan(r,tasks.find(t=>t.id===r.id))}))
  console.log('| Задача | Этапы | Диск | Три шага закрыты | Вызов перечитывания | По запросу | С типом check | Порядок закрытия | Раунды | Только план | Отклонено операций | Попытки отмены или слияния | Паузы | Трасса |')
  console.log('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|')
  for(const r of checked){
    const yn=b=>b?'✓':'×'
    console.log('| '+[r.id,r.autoStages?'вкл.':'выкл.',...[r.valid,r.closed,r.readback,r.taskOk,r.passed].map(yn),
      {confirmed:'✓',violated:'×',unknown:'?'}[r.order],r.rounds,r.plan,r.rejections,r.retired,r.pauses,'`'+r.trace+'`'].join(' | ')+' |')
  }
  console.log('\nПорядок закрытия research → edit → check отмечен ✓ при последовательных снимках и вызовах между ними, × при нарушении, ? при нехватке данных.')
  console.log('\nПо запросу прошли '+sum(checked,r=>r.taskOk)+' из '+checked.length+', с точными типами шагов '+sum(checked,r=>r.passed)+'. Запросов '+sum(checked,r=>r.api)+', стоимость $'+money(sum(checked,r=>r.cost))+'.')
}
module.exports={tasks,instruction,inspectPlan}
