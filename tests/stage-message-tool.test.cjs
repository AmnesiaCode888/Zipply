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

test('repeated stage reports collapse while attachments and new turns remain visible', async () => {
  const { RunStages } = load('src/main/agent/core/RunStages.ts')
  const { StageMessageTool } = load('src/main/agent/tools/StageMessageTool.ts')
  const tool = new StageMessageTool()
  const note = (await tool.execute(JSON.stringify({ action: 'message', message: 'token=secret123' }))).data.stageControl
  const events = []
  const stages = new RunStages('run', e => events.push(e))
  stages.apply(note, '1')
  stages.apply(note, '2')
  assert.equal(events.length, 1)
  assert.doesNotMatch(events[0].message, /secret123/)
  stages.apply({ ...note, attachments: [{ name: 'data.txt' }] }, '3')
  stages.endTurn()
  stages.apply(note, '4')
  assert.equal(events.length, 3)
})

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

test('StageMessageTool resolves workspace images/files via header probe, rejects external paths, and RunStages routes stage vs reply attachments', async () => {
  const fs = require('node:fs')
  const os = require('node:os')
  const { StageMessageTool } = load('src/main/agent/tools/StageMessageTool.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  const { RunStages } = load('src/main/agent/core/RunStages.ts')

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zipply-stage-att-'))
  try {
    const png1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')
    fs.mkdirSync(path.join(tmpDir, 'out'), { recursive: true })
    fs.writeFileSync(path.join(tmpDir, 'out', 'chart.png'), png1x1)
    fs.writeFileSync(path.join(tmpDir, 'notes.md'), '# Report\nAll good.\n')

    const bb = new Blackboard()
    bb.setArtifact('config', { workspacePath: tmpDir })
    const tool = new StageMessageTool()

    assert.match(tool.validate(JSON.stringify({ action: 'attach' })) || '', /attachments/i)
    assert.match(tool.validate(JSON.stringify({ action: 'attach', attachments: Array.from({ length: 11 }, (_, i) => `f${i}.txt`) })) || '', /10/)

    const extErr = await tool.execute(JSON.stringify({ action: 'attach', attachments: ['../outside.txt'] }), bb)
    assert.equal(extErr.error, true)

    const okRes = await tool.execute(
      JSON.stringify({
        action: 'finish',
        message: 'Готово',
        attachments: ['out/chart.png', 'out/chart.png', 'notes.md']
      }),
      bb
    )
    assert.equal(okRes.success, true)
    assert.equal(okRes.formattedContent, 'ok (+2 влож.)')
    assert.equal(okRes.data.stageControl.target, 'reply')
    assert.equal(okRes.data.stageControl.attachments.length, 2)
    assert.equal(okRes.data.stageControl.attachments[0].kind, 'image')
    assert.equal(okRes.data.stageControl.attachments[0].path, 'out/chart.png')
    assert.equal(okRes.data.stageControl.attachments[0].width, 1)
    assert.equal(okRes.data.stageControl.attachments[0].height, 1)
    assert.equal(okRes.data.stageControl.attachments[1].kind, 'text')
    assert.equal(okRes.data.stageControl.attachments[1].path, 'notes.md')

    const emitted = []
    const stages = new RunStages('run-1', evt => emitted.push(evt))
    stages.apply({ action: 'start', message: 'Анализ', attachments: [okRes.data.stageControl.attachments[1]], target: 'stage' }, 'r1')
    stages.apply(okRes.data.stageControl, 'r2')
    assert.equal(emitted[0].type, 'stage_start')
    assert.equal(emitted[0].attachments.length, 1)
    assert.equal(emitted[1].type, 'stage_rewrite')
    assert.equal(emitted[1].state, 'done')
    assert.equal(emitted[2].type, 'assistant_attachments')
    assert.equal(emitted[2].attachments.length, 2)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('StageMessageTool supports action="message", target="new_message", external permitted files, and RunStages stage/message routing', async () => {
  const fs = require('node:fs')
  const os = require('node:os')
  const { StageMessageTool } = load('src/main/agent/tools/StageMessageTool.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  const { RunStages } = load('src/main/agent/core/RunStages.ts')

  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zipply-stage-msg-ws-'))
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zipply-stage-msg-ext-'))
  try {
    const png1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')
    fs.writeFileSync(path.join(wsDir, 'chart.png'), png1x1)
    const tmpArtifact = path.join(outsideDir, 'generated.wav')
    fs.writeFileSync(tmpArtifact, Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1'))

    const tool = new StageMessageTool()
    assert.match(tool.validate(JSON.stringify({ action: 'message' })) || '', /message|attachments/i)
    assert.match(tool.validate(JSON.stringify({ action: 'message', message: 'Hi', target: 'reply' })) || '', /target/i)
    assert.equal(tool.validate(JSON.stringify({ action: 'message', message: 'Привет\n\nГотово', previous_result: 'Этап 1 ок' })), null)
    assert.equal(tool.validate(JSON.stringify({ action: 'message', attachments: ['chart.png'] })), null)
    assert.equal(tool.validate(JSON.stringify({ action: 'attach', target: 'new_message', attachments: ['chart.png'] })), null)

    const bb = new Blackboard()
    let confirmCalls = 0
    bb.setArtifact('config', {
      workspacePath: wsDir,
      confirmAction: async req => {
        confirmCalls++
        assert.equal(req.kind, 'file')
        return !req.target.endsWith('blocked.txt')
      }
    })

    // External file approved by confirmAction is copied safely into .zipply/uploads/ (and cached on blackboard)
    const blockedArtifact = path.join(outsideDir, 'blocked.txt')
    fs.writeFileSync(blockedArtifact, 'secret')
    const deniedRes = await tool.execute(
      JSON.stringify({ action: 'attach', attachments: [blockedArtifact] }),
      bb
    )
    assert.equal(deniedRes.error, true)
    assert.equal(confirmCalls, 1)

    const msgRes = await tool.execute(
      JSON.stringify({
        action: 'message',
        previous_result: 'Первый этап готов',
        message: 'Промежуточный отчёт:\n- аудио готово',
        attachments: ['chart.png', tmpArtifact]
      }),
      bb
    )
    assert.equal(confirmCalls, 2)
    assert.equal(msgRes.success, true)
    assert.equal(msgRes.data.stageControl.action, 'message')
    assert.equal(msgRes.data.stageControl.target, 'new_message')
    assert.equal(msgRes.data.stageControl.previousResult, 'Первый этап готов')
    assert.equal(msgRes.data.stageControl.message, 'Промежуточный отчёт:\n- аудио готово')
    assert.equal(msgRes.data.stageControl.attachments.length, 2)
    assert.equal(msgRes.data.stageControl.attachments[0].path, 'chart.png')
    assert.equal(msgRes.data.stageControl.attachments[1].kind, 'audio')
    assert.match(msgRes.data.stageControl.attachments[1].path, /^\.zipply\/uploads\/[a-f0-9-]{36}\.wav$/)
    assert.equal(fs.existsSync(path.join(wsDir, msgRes.data.stageControl.attachments[1].path)), true)

    // Repeat attach of already-approved external path does not re-prompt confirmAction
    const repeatRes = await tool.execute(
      JSON.stringify({ action: 'attach', attachments: [tmpArtifact] }),
      bb
    )
    assert.equal(repeatRes.success, true)
    assert.equal(confirmCalls, 2)

    // Trusted external folder works without confirmAction
    const trustedBb = new Blackboard()
    trustedBb.setArtifact('config', { workspacePath: wsDir, trustedFolders: [outsideDir] })
    const trustedRes = await tool.execute(
      JSON.stringify({ action: 'attach', target: 'new_message', attachments: [tmpArtifact] }),
      trustedBb
    )
    assert.equal(trustedRes.success, true)
    assert.equal(trustedRes.data.stageControl.target, 'new_message')

    const emitted = []
    const stages = new RunStages('run-msg', evt => emitted.push(evt))
    stages.apply({ action: 'start', message: 'Шаг 1' }, 'r1')
    stages.apply(msgRes.data.stageControl, 'r2')
    stages.apply({ action: 'attach', message: '', attachments: [msgRes.data.stageControl.attachments[0]], target: 'stage' }, 'r2')

    assert.equal(emitted[0].type, 'stage_start')
    assert.equal(emitted[1].type, 'stage_rewrite')
    assert.equal(emitted[1].state, 'done')
    assert.equal(emitted[1].message, 'Первый этап готов')
    assert.equal(emitted[2].type, 'assistant_message')
    assert.equal(emitted[2].message, 'Промежуточный отчёт:\n- аудио готово')
    assert.equal(emitted[2].attachments.length, 2)
    // target="stage" after stage closed attaches to last stage rather than silently dropping to reply
    assert.equal(emitted[3].type, 'stage_rewrite')
    assert.equal(emitted[3].stageId, emitted[0].stageId)
    assert.equal(emitted[3].attachments.length, 1)
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true })
    fs.rmSync(outsideDir, { recursive: true, force: true })
  }
})

test('AgentRunner executes stage_message(message) + stage_message(start with attachments) BEFORE batched tools so tools land in the new stage', async () => {
  const fs = require('node:fs')
  const os = require('node:os')
  const { runAgent } = load('src/main/agent/index.ts')
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zipply-runner-msg-'))
  const originalFetch = global.fetch
  let step = 0
  try {
    const png1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')
    fs.writeFileSync(path.join(tmpDir, 'preview.png'), png1x1)

    global.fetch = async () => {
      step++
      if (step === 1) {
        return Response.json({
          choices: [{
            message: {
              content: null,
              tool_calls: [
                { id: 's1', type: 'function', function: { name: 'stage_message', arguments: JSON.stringify({ action: 'start', message: 'Собираю данные' }) } }
              ]
            }
          }]
        })
      }
      if (step === 2) {
        return Response.json({
          choices: [{
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'm1',
                  type: 'function',
                  function: {
                    name: 'stage_message',
                    arguments: JSON.stringify({
                      action: 'message',
                      previous_result: 'Данные собраны',
                      message: 'Вот превью перед проверкой',
                      attachments: ['preview.png']
                    })
                  }
                },
                {
                  id: 's2',
                  type: 'function',
                  function: {
                    name: 'stage_message',
                    arguments: JSON.stringify({
                      action: 'start',
                      message: 'Проверяю файл',
                      attachments: ['preview.png']
                    })
                  }
                },
                {
                  id: 't1',
                  type: 'function',
                  function: { name: 'mock_probe', arguments: JSON.stringify({ file: 'preview.png' }) }
                }
              ]
            }
          }]
        })
      }
      return Response.json({ choices: [{ message: { content: 'Всё проверено.' } }] })
    }

    let execCount = 0
    const mockProbe = {
      name: 'mock_probe',
      description: 'Probe',
      parameters: {},
      validate: () => null,
      getExecutionPolicy: () => ({ domain: 'read', mutates: false, parallelSafe: true, cacheable: false, skipApproval: true }),
      execute: async () => {
        execCount++
        return { formattedContent: 'probe-ok', success: true }
      }
    }

    const events = []
    await runAgent(
      'zipply',
      [{ role: 'user', content: 'Проверь и покажи превью' }],
      { model: 'test', stream: false, workspacePath: tmpDir },
      e => events.push(e),
      undefined,
      [mockProbe]
    )

    assert.equal(execCount, 1)
    const assistantMsgIdx = events.findIndex(e => e.type === 'assistant_message')
    const secondStageIdx = events.findIndex((e, idx) => idx > assistantMsgIdx && e.type === 'stage_start')
    const toolStartIdx = events.findIndex(e => e.type === 'tool_start')
    assert.ok(assistantMsgIdx >= 0, 'assistant_message emitted')
    assert.ok(secondStageIdx > assistantMsgIdx, 'new stage_start emitted after assistant_message')
    assert.ok(toolStartIdx > secondStageIdx, 'tool_start runs inside the newly created stage')
    assert.equal(events[assistantMsgIdx].message, 'Вот превью перед проверкой')
    assert.equal(events[assistantMsgIdx].attachments.length, 1)
    assert.equal(events[secondStageIdx].attachments.length, 1)
    assert.equal(events[toolStartIdx].stageId, events[secondStageIdx].stageId)
  } finally {
    global.fetch = originalFetch
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
