const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load() {
  const file = path.resolve('src/main/agent/services/SubagentManager.ts')
  const built = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const mod = new Module(file, module)
  mod.filename = file
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, file)
  return mod.exports
}

function board(transport) {
  const config = { model: 'test', stream: false, requestTransport: transport, accessMode: 'unrestricted' }
  return { getArtifact: key => key === 'config' ? config : key === 'parentAgentTools' ? [] : undefined }
}

const answer = message => Response.json({ choices: [{ message }] })

test('child can message its parent and returns an isolated read-only result', async () => {
  const { SubagentManager } = load()
  const events = []
  let step = 0
  const requests = []
  const transport = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    if (++step === 1) return answer({ content: null, tool_calls: [{ id: 'm1', type: 'function', function: { name: 'team_message', arguments: JSON.stringify({ to: 'parent', message: 'Нашёл проблему в модуле.' }) } }] })
    return answer({ content: 'Проблема подтверждена.' })
  }
  const controller = new AbortController()
  const team = new SubagentManager(event => events.push(event), controller.signal)
  const parent = board(transport)
  let stepId = 'inspect'
  parent.getTaskState = () => ({ planRevision: 7, plan: [{ id: stepId, status: 'in_progress' }] })
  const child = team.spawn('Изучи модуль', 'reviewer', parent)
  stepId = 'edit'
  const [result] = await team.wait(child.id, 10000)
  assert.equal(result.status, 'completed')
  assert.match(result.result, /подтверждена/)
  assert.ok(result.activities.some(item => item.kind === 'message' && item.text.includes('Нашёл проблему')))
  const inbox = team.consumeParentMessages()
  assert.ok(inbox.some(message => message.includes('Нашёл проблему')))
  assert.ok(inbox.some(message => message.includes('Шаг inspect, версия 7') && message.includes('подтверждена')))
  const tools = requests[0].tools.map(item => item.function.name)
  assert.ok(tools.includes('team_message'))
  assert.ok(tools.includes('team_list'))
  assert.ok(!tools.includes('manage_agents'))
  assert.ok(!tools.includes('write_file'))
  assert.ok(!tools.includes('terminal'))
  assert.ok(events.every(event => event.type === 'subagent_update'))
  await team.close()
})

test('team messages stay in their team, reach running peers, and cancellation cascades', async () => {
  const { SubagentManager } = load()
  const root = new AbortController()
  const calls = []
  const transport = (_url, init) => new Promise((resolve, reject) => {
    calls.push({ resolve, reject, signal: init.signal })
    init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  })
  const team = new SubagentManager(() => {}, root.signal)
  const first = team.spawn('Первая задача', 'explorer', board(transport))
  const second = team.spawn('Вторая задача', 'reviewer', board(transport))
  const other = new SubagentManager(() => {}, new AbortController().signal)
  assert.throws(() => other.send('parent', first.id, 'нет доступа'), /Получатель/)
  team.send(first.id, second.id, 'Проверь этот файл')
  team.send('parent', first.id, 'Уточни результат')
  assert.ok(team.list().find(item => item.id === second.id).activities.some(item => item.text.includes('Проверь этот файл')))
  assert.throws(() => team.send(first.id, first.id, 'самому себе'), /самому/)
  root.abort()
  await team.close()
  assert.deepEqual(team.list().map(item => item.status), ['cancelled', 'cancelled'])
  await other.close()
})

test('parent can resume a completed child with its previous context', async () => {
  const { SubagentManager } = load()
  const requests = []
  const transport = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    return answer({ content: requests.length === 1 ? 'Первый отчёт' : 'Дополненный отчёт' })
  }
  const input = board(transport)
  const team = new SubagentManager(() => {}, new AbortController().signal)
  const child = team.spawn('Изучи проект', 'explorer', input)
  await team.wait(child.id, 10000)
  team.followup(child.id, 'Проверь ещё настройки', input)
  const [result] = await team.wait(child.id, 10000)
  assert.equal(result.status, 'completed')
  assert.match(result.result, /Дополненный/)
  assert.ok(requests[1].messages.some(message => message.content === 'Первый отчёт'))
  assert.ok(requests[1].messages.some(message => typeof message.content === 'string' && message.content.includes('Проверь ещё настройки')), JSON.stringify(requests[1].messages))
  await team.close()
})

function loadTs(relPath) {
  const file = path.resolve(relPath)
  const built = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const mod = new Module(file, module)
  mod.filename = file
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, file)
  return mod.exports
}

test('subagent snapshot normalization and chat validation accept both v1 and v2 snapshots', () => {
  const { normalizeSubagentSnapshot } = loadTs('src/shared/subagents.ts')
  const { isValidChatSessions } = loadTs('src/shared/chatValidation.ts')

  const v1Block = {
    type: 'subagent',
    id: 'blk_1',
    agent: {
      id: 'sub_1',
      role: 'explorer',
      name: 'Исследователь',
      task: 'Проверить цикл',
      color: 2,
      status: 'running',
      activities: [{ id: 'a1', kind: 'tool', text: 'Читаю · AgentRunner.ts', status: 'completed' }]
    }
  }
  const normalized = normalizeSubagentSnapshot(v1Block.agent, { interrupted: true })
  assert.equal(normalized.status, 'interrupted')
  assert.equal(normalized.parentId, 'parent')
  assert.equal(normalized.roleLabel, 'Исследователь')
  assert.deepEqual(normalized.messages, [])

  const v2Block = {
    type: 'subagent',
    id: 'blk_2',
    agent: {
      id: 'sub_2',
      parentId: 'parent',
      rootRunId: 'run_1',
      depth: 1,
      role: 'reviewer',
      roleLabel: 'Ревьюер',
      name: 'Отмена и память',
      task: 'Проверить отмену',
      constraints: ['Только чтение'],
      color: 1,
      status: 'waiting_reply',
      currentActivity: 'Ждёт ответа от Исследователя',
      activities: [{ id: 'a2', kind: 'tool', text: 'Читаю RunJournal.ts', toolName: 'read_file', label: 'Читаю', target: 'RunJournal.ts', toolIcon: 'document', status: 'completed', createdAt: 10 }],
      messages: [{ id: 'm1', fromId: 'sub_2', fromName: 'Отмена и память', toId: 'parent', toName: 'Родитель', content: 'Нужно проверить', createdAt: 11, delivered: true, deliveredAt: 12 }],
      usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150, estimated: true, complete: false },
      elapsedMs: 1200,
      rounds: 2,
      createdAt: 5,
      updatedAt: 15
    }
  }
  assert.equal(isValidChatSessions([{ id: 's1', title: 'Тест', createdAt: 1, updatedAt: 2, messages: [{ id: 'msg1', role: 'assistant', blocks: [v1Block, v2Block] }] }]), true)
})

async function waitUntil(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitUntil timed out')
    await new Promise(r => setTimeout(r, 10))
  }
}

test('4th subagent enters queued status and starts automatically when a slot frees up', async () => {
  const { SubagentManager } = load()
  const pending = []
  const transport = (_url, init) => new Promise((resolve, reject) => {
    pending.push({ resolve, reject })
    init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  })
  const team = new SubagentManager(() => {}, new AbortController().signal)
  const a1 = team.spawn('Задача 1', 'explorer', board(transport), { name: 'Один' })
  const a2 = team.spawn('Задача 2', 'explorer', board(transport), { name: 'Два' })
  const a3 = team.spawn('Задача 3', 'reviewer', board(transport), { name: 'Три' })
  const a4 = team.spawn('Задача 4', 'reviewer', board(transport), { name: 'Четыре' })
  assert.equal(a1.status, 'running')
  assert.equal(a4.status, 'queued')
  await waitUntil(() => pending.length === 3)
  assert.equal(team.list().find(x => x.id === a4.id).status, 'queued')

  pending[0].resolve(answer({ content: 'Готово 1' }))
  await team.wait(a1.id, 5000)
  await waitUntil(() => pending.length === 4)
  assert.equal(team.list().find(x => x.id === a4.id).status, 'running')

  for (let i = 1; i < pending.length; i++) pending[i].resolve(answer({ content: `Готово ${i + 1}` }))
  await team.wait(undefined, 5000)
  await team.close()
})

test('parent observes peer messages, multi-recipient send delivers once, and wait reports timeout', async () => {
  const { SubagentManager, TeamControlTool } = load()
  const pending = []
  const transport = (_url, init) => new Promise((resolve, reject) => {
    pending.push({ resolve, reject })
    init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  })
  const input = board(transport)
  const team = new SubagentManager(() => {}, new AbortController().signal)
  const control = new TeamControlTool(team)
  const first = team.spawn('A', 'explorer', input, { name: 'Архитектура', constraints: ['Не менять файлы'] })
  const second = team.spawn('B', 'reviewer', input, { name: 'Ревью' })
  team.send(first.id, second.id, 'Проверь RunJournal')

  const parentInbox = team.consumeParentMessages()
  assert.ok(parentInbox.some(text => text.includes('Проверь RunJournal')))
  const secondMsg = team.list().find(x => x.id === second.id).messages[0]
  assert.equal(secondMsg.delivered, false)
  assert.equal(team.list().find(x => x.id === first.id).messages[0].id, secondMsg.id)

  const multiRes = await control.execute(JSON.stringify({ action: 'send', agent_ids: [first.id, second.id], message: 'Уточните оба' }), input)
  assert.equal(multiRes.success, true)
  const waitRes = await control.execute(JSON.stringify({ action: 'wait', timeout_ms: 20 }), input)
  const parsed = JSON.parse(waitRes.formattedContent)
  assert.equal(parsed.timedOut, true)
  assert.match(parsed.message, /ответ пока не получен/)

  pending.forEach(p => p.resolve(answer({ content: 'Итог' })))
  await team.wait(undefined, 5000)
  await team.close()
})

test('mutual wait cycle is detected immediately as deadlock and child prompt omits parent-only tools', async () => {
  const { SubagentManager } = load()
  const requests = []
  const pending = []
  const transport = async (_url, init) => {
    const body = JSON.parse(init.body)
    requests.push(body)
    return new Promise((resolve, reject) => {
      pending.push({ resolve, reject })
      init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
  }
  const team = new SubagentManager(() => {}, new AbortController().signal)
  const a = team.spawn('A', 'explorer', board(transport))
  const b = team.spawn('B', 'reviewer', board(transport))

  await new Promise(r => setTimeout(r, 30))
  const sys = requests[0].messages[0].content
  assert.equal(sys.includes('manage_agents'), false)
  assert.equal(sys.includes('zipply-visual'), false)
  assert.equal(sys.includes('stage_message'), false)

  const waitA = team.waitForReply(a.id, b.id, 5000)
  await new Promise(r => setTimeout(r, 10))
  assert.equal(team.list().find(x => x.id === a.id).status, 'waiting_reply')
  const resB = await team.waitForReply(b.id, a.id, 5000)
  assert.equal(resB.deadlock, true)
  assert.match(resB.message, /взаимн/i)

  pending.forEach(p => p.resolve(answer({ content: 'ok' })))
  await waitA
  await team.close()
})

test('exchange limits block runaway peer chatter and followup unwraps context snapshot', async () => {
  const { SubagentManager, mergeChildHistory } = load()
  const unwrapped = mergeChildHistory(
    [{ role: 'user', content: 'Старая задача' }],
    [
      { role: 'assistant', name: 'zipply_context_snapshot', content: JSON.stringify([{ role: 'user', content: 'Сжатая задача' }, { role: 'assistant', content: 'Сжатый ответ' }]) },
      { role: 'user', content: 'Новый шаг' }
    ]
  )
  assert.equal(unwrapped.some(m => m.name === 'zipply_context_snapshot'), false)
  assert.deepEqual(unwrapped.map(m => m.content), ['Сжатая задача', 'Сжатый ответ', 'Новый шаг'])

  const pending = []
  const transport = (_url, init) => new Promise((resolve, reject) => {
    const entry = { resolve, reject, body: JSON.parse(init.body) }
    pending.push(entry)
    init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  })
  const input = board(transport)
  const team = new SubagentManager(() => {}, new AbortController().signal)
  const a = team.spawn('A', 'explorer', input)
  const b = team.spawn('B', 'reviewer', input)
  await waitUntil(() => pending.length === 2)
  for (let i = 0; i < 12; i++) {
    team.send(a.id, b.id, `msg-${i}`)
  }
  assert.throws(() => team.send(a.id, b.id, 'overflow'), /лимит|очеред/i)
  let resolved = 0
  while (team.hasRunning()) {
    while (resolved < pending.length) {
      pending[resolved++].resolve(answer({ content: 'Первый отчёт' }))
    }
    await new Promise(r => setTimeout(r, 10))
  }
  await team.close()
})

test('worker edits preserve original checkpoint, including files outside the initial size budget', async t => {
  const fs = require('node:fs/promises')
  const os = require('node:os')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'worker-revert-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const dir = path.join(root, 'work')
  await fs.mkdir(dir)
  const target = path.join(dir,'large.txt')
  const original = 'x'.repeat(600 * 1024)
  await fs.writeFile(target, original)
  const { WorkspaceChangesService } = loadTs('src/main/services/changes/WorkspaceChangesService.ts')
  const { ZipplyAgent } = loadTs('src/main/agent/agents/ZipplyAgent.ts')
  const changes = new WorkspaceChangesService(path.join(root,'data'), async () => assert.fail('unexpected removal'))
  const args = ['session', dir, 'turn']
  await changes.createCheckpoint(...args)
  let step = 0
  const transport = async () => {
    const name = ['read_file','write_file'][step++]
    if (!name) return answer({ content:'Done.' })
    const params = name === 'read_file' ? {path:'large.txt', limit:1} : {path:'large.txt',content:'updated'}
    return answer({ content:null, tool_calls:[{id:'call'+step,type:'function',function:{name,arguments:JSON.stringify(params)}}] })
  }
  const config = { ...board(transport).getArtifact('config'), workspacePath:dir,
    onBeforeMutate: async paths => {
      for (const file of paths) await changes.capturePreEdit('session',dir,file,'agent','turn')
    } }
  const tools = new ZipplyAgent().getTools()
  const team = new (load().SubagentManager)(()=>{},new AbortController().signal)
  t.after(() => team.close())
  const child = team.spawn('Update large.txt','worker',{getArtifact:key=>({config,parentAgentTools:tools})[key]})
  const [result] = await team.wait(child.id,10000)
  assert.equal(result.status, 'completed')
  assert.equal(await fs.readFile(target,'utf8'),'updated')
  const preview = await changes.previewCheckpoint(...args)
  await changes.restoreCheckpoint(...args,preview.token)
  assert.equal(await fs.readFile(target,'utf8'),original)
})

test('RunJournal records subagent team outcomes and includes completed child results during reconciliation', async () => {
  const fs = require('node:fs/promises')
  const os = require('node:os')
  const { RunJournalStore } = loadTs('src/main/agent/core/RunJournal.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-journal-team-'))
  try {
    const store = new RunJournalStore(dir)
    await store.startRun({
      runId: 'run-team-1',
      sessionId: 'sess-1',
      requestId: 'req-1',
      agentId: 'zipply',
      workspacePath: dir,
      taskState: { goal: 'Проверить команду', constraints: [], acceptanceCriteria: [], confirmedFacts: [], nextStep: '' },
      history: [{ role: 'user', content: 'Проверь проект' }]
    })
    await store.updateSubagents('sess-1', [
      { id: 's1', parentId: 'parent', name: 'Архитектура', role: 'explorer', task: 'Изучи цикл', status: 'completed', result: 'Найдены 2 точки входа.', updatedAt: 10 },
      { id: 's2', parentId: 'parent', name: 'Ревью', role: 'reviewer', task: 'Проверь отмену', status: 'running', updatedAt: 11 }
    ], 'run-team-1')

    const loaded = await store.load('sess-1')
    assert.equal(loaded.subagents.length, 2)
    assert.equal(store.isResumable(loaded), true)

    const recon = await store.reconcileDiskState(loaded)
    assert.match(recon.reconciliationNote, /Архитектура/)
    assert.match(recon.reconciliationNote, /Найдены 2 точки входа/)
    assert.match(recon.reconciliationNote, /Ревью/)
    assert.match(recon.reconciliationNote, /прерван/i)
    const resumed = await store.startRun({ ...loaded, runId:'run-2', requestId:'req-2', resumeRunId:loaded.runId })
    const again = await store.startRun({ ...resumed, runId:'run-3', requestId:'req-3', resumeRunId:resumed.runId })
    assert.equal(again.checkpointId,'req-1')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('stopping one child leaves teammates running, blackboard stays isolated, and queued message waits for active tool', async () => {
  const { SubagentManager } = load()
  const { ToolBase } = loadTs('src/main/agent/core/ToolBase.ts')
  const { Blackboard } = loadTs('src/main/agent/core/Blackboard.ts')

  let releaseSlowTool
  let notifySlowToolStarted
  const slowToolStarted = new Promise(resolve => { notifySlowToolStarted = resolve })
  class SlowReadTool extends ToolBase {
    get name() { return 'read_file' }
    get description() { return 'Read mock file' }
    getDisplayInfo() { return { label: 'Читаю', targetName: 'src/app.ts' } }
    getExecutionPolicy() { return { domain: 'read', mutates: false, parallelSafe: true, cacheable: false } }
    async execute() {
      notifySlowToolStarted()
      await new Promise(done => { releaseSlowTool = done })
      return { formattedContent: 'file-contents', success: true, data: { toolIcon: 'document' } }
    }
  }
  class UnsafeWriteTool extends ToolBase {
    get name() { return 'write_file' }
    get description() { return 'Write mock file' }
    getExecutionPolicy() { return { domain: 'edit', mutates: true, parallelSafe: false, cacheable: false } }
    async execute() { return { formattedContent: 'wrote', success: true } }
  }

  const parentBoard = new Blackboard()
  parentBoard.setArtifact('config', { model: 'test', stream: false, requestTransport: async (_u, init) => {
    const body = JSON.parse(init.body)
    const id = body.messages.some(m => typeof m.content === 'string' && m.content.includes('Задача 1')) ? 1 : 2
    if (id === 1 && body.messages.filter(m => m.role === 'tool').length === 0) {
      return answer({ content: null, tool_calls: [{ id: 'r1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] })
    }
    if (id === 1 && !body.messages.some(m => typeof m.content === 'string' && m.content.includes('Не прерывай инструмент'))) {
      return answer({ content: 'Готово 1' })
    }
    if (id === 1) {
      return answer({ content: 'Учёл сообщение после инструмента' })
    }
    return new Promise((_res, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true }))
  }, accessMode: 'unrestricted' }, false)
  parentBoard.setArtifact('parentAgentTools', [new SlowReadTool(), new UnsafeWriteTool()], false)
  parentBoard.setHypothesis('parent_only', 'keep isolated', 'pending', undefined, false)

  const team = new SubagentManager(() => {}, new AbortController().signal)
  const first = team.spawn('Задача 1', 'explorer', parentBoard)
  const second = team.spawn('Задача 2', 'reviewer', parentBoard)

  await slowToolStarted
  // Queue message while read_file is executing — must not abort read_file
  team.send('parent', first.id, 'Не прерывай инструмент')
  // Stop second agent independently without stopping first
  assert.equal(team.stop(second.id), true)
  const [secondDone] = await team.wait(second.id, 5000)
  assert.equal(secondDone.status, 'cancelled')
  assert.equal(team.list().find(x => x.id === first.id).status, 'running')

  releaseSlowTool()
  const [firstDone] = await team.wait(first.id, 5000)
  assert.equal(firstDone.status, 'completed')
  assert.match(firstDone.result, /Учёл сообщение после инструмента/)
  assert.equal(firstDone.activities.some(a => a.toolName === 'read_file' && a.toolIcon === 'document'), true)
  assert.equal(firstDone.messages[0].delivered, true)
  assert.equal(parentBoard.getHypotheses().length, 1)
  await team.close()
})

test('auditor gets read-only shell/web, worker gets scoped edits only when parent is writable, and depth-2 recursion is capped', async () => {
  const { SubagentManager } = load()
  const { ToolBase } = loadTs('src/main/agent/core/ToolBase.ts')
  const { Blackboard } = loadTs('src/main/agent/core/Blackboard.ts')
  const { normalizeSubagentSnapshot } = loadTs('src/shared/subagents.ts')

  class StubTool extends ToolBase {
    constructor(n, mutates = false, domain = 'read') {
      super()
      this._n = n
      this._m = mutates
      this._d = domain
    }
    get name() { return this._n }
    get description() { return this._n }
    getExecutionPolicy() { return { domain: this._d, mutates: this._m, parallelSafe: !this._m, cacheable: false } }
    async execute() { return { formattedContent: 'ok', success: true } }
  }

  const parentTools = [
    new StubTool('read_file', false, 'read'),
    new StubTool('edit_file', true, 'edit'),
    new StubTool('terminal', false, 'shell'),
    new StubTool('web_search', false, 'web')
  ]
  const seenToolsByCall = []
  const transport = async (_url, init) => {
    const body = JSON.parse(init.body)
    const names = (body.tools || []).map(t => t.function.name)
    seenToolsByCall.push(names)
    return answer({ content: 'done' })
  }

  const writableBoard = new Blackboard()
  writableBoard.setArtifact('config', { model: 'test', stream: false, requestTransport: transport, accessMode: 'automatic' }, false)
  writableBoard.setArtifact('parentAgentTools', parentTools, false)

  const team = new SubagentManager(() => {}, new AbortController().signal)
  const aud = team.spawn('Audit deps', 'auditor', writableBoard)
  const wrk = team.spawn('Fix typo', 'worker', writableBoard)
  await team.wait(undefined, 10000)

  const audTools = seenToolsByCall.find(list => list.includes('web_search'))
  assert.ok(audTools, 'auditor should receive web_search')
  assert.ok(audTools.includes('terminal'))
  assert.ok(!audTools.includes('edit_file'))
  assert.ok(audTools.includes('manage_agents'))

  const wrkTools = seenToolsByCall.find(list => list.includes('edit_file'))
  assert.ok(wrkTools, 'worker should receive edit_file when parent is writable')
  assert.ok(wrkTools.includes('manage_agents'))

  // Parent read-only downgrades worker to read-only (no edit_file)
  const roSeen = []
  const roBoard = new Blackboard()
  roBoard.setArtifact('config', {
    model: 'test', stream: false, accessMode: 'read-only',
    requestTransport: async (_u, init) => {
      roSeen.push((JSON.parse(init.body).tools || []).map(t => t.function.name))
      return answer({ content: 'ro done' })
    }
  }, false)
  roBoard.setArtifact('parentAgentTools', parentTools, false)
  team.spawn('Try edit', 'worker', roBoard)
  await team.wait(undefined, 10000)
  assert.ok(!roSeen[0].includes('edit_file'))

  // Depth-2 manager only allows explorer/reviewer
  const d2Team = new SubagentManager(() => {}, new AbortController().signal, { depth: 2 })
  assert.throws(() => d2Team.spawn('Bad nested worker', 'worker', writableBoard), /read-only/)
  assert.equal(normalizeSubagentSnapshot({ ...aud }).role, 'auditor')
  assert.equal(normalizeSubagentSnapshot({ ...wrk }).role, 'worker')

  await d2Team.close()
  await team.close()
})

test('SubagentManager enforces shared MAX_AGENTS cap across nested teams', async () => {
  const { SubagentManager } = load()
  const sharedTreeState = { spawned: 23, maxTotal: 24 }
  const root = new SubagentManager(() => {}, new AbortController().signal, { treeState: sharedTreeState })
  const child = new SubagentManager(() => {}, new AbortController().signal, { depth: 2, treeState: sharedTreeState })
  const input = board(async () => answer({ content: 'ok' }))
  root.spawn('Allowed 24th agent', 'explorer', input)
  assert.throws(() => child.spawn('Exceeds tree cap', 'explorer', input), /лимит сабагентов/)
  await child.close()
  await root.close()
})
