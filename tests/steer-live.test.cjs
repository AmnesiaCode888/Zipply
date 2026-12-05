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
