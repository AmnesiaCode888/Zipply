const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file) {
  const built = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external',
    loader: { '.svg': 'dataurl' }
  })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('buildAnthropicBody translates system, base64 images, tools, thinking, and preserved anthropicBlocks', () => {
  const { buildAnthropicBody } = load('src/main/agent/services/chat/anthropicProtocol.ts')

  const body = buildAnthropicBody(
    'claude-sonnet-4-5',
    [
      { role: 'system', content: 'Be precise.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect image' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
        ]
      },
      {
        role: 'assistant',
        content: 'Checking',
        anthropicBlocks: [
          { type: 'thinking', thinking: 'Need tool', signature: 'sig-123' },
          { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.ts' } }
        ],
        tool_calls: [{ id: 'toolu_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }]
      },
      { role: 'tool', tool_call_id: 'toolu_1', name: 'read_file', content: 'ok' }
    ],
    [
      {
        type: 'function',
        function: {
          name: 'read_file',
          description: 'Read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
        }
      }
    ],
    { apiMode: 'anthropic_messages', reasoningEffort: 'high', temperature: 0.4 },
    true
  )

  assert.equal(body.model, 'claude-sonnet-4-5')
  assert.equal(body.stream, true)
  assert.equal(body.temperature, undefined)
  assert.deepEqual(body.thinking, { type: 'enabled', budget_tokens: 16384 })
  assert.ok(body.max_tokens > 16384)
  assert.deepEqual(body.system, [{ type: 'text', text: 'Be precise.', cache_control: { type: 'ephemeral' } }])
  assert.equal(body.messages.length, 3)
  assert.deepEqual(body.messages[0].content[1], {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: 'AAAA' }
  })
  assert.deepEqual(body.messages[1].content[0], { type: 'thinking', thinking: 'Need tool', signature: 'sig-123' })
  assert.deepEqual(body.messages[1].content[1].cache_control, { type: 'ephemeral' })
  assert.deepEqual(body.messages[2], {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }]
  })
  assert.deepEqual(body.tools, [
    {
      name: 'read_file',
      description: 'Read a file',
      input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      cache_control: { type: 'ephemeral' }
    }
  ])
})

test('parseAnthropicStream handles thinking_delta, signature_delta, text_delta, input_json_delta, and usage', async () => {
  const { parseAnthropicStream } = load('src/main/agent/services/chat/anthropicProtocol.ts')

  const sse = [
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":40}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Step 1"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig-abc"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Done"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_9","name":"list_dir","input":{}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\".\\"}"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":55}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n'
  ].join('')

  const res = new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } })
  const chunks = []
  const reasoning = []
  const toolDeltas = []
  const parsed = await parseAnthropicStream(
    res,
    c => chunks.push(c),
    r => reasoning.push(r),
    (id, name, d, full) => toolDeltas.push({ id, name, d, full })
  )

  assert.equal(chunks.join(''), 'Done')
  assert.equal(reasoning.join(''), 'Step 1')
  assert.equal(parsed.toolCalls.length, 1)
  assert.equal(parsed.toolCalls[0].argumentsJson, '{"path":"."}')
  assert.deepEqual(parsed.anthropicBlocks?.[0], { type: 'thinking', thinking: 'Step 1', signature: 'sig-abc' })
  assert.equal(parsed.usage?.promptTokens, 140)
  assert.equal(parsed.usage?.completionTokens, 55)
  assert.equal(parsed.usage?.cachedTokens, 40)
  assert.equal(parsed.status, 'completed')
})

test('ChatService sends x-api-key and anthropic-version to /messages for anthropic_messages', async () => {
  const { ChatService } = load('src/main/agent/services/ChatService.ts')
  const calls = []
  const res = await ChatService.chat(
    {
      authMode: 'guest',
      presetId: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      apiMode: 'anthropic_messages',
      apiKey: 'sk-ant-test',
      model: 'claude-sonnet-4-5',
      stream: false,
      requestTransport: async (url, init) => {
        const headers = new Headers(init.headers)
        calls.push({
          url: String(url),
          xApiKey: headers.get('x-api-key'),
          anthropicVersion: headers.get('anthropic-version'),
          auth: headers.get('Authorization'),
          body: JSON.parse(init.body)
        })
        return Response.json({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'Hello from Claude' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 10, output_tokens: 5 }
        })
      }
    },
    [{ role: 'user', content: 'Hi' }]
  )

  assert.equal(calls[0].url, 'https://api.anthropic.com/v1/messages')
  assert.equal(calls[0].xApiKey, 'sk-ant-test')
  assert.equal(calls[0].anthropicVersion, '2023-06-01')
  assert.equal(calls[0].auth, null)
  assert.equal(res.content, 'Hello from Claude')
})
