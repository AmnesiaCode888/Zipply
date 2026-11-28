const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')
function load(file) { const r = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external', loader: { '.svg': 'dataurl', '.css': 'empty' } }); const m = new Module(path.resolve(file), module); m.filename = path.resolve(file); m.paths = module.paths; m._compile(r.outputFiles[0].text, m.filename); return m.exports }
test('patch result displays both files and their individual diffs', () => {
  const { ToolCallCard } = load('src/renderer/src/components/tools/ToolCallCard.tsx')
  const tool = { id: '1', type: 'terminal', label: 'Пакет правок', content: 'done', status: 'completed', patchFiles: [{ path: 'a.ts', action: 'update', diff: '-old\n+new' }, { path: 'b.ts', action: 'create', diff: '+second' }] }
  const html = renderToStaticMarkup(React.createElement(ToolCallCard, { tool, isExpanded: true }))
  assert.match(html, /a\.ts/); assert.match(html, /b\.ts/); assert.match(html, /second/); assert.match(html, /Изменён/); assert.match(html, /Создан/)
})

test('unified diff skips headers and uses hunk line numbers', () => {
  const { DiffViewer } = load('src/renderer/src/components/tools/DiffViewer.tsx')
  const diffText = 'Index: a.ts\n===================================================================\n--- a.ts\n+++ b.ts\n@@ -42,1 +88,1 @@\n-oldValue\n+newValue'
  const html = renderToStaticMarkup(React.createElement(DiffViewer, { diffText }))
  assert.doesNotMatch(html, /-- a\.ts|\+\+ b\.ts|Index: a\.ts/)
  assert.match(html, />42</); assert.match(html, />88</)
})

test('process results display state and exit code without raw JSON', () => {
  const { applyEventToBlocks } = load('src/renderer/src/hooks/useChat.ts')
  const { ToolCallCard } = load('src/renderer/src/components/tools/ToolCallCard.tsx')
  const blocks = [], message = { id: 'm', role: 'assistant' }
  applyEventToBlocks({ type: 'tool_start', callId: 'p', toolName: 'process_poll', args: { process_id: 'abc' } }, blocks, message)
  applyEventToBlocks({ type: 'tool_result', callId: 'p', result: 'Процесс abc: exited; курсор 4\ndone', data: { id: 'abc', status: 'exited', output: 'done', cursor: 4, truncated: false, exitCode: 3, signal: null } }, blocks, message)
  const html = renderToStaticMarkup(React.createElement(ToolCallCard, { tool: blocks[0].tool, isExpanded: true }))
  assert.match(html, /Вывод процесса/); assert.match(html, /Завершён/); assert.match(html, /Код выхода: 3/); assert.match(html, /done/)
})

test('code analysis identifies the requested operation and position', () => {
  const { applyEventToBlocks } = load('src/renderer/src/hooks/useChat.ts')
  const blocks = [], message = { id: 'm', role: 'assistant' }
  applyEventToBlocks({ type: 'tool_start', callId: 'a', toolName: 'code_intelligence', args: { operation: 'references', path: 'src/a.ts', line: 12, column: 4 } }, blocks, message)
  const { ToolCallCard } = load('src/renderer/src/components/tools/ToolCallCard.tsx')
  const html = renderToStaticMarkup(React.createElement(ToolCallCard, { tool: blocks[0].tool }))
  assert.match(html, /Поиск использований/); assert.match(html, /12:4/)
})

test('extension and skill tools have accurate streaming presentation, activity labels, and result view', () => {
  const { resolveToolPresentation } = load('src/shared/toolPresentation.ts')
  const { inferToolActivity } = load('src/shared/activity.ts')
  const { ToolCallCard } = load('src/renderer/src/components/tools/ToolCallCard.tsx')

  assert.deepEqual(resolveToolPresentation({ toolName: 'load_skill', isStreaming: true }), {
    type: 'terminal', label: 'Подключение навыка', targetName: ''
  })
  assert.deepEqual(resolveToolPresentation({ toolName: 'load_skill', args: { skillId: 'skill:abc12345' } }), {
    type: 'terminal', label: 'Подключение навыка', targetName: ''
  })
  assert.deepEqual(resolveToolPresentation({ toolName: 'load_skill', args: { skillId: 'my-skill', resourcePath: 'ref.md' } }), {
    type: 'terminal', label: 'Подключение навыка', targetName: 'my-skill/ref.md'
  })
  assert.equal(resolveToolPresentation({ toolName: 'search_skills', isStreaming: true }).label, 'Поиск навыка')
  assert.equal(resolveToolPresentation({ toolName: 'install_skill', isStreaming: true }).label, 'Установка навыка')
  assert.equal(resolveToolPresentation({ toolName: 'save_skill', args: { name: 'ts-check', scope: 'project' } }).targetName, 'ts-check (проект)')
  assert.equal(resolveToolPresentation({ toolName: 'search_tools', args: { query: 'deepwiki' } }).label, 'Поиск инструментов')
  assert.equal(resolveToolPresentation({ toolName: 'plugin_manager', isStreaming: true }).label, 'Плагин')
  assert.equal(resolveToolPresentation({ toolName: 'manage_mcp', isStreaming: true }).label, 'Управление MCP')
  assert.equal(resolveToolPresentation({ toolName: 'manage_mcp', args: { action: 'search', query: 'github' } }).label, 'Поиск MCP')

  assert.equal(inferToolActivity('load_skill', { skillId: 'skill:abc12345' }), 'Подключаю навык')
  assert.equal(inferToolActivity('load_skill', { skillId: 'review-ts' }), 'Подключаю навык review-ts')
  assert.equal(inferToolActivity('manage_mcp', { action: 'connect', serverId: 'deepwiki' }), 'Подключаю MCP deepwiki')
  assert.equal(inferToolActivity('manage_mcp', { action: 'search', query: 'linear' }), 'Ищу MCP linear')
  assert.equal(inferToolActivity('manage_mcp', { action: 'list' }), 'Настройки MCP')

  for (const [toolName, label] of [['manage_mcp', 'Инструмент'], ['search_tools', 'Поиск инструментов']]) {
    const html = renderToStaticMarkup(React.createElement(ToolCallCard, {
      tool: { id: toolName, toolName, type: 'terminal', label, content: 'Готово', status: 'completed' },
      isExpanded: true
    }))
    assert.match(html, /Результат расширения/)
    if (toolName === 'manage_mcp') assert.match(html, /Управление MCP/)
  }
})
