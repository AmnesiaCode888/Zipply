const { test } = require('node:test')
const assert = require('node:assert/strict')
const { transformSync } = require('esbuild')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const { EventEmitter } = require('node:events')
const coreBundles = new Map()

function harness(options = {}) {
  let runOutcome, telemetryModule
  const handlers = {}
  const runs = []
  const stopCalls = []
  const titleRequests = []
  const ipcMain = {
    on: (name, fn) => { handlers[name] = fn },
    handle: (name, fn) => { handlers[name] = fn }
  }
  const original = Module._load
  try {
    Module._load = function (id, ...args) {
      if (['../agent/core/RunJournal', '../agent/core/journalSteers', '../agent/core/RunAccess', '../agent/core/TeamExecution',
        '../agent/core/HarnessExperiments', '../agent/core/TurnMessages'].includes(id)) {
        const file = path.resolve('src/main/agent/core', path.basename(id) + '.ts')
        if (!coreBundles.has(id)) coreBundles.set(id, require('esbuild').buildSync({
          entryPoints: [file], bundle: true, packages: 'external', write: false, platform: 'node', format: 'cjs'
        }).outputFiles[0].text)
        const local = new Module(file, module)
        local.filename = file
        local.paths = module.paths
        local._compile(coreBundles.get(id), file)
        return local.exports
      }
      if (id === './AgentInteractionBroker' || id === './agentIpcTypes') {
        const ipcFile = path.resolve('src/main/ipc', `${path.basename(id)}.ts`)
        const local = new Module(ipcFile, module)
        local.filename = ipcFile
        local.paths = module.paths
        local._compile(transformSync(fs.readFileSync(ipcFile, 'utf8'), { loader: 'ts', format: 'cjs' }).code, ipcFile)
        return local.exports
      }
      if (id === '../agent/core/runTelemetry') {
        if (telemetryModule) return telemetryModule
        const file = path.resolve('src/main/agent/core/runTelemetry.ts')
        const telemetry = new Module(file, module)
        telemetry._compile(transformSync(fs.readFileSync(file, 'utf8'), { loader: 'ts', format: 'cjs' }).code, file)
        runOutcome = telemetry.exports.runOutcome
        telemetryModule = telemetry.exports
        return telemetryModule
      }
      if (['./Training', './PlatformPaths', './operationStatus', '../services/operationStatus', './withAbort', '../services/AgentRunService',
        '../agent/core/CompactionSummary', '../agent/core/journalHistory'].includes(id)) {
        const svcFile = path.resolve('src/main/services', `${id}.ts`)
        const svc = new Module(svcFile, module)
        svc.filename = svcFile
        svc.paths = module.paths
        svc._compile(transformSync(fs.readFileSync(svcFile, 'utf8'), { loader: 'ts', format: 'cjs' }).code, svcFile)
        return svc.exports
      }
      if (id === '../../shared/apiError' || id === '../../shared/chatTitle' || id === '../../shared/agentProfiles' || id === '../../shared/scheduledTasks') {
        const sharedFile = path.resolve('src/shared', `${path.basename(id)}.ts`)
        const shared = new Module(sharedFile, module)
        shared.filename = sharedFile
        shared.paths = module.paths
        shared._compile(transformSync(fs.readFileSync(sharedFile, 'utf8'), { loader: 'ts', format: 'cjs' }).code, sharedFile)
        return shared.exports
      }
      if (id === 'electron') return { ipcMain, BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null } }
      if (id === './CybersecurityClassifier') return { classifyCybersecurityRequest: async () => false, isCybersecurityChatModel: () => false }
      if (id === '../agent/index') {
        return {
          runAgent: (...args) => new Promise(resolve => runs.push({ signal: args[4], resolve, config: args[2], emit: args[3] }))
        }
      }
      if (id === '../agent/services/SubagentManager') {
        class SubagentManager {
          constructor() {}
          async close() {}
          stop() { return false }
          hasRunning() { return false }
          consumeParentMessages() { return [] }
        }
        class TeamControlTool { constructor() {} }
        class TeamMessageTool { constructor() {} }
        return { SubagentManager, TeamControlTool, TeamMessageTool }
      }
      if (id === '../agent/services/ChatService') {
        return {
          ChatService: {
            chat: async (config, messages) => {
              titleRequests.push({ config, messages })
              if (options.chatHandler) return options.chatHandler(config, messages)
              return { content: options.generatedTitle ?? '"Исправление диалога настроек."' }
            }
          }
        }
      }
      if (id === '../agent/services/ProcessManager') {
        return {
          processManager: {
            stopSender: async senderId => stopCalls.push(['process:sender', senderId]),
            stopSenderRequest: async (senderId, requestId) => stopCalls.push(['process:request', senderId, requestId]),
            stopSession: async (senderId, sessionId) => stopCalls.push(['process:session', senderId, sessionId])
          }
        }
      }
      if (id === '../agent/services/TerminalSessionManager') {
        return {
          terminalSessionManager: {
            stopRequest: async (senderId, requestId) => stopCalls.push(['terminal:request', senderId, requestId]),
            stopSession: async (senderId, sessionId) => stopCalls.push(['terminal:session', senderId, sessionId])
          }
        }
      }
      return original.call(this, id, ...args)
    }
    const file = path.resolve('src/main/ipc/AgentIpcHandler.ts')
    const mod = new Module(file, module)
    mod.filename = file
    mod.paths = module.paths
    mod._compile(transformSync(fs.readFileSync(file, 'utf8'), { loader: 'ts', format: 'cjs' }).code, file)
    new mod.exports.AgentIpcHandler(options.provider, options.journal).register()
  } finally {
    Module._load = original
  }
  const sender = id => {
    const s = new EventEmitter()
    s.id = id
    s.mainFrame = {}
    s.isDestroyed = () => false
    s.send = () => {}
    return s
  }
  const mainEvent = s => ({ sender: s, senderFrame: s.mainFrame })
  return { handlers, runs, sender, mainEvent, stopCalls, titleRequests, runOutcome }
}

test('automatic wallet uses the authenticated owner and ignores renderer opt-in and obsolete caps', async () => {
  const { handlers, runs, sender, mainEvent } = harness({
    provider: { getChatConfig: () => ({ authMode: 'zipply', model: 'test', cacheAccount: 'mine' }) }
  })
  const event = mainEvent(sender(5))
  for (const overageAccount of [undefined, 'other', 'mine']) {
    const run = handlers['agent:chat'](event, {
      requestId: 'balance-' + runs.length,
      settings: { taskBudgetCents: 1, billing: {source:'overage:other'}, overageAccount }
    })
    const active = runs.at(-1)
    assert.equal(active.config.billing.source, 'overage:mine')
    assert.equal(active.config.taskBudgetCents, undefined)
    assert.equal(active.config.taskBudget, undefined)
    active.resolve()
    await run
  }
})

test('stop while loading resume preserves request identity and never starts another model call', async () => {
  const started = [], finished = []
  const journal = {
    load: async () => ({ runId: 'old', history: [], taskState: { goal: 'example' } }),
    isResumable: () => true,
    reconcileDiskState: async () => ({}),
    startRun: async record => { started.push(record); return record },
    finishRun: async (...args) => { finished.push(args) }
  }
  const { handlers, runs, sender, mainEvent } = harness({ journal })
  const event = mainEvent(sender(7))
  const payload = { sessionId: 's', requestId: 'new', expectedRunId: 'old', settings: { workspacePath: process.cwd() } }
  await handlers['agent:resume'](event, { ...payload, expectedRunId: 'stale' })
  assert.equal(started.length, 0)
  const pending = handlers['agent:resume'](event, payload)
  handlers['agent:cancel'](event, { requestId: 'new', source: 'stop' })
  await pending
  assert.equal(runs.length, 0)
  assert.equal(started[0].requestId, 'new')
  assert.equal(started[0].resumeRunId, 'old')
  assert.equal(finished[0][1], 'cancelled')
  assert.equal(finished[0][5], true)
})

test('resume retries only the journal read and reconciliation, never the entire agent or fallback history', async t => {
  const waits = []
  t.mock.method(require('node:timers/promises'), 'setTimeout', async ms => { waits.push(ms) })
  const record = { runId: 'old', history: [{ role: 'user', content: 'saved' }], taskState: { goal: 'saved' }, pendingSteers: [] }
  let loads = 0, checks = 0, starts = 0
  const journal = {
    load: async () => { if (!loads++) throw new Error('busy'); return record },
    isResumable: () => true,
    reconcileDiskState: async () => { if (!checks++) throw new Error('locked'); return {} },
    startRun: async input => { starts++; return { ...input, tools: [], pendingSteers: [] } },
    finishRun: async () => ({ pending: false })
  }
  const { handlers, runs, sender, mainEvent } = harness({ journal })
  const owner = sender(3), events = []
  owner.send = (_, event) => events.push(event)
  const pending = handlers['agent:resume'](mainEvent(owner), {
    sessionId: 'chat', requestId: 'resume', expectedRunId: 'old', settings: { workspacePath: process.cwd() },
    fallbackHistory: [{ role: 'user', content: 'fallback' }]
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events.map(event => event.type), ['operation_wait'])
  assert.equal(runs.length, 1)
  runs[0].emit({ type: 'done' })
  runs[0].resolve()
  await pending
  assert.deepEqual(waits, [15000, 15000])
  assert.deepEqual([loads, checks, starts], [3, 2, 1])
  assert.deepEqual(events.map(event => event.type), ['operation_wait', 'done'])
  // Only the sender-wide process cleanup listener outlives a completed run.
  assert.equal(owner.listenerCount('destroyed'), 1)
})

test('Stop during a resume outage releases the pending IPC request without resubmitting history', async () => {
  let loads = 0
  const journal = { load: async () => { loads++; throw new Error('disk busy') } }
  const { handlers, runs, sender, mainEvent } = harness({ journal })
  const owner = sender(8), event = mainEvent(owner), notifications = []
  const payload = { sessionId: 'chat', requestId: 'resume', fallbackHistory: [{ role: 'user', content: 'fallback' }] }
  owner.send = (_, msg) => {
    notifications.push(msg.type)
    if (msg.type === 'operation_wait') handlers['agent:cancel'](event, { ...payload, source: 'stop' })
  }
  await handlers['agent:resume'](event, payload)
  await handlers['agent:resume'](event, payload)
  assert.equal(runs.length, 0)
  assert.equal(loads, 2)
  assert.deepEqual(notifications, ['operation_wait', 'done', 'operation_wait', 'done'])
})

test('replacing an id retains the new controller after the old request finishes', async () => {
  const { handlers, runs, sender, mainEvent } = harness()
  const event = mainEvent(sender(1))
  const first = handlers['agent:chat'](event, { requestId: 'same' })
  const second = handlers['agent:chat'](event, { requestId: 'same' })
  assert.equal(runs[0].signal.aborted, true)
  runs[0].resolve()
  await first
  handlers['agent:cancel'](event, { requestId: 'same' })
  assert.equal(runs[1].signal.aborted, true)
  runs[1].resolve()
  await second
})

test('process owner is assigned by IPC and scoped to the sender and chat', async () => {
  const { handlers, runs, sender, mainEvent } = harness()
  const s = sender(7)
  const run = handlers['agent:chat'](
    mainEvent(s),
    {
      requestId: 'request',
      sessionId: 'session',
      settings: {
        workspacePath: 'project',
        processOwner: { senderId: 99 },
        subagentOwner: { senderId: 99, sessionId: 'other' },
        subagentDependencyPaths: ['C:\\sensitive']
      }
    }
  )
  assert.equal(runs[0].config.processOwner.senderId, 7)
  assert.equal(runs[0].config.processOwner.sessionId, 'session')
  assert.equal(runs[0].config.subagentOwner, undefined)
  assert.equal(runs[0].config.subagentDependencyPaths, undefined)
  assert.equal(runs[0].config.requestId, 'request')
  runs[0].resolve()
  await run
})

test('agent:generateTitle uses provider light model config and cleans quotes', async () => {
  const titleConfig = {
    model: 'zipply-1-lite',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'secret',
    apiMode: 'chat_completions'
  }
  const { handlers, sender, titleRequests } = harness({
    provider: { getTitleConfig: () => titleConfig }
  })
  const owner = sender(5)
  owner.mainFrame = {}
  const title = await handlers['agent:generateTitle'](
    { sender: owner, senderFrame: owner.mainFrame },
    { userMessage: 'Почини закрытие диалога настроек при вставке текста' }
  )
  assert.equal(title, 'Исправление диалога настроек.')
  assert.equal(titleRequests[0].config.model, 'zipply-1-lite')
  assert.equal(titleRequests[0].config.reasoningEffort, 'none')

  const rejected = await handlers['agent:generateTitle'](
    { sender: owner, senderFrame: {} },
    { userMessage: 'anything' }
  )
  assert.equal(rejected, null)
})

test('discarding a chat stops process and terminal sessions in that owner scope', () => {
  const { handlers, sender, stopCalls } = harness()
  const owner = sender(13)
  owner.mainFrame = {}
  handlers['agent:discardSession']({ sender: owner, senderFrame: owner.mainFrame }, { sessionId: 'chat-a' })
  assert.deepEqual(stopCalls, [
    ['process:session', 13, 'chat-a'],
    ['terminal:session', 13, 'chat-a']
  ])
})

test('destroyed renderer aborts each of its active runs and cleans listeners after completion', async () => {
  const { handlers, runs, sender, mainEvent, stopCalls } = harness()
  const s = sender(1)
  const event = mainEvent(s)
  const first = handlers['agent:chat'](event, { requestId: 'one' })
  const second = handlers['agent:chat'](event, { requestId: 'two' })
  s.emit('destroyed')
  assert.equal(runs[0].signal.aborted, true)
  assert.equal(runs[1].signal.aborted, true)
  assert.deepEqual(stopCalls, [['process:sender', 1]])
  runs.forEach(run => run.resolve())
  await Promise.all([first, second])
  assert.equal(s.listenerCount('destroyed'), 0)
})

test('a different renderer cannot cancel or replace another renderer request', async () => {
  const { handlers, runs, sender, mainEvent } = harness()
  const firstSender = mainEvent(sender(1))
  const secondSender = mainEvent(sender(2))
  const first = handlers['agent:chat'](firstSender, { requestId: 'same' })
  handlers['agent:cancel'](secondSender, { requestId: 'same' })
  assert.equal(runs[0].signal.aborted, false)
  const second = handlers['agent:chat'](secondSender, { requestId: 'same' })
  assert.equal(runs[0].signal.aborted, false)
  handlers['agent:cancel'](firstSender, { requestId: 'same' })
  assert.equal(runs[0].signal.aborted, true)
  assert.equal(runs[1].signal.aborted, false)
  runs.forEach(run => run.resolve())
  await Promise.all([first, second])
})

test('superseded runs cannot emit or ask approval, while ordinary cancellation still emits its final event', async () => {
  const { handlers, runs, sender, mainEvent } = harness()
  const s = sender(1)
  const sent = []
  s.send = (_channel, event) => sent.push(event)
  const event = mainEvent(s)
  const first = handlers['agent:chat'](event, { requestId: 'same' })
  const second = handlers['agent:chat'](event, { requestId: 'same' })
  runs[0].emit({ type: 'error', message: 'old' })
  const approved = await runs[0].config.confirmAction({ kind: 'file', command: '' })
  assert.equal(approved, false)
  assert.equal(sent.some(message => message.message === 'old' || message.type === 'approval_request'), false)
  handlers['agent:cancel'](event, { requestId: 'same' })
  runs[1].emit({ type: 'history', messages: [] })
  runs[1].emit({ type: 'error', message: 'cancelled' })
  assert.deepEqual(sent.map(message => message.type), ['history', 'error'])
  assert.equal(sent[1].message, 'cancelled')
  runs.forEach(run => run.resolve())
  await Promise.all([first, second])
})

test('questions accept only the owning sender and request and stop waiting on cancellation', async () => {
  const { handlers, runs, sender, mainEvent } = harness()
  const owner = sender(1)
  const events = []
  owner.send = (_, event) => events.push(event)
  const run = handlers['agent:chat'](mainEvent(owner), { requestId: 'one' })
  const answer = runs[0].config.askUser({ question: 'Выберите цвет', options: ['Белый', 'Чёрный'] })
  const question = events.find(event => event.type === 'question_request')
  assert.ok(question)
  handlers['agent:answer'](mainEvent(sender(2)), { requestId: 'one', questionId: question.questionId, answer: 'Белый' })
  handlers['agent:answer'](mainEvent(owner), { requestId: 'other', questionId: question.questionId, answer: 'Белый' })
  handlers['agent:answer'](mainEvent(owner), { requestId: 'one', questionId: question.questionId, answer: 'Чёрный' })
  assert.equal(await answer, 'Чёрный')
  const cancelled = runs[0].config.askUser({ question: 'Ещё вопрос', options: [] })
  handlers['agent:cancel'](mainEvent(owner), { requestId: 'one' })
  assert.equal(await cancelled, null)
  runs[0].resolve()
  await run
})

test('group answers require the owning request and one nonempty answer per question', async () => {
  const { handlers, runs, sender, mainEvent } = harness()
  const owner = sender(1)
  const events = []
  owner.send = (_, event) => events.push(event)
  const run = handlers['agent:chat'](mainEvent(owner), { requestId: 'one' })
  const pending = runs[0].config.askUser({ questions: [{ question: 'A', options: [] }, { question: 'B', options: [] }] })
  const id = events[0].questionId
  let settled = false
  pending.then(() => { settled = true })
  for (const [source, requestId, answer] of [
    [sender(2), 'one', ['x', 'y']],
    [owner, 'other', ['x', 'y']],
    [owner, 'one', ['x']],
    [owner, 'one', ['x', ' ']],
    [owner, 'one', 'x']
  ]) {
    handlers['agent:answer'](mainEvent(source), { requestId, questionId: id, answer })
  }
  await Promise.resolve()
  assert.equal(settled, false)
  handlers['agent:answer'](mainEvent(owner), { requestId: 'one', questionId: id, answer: [' x ', ' y '] })
  assert.deepEqual(await pending, ['x', 'y'])
  const otherRun = handlers['agent:chat'](mainEvent(owner), { requestId: 'two' })
  const one = runs[0].config.askUser({ questions: [{ question: 'A', options: [] }] })
  const two = runs[1].config.askUser({ questions: [{ question: 'B', options: [] }] })
  const idOne = events.at(-2).questionId
  const idTwo = events.at(-1).questionId
  handlers['agent:answer'](mainEvent(owner), { requestId: 'two', questionId: idOne, answer: ['wrong'] })
  handlers['agent:answer'](mainEvent(owner), { requestId: 'one', questionId: idOne, answer: null })
  assert.equal(await one, null)
  handlers['agent:answer'](mainEvent(owner), { requestId: 'two', questionId: idTwo, answer: ['ok'] })
  assert.deepEqual(await two, ['ok'])
  const cancelled = runs[1].config.askUser({ questions: [{ question: 'C', options: [] }] })
  handlers['agent:cancel'](mainEvent(owner), { requestId: 'two' })
  assert.equal(await cancelled, null)
  runs[1].resolve()
  await otherRun
  runs[0].resolve()
  await run
})

test('agent:generateTitle retries without reasoningEffort, supports streaming-only endpoints, and falls back to main model', async () => {
  const titleConfig = {
    model: 'zipply-1-lite',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'secret',
    apiMode: 'responses'
  }
  const { handlers, sender, titleRequests } = harness({
    provider: {
      getTitleConfig: () => titleConfig,
      getChatConfig: () => ({ ...titleConfig, model: 'openai/gpt-4.1' })
    },
    chatHandler: async config => {
      if (config.model === 'zipply-1-lite' && config.reasoningEffort === 'none') {
        throw new Error('API error HTTP 400: Unsupported value: none')
      }
      if (config.model === 'zipply-1-lite' && config.reasoningEffort === 'default') {
        return { content: '' }
      }
      if (config.model === 'openai/gpt-4.1' && config.stream === false) {
        throw new Error('API error HTTP 400: Stream must be set to true')
      }
      return { content: 'Тема: **Настройка автоназвания чатов**' }
    }
  })
  const owner = sender(21)
  owner.mainFrame = {}
  const title = await handlers['agent:generateTitle'](
    { sender: owner, senderFrame: owner.mainFrame },
    { userMessage: 'Почини автоназвание чатов' }
  )
  assert.equal(title, 'Настройка автоназвания чатов')
  assert.deepEqual(
    titleRequests.map(r => ({ model: r.config.model, effort: r.config.reasoningEffort, stream: r.config.stream })),
    [
      { model: 'zipply-1-lite', effort: 'none', stream: false },
      { model: 'zipply-1-lite', effort: 'default', stream: false },
      { model: 'openai/gpt-4.1', effort: 'default', stream: false },
      { model: 'openai/gpt-4.1', effort: 'default', stream: true }
    ]
  )
})

test('agent:setAccessMode updates active non-scheduled run accessMode and ignores subframe calls', async () => {
  const { handlers, runs, sender } = harness()
  const mainEvent = s => ({ sender: s, senderFrame: s.mainFrame })
  const owner = sender(30)
  const pending = handlers['agent:chat'](mainEvent(owner), {
    requestId: 'req-live-mode',
    sessionId: 'sess-live-mode',
    settings: { accessMode: 'confirm' }
  })
  assert.equal(runs[0].config.accessMode, 'confirm')

  handlers['agent:setAccessMode']({ sender: owner, senderFrame: {} }, { accessMode: 'unrestricted' })
  assert.equal(runs[0].config.accessMode, 'confirm')

  handlers['agent:setAccessMode'](mainEvent(owner), { accessMode: 'unrestricted' })
  assert.equal(runs[0].config.accessMode, 'unrestricted')

  runs[0].resolve()
  await pending
})

test('the IPC stop source reaches only the matching run, and generic cancellation stays unknown', async () => {
  const { handlers, runs, sender, mainEvent, runOutcome } = harness()
  const event = mainEvent(sender(1))
  const other = mainEvent(sender(2))
  const first = handlers['agent:chat'](event, { requestId: 'task' })
  const second = handlers['agent:chat'](other, { requestId: 'task' })
  handlers['agent:cancel'](event, { requestId: 'task', source: 'stop' })
  assert.equal(runOutcome('cancelled', '', undefined, runs[0].signal), 9)
  assert.equal(runs[1].signal.aborted, false)
  handlers['agent:cancel'](other, { requestId: 'task' })
  assert.equal(runOutcome('cancelled', '', undefined, runs[1].signal), 0)
  runs.forEach(run => run.resolve())
  await Promise.all([first, second])
})
