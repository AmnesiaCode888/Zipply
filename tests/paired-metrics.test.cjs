const {test}=require('node:test')
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {cases,checkRuns,measure,pct}=require('../scripts/paired-metrics.cjs')
const {tasks,inspectPlan}=require('../scripts/paired-plans.cjs')
const task=cases.find(t=>t.id==='edit')
const api=(n,actions=[],extra={})=>({n,actions,errors:[],cost:0.0004,ms:600,model:'deepseek/deepseek-v4.1-flash-1214',...extra})
const action=(name,rest={})=>({name,...rest})
const edit=api(1,Object.keys(task.files).map(path=>action('edit_file',{path})))
const read=api(2,[action('read_file',{paths:Object.keys(task.files),read:'same'})])
function run(requests,extra={}){
  return measure({id:'edit',rep:0,autoStages:false,diff:{},commits:1,answer:'Done.',reason:'completed',outcome:'answered',
    input:createHash('sha256').update(JSON.stringify([task.history,task.files])).digest('hex'),
    pass:true,requests,...extra})
}

test('the offline scorer distinguishes a completed response from a correct post-edit readback',()=>{
  assert.equal(run([edit,read,api(3)]).delivered,true)
  assert.equal(run([read,edit,api(3)]).delivered,false)
  assert.equal(run([edit,{...read,errors:['failed']},api(3)]).delivered,false)
  assert.equal(run([edit,read,api(3)],{reason:'incomplete',pass:false}).delivered,true)
  assert.equal(run([edit,read,api(3)],{diff:{'web.json':'wrong'}}).delivered,false)
  assert.equal(run([edit,read,api(3)],{commits:2}).delivered,false)
})

test('round metrics keep compaction, mixed control, repeated reads and trailing updates distinct',()=>{
  const plan=action('update_plan'), title=action('stage_message')
  const result=run([api(1,[],{summary:true}),api(2,[plan,title]),edit,read,read,api(6,[plan]),api(7,[title]),api(8)])
  assert.equal(result.api,8)
  assert.equal(result.rounds,7)
  assert.equal(result.plan,1)
  assert.equal(result.control,3)
  assert.equal(result.tail,2)
  assert.equal(result.repeated,1)
  assert.equal(result.planMs,600)
  assert.equal(pct([],0.5),undefined)
  assert.equal(pct([7,3,4,9],0.5),5.5)
  assert.equal(pct([7,3,4,9],0.95),9)
})

test('comparison rejects changes to fixtures, run order, mode, billing, model, scoring or build',()=>{
  function pair(){
    return [run([edit,read,api(3)]),run([api(4),api(5)],{autoStages:true})]
  }
  assert.equal(checkRuns(pair(),[task],1).length,2)
  for(const change of [
    rs=>rs.pop(),rs=>rs[0].input='different',rs=>rs[0].pass=false,rs=>rs[1].planProbe=true,
    rs=>rs[0].autoStages=true,rs=>rs[1].requests[0].n=3,rs=>rs[1].requests[1].n=1,
    rs=>rs[1].requests[0].model='other',rs=>rs[1].requests[0].failure='error',
    rs=>rs[1].requests[0].cost=undefined,rs=>rs[0].agentDigest='different',
    rs=>rs[1].requests[1].n=6
  ]){
    const sample=pair()
    change(sample)
    assert.throws(()=>checkRuns(sample,[task],1))
  }
})

test('a plan probe keeps user-visible completion separate from typed verification',()=>{
  const t=tasks.find(t=>t.id===task.id)
  for(const kind of ['research','check']){
    const steps=['research','edit',kind].map((kind,i)=>({kind,id:String(i),status:i?'pending':'in_progress'}))
    const start=api(1,[action('update_plan')],{plans:[{changed:true,steps}]})
    const end=api(4,[action('update_plan')],{plans:[{changed:true,steps:steps.map(s=>({...s,status:'completed'}))}]})
    const result=run([start,edit,read,end,api(5)])
    const measurement=inspectPlan(result,t)
    assert.equal(measurement.taskOk,true)
    assert.equal(measurement.passed,kind==='check')
    assert.equal(inspectPlan({...result,outcome:'unverified'},t).passed,false)
    assert.equal(inspectPlan({...result,requests:[start,edit,read,api(4)]},t).taskOk,false)
  }
})

const probe=tasks.find(t=>t.id===task.id)
const steps=['research','edit','check'].map((kind,i)=>({kind,id:'step-'+i}))
const snapshot=n=>({changed:true,steps:steps.map((s,i)=>({...s,
  status:i<n?'completed':i===n?'in_progress':'pending'}))})
const plan=action('update_plan')
const phase=(n,...work)=>api(n+1,[plan,...work],{plans:[snapshot(n)]})
const ordered=[phase(0,...read.actions),phase(1,...edit.actions),phase(2,...read.actions),phase(3),api(5)]

test('ordered closure accepts work after a transition in the same round and multiple transitions per round',()=>{
  const score=inspectPlan(run(ordered),probe)
  assert.equal(score.order,'confirmed')
  assert.equal(score.taskOk,true)
  assert.equal(score.passed,true)
  const batched=api(1,[plan,...read.actions,plan,...edit.actions],{plans:[snapshot(0),snapshot(1)]})
  assert.equal(inspectPlan(run([batched,...ordered.slice(2)]),probe).order,'confirmed')
  const early={...ordered[1],actions:[...edit.actions,plan]}
  assert.equal(inspectPlan(run([ordered[0],early,...ordered.slice(2)]),probe).order,'unknown')
})

test('a missing snapshot after stage_message leaves order unknown without changing either success metric',()=>{
  const stage=api(2,[action('stage_message',{op:'start'}),...edit.actions])
  for(const requests of [
    [ordered[0],stage,...ordered.slice(2)],
    [ordered[0],edit,read,phase(3),api(5)],
    [ordered[0],{...ordered[1],plans:[]},...ordered.slice(2)]
  ]){
    const result=inspectPlan(run(requests),probe)
    assert.equal(result.taskOk,true)
    assert.equal(result.passed,true)
    assert.equal(result.order,'unknown')
  }
})

test('ordered snapshots alone do not certify work hidden by errors or a later edit',()=>{
  const incomplete=[
    {...ordered[2],errors:['tool failed']},
    phase(2,{...read.actions[0],blocked:true}),
    phase(2,...read.actions,edit.actions[0])
  ]
  for(const candidate of incomplete){
    const result=inspectPlan(run([ordered[0],ordered[1],candidate,...ordered.slice(3)]),probe)
    assert.equal(result.closed,true)
    assert.equal(result.order,'unknown')
  }
})

test('the final completed snapshot cannot conceal an out-of-order closure or replacement of an original step',()=>{
  const reversed=snapshot(0),replaced=snapshot(1)
  reversed.steps[1].status='completed'
  replaced.steps[0].id='another'
  for(const invalid of [reversed,replaced]){
    const result=inspectPlan(run([ordered[0],{...ordered[1],plans:[invalid]},...ordered.slice(2)]),probe)
    assert.equal(result.passed,true)
    assert.equal(result.order,'violated')
  }
})
