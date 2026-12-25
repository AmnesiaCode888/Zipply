const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

function load(file, mocks = {}) {
  const result = buildSync({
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
  const origLoad = Module._load
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request]
    return origLoad.apply(this, arguments)
  }
  try {
    mod._compile(result.outputFiles[0].text, mod.filename)
  } finally {
    Module._load = origLoad
  }
  return mod.exports
}

test('repeated ranges across batches trigger recovery, preserve context and eventually stop without a forced write', async t => {
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-exploration-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  for (const file of ['a.ts', 'b.ts']) await fs.writeFile(path.join(dir, file), 'export const value = 42;\n'.repeat(12))
  const requests = []
  const events = []
  await AgentRunner.run(new ZipplyAgent(), [{ role: 'user', content: 'Чекни проект\nнадо добавить компонент' }], {
    workspacePath: dir, model: 'test', accessMode: 'automatic', runLimits: { rounds: 12 },
    requestTransport: async (_url, init) => {
      requests.push(JSON.parse(init.body).messages)
      const n = requests.length
      const args = n % 3 === 1 ? { paths: ['a.ts', 'b.ts'] } : { path: n % 3 ? 'b.ts' : 'a.ts', offset: n, limit: 2 }
      const delta = { tool_calls: [{ index: 0, id: 'read' + n, function: { name: 'read_file', arguments: JSON.stringify(args) } }] }
      return new Response('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: 'tool_calls' }] }) + '\n\n')
    }
  }, e => events.push(e))
  assert.equal(events.findLast(e => e.type === 'run_summary')?.summary.reason, 'no_progress')
  assert.ok(requests.some(ms => ms.some(m => m.content?.includes('Change strategy.'))))
  // Prefix-cache preservation keeps earlier tool results intact while still triggering recovery & stop.
  assert.ok(requests.some(ms => ms.some(m => m.role === 'tool' && m.content.includes('export const value'))))
  assert.ok(!requests.some(ms => ms.some(m => m.content?.includes('Duplicate result omitted'))))
  assert.deepEqual(await fs.readdir(dir).then(files => files.filter(f => f.endsWith('.ts')).sort()), ['a.ts', 'b.ts'])
})

test('an implementation run can leave a broad survey and deliver an edit on the focus reminder', async t => {
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-focus-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  await fs.writeFile(path.join(dir, 'example.txt'), 'a\nb\nc\nd\ne\nf')
  let reads = 0
  let wrote = false
  const events = []
  await AgentRunner.run(new ZipplyAgent(), [{ role: 'user', content: 'Чекни проект, надо создать файл result.txt' }], {
    workspacePath: dir, model: 'test', accessMode: 'automatic', runLimits: { rounds: 10 },
    requestTransport: async (_url, init) => {
      const ms = JSON.parse(init.body).messages
      const edit = ms.some(m => m.content?.includes('Use the evidence already gathered'))
      const args = edit ? { path: 'result.txt', content: 'done' } : { path: 'example.txt', offset: ++reads, limit: 1 }
      const delta = wrote ? { content: 'Готово' } : { tool_calls: [{ index: 0, id: edit ? 'write' : 'r' + reads,
        function: { name: edit ? 'write_file' : 'read_file', arguments: JSON.stringify(args) } }] }
      const finish_reason = wrote ? 'stop' : 'tool_calls'
      wrote ||= edit
      return new Response('data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\n')
    }
  }, e => events.push(e))
  assert.equal(await fs.readFile(path.join(dir, 'result.txt'), 'utf8'), 'done')
  assert.ok(reads < 6)
  assert.equal(events.findLast(e => e.type === 'run_summary').summary.reason, 'completed')
})

test('new ranges and changed versions remain useful even in a long investigation', () => {
  const { ExplorationProgress } = load('src/main/agent/core/ExplorationProgress.ts')
  const progress = new ExplorationProgress()
  const read = (start, end, version = 'v1') => progress.observe([{ name: 'read_file', result: '', data: {
    range: { path: 'a', start, end, version }
  } }])
  for (let i = 1; i < 50; i++) assert.notEqual(read(i, i + 1), 'blocked')
  read(2, 20)
  assert.equal(read(3, 25), 'focus')
  assert.equal(read(3, 25, 'v2'), undefined)
  assert.equal(read(3, 25, 'v2'), undefined)
})

test('AgentRunner aborts in-flight LLM stream on steer, preserves partial text, and immediately starts next round', async () => {
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-steer-stream-'))
  try {
    const sentBodies = []
    const steerQueue = []
    const listeners = new Set()
    let turn = 0
    let firstReqAborted = false

    const transport = async (_url, init) => {
      const body = JSON.parse(init.body)
      sentBodies.push(body)
      turn++

      if (turn === 1) {
        const encoder = new TextEncoder()
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Начинаю делать "}}]}\n\n'))
            init.signal.addEventListener('abort', () => {
              firstReqAborted = true
              try { controller.error(new DOMException('Aborted', 'AbortError')) } catch {}
            }, { once: true })
          }
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }

      const encoder = new TextEncoder()
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Понял, делаю по-другому."},"finish_reason":"stop"}]}\n\n'))
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
          controller.close()
        }
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }

    const events = []
    let steered = false
    await AgentRunner.run(
      new ZipplyAgent(),
      [{ role: 'user', content: 'Сделай задачу' }],
      {
        workspacePath: dir,
        model: 'gpt-4.1',
        apiKey: 'test',
        stream: true,
        accessMode: 'automatic',
        requestTransport: transport,
        consumeSteers: () => steerQueue.splice(0),
        subscribeSteer: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        }
      },
      evt => {
        events.push(evt)
        if (!steered && evt.type === 'token' && evt.content === 'Начинаю делать ') {
          steered = true
          steerQueue.push('Подожди, сделай по-другому')
          for (const fn of [...listeners]) fn()
        }
      }
    )

    assert.equal(firstReqAborted, true)
    assert.equal(sentBodies.length, 2)
    const secondMessages = sentBodies[1].messages
    assert.equal(secondMessages.some(m => m.role === 'assistant' && m.content === 'Начинаю делать'), true)
    assert.equal(secondMessages.some(m => m.role === 'user' && m.content === 'Подожди, сделай по-другому'), true)
    assert.equal(events.some(e => e.type === 'steer_applied' && e.content === 'Подожди, сделай по-другому'), true)
    assert.equal(events.some(e => e.type === 'run_summary' && e.summary?.reason === 'completed'), true)
    assert.equal(events.some(e => e.type === 'done'), true)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('AgentInteractionBroker.rejectQuestionsForRequest unblocks pending ask_user for matching request only', async () => {
  const { AgentInteractionBroker } = load('src/main/ipc/AgentInteractionBroker.ts', {
    electron: { ipcMain: { on() {} } }
  })

  const broker = new AgentInteractionBroker()
  const controller = new AbortController()
  const sender = {
    id: 42,
    isDestroyed: () => false,
    once() {},
    removeListener() {},
    send() {}
  }

  const ask1 = broker.createAskUser({
    sender,
    requestId: 'req-1',
    signal: controller.signal,
    isCurrent: () => true
  })({ question: 'Выбрать вариант?', options: ['A', 'B'] })

  const ask2 = broker.createAskUser({
    sender,
    requestId: 'req-2',
    signal: controller.signal,
    isCurrent: () => true
  })({ question: 'Другой вопрос?', options: ['X', 'Y'] })

  broker.rejectQuestionsForRequest(42, 'req-1')
  assert.equal(await ask1, null)

  controller.abort()
  assert.equal(await ask2, null)
})
