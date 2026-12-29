const { test } = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const path = require('node:path')
const fs = require('node:fs/promises')
const os = require('node:os')
const { buildSync } = require('esbuild')

const mod = new Module(path.resolve(__dirname, 'message-history-fixture.cjs'), module)
mod.filename = mod.id
mod.paths = module.paths
mod._compile(buildSync({
  stdin: { contents: ['index', 'core/RoundMessages', 'core/RunStages', 'core/PlanProgress', 'services/chat/messageSanitizer',
    'services/chat/responsesProtocol', 'services/chat/anthropicProtocol']
    .map(name => 'export * from "./' + name + '"').join('\n'), resolveDir: path.resolve(__dirname, '../src/main/agent') },
  platform: 'node', bundle: true, format: 'cjs', write: false, packages: 'external'
}).outputFiles[0].text, mod.filename)
const { AgentRunner, ZipplyAgent, publicStageText, publicCall, publicBatch, recordPublication, skippedToolResult, summaryTranscript,
  sanitizeMessages, buildResponsesBody, buildAnthropicBody } = mod.exports

const stage = { name: 'stage_message', id: 'reused', argumentsJson: JSON.stringify({
  action: 'message', message: 'unaccepted proposal', previous_result: 'unapproved result', attachments: ['../private.txt']
}) }
const read = { name: 'read_file', id: 'ordinary', argumentsJson: '{"path":"source.txt","offset":3}' }
const signature = { type: 'thinking', thinking: 'signed reasoning', signature: 'sig-1' }
const reasoning = { type: 'reasoning', id: 'rs-1', encrypted_content: 'ciphertext' }
function response() {
  const calls = [stage, read]
  return {
    content: 'Inspecting token=FAKE1234', toolCalls: calls, status: 'completed',
    responsesOutput: [reasoning, { type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: 'Inspecting token=' }, { type: 'output_text', text: 'FAKE1234' }] },
      ...calls.map(call => ({ type: 'function_call', name: call.name, id: 'fc_' + call.id,
        call_id: call.id, arguments: call.argumentsJson }))],
    anthropicBlocks: [signature, { type: 'text', text: 'Inspecting token=' }, { type: 'text', text: 'FAKE1234' },
      ...calls.map(call => ({ type: 'tool_use', name: call.name, id: call.id, input: JSON.parse(call.argumentsJson) }))]
  }
}
function replay(messages, expected, native) {
  const list = [{ role: 'user', content: 'Inspect' }, ...messages]
  const sanitized = apiMode => sanitizeMessages(list, { apiMode, model: 'test' })
  const completions = sanitized('chat_completions')
  const responses = buildResponsesBody('test', sanitized('responses'), undefined, {}, false, 'seed').input
  const anthropic = buildAnthropicBody('test', sanitized('anthropic_messages'), undefined, {}, false).messages
  const assistant = anthropic.find(m => m.role === 'assistant').content
  for (const body of [messages, completions, responses, anthropic]) {
    assert.doesNotMatch(JSON.stringify(body), /unaccepted proposal|unapproved result|private\.txt|FAKE1234/)
  }
  for (const [call, args] of [[stage, expected], [read, JSON.parse(read.argumentsJson)]]) {
    const chatCall = completions.find(m => m.tool_calls).tool_calls.find(c => c.id === call.id)
    assert.deepEqual(JSON.parse(chatCall.function.arguments), args)
    assert.deepEqual(JSON.parse(responses.find(c => c.call_id === call.id && c.type === 'function_call').arguments), args)
    assert.deepEqual(assistant.find(c => c.type === 'tool_use' && c.id === call.id).input, args)
    assert.equal(responses.filter(c => c.type === 'function_call_output' && c.call_id === call.id).length, 1)
    assert.equal(anthropic.at(-1).content.filter(c => c.type === 'tool_result' && c.tool_use_id === call.id).length, 1)
  }
  if (native) {
    assert.deepEqual(assistant[0], signature)
    assert.deepEqual(responses[0], { type: 'message', role: 'user', content: 'Inspect' })
    assert.deepEqual(responses[1], reasoning)
  }
}
const publication = (roundId, delivery = 'published') => ({ itemId: roundId + '-event', roundId,
  delivery, outcome: 'reported', relatedActionIds: [] })
const result = (call, content) => ({ role: 'tool', name: call.name, tool_call_id: call.id, content })

test('stage proposal stays empty before publication and only accepted fields survive all live and saved adapters', () => {
  const raw = response()
  const original = structuredClone(raw)
  assert.equal(publicCall(stage).function.arguments, '{}')
  const batch = publicBatch(raw, 'r')
  assert.doesNotMatch(JSON.stringify(batch), /unaccepted|unapproved|private\.txt|FAKE1234/)
  const reply = result(stage, 'ok')
  const accepted = { action: 'message', message: 'Confirmed', target: 'new_message',
    attachments: [{ id: 'file-1', path: 'report.txt' }] }
  recordPublication(batch, reply, stage, { ...publication('r'), attachmentRefs: ['file-1'] }, accepted)
  const expected = { action: 'message', message: 'Confirmed', target: 'new_message', attachments: ['report.txt'] }
  const rest = [reply, result(read, 'source excerpt')]
  replay([batch, ...rest], expected, true)
  const { responsesOutput, anthropicBlocks, ...saved } = batch
  replay([saved, ...rest], expected, false)
  assert.deepEqual(raw, original)
})

test('rejected, cancelled, deferred and duplicate messages never replay proposed text or paths', () => {
  for (const delivery of ['cancelled', 'rejected', 'duplicate']) {
    const batch = publicBatch(response())
    const reply = result(stage, 'Rejected token=FAKE1234')
    recordPublication(batch, reply, stage, publication('r', delivery), JSON.parse(stage.argumentsJson))
    assert.equal(reply.publication.delivery, delivery)
    replay([batch, reply, result(read, 'OK')], {}, true)
  }
  for (const cancelled of [false, true]) {
    const batch = publicBatch(response())
    const reply = skippedToolResult(batch, stage, 'r-event', 'r', 'Rules changed. token=FAKE1234', cancelled)
    const other = skippedToolResult(batch, read, 'r-read', 'r', 'Rules changed.', cancelled)
    assert.equal(reply.publication.delivery, cancelled ? 'cancelled' : 'rejected')
    assert.match(reply.content, /Rules changed/)
    assert.equal(other.publication, undefined)
    replay([batch, reply, other], {}, true)
  }
})

test('summary pairs reused wire IDs locally and keeps each actual publication and ordinary observation once', async () => {
  const batch = (id, message, delivery = 'published') => {
    const old = response()
    const wire = publicBatch(old)
    wire.content = message
    const reply = result(stage, 'ok')
    recordPublication(wire, reply, stage, { ...publication(id, delivery), attachmentRefs: [id + '-file'] },
      { action: 'message', message, attachments: [{ id: id + '-file', path: id + '.txt' }] })
    return [wire, reply, result(read, 'observation-' + id)]
  }
  const first = batch('r1', 'Fact one')
  const repeated = structuredClone(first.slice(0, 2))
  repeated[0].tool_calls = repeated[0].tool_calls.slice(0, 1)
  const noDelivery = batch('r3', 'other text', 'cancelled')
  noDelivery[0].content = null
  noDelivery[0].tool_calls[0].function.arguments = stage.argumentsJson // legacy storage
  const history = [
    { role: 'assistant', content: 'Fact one', phase: 'commentary', isProgressUpdate: true, roundId: 'r1' },
    ...first, ...batch('r2', 'Fact two'), ...noDelivery, ...repeated
  ]
  const original = structuredClone(history)
  const compact = await summaryTranscript(history)
  const text = JSON.stringify(compact)
  for (const token of ['Fact one', 'Fact two', 'r1-file', 'r2-file', 'r1.txt', 'r2.txt', 'observation-r1', 'observation-r2', 'observation-r3']) {
    assert.equal(text.split(token).length, 2, token)
  }
  assert.doesNotMatch(text, /unaccepted|private\.txt|r3-file|signed reasoning|ciphertext|stage_message/)
  assert.deepEqual(compact.flatMap(m => m.tool_calls ?? []), Array(3).fill(publicCall(read)))
  assert.deepEqual(history, original)
})

test('malformed or orphaned stage calls cannot borrow another round’s ok or hide a real tool with the same ID', async () => {
  const old = publicCall(stage)
  old.function.arguments = stage.argumentsJson
  const other = { ...read, id: stage.id }
  const history = [
    { role: 'assistant', content: null, tool_calls: [old] },
    { role: 'user', content: 'Continue' },
    { role: 'assistant', content: null, tool_calls: [publicCall(other)] }, result(other, 'real observation'),
    { role: 'assistant', content: null, tool_calls: [old, old] }, result(stage, 'ok'),
    { role: 'assistant', content: null, roundId: 'old', tool_calls: [old] },
    { ...result(stage, 'ok'), roundId: 'different', publication: publication('different') },
    { role: 'assistant', content: null, tool_calls: [old] }, result(stage, 'Duplicate'),
    { role: 'assistant', content: null, tool_calls: [old] }, result(stage, 'ok'), result(stage, 'ok')
  ]
  const compact = await summaryTranscript(history)
  assert.deepEqual(compact.flatMap(m => m.tool_calls ?? []), [publicCall(other)])
  assert.equal(compact.filter(m => m.content === 'real observation').length, 1)
  assert.doesNotMatch(JSON.stringify(compact), /unaccepted|private\.txt|stage_message|Stage different/)
})

test('only visible captions survive replay, and the same chat and closing text count once during compaction', async () => {
  const events = [], history = []
  const stages = new mod.exports.RunStages('test', e => events.push(e))
  const send = (id, target, message) => {
    const control = { action: 'attach', message, target, attachments: [{ id, path: id + '.txt' }],
      ...(target === 'new_message' && { previousResult: message }) }
    const call = { ...stage, argumentsJson: JSON.stringify(control) }
    const batch = publicBatch({ content: message, toolCalls: [call] }, id)
    const reply = result(call, 'ok')
    const { publication: publicationInfo, accepted } = stages.publish(control, 'item-' + id, id)
    recordPublication(batch, reply, call, publicationInfo, accepted)
    history.push(batch, reply)
  }
  send('a', 'stage', 'Название карточки')
  send('b', 'stage', 'Невидимая подпись')
  send('c', 'reply', 'Скрытый текст')
  send('d', 'new_message', 'Подтверждённый результат')
  assert.doesNotMatch(JSON.stringify([events, history]), /Невидимая|Скрытый/)
  const compact = JSON.stringify(await summaryTranscript(history))
  assert.match(compact, /Intent: Название карточки/)
  assert.match(compact, /Message: Подтверждённый результат/)
  assert.equal(compact.split('Подтверждённый результат').length, 2)
  for (const id of ['a', 'b', 'c', 'd']) assert.ok(compact.includes(id + '.txt'))
})

test('hide only exact stage echoes and retain other commentary and safe native item order', () => {
  assert.equal(publicBatch({ content: null, toolCalls: [stage] }).content, null)
  assert.equal(publicStageText(' unaccepted\nproposal ', [read, stage]), '')
  assert.equal(publicStageText('unapproved result', [stage]), '')
  assert.equal(publicStageText('unaccepted proposal with new evidence', [stage]), 'unaccepted proposal with new evidence')
  assert.equal(publicStageText('unaccepted proposal', [{ ...stage, name: 'ordinary' }]), 'unaccepted proposal')
  assert.equal(publicStageText('unaccepted proposal', [{ ...stage, argumentsJson: '{' }]), 'unaccepted proposal')
  assert.equal(publicStageText('unaccepted proposal\n\nnext fact\r\n\r\nunapproved result', [stage]), 'next fact')
  const example = '~~~text\n\nunaccepted proposal\n\n~~~\n\n    unapproved result'
  assert.equal(publicStageText('unaccepted proposal\n\n' + example + '\n\nunapproved result', [stage]), example)
  const raw = response()
  raw.content = 'unaccepted proposal'
  const echo = publicBatch(raw)
  assert.equal(echo.content, null)
  assert.doesNotMatch(JSON.stringify(echo), /unaccepted proposal|FAKE1234/)
  raw.content = 'First. Last.'
  raw.anthropicBlocks.splice(1, 2, { type: 'text', text: 'First. ' })
  raw.anthropicBlocks.push({ type: 'text', text: 'Last.' })
  const safe = publicBatch(raw)
  assert.equal(safe.content, raw.content)
  assert.deepEqual(safe.anthropicBlocks.map(b => b.type), ['thinking', 'text', 'tool_use', 'tool_use', 'text'])
})

for (const apiMode of ['responses', 'anthropic_messages', 'chat_completions']) {
  test(apiMode + ' both deferred writes and undeclared tools suppress unpublished stage payloads on replay', async t => {
    const temp = path.resolve(os.tmpdir())
    const root = await fs.mkdtemp(path.join(temp, 'zipply-message-history-'))
    t.after(async () => {
      assert.equal(path.dirname(root), temp)
      assert.match(path.basename(root), /^zipply-message-history-/)
      await fs.rm(root, { recursive: true, force: true, maxRetries: 3 })
    })
    await fs.mkdir(path.join(root, 'scope'))
    await fs.writeFile(path.join(root, 'scope', 'AGENTS.md'), 'Do not write here.')
    for (const deferred of [true, false]) {
      const events = [], requests = [], checkpoints = []
      const other = { id: 'keep', name: deferred ? 'write_file' : 'not_registered',
        argumentsJson: JSON.stringify({ path: 'scope/new.txt', content: 'Keep arguments' }) }
      const transport = async (_, options) => {
        requests.push(JSON.parse(options.body))
        const first = requests.length === 1
        const text = first ? 'unaccepted proposal token=FAKE1234' : 'Stopped.'
        const proposed = { ...stage, argumentsJson: JSON.stringify({ ...JSON.parse(stage.argumentsJson), message: text }) }
        const calls = first ? [proposed, other] : []
        if (apiMode === 'chat_completions') return Response.json({ choices: [{ message: { content: text,
          tool_calls: calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.argumentsJson } })) } }] })
        if (apiMode === 'responses') return Response.json({ status: 'completed', output: [
          { type: 'message', id: 'm', role: 'assistant', phase: first ? (deferred ? 'commentary' : undefined) : 'final_answer',
            content: [{ type: 'output_text', text }] },
          ...calls.map(c => ({ type: 'function_call', id: 'fc_' + c.id, call_id: c.id, name: c.name, arguments: c.argumentsJson }))
        ] })
        return Response.json({ stop_reason: first ? 'tool_use' : 'end_turn', content: [
          { type: 'text', text }, ...calls.map(c => ({ type: 'tool_use', id: c.id, name: c.name, input: JSON.parse(c.argumentsJson) }))
        ] })
      }
      // Some providers also return a complete JSON body when streaming was requested.
      const config = { model: 'test', apiMode, workspacePath: root, accessMode: 'automatic', stream: !deferred,
        runLimits: { rounds: 3 }, requestTransport: transport, onRunCheckpoint: async cp => checkpoints.push(structuredClone(cp)) }
      await AgentRunner.run(new ZipplyAgent(), [{ role: 'user', content: 'Inspect the workspace' }], config, e => events.push(e))
      assert.equal(events.find(e => e.type === 'run_summary')?.summary.reason, 'completed', events.find(e => e.type === 'error')?.message)
      assert.equal(requests.length, 2)
      const history = checkpoints.at(-1).history
      const result = history.find(m => m.tool_call_id === stage.id)
      assert.equal(result.publication.delivery, 'rejected')
      assert.equal(result.publication.itemId, result.itemId)
      assert.equal(result.publication.roundId, result.roundId)
      assert.match(result.content, deferred ? /Deferred/ : /недоступен/)
      const clean = sanitizeMessages(history, config)
      const replay = apiMode === 'responses' ? buildResponsesBody('test', clean, undefined, config, false, '')
        : apiMode === 'anthropic_messages' ? buildAnthropicBody('test', clean, undefined, config, false) : { messages: clean }
      for (const body of [requests[1], replay]) {
        const inputs = apiMode === 'chat_completions' ? body.messages.flatMap(m => m.tool_calls?.map(c => c.function) ?? [])
          : body.input ?? body.messages.flatMap(m => m.content)
        const args = c => c.input ?? JSON.parse(c.arguments)
        assert.deepEqual(args(inputs.find(m => m.name === stage.name)), {})
        assert.deepEqual(args(inputs.find(m => m.name === other.name)), JSON.parse(other.argumentsJson))
      }
      const compact = await summaryTranscript(history)
      const visible = events.filter(e => ['assistant_message', 'assistant_commentary', 'answer_committed', 'history'].includes(e.type))
      assert.doesNotMatch(JSON.stringify({ checkpoints, requests, replay, compact, visible }), /unaccepted proposal|unapproved result|private\.txt|FAKE1234/)
      assert.deepEqual(events.filter(e => e.type === 'token').map(e => e.content), ['Stopped.'])
      assert.equal(events.filter(e => e.type === 'assistant_message').length, 0)
      assert.deepEqual(events.filter(e => e.type === 'answer_committed').map(e => e.content), ['Stopped.'])
      await assert.rejects(fs.stat(path.join(root, 'scope/new.txt')), { code: 'ENOENT' })
    }
  })
}
