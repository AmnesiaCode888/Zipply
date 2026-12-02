const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file) {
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
  mod._compile(result.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('StageMessageTool validates action, message length, previous_result, and returns stageControl payload', async () => {
  const { StageMessageTool } = load('src/main/agent/tools/StageMessageTool.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  const tool = new StageMessageTool()

  assert.equal(tool.name, 'stage_message')
  assert.deepEqual(tool.getExecutionPolicy(), {
    domain: 'meta',
    mutates: false,
    parallelSafe: false,
    cacheable: false,
    skipApproval: true,
    hideFromActivity: true
  })

  assert.match(tool.validate(JSON.stringify({ action: 'invalid', message: 'ok' })) || '', /action/i)
  assert.match(tool.validate(JSON.stringify({ action: 'start', message: '   ' })) || '', /message/i)
  assert.match(tool.validate(JSON.stringify({ action: 'start', message: 'a'.repeat(501) })) || '', /500/)
  assert.equal(tool.validate(JSON.stringify({ action: 'finish', message: 'Готово', previous_result: 'Лишнее' })), null)
  assert.equal(
    tool.validate(JSON.stringify({ action: 'start', message: 'Изучаю код.\nПроверю модули.', previous_result: 'Готово' })),
    null
  )

  const res = await tool.execute(
    JSON.stringify({
      action: 'start',
      message: '  Изучаю   проект. \nПосмотрю модули.  ',
      previous_result: '  Первый шаг завершён. '
    }),
    new Blackboard()
  )
  assert.equal(res.formattedContent, 'ok')
  assert.equal(res.success, true)
  assert.deepEqual(res.data, {
    stageControl: {
      action: 'start',
      message: 'Изучаю проект. Посмотрю модули.',
      previousResult: 'Первый шаг завершён.'
    }
  })
})

test('ZipplyAgent registers stage_message by default', () => {
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')
  const agent = new ZipplyAgent()
  assert.ok(agent.getHandler('stage_message'))
  assert.equal(agent.getTools().some(tool => tool.name === 'stage_message'), true)
})

test('AgentRunner emits stage_start/stage_rewrite cleanly, hides stage_message from tool events, auto-closes dangling stage, and emits non-streamed final token', async () => {
  const { runAgent } = load('src/main/agent/index.ts')
  const originalFetch = global.fetch
  let step = 0
  const capturedBodies = []
  global.fetch = async (_url, init) => {
    step++
    capturedBodies.push(JSON.parse(init.body))
    if (step === 1) {
      return Response.json({
        choices: [{
          message: {
            content: null,
            tool_calls: [{ id: 's1', type: 'function', function: { name: 'stage_message', arguments: JSON.stringify({ action: 'start', message: 'Изучаю входные настройки.' }) } }]
          }
        }]
      })
    }
    if (step === 2) {
      return Response.json({
        choices: [{
          message: {
            content: null,
            tool_calls: [{ id: 's2', type: 'function', function: { name: 'stage_message', arguments: JSON.stringify({ action: 'start', previous_result: 'Настройки изучены.', message: 'Собираю итоговый отчёт.' }) } }]
          }
        }]
      })
    }
    return Response.json({ choices: [{ message: { content: 'Финальный ответ пользователю.' } }] })
  }

  const events = []
  try {
    await runAgent('zipply', [{ role: 'user', content: 'Проверь настройки' }], { model: 'test', stream: false }, e => events.push(e))
  } finally {
    global.fetch = originalFetch
  }

  assert.equal(events.some(e => e.type === 'tool_start' || e.type === 'tool_result' || e.type === 'tool_call_stream'), false)
  const stageEvents = events.filter(e => e.type === 'stage_start' || e.type === 'stage_rewrite')
  assert.notEqual(stageEvents[0].stageId, stageEvents[2].stageId)
  assert.deepEqual(stageEvents.map(({ type, stageId, message, state }) => ({ type, stageId, message, state })), [
    { type: 'stage_start', stageId: stageEvents[0].stageId, message: 'Изучаю входные настройки.', state: undefined },
    { type: 'stage_rewrite', stageId: stageEvents[0].stageId, message: 'Настройки изучены.', state: 'done' },
    { type: 'stage_start', stageId: stageEvents[2].stageId, message: 'Собираю итоговый отчёт.', state: undefined },
    { type: 'stage_rewrite', stageId: stageEvents[2].stageId, message: undefined, state: 'done' }
  ])

  const tokenText = events.filter(e => e.type === 'token').map(e => e.content).join('')
  assert.equal(tokenText, 'Финальный ответ пользователю.')
  assert.equal(events.some(e => e.type === 'done'), true)
  assert.equal(capturedBodies[1].messages.some(m => m.role === 'tool' && m.name === 'stage_message'), true)
})

test('AgentRunner finish without open stage creates completed stage cleanly and emits final token', async () => {
  const { runAgent } = load('src/main/agent/index.ts')
  const originalFetch = global.fetch
  let step = 0
  global.fetch = async () => {
    step++
    if (step === 1) {
      return Response.json({
        choices: [{
          message: {
            content: null,
            tool_calls: [{ id: 'f1', type: 'function', function: { name: 'stage_message', arguments: JSON.stringify({ action: 'finish', message: 'Проверка завершена.' }) } }]
          }
        }]
      })
    }
    return Response.json({ choices: [{ message: { content: 'Всё готово.' } }] })
  }
  const events = []
  try {
    await runAgent('zipply', [{ role: 'user', content: 'Быстрая проверка' }], { model: 'test', stream: false }, e => events.push(e))
  } finally {
    global.fetch = originalFetch
  }
  const stageEvents = events.filter(e => e.type === 'stage_start' || e.type === 'stage_rewrite')
  assert.equal(stageEvents.length, 2)
  assert.equal(stageEvents[0].type, 'stage_start')
  assert.equal(stageEvents[1].type, 'stage_rewrite')
  assert.equal(stageEvents[1].state, 'done')
  assert.equal(stageEvents[1].message, 'Проверка завершена.')
})

test('AgentRunner emits stage_start BEFORE batched tools start and attaches stageId to tool_start/tool_result', async () => {
  const { runAgent } = load('src/main/agent/index.ts')
  const originalFetch = global.fetch
  let step = 0
  global.fetch = async () => {
    step++
    if (step === 1) {
      return Response.json({
        choices: [{
          message: {
            content: null,
            tool_calls: [
              { id: 'st1', type: 'function', function: { name: 'stage_message', arguments: JSON.stringify({ action: 'start', message: 'Ищу документацию.' }) } },
              { id: 'w1', type: 'function', function: { name: 'mock_search', arguments: JSON.stringify({ q: 'tavily' }) } }
            ]
          }
        }]
      })
    }
    return Response.json({ choices: [{ message: { content: 'Найдено.' } }] })
  }

  const mockSearch = {
    name: 'mock_search',
    description: 'Search',
    parameters: {},
    validate: () => null,
    getExecutionPolicy: () => ({ domain: 'web', mutates: false, parallelSafe: true, cacheable: false, skipApproval: true }),
    execute: async () => ({ formattedContent: 'results', success: true })
  }

  const events = []
  try {
    await runAgent(
      'zipply',
      [{ role: 'user', content: 'Найди доки' }],
      { model: 'test', stream: false },
      e => events.push(e),
      undefined,
      [mockSearch]
    )
  } finally {
    global.fetch = originalFetch
  }

  const stageStartIdx = events.findIndex(e => e.type === 'stage_start')
  const toolStartIdx = events.findIndex(e => e.type === 'tool_start')
  const toolResultIdx = events.findIndex(e => e.type === 'tool_result')
  assert.ok(stageStartIdx >= 0 && toolStartIdx > stageStartIdx && toolResultIdx > toolStartIdx)
  assert.equal(events[toolStartIdx].stageId, events[stageStartIdx].stageId)
  assert.equal(events[toolResultIdx].stageId, events[stageStartIdx].stageId)
})

test('AgentRunner emits stage_start before batched tools even if stage_message appears after another tool', async () => {
  const { runAgent } = load('src/main/agent/index.ts')
  const originalFetch = global.fetch
  let step = 0
  global.fetch = async () => {
    step++
    if (step === 1) {
      return Response.json({
        choices: [{
          message: {
            content: null,
            tool_calls: [
              { id: 'w1', type: 'function', function: { name: 'mock_search', arguments: JSON.stringify({ q: 'pi' }) } },
              { id: 'st1', type: 'function', function: { name: 'stage_message', arguments: JSON.stringify({ action: 'start', message: 'Ищу информацию.' }) } }
            ]
          }
        }]
      })
    }
    return Response.json({ choices: [{ message: { content: 'Готово.' } }] })
  }

  const mockSearch = {
    name: 'mock_search',
    description: 'Search',
    parameters: {},
    validate: () => null,
    getExecutionPolicy: () => ({ domain: 'web', mutates: false, parallelSafe: true, cacheable: false, skipApproval: true }),
    execute: async () => ({ formattedContent: 'results', success: true })
  }

  const events = []
  try {
    await runAgent(
      'zipply',
      [{ role: 'user', content: 'Найди инфу' }],
      { model: 'test', stream: false },
      e => events.push(e),
      undefined,
      [mockSearch]
    )
  } finally {
    global.fetch = originalFetch
  }

  const starts = events.filter(e => e.type === 'stage_start')
  assert.equal(starts.length, 1)
  const stageStartIdx = events.findIndex(e => e.type === 'stage_start')
  const toolStartIdx = events.findIndex(e => e.type === 'tool_start')
  assert.ok(stageStartIdx >= 0 && toolStartIdx > stageStartIdx)
  assert.equal(events[toolStartIdx].stageId, starts[0].stageId)
})
