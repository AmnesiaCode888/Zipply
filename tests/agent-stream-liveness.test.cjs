const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

const file = path.resolve('src/main/agent/services/ChatService.ts')
const output = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
const mod = new Module(file, module)
mod.filename = file
mod.paths = module.paths
mod._compile(output.outputFiles[0].text, file)
const { ChatService } = mod.exports
const frame = obj => 'data: ' + JSON.stringify(obj) + '\n\n'
const nextTurn = () => new Promise(resolve => setImmediate(resolve))

function openStream() {
  let controller, cancelled = false
  const response = new Response(new ReadableStream({
    start(c) { controller = c },
    cancel() { cancelled = true; return new Promise(() => {}) }
  }), { headers: { 'content-type': 'text/event-stream' } })
  return {
    response,
    send(text) { controller.enqueue(new TextEncoder().encode(text)) },
    get cancelled() { return cancelled }
  }
}

for (const reason of ['stop', 'length', 'tool_calls']) {
  test('a stalled SSE trailer after ' + reason + ' preserves the result and usage without another POST', async t => {
    const stream = openStream()
    const methods = []
    const delta = reason === 'tool_calls'
      ? { tool_calls: [{index:0, id:'one', function:{name:'list_dir',arguments:'{}'}}] }
      : { content:'Ready' }
    stream.send(frame({choices:[{delta,finish_reason:reason}]}))
    t.mock.timers.enable({ apis:['setTimeout'] })
    const pending = ChatService.chat({
      authMode:'zipply', model:'test', billing:{id:'test', source:'plan'},
      requestTransport: async (_, init) => { methods.push(init.method); return stream.response }
    }, [])
    await nextTurn()
    t.mock.timers.tick(100)
    stream.send(frame({choices:[], usage:{prompt_tokens:2,completion_tokens:3,total_tokens:5}}))
    await nextTurn()
    t.mock.timers.tick(5000)
    await nextTurn()
    assert.ok(stream.cancelled)
    const result = await pending
    assert.equal(result.usage.totalTokens, 5)
    assert.equal(result.status, reason === 'length' ? 'incomplete' : 'completed')
    if (reason === 'tool_calls') assert.equal(result.toolCalls[0].argumentsJson, '{}')
    else assert.equal(result.content, 'Ready')
    assert.deepEqual(methods, ['POST'])
  })
}

for (const apiMode of ['chat_completions', 'responses', 'anthropic_messages']) {
  test('Stop cancels a ' + apiMode + ' reader even when its transport ignores the signal', async () => {
    const controller = new AbortController()
    const stream = openStream()
    const methods = []
    const pending = ChatService.chat({
      authMode:'zipply', model:'test', apiMode,
      requestTransport: async (_, init) => { methods.push(init.method); return stream.response }
    }, [], undefined, undefined, undefined, undefined, controller.signal)
    await nextTurn()
    assert.equal(stream.response.body.locked, true)
    controller.abort()
    await assert.rejects(pending, /Cancelled by user/)
    assert.ok(stream.cancelled)
    assert.equal(stream.response.body.locked, false)
    assert.deepEqual(methods, ['POST'])
  })
}

test('Stop interrupts waiting for headers and a frozen unary response without replaying the POST', async () => {
  for (const stage of ['headers', 'json']) {
    const stop = new AbortController()
    const calls = []
    const pending = ChatService.chat({
      authMode:'zipply', model:'test', stream:false,
      requestTransport: async (_, init) => {
        calls.push(init.method)
        if (stage === 'headers') return new Promise(() => {})
        return new Response(new ReadableStream({}), { headers:{'content-type':'application/json'} })
      }
    }, [], undefined, undefined, undefined, undefined, stop.signal)
    await nextTurn()
    stop.abort()
    await assert.rejects(pending, /Cancelled by user/)
    assert.deepEqual(calls, ['POST'])
  }
})

test('active output renews the stream timeout but a keepalive cannot extend it', async t => {
  const stream = openStream()
  t.mock.timers.enable({ apis:['setTimeout', 'Date'] })
  t.mock.method(performance, 'now', () => Date.now())
  const pending = ChatService.chat({ model:'test', maxAttempts:1, requestTransport:async () => stream.response }, [])
  const rejected = assert.rejects(pending, /время ожидания/)
  await nextTurn()
  t.mock.timers.tick(590000)
  stream.send(frame({choices:[{delta:{reasoning_content:'thinking'}}]}))
  await nextTurn()
  t.mock.timers.tick(590000)
  assert.equal(stream.cancelled, false)
  stream.send(': heartbeat\n\n')
  await nextTurn()
  t.mock.timers.tick(10001)
  await rejected
  assert.ok(stream.cancelled)
})

test('Responses completes missing text exactly once and discards tool previews omitted from the final output', async () => {
  for (const output of [[], [{type:'message', content:[{type:'output_text',text:'Hello, world!'}]}]]) {
    const stream = openStream()
    const chunks = []
    stream.send(frame({type:'response.output_text.delta',delta:'Hello'}) +
      frame({type:'response.output_item.added', output_index:1, item:{type:'function_call',name:'write_file',arguments:'{"path":'}}) +
      frame({type:'response.completed',response:{status:'completed',output}}))
    const result = await ChatService.chat({model:'test', apiMode:'responses', requestTransport:async () => stream.response},
      [], undefined, text => chunks.push(text))
    assert.equal(result.content, output.length ? 'Hello, world!' : 'Hello')
    assert.equal(chunks.join(''), result.content)
    assert.deepEqual(result.toolCalls, [])
    assert.ok(stream.cancelled)
  }
})

test('a stalled HTTP error cannot authorize a second generation or occupy the full stream deadline', async t => {
  const stream = openStream()
  stream.send(JSON.stringify({error:{code:'provider_unavailable', retrySafe:true}}))
  const calls = []
  t.mock.timers.enable({ apis:['setTimeout', 'Date'] })
  t.mock.method(performance, 'now', () => Date.now())
  const pending = ChatService.chat({
    authMode:'zipply', model:'test',
    requestTransport: async (_, init) => {
      calls.push(init.method)
      if (init.method === 'POST') return new Response(stream.response.body, {status:503})
      return Response.json({status:'confirmed', answer:'Recovered'})
    }
  }, [])
  await nextTurn()
  t.mock.timers.tick(4000)
  await nextTurn()
  assert.ok(stream.cancelled)
  assert.deepEqual(calls, ['POST','GET'])
  assert.equal((await pending).content, 'Recovered')
})
