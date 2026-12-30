const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const http = require('node:http')

function loadChatService() {
  const file = path.resolve('src/main/agent/services/ChatService.ts')
  const output = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const mod = new Module(file, module)
  mod.filename = file
  mod.paths = module.paths
  mod._compile(output.outputFiles[0].text, file)
  return mod.exports.ChatService
}

test('a completed stream succeeds even if the connection terminates after DONE', async () => {
  const ChatService = loadChatService()
  const original = global.fetch
  let cancelled = false
  global.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Готово"}}]}\n\ndata: [DONE]\n\n'))
      setTimeout(() => { if (!cancelled) controller.error(new TypeError('terminated')) }, 0)
    },
    cancel() { cancelled = true }
  }))
  try {
    const response = await ChatService.chat({ model: 'test' }, [{ role: 'user', content: 'hi' }], undefined, () => {})
    assert.equal(response.content, 'Готово')
    assert.equal(response.status, 'completed')
  } finally { global.fetch = original }
})

test('a stream that terminates after a terminal finish reason keeps the completed response', async () => {
  const ChatService = loadChatService()
  const original = global.fetch
  global.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(
        'data: {"choices":[{"delta":{"content":"Готово"}}]}\n\n' +
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
      ))
      setTimeout(() => controller.error(new TypeError('terminated')), 0)
    }
  }))
  try {
    const response = await ChatService.chat({ model: 'test', maxAttempts: 1 }, [{ role: 'user', content: 'hi' }])
    assert.equal(response.content, 'Готово')
    assert.equal(response.status, 'completed')
    assert.equal(response.finishReason, 'stop')
  } finally { global.fetch = original }
})

test('a real HTTP connection reset after finish reason keeps the response', async () => {
  const ChatService = loadChatService()
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Content-Length': '99999' })
    res.write('data: {"choices":[{"delta":{"content":"Готово"}}]}\n\n')
    res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
    setTimeout(() => res.destroy(), 30)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = server.address().port
    const response = await ChatService.chat(
      { model: 'test', baseUrl: `http://127.0.0.1:${port}/v1`, maxAttempts: 1 },
      [{ role: 'user', content: 'hi' }]
    )
    assert.equal(response.content, 'Готово')
    assert.equal(response.status, 'completed')
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

test('a stream terminated before a terminal finish reason does not execute as a completed response', async () => {
  const ChatService = loadChatService()
  const original = global.fetch
  global.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Part "}}]}\n\n'))
      setTimeout(() => controller.error(new TypeError('terminated')), 0)
    }
  }))
  try {
    await assert.rejects(
      ChatService.chat({ model: 'test', maxAttempts: 1 }, [{ role: 'user', content: 'hi' }]),
      /terminated/
    )
  } finally { global.fetch = original }
})

test('a reset after the tool_calls finish reason preserves the complete tool call', async () => {
  const ChatService = loadChatService()
  const original = global.fetch
  global.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"list_dir","arguments":"{}"}}]}}]}\n\n' +
        'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n'
      ))
      setTimeout(() => controller.error(new TypeError('terminated')), 0)
    }
  }))
  try {
    const response = await ChatService.chat({ model: 'test', maxAttempts: 1 }, [{ role: 'user', content: 'hi' }])
    assert.equal(response.status, 'completed')
    assert.deepEqual(response.toolCalls.map(({ id, name, argumentsJson }) => ({ id, name, argumentsJson })), [
      { id: 'c1', name: 'list_dir', argumentsJson: '{}' }
    ])
  } finally { global.fetch = original }
})

test('a reset after a length finish reason remains incomplete', async () => {
  const ChatService = loadChatService()
  const original = global.fetch
  global.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Partial"},"finish_reason":"length"}]}\n\n'))
      setTimeout(() => controller.error(new TypeError('terminated')), 0)
    }
  }))
  try {
    const response = await ChatService.chat({ model: 'test', maxAttempts: 1 }, [{ role: 'user', content: 'hi' }])
    assert.equal(response.status, 'incomplete')
    assert.equal(response.finishReason, 'length')
  } finally { global.fetch = original }
})

test('an aborted stream is not treated as a successful response after finish reason', async () => {
  const ChatService = loadChatService()
  const original = global.fetch
  global.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'))
      setTimeout(() => controller.error(new DOMException('aborted', 'AbortError')), 0)
    }
  }))
  try {
    await assert.rejects(
      ChatService.chat({ model: 'test', maxAttempts: 1 }, [{ role: 'user', content: 'hi' }]),
      { name: 'AbortError' }
    )
  } finally { global.fetch = original }
})

test('Chat Completions SSE without DONE or terminal finish_reason is marked truncated_stream', async () => {
  const ChatService = loadChatService()
  const original = global.fetch
  global.fetch = async () => new Response(
    'data: {"choices":[{"delta":{"content":"Part ","tool_calls":[{"index":0,"id":"c1","function":{"name":"list_dir","arguments":""}}]}}]}\n\n'
  )
  try {
    const response = await ChatService.chat({ model: 'test', retryBaseDelayMs: 0 }, [{ role: 'user', content: 'list' }], undefined, () => {})
    assert.equal(response.status, 'truncated_stream')
    assert.equal(response.content, 'Part ')
  } finally { global.fetch = original }
})

test('Chat Completions SSE with finish_reason length is marked incomplete even with DONE', async () => {
  const ChatService = loadChatService()
  const original = global.fetch
  global.fetch = async () => new Response(
    'data: {"choices":[{"delta":{"content":"Cut off"}}]}\n\n' +
    'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n' +
    'data: [DONE]\n\n'
  )
  try {
    const response = await ChatService.chat({ model: 'test' }, [{ role: 'user', content: 'hi' }], undefined, () => {})
    assert.equal(response.status, 'incomplete')
    assert.equal(response.finishReason, 'length')
  } finally { global.fetch = original }
})

test('Responses API stream handles response.incomplete and truncated EOF without completed event', async () => {
  const ChatService = loadChatService()
  const original = global.fetch
  global.fetch = async () => new Response(
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Half "}\n\n' +
    'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":1,"item":{"id":"fc_1","type":"function_call","call_id":"call_1","name":"list_dir","arguments":""}}\n\n' +
    'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"id":"r1","status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}\n\n'
  )
  try {
    const res = await ChatService.chat({ model: 'gpt-5', apiMode: 'responses', stream: true }, [{ role: 'user', content: 'hi' }])
    assert.equal(res.status, 'incomplete')
    assert.equal(res.incompleteReason, 'max_output_tokens')
    assert.equal(res.content, 'Half ')
    assert.equal(res.toolCalls[0].argumentsJson, '')
  } finally { global.fetch = original }

  global.fetch = async () => new Response(
    'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"fc_2","type":"function_call","call_id":"call_2","name":"list_dir","arguments":""}}\n\n'
  )
  try {
    const res = await ChatService.chat({ model: 'gpt-5', apiMode: 'responses', stream: true, retryBaseDelayMs: 0 }, [{ role: 'user', content: 'hi' }])
    assert.equal(res.status, 'truncated_stream')
  } finally { global.fetch = original }
})

test('Zipply lost response checks the same operation via GET, a new action gets a fresh ID', async () => {
  const calls = []
  const ChatService = loadChatService()
  const run = () => ChatService.chat({authMode:'zipply',model:'test',retryBaseDelayMs:0,
    requestTransport: async (url,init) => {
      const key = new Headers(init.headers).get('idempotency-key')
      calls.push({key, method:init.method})
      if (calls.length === 1) throw new Error('offline')
      if (init.method === 'GET') {
        assert.match(url, /\/operation$/)
        return Response.json({status:'confirmed'})
      }
      return Response.json({choices:[{message:{content:'fresh'},finish_reason:'stop'}]}, {
        headers:{'content-type':'application/json'}
      })
    }},[{role:'user',content:'hi'}])
  await assert.rejects(run(), /Ответ недоступен/)
  assert.equal((await run()).content,'fresh')
  assert.deepEqual(calls.map(c=>c.method),['POST','GET','POST'])
  assert.ok(calls.every(c=>c.key))
  assert.equal(calls[0].key,calls[1].key)
  assert.notEqual(calls[0].key,calls[2].key)
})

test('managed truncated stream is returned once without buying another attempt', async () => {
  const ChatService = loadChatService()
  let calls = 0
  const result = await ChatService.chat({authMode:'zipply',model:'test',retryBaseDelayMs:0,
    requestTransport:async()=> {
      calls++
      return new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',{headers:{'content-type':'text/event-stream'}})
    }},[{role:'user',content:'hi'}])
  assert.equal(calls,1)
  assert.equal(result.status,'truncated_stream')
})

test('closed provider refusals preserve the original error without replay', async () => {
  const ChatService = loadChatService()
  for (const [status, code] of [[429, 'provider_rate_limit'], [503, 'route_busy']]) {
    let calls = 0
    await assert.rejects(ChatService.chat({
      authMode: 'zipply', model: 'test', retryBaseDelayMs: 0,
      requestTransport: async () => {
        calls++
        return Response.json({ error: { code, reason: code } }, { status })
      }
    }, [{ role: 'user', content: 'hi' }]), err => err.status === status)
    assert.equal(calls, 1)
  }
})
