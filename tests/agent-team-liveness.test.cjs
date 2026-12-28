const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Module = require('node:module')
const path = require('node:path')
const { buildSync } = require('esbuild')

// Keep the real team, broker, and transport together. Script only the model's work.
const files = ['agent/services/SubagentManager', 'agent/core/AgentRunner', 'ipc/AgentInteractionBroker',
  'services/telegram/TelegramBotService', 'services/telegram/TelegramRunBridge', 'services/telegram/TelegramBotClient']
const bundle = buildSync({
  stdin: { contents: files.map(f => 'export * from "./src/main/' + f + '"').join('\n'), resolveDir: process.cwd() },
  bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external'
})
const file = path.resolve('agent-team-liveness.cjs')
const mod = new Module(file, module)
mod.filename = file
mod.paths = module.paths
mod._compile(bundle.outputFiles[0].text, file)
const { AgentRunner, SubagentManager, AgentInteractionBroker, TelegramBotService, TelegramRunBridge, TelegramBotClient } = mod.exports
const board = config => ({getArtifact: key => key === 'config' ? config : undefined})
const tick = () => new Promise(resolve => setImmediate(resolve))

function interactions(observer, remember) {
  const events = []
  const sender = Object.assign(new EventEmitter(), { id: 8, send: (_, event) => events.push(event), isDestroyed: () => false })
  const broker = new AgentInteractionBroker(observer, remember)
  const ctx = { sender, signal: new AbortController().signal, requestId: 'request', isCurrent: () => true }
  return { broker, events, ctx }
}

test('stopping a worker cancels its open prompt, leaves the parent active and releases the queue', {timeout:3000}, async t => {
  const { broker, events, ctx } = interactions()
  const confirmAction = broker.createConfirmAction(ctx)
  const parent = confirmAction({kind:'file', command:'parent'})
  const team = new SubagentManager(() => {}, ctx.signal, {maxActive:1})
  const grants = []
  let inherited
  t.mock.method(AgentRunner, 'run', async (_, __, config) => {
    inherited = config.subscribeSteer
    if (config.confirmAction) grants.push(await config.confirmAction({kind:'file', command:'child'}))
  })
  const input = board({confirmAction, subscribeSteer: () => () => {}})
  const worker = team.spawn('Work', 'worker', input)
  const next = team.spawn('Next', 'explorer', input)
  assert.equal(next.status, 'queued')
  assert.equal(events.length, 2)
  assert.ok(team.stop(worker.id))
  await team.wait(undefined, 1000)
  assert.deepEqual(team.list().map(item => item.status), ['cancelled','completed'])
  assert.equal(inherited, undefined)
  assert.deepEqual(grants, [false])
  assert.deepEqual(events[2], {type:'approval_cancelled', approvalId:events[1].approvalId, requestId:'request'})
  assert.equal(broker.resolveApproval(events[1].approvalId, true), false)
  assert.equal(broker.resolveApproval(events[0].approvalId, true), true)
  assert.equal(await parent, true)
  assert.equal(ctx.sender.listenerCount('destroyed'), 0)
  await team.close()
})

test('a tray error cannot strand prompts and failed trust persistence denies the pending action', async () => {
  const fail = () => { throw new Error('unavailable') }
  const { broker, ctx, events } = interactions({
    onQuestionRequested: fail, onQuestionResolved: fail, onApprovalRequested: fail, onApprovalResolved: fail
  }, fail)
  const answer = broker.createAskUser(ctx)({question:'Pick one',options:['a','b']})
  assert.ok(broker.resolveQuestion(events[0].questionId, 'a'))
  assert.equal(await answer, 'a')
  const approval = broker.createConfirmAction(ctx)({
    kind:'command',command:'test',serverId:'s',toolName:'t',rememberKey:'key'
  })
  assert.equal(broker.resolveApproval(events[1].approvalId, true, {remember:true}), false)
  assert.equal(await approval, false)
  assert.equal(ctx.sender.listenerCount('destroyed'), 0)
})

test('a nested helper can finish before its owner exits, or be stopped from the root', {timeout:3000}, async t => {
  const team = new SubagentManager(() => {}, new AbortController().signal)
  const notices = []
  const releases = []
  const helperIds = []
  t.mock.method(AgentRunner, 'run', async (agent, _, config, emit, signal) => {
    if (agent.id === 'subagent_explorer') {
      await new Promise(resolve => {
        releases.push(resolve)
        signal.addEventListener('abort', resolve, {once:true})
      })
      if (!signal.aborted) emit({type:'history', messages:[{role:'assistant', content:'helper result'}]})
      return
    }
    const tool = agent.getHandler('manage_agents')
    const result = await tool.execute(JSON.stringify({action:'spawn',task:'helper'}), board(config), signal)
    helperIds.push(JSON.parse(result.formattedContent).id)
    notices.push(await config.beforeTeamFinal?.())
  })
  team.spawn('Inspect', 'auditor', board({}))
  await tick()
  assert.equal(notices.length, 0)
  releases[0]()
  await team.wait(undefined, 1000)
  assert.match(notices[0], /helper result/)
  team.spawn('Inspect again', 'worker', board({}))
  await tick()
  assert.ok(team.stop(helperIds[1]))
  await team.wait(undefined, 1000)
  assert.match(notices[1], /cancelled/)
  await team.close()
})

test('a direct question from a running child wakes the parent and abort prevents new launches', {timeout:3000}, async t => {
  const root = new AbortController()
  const team = new SubagentManager(() => {}, root.signal)
  t.mock.method(AgentRunner, 'run', async (_, __, ___, ____, signal) => {
    await new Promise(resolve => signal.addEventListener('abort', resolve, {once:true}))
  })
  const child = team.spawn('Inspect', 'explorer', board({}))
  const waiting = team.beforeFinal(root.signal)
  team.send(child.id, 'parent', 'Which file?')
  assert.match(await waiting, /Which file/)
  assert.equal(team.listenerCount('update'), 0)
  root.abort()
  assert.throws(() => team.spawn('late', 'explorer', board({})), /завершён/)
  await team.close()
})

test('Telegram asks each item once and submits one ordered group answer for the owning request', async t => {
  const sent = [], answers = []
  const client = {
    sendChatAction: async () => true, deleteMessage: async () => true, answerCallbackQuery: async () => true,
    sendMessage: async msg => { sent.push(msg); return {message_id:sent.length} }
  }
  const service = new TelegramBotService({
    config:{hasToken:() => true, isPaired:() => true},
    interactions:{resolveQuestion:(...args) => {answers.push(args); return true}}
  })
  const bridge = new TelegramRunBridge({client,chatId:10,userId:10,requestId:'req',sessionId:'s'})
  t.after(() => bridge.destroy())
  service.activeBridges.set('10:req',bridge)
  const click = async data => service.handleUpdate({callback_query:{
    id:'cb', data, from:{id:10,is_bot:false}, message:{message_id:1,chat:{id:10,type:'private'}}
  }},client)
  bridge.send('agent:event', {type:'question_request',questionId:'q',questions:[
    {question:'First',options:['A','B']}, {question:'Second',options:['C','D']}
  ]})
  await tick()
  const button = (n,i) => sent[n].reply_markup.inline_keyboard[i][0].callback_data
  await click(button(0,1))
  await click(button(0,0))
  await tick()
  assert.equal(sent.length, 2)
  assert.equal(answers.length, 0)
  await click(button(1,0))
  assert.deepEqual(answers, [['q',['B','C'],{senderId:bridge.id,requestId:'req'}]])
})

test('Telegram closes undeliverable prompts and removes cancelled approvals', async t => {
  const failed = [], deleted = []
  let offline = true
  const client = {
    sendChatAction:async () => true,
    sendMessage:async () => { if (offline) throw new Error('offline'); return {message_id:73} },
    deleteMessage:async (...args) => deleted.push(args)
  }
  const bridge = new TelegramRunBridge({client,chatId:10,userId:10,requestId:'req',sessionId:'s',
    onPromptFailed:(...args) => failed.push(args)})
  t.after(() => bridge.destroy())
  bridge.send('agent:event', {type:'approval_request',approvalId:'a',command:'check'})
  bridge.send('agent:event', {type:'question_request',questionId:'q',question:'Pick one',options:['A','B']})
  await tick()
  assert.deepEqual(failed, [['approval','a'],['question','q']])
  assert.equal(bridge.ownsInteraction('a'), false)
  offline = false
  bridge.send('agent:event', {type:'approval_request',approvalId:'b',command:'check'})
  await tick()
  bridge.send('agent:event', {type:'approval_cancelled',approvalId:'b'})
  assert.equal(bridge.ownsInteraction('b'), false)
  assert.deepEqual(deleted, [[10,73]])
})

test('Telegram limits network time while preserving long polling and caller cancellation', async t => {
  const limits = []
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  t.mock.method(AbortSignal, 'timeout', ms => { limits.push(ms); return timeout(ms) })
  const stop = new AbortController()
  const client = new TelegramBotClient('test', async (_, init) => {
    if (limits.length === 2) stop.abort()
    init.signal.throwIfAborted()
    return {ok:true,json:async () => ({ok:true,result:true})}
  })
  await client.sendChatAction(1, 'typing')
  await assert.rejects(client.getUpdates({timeout:25}, stop.signal), {name:'AbortError'})
  assert.deepEqual(limits, [30000,55000])
})
