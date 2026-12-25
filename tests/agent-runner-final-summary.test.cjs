const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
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

test('AgentRunner reconnects only the interrupted round and discards unconfirmed edits', async t => {
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-retry-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const frame = (delta, finish_reason) => 'data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\n'
  const edit = file => ({ tool_calls: [{ index: 0, id: 'tool', function: {
    name: 'write_file', arguments: JSON.stringify({ path: file, content: 'hello' })
  } }] })
  const requests = []
  const events = []
  await AgentRunner.run(new ZipplyAgent(), [{ role: 'user', content: 'Создай файл ok.txt' }], {
    model: 'test', workspacePath: dir, accessMode: 'automatic', retryBaseDelayMs: 0, runLimits: { rounds: 2 },
    requestTransport: async (_url, init) => {
      requests.push(JSON.parse(init.body))
      switch (requests.length) {
        case 1: return new Response(frame(edit('discarded.txt')))
        case 2: return new Response(frame(edit('ok.txt'), 'tool_calls'))
        case 3: return new Response(frame({ content: 'draft' }) + 'data: {"error":{"code":502,"message":"gateway"}}\n\n')
        default: return new Response(frame({ content: 'Готово!' }, 'stop'))
      }
    }
  }, evt => events.push(evt))
  assert.equal(requests.length, 4)
  assert.deepEqual(requests[0], requests[1])
  assert.deepEqual(requests[2], requests[3])
  assert.equal(await fs.readFile(path.join(dir, 'ok.txt'), 'utf8'), 'hello')
  await assert.rejects(fs.access(path.join(dir, 'discarded.txt')), { code: 'ENOENT' })
  assert.equal(events.filter(e => e.type === 'tool_start').length, 1)
  assert.deepEqual(events.filter(e => e.type === 'round_retry').map(e => e.attempt), [2, 2])
  assert.equal(events.at(-1).type, 'done')
  const history = events.findLast(e => e.type === 'history').messages
  assert.match(history.at(-1).content, /^Готово!/)
  assert.doesNotMatch(JSON.stringify(history), /draft|discarded\.txt/)
})

test('AgentRunner completes edits cleanly without bogus verification loops or answer deletion', async () => {
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-no-discard-'))
  const sseText = text => new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
    'data: [DONE]\n\n'
  )
  const sseTool = (id, name, args) => new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n` +
    'data: [DONE]\n\n'
  )

  const originalFetch = global.fetch
  let step = 0
  let seenSystemPrompt = ''
  global.fetch = async (_url, init) => {
    step++
    if (step === 1) {
      const body = JSON.parse(init.body)
      seenSystemPrompt = body.messages[0].content
      return sseTool('w1', 'write_file', { path: 'app.py', content: 'print(1)\n' })
    }
    return sseText('Файл app.py создан.')
  }

  const events = []
  try {
    await AgentRunner.run(
      new ZipplyAgent(),
      [{ role: 'user', content: 'Создай app.py' }],
      { model: 'test', stream: true, workspacePath: dir, accessMode: 'automatic' },
      evt => events.push(evt)
    )

    // Completes in 2 model turns (tool write -> final answer), no extra verification loop
    assert.equal(step, 2)
    assert.equal(events.some(e => e.type === 'round_discard'), false)
    const tokens = events.filter(e => e.type === 'token').map(e => e.content).join('')
    assert.equal(tokens, 'Файл app.py создан.')
    assert.doesNotMatch(seenSystemPrompt, /You have no terminal/)
    assert.equal(events.find(e => e.type === 'run_summary').summary.verificationStatus, 'unverified')
  } finally {
    global.fetch = originalFetch
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('AgentRunner preserves streamed text during missingChange recovery and parses multiple think blocks', async () => {
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')
  const { parseCompletionsResponse } = load('src/main/agent/services/chat/completionsProtocol.ts')

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-keep-stream-'))
  const sseText = text => new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
    'data: [DONE]\n\n'
  )
  const sseTool = (id, name, args) => new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n` +
    'data: [DONE]\n\n'
  )

  const originalFetch = global.fetch
  let step = 0
  global.fetch = async () => {
    step++
    if (step === 1) return sseText('Сейчас создам файл.')
    if (step === 2) return sseTool('w1', 'write_file', { path: 'app.py', content: 'print(2)\n' })
    return sseText('Готово.')
  }

  const events = []
  try {
    await AgentRunner.run(
      new ZipplyAgent(),
      [{ role: 'user', content: 'Создай app.py' }],
      { model: 'test', stream: true, workspacePath: dir, accessMode: 'automatic' },
      evt => events.push(evt)
    )

    assert.equal(step, 3)
    assert.equal(events.some(e => e.type === 'round_discard'), false)
    const tokens = events.filter(e => e.type === 'token').map(e => e.content).join('|')
    assert.equal(tokens, 'Сейчас создам файл.|Готово.')

    const parsed = await parseCompletionsResponse(
      Response.json({
        choices: [{
          finish_reason: 'stop',
          message: { content: '<think>first</think>Ответ<think>second</think> полностью.' }
        }]
      }),
      false
    )
    assert.equal(parsed.content, 'Ответ полностью.')
    assert.equal(parsed.reasoningContent, 'first\n\nsecond')
  } finally {
    global.fetch = originalFetch
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('AgentRunner preserves readFileHashes across turns for the same sessionId while still detecting external edits', async () => {
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-session-hashes-'))
  const sseText = text => new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
    'data: [DONE]\n\n'
  )
  const sseTool = (id, name, args) => new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n` +
    'data: [DONE]\n\n'
  )

  const originalFetch = global.fetch
  let phase = 'turn1-write'
  let seenStaleError = false
  global.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    if (phase === 'turn1-write') {
      phase = 'turn1-done'
      return sseTool('w1', 'write_file', { path: 'note.txt', content: 'hello\n' })
    }
    if (phase === 'turn1-done') return sseText('Создал note.txt')
    if (phase === 'turn2-edit') {
      phase = 'turn2-done'
      return sseTool('e1', 'edit_file', { path: 'note.txt', old_string: 'hello', new_string: 'world' })
    }
    if (phase === 'turn2-done') return sseText('Обновил note.txt')
    if (phase === 'turn3-edit-stale') {
      phase = 'turn3-check'
      return sseTool('e2', 'edit_file', { path: 'note.txt', old_string: 'external', new_string: 'nope' })
    }
    if (phase === 'turn3-check') {
      const lastTool = body.messages.findLast(m => m.role === 'tool')
      seenStaleError = typeof lastTool?.content === 'string' && lastTool.content.includes('изменился с момента последнего чтения')
      return sseText('Нужно перечитать')
    }
    return sseText('ok')
  }

  try {
    const sessionId = 'session-read-cache-test'
    await AgentRunner.run(
      new ZipplyAgent(),
      [{ role: 'user', content: 'Создай note.txt' }],
      { model: 'test', stream: true, workspacePath: dir, accessMode: 'automatic', sessionId },
      () => {}
    )

    phase = 'turn2-edit'
    await AgentRunner.run(
      new ZipplyAgent(),
      [{ role: 'user', content: 'Замени hello на world в note.txt' }],
      { model: 'test', stream: true, workspacePath: dir, accessMode: 'automatic', sessionId },
      () => {}
    )
    const afterTurn2 = await fs.readFile(path.join(dir, 'note.txt'), 'utf8')
    assert.equal(afterTurn2, 'world\n')

    await fs.writeFile(path.join(dir, 'note.txt'), 'external\n', 'utf8')
    phase = 'turn3-edit-stale'
    await AgentRunner.run(
      new ZipplyAgent(),
      [{ role: 'user', content: 'Замени external на nope' }],
      { model: 'test', stream: true, workspacePath: dir, accessMode: 'automatic', sessionId },
      () => {}
    )
    assert.equal(seenStaleError, true)
  } finally {
    global.fetch = originalFetch
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('isVerificationCommand accepts chained verification commands and rejects unsafe shell operators', () => {
  const { isVerificationCommand } = load('src/main/agent/core/VerificationEvidence.ts')
  assert.equal(isVerificationCommand('npm test'), true)
  assert.equal(isVerificationCommand('cd packages/app && npm test'), true)
  assert.equal(isVerificationCommand('npm run typecheck && npm test'), true)
  assert.equal(isVerificationCommand('cd sub; pytest'), true)
  assert.equal(isVerificationCommand('npm test | cat'), false)
  assert.equal(isVerificationCommand('npm test && echo done'), false)
  assert.equal(isVerificationCommand('npm test & echo done'), false)
})

test('AgentRunner injects a soft reminder after 4 consecutive edits to the same file without verification', async () => {
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-edit-churn-'))
  await fs.writeFile(path.join(dir, 'counter.txt'), '0\n', 'utf8')

  const sseTool = (id, name, args) => new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n` +
    'data: [DONE]\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } }
  )
  const sseText = text => new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
    'data: [DONE]\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } }
  )

  const originalFetch = global.fetch
  let round = 0
  let sawChurnReminder = false
  global.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    const lastContent = body.messages.map(m => (typeof m.content === 'string' ? m.content : '')).join('\n')
    if (lastContent.includes('edited the same target')) {
      sawChurnReminder = true
    }
    round++
    if (round === 1) return sseTool('c1', 'read_file', { path: 'counter.txt' })
    if (round >= 2 && round <= 5) {
      return sseTool(`c${round}`, 'write_file', { path: 'counter.txt', content: `${round - 1}\n` })
    }
    return sseText('Готово')
  }

  try {
    await AgentRunner.run(
      new ZipplyAgent(),
      [{ role: 'user', content: 'Обнови counter.txt' }],
      { model: 'test', stream: true, workspacePath: dir, accessMode: 'automatic' },
      () => {}
    )
    assert.equal(sawChurnReminder, true)
  } finally {
    global.fetch = originalFetch
    await fs.rm(dir, { recursive: true, force: true })
  }
})
