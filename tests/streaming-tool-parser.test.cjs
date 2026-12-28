const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const fs = require('node:fs/promises')
const os = require('node:os')

function load(file) {
  const r = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const m = new Module(path.resolve(file), module)
  m.filename = path.resolve(file); m.paths = module.paths
  m._compile(r.outputFiles[0].text, m.filename)
  return m.exports
}

test('StreamingToolParser extracts partial JSON fields and computes accurate incremental +add/-del diffs', () => {
  const { extractPartialJsonFields, buildStreamingToolPreview } = load('src/main/agent/core/StreamingToolParser.ts')

  // Partial write_file without closing quote or brace
  const partialWrite = '{"path":"src/app.ts","content":"const a = 1\\nconst b = \\"hi\\"\\nconsole.log(a)'
  const parsed = extractPartialJsonFields(partialWrite)
  assert.equal(parsed.topStrings.path.value, 'src/app.ts')
  assert.equal(parsed.topStrings.path.complete, true)
  assert.equal(parsed.topStrings.content.complete, false)

  const newPreview = buildStreamingToolPreview('write_file', partialWrite)
  assert.equal(newPreview.targetPath, 'src/app.ts')
  assert.equal(newPreview.additions, 3)
  assert.equal(newPreview.deletions, 0)
  assert.equal(newPreview.previewContent, 'const a = 1\nconst b = "hi"\nconsole.log(a)')

  // Partial edit_file against existing baseline ignores unwritten bottom tail while streaming
  const baseline = 'line1\nline2\nline3\nline4'
  const partialEdit = '{"path":"src/app.ts","old_string":"line2\\nline3\\nline4","new_string":"line2\\naddedA\\naddedB'
  const editPreview = buildStreamingToolPreview('edit_file', partialEdit, baseline)
  assert.equal(editPreview.targetPath, 'src/app.ts')
  assert.equal(editPreview.additions, 2)
  assert.equal(editPreview.deletions, 0)

  // Complete edit_file splices baseline and counts final diff accurately
  const fullEdit = '{"path":"src/app.ts","old_string":"line2\\nline3","new_string":"line2\\nchanged3\\nadded4"}'
  const finalEditPreview = buildStreamingToolPreview('edit_file', fullEdit, baseline)
  assert.equal(finalEditPreview.additions, 2)
  assert.equal(finalEditPreview.deletions, 1)
  assert.equal(finalEditPreview.previewContent, 'line1\nline2\nchanged3\nadded4\nline4')
})

test('parseCompletionsStream and AgentRunner stream parallel write_file calls with targetPath, previewContent, and diff stats', async () => {
  const { parseCompletionsStream } = load('src/main/agent/services/chat/completionsProtocol.ts')
  const { AgentRunner } = load('src/main/agent/core/AgentRunner.ts')
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')

  const chunksSeen = []
  const sseChunks = [
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"write_file","arguments":""}},{"index":1,"id":"c2","function":{"name":"write_file","arguments":""}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"path\\":\\"a.ts\\",\\"content\\":\\"line1\\\\nline2\\"}"}},{"index":1,"function":{"arguments":"{\\"path\\":\\"b.ts\\",\\"content\\":\\"x1\\\\nx2\\\\nx3\\"}"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
    'data: [DONE]\n\n'
  ]
  const mockStream = new ReadableStream({
    start(ctrl) {
      for (const s of sseChunks) ctrl.enqueue(new TextEncoder().encode(s))
      ctrl.close()
    }
  })
  const parsedResp = await parseCompletionsStream(
    new Response(mockStream),
    undefined,
    undefined,
    (id, name, _delta, full) => chunksSeen.push({ id, name, full })
  )
  assert.equal(parsedResp.toolCalls.length, 2)
  assert.ok(chunksSeen.some(c => c.id === 'c1' && c.name === 'write_file'))
  assert.ok(chunksSeen.some(c => c.id === 'c2' && c.name === 'write_file'))

  // End-to-end mock inside AgentRunner with 2 parallel write_file calls
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-parallel-stream-'))
  try {
    let callTurn = 0
    const emitted = []
    const transport = async () => {
      callTurn++
      if (callTurn === 1) {
        const body = [
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"p1","function":{"name":"write_file","arguments":"{\\"path\\":\\"one.txt\\",\\"content\\":\\"1\\\\n2\\"}"}},{"index":1,"id":"p2","function":{"name":"write_file","arguments":"{\\"path\\":\\"two.txt\\",\\"content\\":\\"a\\\\nb\\\\nc\\"}"}}]}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
          'data: [DONE]\n\n'
        ].join('')
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      const doneBody = [
        'data: {"choices":[{"delta":{"content":"Готово!"}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n'
      ].join('')
      return new Response(doneBody, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }

    await AgentRunner.run(
      new ZipplyAgent(),
      [{ role: 'user', content: 'Создай 2 файла' }],
      {
        provider: 'openrouter',
        apiKey: 'test',
        model: 'test-model',
        accessMode: 'unrestricted',
        workspacePath: dir,
        requestTransport: transport
      },
      evt => emitted.push(evt)
    )

    const streamEvents = emitted.filter(e => e.type === 'tool_call_stream')
    const oneStream = streamEvents.find(e => e.targetPath === 'one.txt')
    const twoStream = streamEvents.find(e => e.targetPath === 'two.txt')
    assert.ok(oneStream && oneStream.additions === 2 && oneStream.previewContent === '1\n2')
    assert.ok(twoStream && twoStream.additions === 3 && twoStream.previewContent === 'a\nb\nc')
    assert.equal(emitted.some(e => e.type === 'done'), true)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('parseCompletionsStream deduplicates cumulative tool_call argument chunks', async () => {
  const { parseCompletionsStream } = load('src/main/agent/services/chat/completionsProtocol.ts')
  const { buildStreamingToolPreview } = load('src/main/agent/core/StreamingToolParser.ts')

  const chunksSeen = []
  const sseChunks = [
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"cum1","function":{"name":"write_file","arguments":"{"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"cum1","function":{"name":"write_file","arguments":"{\\"path\\":\\"bot.py\\""}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"write_file","arguments":"{\\"path\\":\\"bot.py\\",\\"content\\":\\"line1\\\\nline2"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"write_file","arguments":"{\\"path\\":\\"bot.py\\",\\"content\\":\\"line1\\\\nline2\\\\nline3\\"}"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
    'data: [DONE]\n\n'
  ]
  const mockStream = new ReadableStream({
    start(ctrl) {
      for (const s of sseChunks) ctrl.enqueue(new TextEncoder().encode(s))
      ctrl.close()
    }
  })
  const parsedResp = await parseCompletionsStream(
    new Response(mockStream),
    undefined,
    undefined,
    (id, name, delta, full) => chunksSeen.push({ id, name, delta, full })
  )
  assert.equal(parsedResp.toolCalls.length, 1)
  assert.equal(parsedResp.toolCalls[0].argumentsJson, '{"path":"bot.py","content":"line1\\nline2\\nline3"}')
  assert.equal(chunksSeen.length, 4)
  assert.equal(chunksSeen[1].delta, '"path":"bot.py"')
  assert.equal(chunksSeen[2].delta, ',"content":"line1\\nline2')
  assert.equal(chunksSeen[3].delta, '\\nline3"}')
  const preview = buildStreamingToolPreview('write_file', parsedResp.toolCalls[0].argumentsJson)
  assert.equal(preview.additions, 3)
})
