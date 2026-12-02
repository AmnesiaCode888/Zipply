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
    assert.equal(seenSystemPrompt.includes('У тебя нет терминала'), true)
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
