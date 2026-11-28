const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')

function load(file) {
  const source = path.resolve(file)
  const built = buildSync({
    entryPoints: [source],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external',
    loader: { '.svg': 'dataurl', '.css': 'empty' }
  })
  const mod = new Module(source, module)
  mod.filename = source
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, source)
  return mod.exports
}

test('subagentFeed builds and renders chat-style tool, thinking, and markdown blocks', () => {
  const {
    buildSubagentAssistantMessage,
    applySubagentLiveEvent,
    createSubagentTaskMessage
  } = load('src/renderer/src/services/subagentFeed.ts')
  const { ChatMessageItem } = load('src/renderer/src/components/ChatMessageItem.tsx')

  const runningSnapshot = {
    id: 'sub-1',
    rootRunId: 'root-1',
    sessionId: 'chat-1',
    role: 'explorer',
    task: 'Проверь src/main/index.ts',
    status: 'running',
    createdAt: 1000,
    updatedAt: 2000,
    toolCallsCount: 1
  }

  const events = [
    { type: 'reasoning', roundId: 'r1', content: 'Сначала прочитаю файл.' },
    { type: 'tool_start', roundId: 'r1', callId: 'c1', toolName: 'read_file', args: { path: 'src/main/index.ts' } },
    { type: 'tool_result', callId: 'c1', result: 'console.log("ok")' },
    { type: 'round_end', roundId: 'r1', hasToolCalls: true },
    { type: 'token', roundId: 'r2', content: 'Файл проверен, **всё ок**.' }
  ]

  const taskMsg = createSubagentTaskMessage(runningSnapshot)
  let assistantMsg = buildSubagentAssistantMessage(runningSnapshot, events)
  assert.equal(assistantMsg.isStreaming, true)
  assert.equal(assistantMsg.blocks.length, 3)
  assert.equal(assistantMsg.blocks[0].type, 'thinking')
  assert.equal(assistantMsg.blocks[1].type, 'tool')
  assert.equal(assistantMsg.blocks[1].tool.targetName, 'src/main/index.ts')
  assert.equal(assistantMsg.blocks[2].type, 'text')

  const completedSnapshot = { ...runningSnapshot, status: 'completed', summary: 'Файл проверен, **всё ок**.' }
  assistantMsg = applySubagentLiveEvent(assistantMsg, completedSnapshot, { type: 'done' })
  assert.equal(assistantMsg.isStreaming, false)

  const html = renderToStaticMarkup(
    React.createElement(
      'div',
      null,
      React.createElement(ChatMessageItem, { message: taskMsg }),
      React.createElement(ChatMessageItem, { message: assistantMsg })
    )
  )
  assert.match(html, /Проверь src\/main\/index\.ts/)
  assert.match(html, /Читаю файл|Чтение файлов|Прочитал/)
  assert.match(html, /Файл проверен/)
})

test('subagentFeed falls back to snapshot summary or error when no text events exist', () => {
  const { buildSubagentAssistantMessage } = load('src/renderer/src/services/subagentFeed.ts')
  const completed = buildSubagentAssistantMessage(
    {
      id: 'sub-2',
      rootRunId: 'root-1',
      role: 'reviewer',
      task: 'Review diff',
      status: 'completed',
      createdAt: 1,
      updatedAt: 2,
      toolCallsCount: 0,
      summary: 'Замечаний нет.'
    },
    []
  )
  assert.equal(completed.isStreaming, false)
  assert.equal(completed.blocks.length, 1)
  assert.equal(completed.blocks[0].content, 'Замечаний нет.')

  const failed = buildSubagentAssistantMessage(
    {
      id: 'sub-3',
      rootRunId: 'root-1',
      role: 'worker',
      task: 'Run build',
      status: 'failed',
      createdAt: 1,
      updatedAt: 2,
      toolCallsCount: 0,
      error: 'Сборка упала'
    },
    []
  )
  assert.equal(failed.blocks.length, 1)
  assert.match(failed.blocks[0].content, /Сборка упала/)
})
