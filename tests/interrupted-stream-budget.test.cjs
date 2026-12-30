const { test } = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const path = require('node:path')
const { buildSync } = require('esbuild')

const mod = new Module(path.resolve('interrupted-budget.cjs'), module)
mod.filename = mod.id
mod.paths = module.paths
mod._compile(buildSync({ entryPoints: ['src/main/agent/index.ts'],
  bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external'
}).outputFiles[0].text, mod.filename)
const { AgentRunner, ChatService } = mod.exports
const messages = [{ role: 'user', content: 'hello' }]
const event = frame => 'data: ' + JSON.stringify(frame) + '\n\n'
const failure = { error: { code: 502, message: 'gateway' } }
const usage = { prompt_tokens: 2, completion_tokens: 5098, total_tokens: 5100 }
const chunk = { choices: [{ delta: { content: 'draft' }, finish_reason: null }] }
const interrupted = event({ ...chunk, usage }) + event(failure)

async function run(payload, options = {}) {
  const methods = []
  let summary
  await AgentRunner.run({ id: 'zipply', getTools: () => [], getHandler: () => undefined }, messages, {
    model: 'test', retryBaseDelayMs: 0, maxAttempts: 2, runLimits: { tokens: 5000 }, ...options,
    requestTransport: async (_, init) => {
      methods.push(init.method)
      if (init.method === 'GET') return Response.json({ status: 'confirmed', answer: 'draft recovered' })
      if (methods.length === 1) return new Response(payload)
      return Response.json({ choices: [{ message: { content: 'ok' } }], usage: { total_tokens: 33 } })
    }
  }, e => { if (e.type === 'run_summary') summary = e.summary })
  return { methods, summary }
}

test('a provider stream error after 5100/5000 is accounted before retry admission across protocols', async () => {
  for (const [apiMode, payload] of [
    [undefined, interrupted],
    [undefined, event(chunk) + event({ ...failure, usage })],
    ['responses', event({ type: 'response.failed', response: { ...failure, usage } })],
    ['anthropic_messages', event({ type: 'message_start', message: { usage: { input_tokens: 5100 } } }) + event(failure)]
  ]) {
    const { methods, summary } = await run(payload, { apiMode })
    assert.deepEqual(methods, ['POST'], JSON.stringify(summary))
    assert.equal(summary.reason, 'limit_tokens')
    assert.ok(summary.usage.totalTokens >= 5100)
    assert.deepEqual(summary.usage.generationCounts, { discarded: 1 })
  }
})

test('a retry fits a larger budget and keeps both actual charges, or estimates missing stream counts', async () => {
  const { methods, summary } = await run(interrupted, { runLimits: { tokens: 10000 } })
  assert.deepEqual(methods, ['POST', 'POST'])
  assert.deepEqual(summary.usage.generationCounts, { primary: 1, discarded: 1 })
  assert.equal(summary.usage.totalTokens, 5133)
  const estimated = await run(event(chunk) + event(failure), { runLimits: { tokens: 5 } })
  assert.deepEqual(estimated.methods, ['POST'])
  assert.equal(estimated.summary.usage.estimated, true)
  assert.equal(estimated.summary.usage.reportedTokens, 0)
})

test('managed recovery polls the original operation and accounts its usage once', async () => {
  const { methods, summary } = await run(interrupted, { authMode: 'zipply' })
  assert.deepEqual(methods, ['POST', 'GET'])
  assert.deepEqual(summary.usage.generationCounts, { primary: 1 })
  assert.equal(summary.usage.totalTokens, 5100)
  const failed = []
  await assert.rejects(ChatService.chat({
    model: 'test', authMode: 'zipply', retryBaseDelayMs: 0,
    requestTransport: async (_, init) => init.method === 'GET'
      ? Response.json({ status: 'confirmed' }) : new Response(interrupted),
    onDiscardedGeneration: partial => failed.push(partial.usage.totalTokens)
  }, messages), /Ответ недоступен/)
  assert.deepEqual(failed, [5100])
})
