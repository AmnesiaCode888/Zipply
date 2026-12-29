const { test } = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const path = require('node:path')
const { buildSync } = require('esbuild')

const root = path.resolve(__dirname, '..')
const bundle = new Module(path.join(root, 'message-flow.cjs'), module)
bundle.filename = bundle.id
bundle.paths = module.paths
bundle._compile(buildSync({
  // The runner and the Stop button must share runTelemetry's signal registry.
  stdin: { resolveDir: root, contents: `
    export { AgentRunner, ZipplyAgent } from './src/main/agent/index.ts'
    export { stopByUser } from './src/main/agent/core/runTelemetry.ts'
  ` },
  write: false, platform: 'node', bundle: true, packages: 'external', format: 'cjs'
}).outputFiles[0].text, bundle.filename)
const { AgentRunner, ZipplyAgent, stopByUser } = bundle.exports

const tool = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
const note = (id, message, previous_result) => tool(id, 'stage_message', { action: 'message', message, previous_result })
const start = (id, message) => tool(id, 'stage_message', { action: 'start', message })
const read = (id, file) => tool(id, 'read_file', { path: file })
const content = message => ({ content: message })
const tools = (...tool_calls) => ({ tool_calls })
function sse(deltas, finishReason) {
  const choices = deltas.map(delta => ({ index: 0, delta }))
  if (finishReason) choices.push({ index: 0, delta: {}, finish_reason: finishReason })
  return new Response(choices.map(choice => 'data: ' + JSON.stringify({ choices: [choice] }) + '\n\n').join('') +
    (finishReason ? 'data: [DONE]\n\n' : ''), { headers: { 'content-type': 'text/event-stream' } })
}

// Feed the same transcript to the JSON and streaming adapters. Split the call
// arguments and answer text so decisions cannot rely on a single complete delta.
function wire(message, stream) {
  if (message instanceof Error) throw message
  if (message instanceof Response) return message
  if (!stream) return Response.json({ choices: [{ message }] })
  const frames = []
  const emit = delta => frames.push(delta)
  const split = value => [value.slice(0, 5), value.slice(5)].filter(Boolean)
  if (message.reasoning_content) emit({ reasoning_content: message.reasoning_content })
  if (message.content) {
    // Send the possible duplicate first, then the paragraph break one character at a time.
    for (const part of message.content.split(/(\n)/)) {
      for (const piece of split(part)) emit({ content: piece })
    }
  }
  for (const [index, call] of (message.tool_calls ?? []).entries()) {
    const [first, rest] = split(call.function.arguments)
    emit({ tool_calls: [{ index, id: call.id, type: 'function', function: { name: call.function.name, arguments: first } }] })
    if (rest) emit({ tool_calls: [{ index, function: { arguments: rest } }] })
  }
  return sse(frames, message.tool_calls ? 'tool_calls' : 'stop')
}

async function run(script, { stream = false, observe, signal, consumeSteers, maxAttempts = 1, resume, apiMode = 'chat_completions' } = {}) {
  const events = [], requests = []
  let checkpoint
  const config = {
    workspacePath: root, accessMode: 'automatic', model: 'test', apiMode,
    stream, maxAttempts, retryBaseDelayMs: 0, runLimits: { rounds: script.length + 1 }, consumeSteers,
    ...(resume && { taskState: resume.taskState, resumePartialText: resume.partialText,
      resumeContext: '<system_reminder>Продолжи прерванный запуск с сохранённого состояния задачи.</system_reminder>' }),
    onRunCheckpoint: async cp => { checkpoint = cp },
    requestTransport: async (_, options) => {
      const turn = requests.push(JSON.parse(options.body))
      if (turn > script.length) throw new Error('Unexpected follow-up request')
      return wire(script[turn - 1], stream)
    }
  }
  const history = resume?.history ?? [{ role: 'user', content: 'Проверь инструкции и настройки проекта.' }]
  await AgentRunner.run(new ZipplyAgent(), history, config,
    event => { events.push(event); observe?.(event, requests.length) }, signal)
  return { events, requests, checkpoint, summary: events.find(e => e.type === 'run_summary').summary }
}

const of = (events, type) => events.filter(e => e.type === type)
const published = events => of(events, 'assistant_message').map(e => e.message)

// Desktop commits only no-tool drafts. A tool round folds into the activity
// card. Explicit discard and retry events remove the provisional text.
function visibleReplies(events) {
  const drafts = new Map(), replies = []
  for (const e of events) {
    if (e.type === 'token') drafts.set(e.roundId, (drafts.get(e.roundId) || '') + e.content)
    if (e.type === 'round_retry') drafts.delete(e.roundId)
    if (e.type === 'round_end') {
      const draft = drafts.get(e.roundId)
      if (draft && !e.hasToolCalls && !e.discardDraft) replies.push(draft)
      drafts.delete(e.roundId)
    }
  }
  return replies
}

const first = 'В инструкции есть ссылка на DESIGN.md.'
const second = 'У проекта есть отдельная проверка типов для интерфейса.'
const final = 'Можно запускать проверку типов интерфейса отдельно от проверки серверной части.'

for (const stream of [false, true]) {
  const mode = stream ? 'SSE' : 'JSON'
  test(mode + ' publishes two independent messages between real reads, with one compact final answer', async () => {
    const { events, checkpoint, requests, summary } = await run([
      tools(start('s1', 'Смотрю инструкции'), read('r1', 'AGENTS.md')),
      tools(note('m1', first, 'Инструкции прочитаны.')),
      tools(start('s2', 'Смотрю проверки'), read('r2', 'package.json'), note('m2', second, 'Команды найдены.')),
      content(final)
    ], { stream })
    assert.equal(summary.reason, 'completed')
    assert.equal(requests.length, 4)
    assert.deepEqual(published(events), [first, second])
    assert.deepEqual(visibleReplies(events), [final])
    assert.deepEqual(of(events, 'answer_committed').map(e => e.content), [final])
    const relevant = events.filter(e => ['stage_start', 'stage_rewrite', 'assistant_message', 'tool_start', 'tool_result'].includes(e.type))
    assert.deepEqual(relevant.map(e => e.type), [
      'stage_start', 'tool_start', 'tool_result', 'stage_rewrite', 'assistant_message',
      'stage_start', 'tool_start', 'tool_result', 'stage_rewrite', 'assistant_message'
    ])
    const updates = of(events, 'assistant_message')
    assert.notEqual(updates[0].roundId, updates[1].roundId)
    assert.ok(updates.every(e => e.itemId && e.eventId))
    assert.equal(new Set(updates.map(e => e.eventId)).size, 2)
    for (const [index, notice] of updates.entries()) {
      const stage = of(events, 'stage_start')[index]
      const close = of(events, 'stage_rewrite')[index]
      assert.equal(close.stageId, stage.stageId)
      assert.equal(close.state, 'done')
      assert.equal(close.itemId, notice.itemId)
      assert.notEqual(close.eventId, notice.eventId)
      const observation = of(events, 'tool_result')[index]
      assert.equal(observation.stageId, stage.stageId)
      assert.ok(!observation.error)
      const publishedResult = checkpoint.history.find(m => m.tool_call_id === 'm' + (index + 1))
      assert.equal(publishedResult.publication.itemId, notice.itemId)
      assert.equal(publishedResult.publication.delivery, 'published')
      assert.ok(publishedResult.publication.relatedActionIds.includes(observation.callId))
    }
    const ids = checkpoint.history.filter(m => m.role === 'tool').map(m => m.tool_call_id)
    assert.deepEqual(ids, ['s1', 'r1', 'm1', 's2', 'r2', 'm2'])
    assert.equal(checkpoint.history.at(-1).content, final)
  })

  test(mode + ' suppresses an exact duplicate standalone message and avoids a second visible copy in the final', async () => {
    const { events, summary, checkpoint } = await run([
      tools(read('r1', 'AGENTS.md'), note('m1', first)),
      tools(note('m2', first)),
      content(first)
    ], { stream })
    assert.equal(summary.reason, 'completed')
    assert.deepEqual(published(events), [first])
    assert.equal(checkpoint.history.find(m => m.tool_call_id === 'm2').publication.delivery, 'duplicate')
    assert.deepEqual(visibleReplies(events), [])
    assert.equal(of(events, 'token').map(e => e.content).join(''), '')
    assert.deepEqual(of(events, 'answer_committed').map(e => e.content), [first])
    assert.equal(of(events, 'done').length, 1)
  })

  test(mode + ' drops only a repeated opening paragraph from the final and preserves all new paragraphs', async () => {
    const extra = final + '\n\n' + Array.from({ length: 20 }, (_, i) =>
      (i + 1) + '. Для этого пакета результат проверки надо получать отдельно.').join('\n')
    const { events, checkpoint } = await run([
      tools(read('r1', 'AGENTS.md'), note('m1', first)),
      content(first + '\n\n' + extra)
    ], { stream })
    assert.deepEqual(published(events), [first])
    assert.deepEqual(visibleReplies(events), [extra])
    assert.deepEqual(of(events, 'answer_committed').map(e => e.content), [extra])
    assert.equal(checkpoint.history.at(-1).content, extra)
  })
}

test('a shared prefix is insufficient to remove a changed finding or a substantive final paragraph', async () => {
  const changed = first + ' Раздел об иконках применим и к меню.'
  const conclusion = changed + ' Правило распространяется также на кнопки без подписи.'
  const { events, checkpoint } = await run([
    tools(note('m1', first)),
    tools(read('read', 'DESIGN.md'), note('m2', changed)),
    content(conclusion)
  ], { stream: true })
  assert.deepEqual(published(events), [first, changed])
  assert.deepEqual(visibleReplies(events), [conclusion])
  assert.equal(checkpoint.history.at(-1).content, conclusion)
})

test('a user correction before publication discards the queued message, not the earlier finding', async () => {
  const pending = []
  const { events, checkpoint } = await run([
    tools(note('m1', first)),
    tools(note('m2', second)),
    content('Учитываю только инструкции.')
  ], {
    stream: true,
    consumeSteers: () => pending.splice(0),
    observe: (event, turn) => {
      if (turn === 2 && event.type === 'round_end' && event.hasToolCalls) pending.push('Остановись на инструкциях.')
    }
  })
  assert.deepEqual(published(events), [first])
  assert.equal(of(events, 'steer_applied').length, 1)
  assert.ok(!JSON.stringify(checkpoint.history).includes(second))
  assert.deepEqual(visibleReplies(events), ['Учитываю только инструкции.'])
})

test('cancellation between decoding and dispatch preserves the first message and publishes no pseudo-final', async () => {
  const controller = new AbortController()
  const { events, summary, checkpoint } = await run([
    tools(note('m1', first)),
    tools(note('m2', second))
  ], {
    stream: true, signal: controller.signal,
    observe: (event, turn) => {
      if (turn === 2 && event.type === 'round_end' && event.hasToolCalls) controller.abort()
    }
  })
  assert.equal(summary.reason, 'cancelled')
  assert.deepEqual(published(events), [first])
  assert.equal(checkpoint.history.find(m => m.tool_call_id === 'm1').publication.delivery, 'published')
  assert.equal(of(events, 'answer_committed').length, 0)
  assert.deepEqual(visibleReplies(events), [])
})

test('Stop and resume preserve only the visible changed paragraph after a repeated report', async () => {
  const prefix = 'В инструкции есть также'
  const suffix = ' требование изучить проект до изменений.'
  const controller = new AbortController()
  const stopped = await run([
    tools(note('m1', first)),
    sse([{ reasoning_content: 'HIDDEN_REASON' }, content('<think>HIDDEN_TAG</think>'),
      content(first), content('\n\n'), content(prefix), content('AFTER_STOP')], 'stop')
  ], {
    stream: true, signal: controller.signal,
    observe: (event, turn) => {
      if (turn === 2 && event.type === 'token') stopByUser(controller)
    }
  })
  assert.equal(stopped.summary.reason, 'cancelled')
  assert.deepEqual(published(stopped.events), [first])
  assert.equal(of(stopped.events, 'token').map(e => e.content).join(''), prefix)
  assert.equal(of(stopped.events, 'answer_committed').length, 0)
  // Simulate process restart. No live references to the original runner survive.
  const resume = JSON.parse(JSON.stringify(stopped.checkpoint))
  const resumed = await run([content(prefix + suffix)], { stream: true, resume })
  assert.equal(resume.partialText, prefix)
  assert.doesNotMatch(JSON.stringify(resume), /HIDDEN_REASON|HIDDEN_TAG|AFTER_STOP/)
  assert.equal(resumed.summary.reason, 'completed')
  assert.deepEqual(published(resumed.events), [])
  assert.deepEqual(visibleReplies(resumed.events), [suffix])
  assert.deepEqual(of(resumed.events, 'answer_committed').map(e => e.content), [prefix + suffix])
  assert.equal(resumed.checkpoint.history.at(-1).content, prefix + suffix)
  assert.equal(resumed.checkpoint.partialText, null)
})

test('a failed read corrects the card while the standalone explanation remains visible', async () => {
  const problem = 'Не могу сверить настройки, потому что файл отсутствует.'
  const { events, checkpoint } = await run([
    tools(start('s1', 'Проверяю файл'), read('r1', 'missing-message-flow-fixture.txt')),
    tools(note('m1', problem, 'Файл прочитан.')),
    content('Для сверки нужен путь к существующему файлу.')
  ])
  assert.equal(of(events, 'tool_result')[0].error, true)
  assert.match(of(events, 'stage_rewrite')[0].message, /missing-message-flow-fixture\.txt/)
  assert.deepEqual(published(events), [problem])
  const outcome = checkpoint.history.find(m => m.tool_call_id === 'm1').publication
  assert.equal(outcome.delivery, 'published')
  assert.equal(outcome.outcome, 'failed')
  assert.ok(!JSON.stringify(checkpoint.history).includes('Файл прочитан.'))
})

test('a stage outcome is not a standalone message and cannot suppress the actual answer', async () => {
  const { events } = await run([
    tools(start('s1', 'Смотрю инструкции'), read('r1', 'AGENTS.md')),
    tools(tool('close', 'stage_message', { action: 'finish', message: first })),
    content(first)
  ], { stream: true })
  assert.deepEqual(published(events), [])
  assert.deepEqual(of(events, 'stage_rewrite').map(e => e.message), [first])
  assert.deepEqual(visibleReplies(events), [first])
  assert.deepEqual(of(events, 'answer_committed').map(e => e.content), [first])
})

test('a truncated SSE tool proposal is not dispatched or mistaken for a final answer', async () => {
  const { events, summary, checkpoint } = await run([
    tools(note('m1', first)),
    sse([{ tool_calls: [{ index: 0, ...note('m2', second) }] }])
  ], { stream: true })
  assert.equal(summary.reason, 'incomplete')
  assert.deepEqual(published(events), [first])
  assert.ok(!JSON.stringify(checkpoint.history).includes(second))
  assert.equal(of(events, 'answer_committed').length, 0)
  assert.deepEqual(visibleReplies(events), [])
})

for (const failure of ['network disconnect', 'HTTP 503']) {
  test(failure + ' after a message retains the publication and never commits an answer', async () => {
    const response = failure === 'network disconnect' ? new TypeError('fetch failed')
      : Response.json({ error: { message: 'Simulated service failure' } }, { status: 503 })
    const { events, summary, checkpoint } = await run([
      tools(read('r1', 'AGENTS.md'), note('m1', first)),
      response
    ], { stream: true })
    assert.equal(summary.reason, 'error')
    assert.deepEqual(published(events), [first])
    assert.equal(checkpoint.history.find(m => m.tool_call_id === 'm1').publication.delivery, 'published')
    assert.equal(of(events, 'answer_committed').length, 0)
    assert.equal(of(events, 'error').length, 1)
    assert.equal(of(events, 'done').length, 0)
    assert.deepEqual(visibleReplies(events), [])
  })
}

test('retry resets a streamed draft and its comparison prefix without dispatching a partial proposal', async () => {
  const retryText = 'Черновик первого запроса.'
  const { events, requests, checkpoint, summary } = await run([
    tools(note('m1', first)),
    sse([{ content: retryText }, { tool_calls: [{ index: 0, ...note('interrupted', second) }] }]),
    content(first + '\r\n\r\n' + final)
  ], { stream: true, maxAttempts: 2 })
  assert.equal(summary.reason, 'completed')
  assert.equal(requests.length, 3)
  const [retry] = of(events, 'round_retry')
  assert.equal(retry.attempt, 2)
  assert.equal(retry.roundId, of(events, 'answer_committed')[0].roundId)
  assert.equal(events.slice(0, events.indexOf(retry)).filter(e => e.type === 'token').map(e => e.content).join(''), retryText)
  assert.equal(events.slice(events.indexOf(retry)).filter(e => e.type === 'token').map(e => e.content).join(''), final)
  assert.deepEqual(published(events), [first])
  assert.deepEqual(visibleReplies(events), [final])
  assert.ok(!JSON.stringify(checkpoint.history).includes(retryText))
  assert.ok(!checkpoint.history.some(m => m.tool_call_id === 'interrupted'))
})

test('hidden reasoning, an echoed tool proposal and distinct ordinary commentary stay in separate channels', async () => {
  const detail = 'Уточняю, какие команды доступны.'
  const { events, checkpoint } = await run([
    { ...tools(note('m1', first)), reasoning_content: 'HIDDEN_EXPLICIT', content: '<think>HIDDEN_TAG</think>' + first },
    { ...tools(read('r1', 'package.json')), content: detail },
    { reasoning_content: 'HIDDEN_LAST', content: '<think>HIDDEN_INLINE</think>' + first + '\n\n' + final }
  ], { stream: true })
  assert.deepEqual(published(events), [first])
  assert.deepEqual(of(events, 'assistant_commentary').map(e => e.content), [detail])
  assert.equal(of(events, 'round_end')[0].discardDraft, true)
  assert.deepEqual(visibleReplies(events), [final])
  assert.deepEqual(of(events, 'answer_committed').map(e => e.content), [final])
  const batches = checkpoint.history.filter(m => m.tool_calls?.length)
  assert.ok(!batches[0].content)
  assert.equal(batches[1].content, detail)
  assert.doesNotMatch(JSON.stringify({ checkpoint, events: events.filter(e => e.type !== 'reasoning') }), /HIDDEN_|<think>/)
})

test('one batch preserves independent publications in order, and drops only a repeated item', async () => {
  const { events, checkpoint } = await run([
    tools(note('m1', first), read('r1', 'package.json'), note('m2', second), note('m3', first)),
    content(first + '\n\n' + second + '\n\n' + final)
  ], { stream: true })
  const notices = of(events, 'assistant_message')
  assert.deepEqual(published(events), [first, second])
  assert.equal(notices[0].roundId, notices[1].roundId)
  assert.notEqual(notices[0].itemId, notices[1].itemId)
  const publications = checkpoint.history.filter(m => m.publication).map(m => m.publication)
  assert.deepEqual(publications.map(p => p.delivery), ['published', 'published', 'duplicate'])
  assert.deepEqual(publications.slice(0, 2).map(p => p.itemId), notices.map(e => e.itemId))
  assert.deepEqual(publications[0].relatedActionIds, [])
  assert.deepEqual(publications[1].relatedActionIds, [of(events, 'tool_result')[0].callId])
  assert.deepEqual(visibleReplies(events), [final])
  assert.equal(checkpoint.history.at(-1).content, final)
})

test('a user correction starts a new turn and permits the requested quote to be repeated', async () => {
  const pending = []
  const { events } = await run([tools(note('m1', first)), content(first)], {
    stream: true,
    consumeSteers: () => pending.splice(0),
    observe: event => { if (event.type === 'assistant_message') pending.push('Повтори последний вывод без изменений.') }
  })
  assert.deepEqual(events.filter(e => ['assistant_message', 'steer_applied', 'answer_committed'].includes(e.type)).map(e => e.type),
    ['assistant_message', 'steer_applied', 'answer_committed'])
  assert.deepEqual(visibleReplies(events), [first])
})

test('a repeated caption cannot swallow a new attachment, and attachments for the final reply use their own event', async () => {
  const attach = (id, file) => tool(id, 'stage_message', { action: 'message', message: first, attachments: [file] })
  const { events, checkpoint } = await run([
    tools(note('m1', first)),
    tools(attach('m2', 'AGENTS.md'), attach('m3', 'AGENTS.md'), attach('m4', 'DESIGN.md')),
    tools(tool('reply', 'stage_message', { action: 'attach', target: 'reply', attachments: ['package.json'] })),
    content(first + '\n\n' + final)
  ], { stream: true })
  const notices = of(events, 'assistant_message')
  assert.deepEqual(notices.map(e => e.attachments?.map(a => a.path) || []), [[], ['AGENTS.md'], ['DESIGN.md']])
  assert.deepEqual(of(events, 'assistant_attachments').map(e => e.attachments.map(a => a.path)), [['package.json']])
  assert.deepEqual(checkpoint.history.filter(m => m.publication).map(m => m.publication.delivery),
    ['published', 'published', 'duplicate', 'published', 'published'])
  const attachments = [...notices, ...of(events, 'assistant_attachments')].filter(e => e.attachments?.length)
  for (const delivery of attachments) {
    const saved = checkpoint.history.find(m => m.publication?.itemId === delivery.itemId)
    assert.deepEqual(saved.publication.attachmentRefs, delivery.attachments.map(a => a.id))
  }
  assert.deepEqual(visibleReplies(events), [final])
})

for (const mode of ['JSON', 'JSON fallback', 'SSE text first', 'SSE stage first']) {
  test(mode + ' keeps the raw stage echo out of published events, replay and the final reply', async () => {
    const raw = 'Не удалось прочитать token=FAKE1234'
    const stage = note('m1', raw)
    const request = mode === 'SSE stage first'
      ? sse([{ tool_calls: [{ index: 0, ...stage }] }, { content: raw }], 'tool_calls')
      : wire({ content: raw, ...tools(stage) }, mode === 'SSE text first')
    const { events, checkpoint, requests } = await run([request, content(final)], { stream: mode !== 'JSON' })
    const firstRound = of(events, 'round_end')[0]
    assert.equal(firstRound.hasToolCalls, true)
    const draft = of(events, 'token').filter(e => e.roundId === firstRound.roundId)
    // Text may arrive before the first indication of a tool call on an SSE
    // stream. Only that provisional draft can be retracted after the fact.
    if (mode === 'SSE text first') assert.equal(firstRound.discardDraft, true)
    else assert.equal(draft.length, 0)
    assert.deepEqual(published(events), ['Не удалось прочитать token=[скрыто]'])
    assert.deepEqual(of(events, 'assistant_commentary'), [])
    const committed = events.filter(e => e.type.startsWith('assistant_') || e.type === 'history' || e.type === 'answer_committed')
    assert.doesNotMatch(JSON.stringify({ committed, checkpoint, requests }), /FAKE1234/)
    assert.deepEqual(visibleReplies(events), [final])
  })
}

test('a later tool round cannot re-publish the same standalone report as commentary', async () => {
  const { events } = await run([
    tools(note('m1', first)),
    { ...tools(read('r1', 'AGENTS.md')), content: first },
    content(final)
  ], { stream: true })
  assert.deepEqual(published(events), [first])
  assert.deepEqual(of(events, 'assistant_commentary'), [])
  assert.equal(of(events, 'tool_result').length, 1)
  assert.deepEqual(visibleReplies(events), [final])
})

test('retrying a reply attachment sends a given file once and preserves a distinct file', async () => {
  const attach = (id, ...attachments) => tool(id, 'stage_message', { action: 'attach', target: 'reply', attachments })
  const { events, checkpoint } = await run([
    tools(attach('a', 'AGENTS.md')),
    tools(attach('b', 'AGENTS.md')),
    tools(attach('c', 'AGENTS.md', 'DESIGN.md')),
    content(final)
  ], { stream: true })
  assert.deepEqual(of(events, 'assistant_attachments').flatMap(e => e.attachments.map(a => a.path)), ['AGENTS.md', 'DESIGN.md'])
  assert.equal(checkpoint.history.find(m => m.tool_call_id === 'b').publication.delivery, 'duplicate')
  const third = checkpoint.history.flatMap(m => m.tool_calls || []).find(c => c.id === 'c')
  assert.deepEqual(JSON.parse(third.function.arguments).attachments, ['DESIGN.md'])
  assert.deepEqual(visibleReplies(events), [final])
})

test('all repeated leading paragraphs are skipped even when they outnumber the two original reports', async () => {
  const { events, checkpoint } = await run([
    tools(note('m1', first)), tools(note('m2', second)), content([first, second, first, final].join('\n\n'))
  ], { stream: true })
  assert.deepEqual(published(events), [first, second])
  assert.deepEqual(visibleReplies(events), [final])
  assert.deepEqual(of(events, 'answer_committed').map(e => e.content), [final])
  assert.equal(checkpoint.history.at(-1).content, final)
})

test('a known stage tool does not swallow distinct ordinary commentary arriving later in the SSE stream', async () => {
  const { events, checkpoint } = await run([
    sse([{ tool_calls: [{ index: 0, ...note('m', first) }] }, { content: second }], 'tool_calls'),
    content(final)
  ], { stream: true })
  assert.deepEqual(published(events), [first])
  assert.deepEqual(of(events, 'assistant_commentary').map(e => e.content), [second])
  assert.equal(checkpoint.history.find(m => m.tool_calls?.length).content, second)
  assert.deepEqual(visibleReplies(events), [final])
})

test('a partial report prefix is delivered in full when the actual final answer ends sooner', async () => {
  const shorter = 'В инструкции есть ссылка'
  const { events, checkpoint } = await run([tools(note('m', first)), content(shorter)], { stream: true })
  assert.deepEqual(published(events), [first])
  assert.deepEqual(visibleReplies(events), [shorter])
  assert.equal(checkpoint.history.at(-1).content, shorter)
})

const responseMessage = (id, text, phase, status = 'completed') => ({
  type: 'message', id, role: 'assistant', phase, status, content: [{ type: 'output_text', text }]
})

function responsesWire(output, stream, { incomplete = false, deltas = {} } = {}) {
  const response = incomplete
    ? { output, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }
    : { output, status: 'completed' }
  if (!stream) return Response.json(response)
  const frames = []
  for (const [output_index, item] of output.entries()) {
    const added = { ...item, status: 'in_progress', ...(item.type === 'message' ? { content: [] } : { arguments: '' }) }
    frames.push({ type: 'response.output_item.added', output_index, item: added })
    const delta = deltas[item.id] ?? (item.type === 'message' ? item.content[0].text : item.arguments)
    const type = item.type === 'message' ? 'response.output_text.delta' : 'response.function_call_arguments.delta'
    frames.push({ type, item_id: item.id, output_index, delta })
    frames.push({ type: 'response.output_item.done', output_index, item })
  }
  frames.push({ type: 'response.' + response.status, response })
  return new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join(''),
    { headers: { 'content-type': 'text/event-stream' } })
}

test('Responses SSE replaces an unphased draft with the corrected terminal message', async () => {
  const draft = 'Проверка прошла.'
  const corrected = 'Проверка не прошла.'
  const { events, checkpoint, summary } = await run([
    responsesWire([responseMessage('result', corrected)], true, { deltas: { result: draft } })
  ], { stream: true, apiMode: 'responses' })
  assert.equal(summary.reason, 'completed')
  assert.deepEqual(visibleReplies(events), [corrected])
  assert.deepEqual(of(events, 'answer_committed').map(e => e.content), [corrected])
  assert.equal(checkpoint.history.at(-1).content, corrected)
  assert.deepEqual(published(events), [])
})

for (const stream of [false, true]) {
  const mode = stream ? 'SSE' : 'JSON'

  for (const suffix of ['', final]) {
    test(mode + ' keeps the masked report out of a repeated final' + (suffix ? ' with new text' : ''), async () => {
      const raw = 'Ошибка чтения token=FAKE1234'
      const safe = 'Ошибка чтения token=[скрыто]'
      const { events, checkpoint, summary } = await run([
        tools(note('finding', raw)), content(suffix ? raw + '\n\n' + suffix : raw)
      ], { stream })
      assert.equal(summary.reason, 'completed')
      assert.deepEqual(published(events), [safe])
      assert.deepEqual(visibleReplies(events), suffix ? [suffix] : [])
      assert.deepEqual(of(events, 'answer_committed').map(e => e.content), [suffix || safe])
      assert.equal(checkpoint.history.at(-1).content, suffix || safe)
      assert.doesNotMatch(JSON.stringify({ events, checkpoint }), /FAKE1234/)
    })
  }

  test(mode + ' does not replay a prior report and the current stage message as extra commentary', async () => {
    const { events, checkpoint } = await run([
      tools(note('m1', first)),
      { ...content(first + '\n\n' + second), ...tools(note('m2', second)) },
      content(final)
    ], { stream })
    assert.deepEqual(published(events), [first, second])
    assert.deepEqual(of(events, 'assistant_commentary'), [])
    const batch = checkpoint.history.find(m => m.tool_calls?.some(call => call.id === 'm2'))
    assert.ok(batch && !batch.content)
    assert.deepEqual(visibleReplies(events), [final])
  })

  test('Responses ' + mode + ' prioritizes an explicit partial answer over identical commentary in either order', async () => {
    const comment = responseMessage('comment', first, 'commentary')
    const report = responseMessage('report', first, 'partial_answer')
    for (const output of [[comment, report], [report, comment]]) {
      const { events, checkpoint, requests } = await run([
        responsesWire(output, stream),
        responsesWire([responseMessage('answer', final, 'final_answer')], stream)
      ], { stream, apiMode: 'responses' })
      assert.deepEqual(published(events), [first])
      assert.deepEqual(of(events, 'assistant_commentary'), [])
      assert.deepEqual(requests[1].input.filter(m => m.content === first).map(m => m.phase), ['partial_answer'])
      assert.deepEqual(checkpoint.history.filter(m => m.content === first).map(m => m.itemId),
        [of(events, 'assistant_message')[0].itemId])
      assert.deepEqual(visibleReplies(events), [final])
      assert.deepEqual(of(events, 'answer_committed').map(e => e.content), [final])
    }
  })

  for (const tail of ['', 'Отдельная команда для']) {
    const interrupted = tail ? responseMessage('answer', tail, 'final_answer', 'incomplete')
      : { type: 'function_call', id: 'tool', call_id: 'wire_read', name: 'read_file',
        arguments: '{"path":"AGENT', status: 'incomplete' }
    test('Responses ' + mode + ' preserves a completed partial answer before an incomplete ' + interrupted.type, async () => {
      const { events, checkpoint, summary } = await run([
        responsesWire([responseMessage('report', first, 'partial_answer'), interrupted], stream, { incomplete: true })
      ], { stream, apiMode: 'responses' })
      assert.equal(summary.reason, 'incomplete')
      assert.deepEqual(published(events), [first])
      const report = of(events, 'assistant_message')[0]
      assert.deepEqual(checkpoint.history.filter(m => m.phase === 'partial_answer').map(m => [m.content, m.itemId]),
        [[first, report.itemId]])
      assert.ok(!checkpoint.history.some(m => m.role === 'tool' || m.tool_calls?.length))
      assert.deepEqual(events.filter(e => ['tool_start', 'tool_result', 'answer_committed'].includes(e.type)), [])
      // Desktop folds an active draft into commentary when assistant_message arrives.
      assert.deepEqual(visibleReplies(events.slice(events.indexOf(report) + 1)), tail ? [tail] : [])
      if (tail) assert.equal(checkpoint.history.at(-1).content, tail)
    })
  }
}
