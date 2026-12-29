const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const fs = require('node:fs/promises')
const os = require('node:os')

const core = path.resolve(__dirname, '../src/main/agent/core')
const mod = new Module(path.join(core, 'context-test.cjs'), module)
mod.paths = module.paths
mod.filename = mod.id
mod._compile(buildSync({
  stdin: { contents: ['AgentRunner', 'ContextCompactor', 'CompactionSummary', 'RunJournal', 'Blackboard',
    'journalSteers', '../../services/AgentRunService', '../../ipc/AgentInteractionBroker', '../../services/DocumentUploads',
    '../tools/RecallReadTool', '../tools/ReadFileTool', 'ProjectRulesLoader', '../agents/ZipplyAgent']
    .map(name => 'export * from "./' + name + '"').join('\n'), resolveDir: core },
  bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external'
}).outputFiles[0].text, mod.filename)
const { ContextCompactor: C, validSummary, AgentRunner } = mod.exports
const task = goal => ({ goal, constraints: [], acceptanceCriteria: [], confirmedFacts: [], nextStep: '' })
const summary = text => ['Objective', 'Requirements', 'Decisions', 'Work State', 'Next Move',
  'Relevant Files', 'Important Context'].map(h => '## ' + h + '\n' + text).join('\n')
const sys = { role: 'system', content: 'prefix' }
const agent = { id: 'zipply', getTools: () => [], getHandler: () => undefined }

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-harness-context-'))
  t.after(() => fs.rm(root, { force: true, recursive: true }))
  const { RunJournalStore, AgentInteractionBroker, AgentRunService } = mod.exports
  const journal = () => new RunJournalStore(path.join(root, 'journal'))
  const events = []
  const sender = { id: 8, isDestroyed: () => false, once() {}, removeListener() {}, send(_, event) { events.push(event) } }
  const base = { sessionId: 'session', requestId: 'first', workspacePath: root, agentId: 'zipply',
    runId: 'first', taskState: task('Start'), history: [{ role: 'user', content: 'Start' }] }
  const store = journal()
  await store.startRun(base)
  async function resume(requestId, overrides, typed = false) {
    const restored = journal()
    const record = await restored.load('session')
    const service = new AgentRunService(new AgentInteractionBroker(), { getChatConfig: () => ({
      model: 'test', stream: false, ...overrides
    }) }, restored)
    await service.execute(sender, { sessionId: 'session', requestId,
      ...(typed ? { settings: { workspacePath: root }, history: [...record.history, { role: 'user', content: 'Продолжай' }] }
        : { history: record.history, settings: { workspacePath: root, taskState: record.taskState },
          resume: { record, reconciliation: await restored.reconcileDiskState(record) } }) })
    return restored.load('session')
  }
  return { root, store, events, resume }
}

test('ordered duplicate-text steers survive restart, payment recovery and one atomic application', async t => {
  const { root, store, events, resume } = await fixture(t)
  const { saveAttachment, newSteer } = mod.exports
  const entries = []
  for (const text of ['document A', 'document B']) {
    const file = await saveAttachment(root, 'doc.txt', Buffer.from(text))
    const entry = newSteer({ text: 'Read this', contentParts: [
      { type: 'text', text: 'Read this' }, { type: 'text', text: 'zipply-document:' + file.path }
    ] })
    entries.push(entry)
    await store.appendSteer('session', entry, 'first')
  }
  await store.appendSteer('session', entries[1], 'first')
  await assert.rejects(store.updateProgress('session', { appliedSteerIds: [entries[0].id] }, 'stale'), /сохранить/)
  await assert.rejects(store.updateProgress('session', { appliedSteerIds: [entries[1].id] }, 'first'), /Очередь/)
  await store.updateProgress('session', { pendingOperation: 'payment' }, 'first')
  let posts = 0
  const recovered = await resume('recover', { authMode: 'zipply', baseUrl: 'https://example.test/api/code',
    requestTransport: async (_, init) => {
      if (init.method === 'POST') posts++
      return Response.json({ status: 'confirmed', answer: 'First answer' })
    } })
  assert.equal(posts, 0)
  assert.equal(recovered.status, 'incomplete')
  assert.equal(recovered.pendingSteers.length, 2)
  assert.equal(events.at(-1).pendingSteers, 2)
  const requests = []
  const final = await resume('continue', { requestTransport: async (_, init) => {
    requests.push(JSON.parse(init.body).messages)
    return Response.json({ choices: [{ message: { content: 'OK' } }] })
  } })
  assert.equal(requests.length, 1)
  assert.match(JSON.stringify(requests[0]), /document A.*document B/)
  assert.deepEqual(events.filter(e => e.type === 'steer_applied').map(e => e.id), entries.map(e => e.id))
  assert.equal(final.pendingSteers.length, 0)
  assert.equal(final.history.filter(m => m.content === 'First answer').length, 1)
  assert.deepEqual(final.history.filter(m => Array.isArray(m.content)).map(m => m.content), entries.map(e => e.contentParts))
})

test('typed continue also consumes a pending steer saved alongside a completed answer', async t => {
  const { store, resume, events } = await fixture(t)
  await store.appendSteer('session', 'Report CSV', 'first')
  await store.finishRun('session', 'completed', undefined,
    [{ role: 'user', content: 'Start' }, { role: 'assistant', content: 'Old answer' }], 'first')
  const sent = []
  const saved = await resume('continue', { requestTransport: async (_, init) => {
    sent.push(JSON.parse(init.body).messages)
    return Response.json({ choices: [{ message: { content: 'Done' } }] })
  } }, true)
  assert.equal(sent.length, 1)
  assert.ok(sent[0].some(m => m.role === 'user' && m.content === 'Report CSV'))
  assert.equal(events.filter(e => e.type === 'steer_applied').length, 1)
  assert.equal(saved.pendingSteers.length, 0)
})

test('changed or unsafe pending attachments restore to an explicit unavailable marker', async t => {
  const { root, store, resume } = await fixture(t)
  const { newSteer, saveAttachment } = mod.exports
  const file = await saveAttachment(root, 'doc.txt', Buffer.from('original'))
  const entry = newSteer({ text: 'file', contentParts: [
    { type: 'text', text: 'zipply-document:' + file.path },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,private' } },
    { type: 'text', text: 'zipply-document:../outside.txt' }
  ] })
  await store.appendSteer('session', entry, 'first')
  assert.doesNotMatch(JSON.stringify((await store.load('session')).pendingSteers), /private|outside|original/)
  await fs.writeFile(path.join(root, file.path), 'replacement')
  const result = await resume('continue', { requestTransport: async () => Response.json({
    choices: [{ message: { content: 'OK' } }]
  }) })
  assert.equal(result.pendingSteers.length, 0)
  const parts = result.history.find(m => Array.isArray(m.content)).content
  assert.equal(parts.length, 3)
  for (const part of parts) assert.match(part.text, /Вложение недоступно/)
})

test('recall_read is session-bound, bounded, and returns only unchanged text within the original range', async t => {
  const { root, store } = await fixture(t)
  const { RecallReadTool, ReadFileTool, Blackboard } = mod.exports
  const board = new Blackboard()
  const config = { sessionId: 'session', workspacePath: root, harnessExperiments: { recall: true } }
  board.setArtifact('config', config)
  const index = new RecallReadTool('session', root)
  board.setArtifact('recallRead', index)
  const file = path.join(root, 'read.txt')
  await fs.writeFile(file, 'first\nsecond\nthird\nfourth')
  const reader = new ReadFileTool()
  await fs.writeFile(path.join(root, 'long.txt'), 'x'.repeat(2200))
  for (const args of [{ path: 'long.txt' }, { path: 'read.txt', char_limit: 2 }]) {
    assert.equal((await reader.execute(JSON.stringify(args), board)).success, true)
  }
  board.setArtifact('userPromptCanonicalPath', file)
  await reader.execute(JSON.stringify({ path: 'read.txt' }), board)
  board.setArtifact('userPromptCanonicalPath', undefined)
  assert.equal(index.snapshot().entries.length, 0)
  const read = await new ReadFileTool().execute(JSON.stringify({ path: 'read.txt', offset: 2, limit: 2 }), board)
  assert.equal(read.success, true)
  const state = { ...task('review'), readIndex: index.snapshot() }
  await store.updateProgress('session', { taskState: state }, 'first')
  const saved = (await store.load('session')).taskState.readIndex
  assert.doesNotMatch(JSON.stringify(saved), /second|third/)
  const id = saved.entries[0].id
  const restored = new RecallReadTool('session', root, saved)
  assert.ok(restored.hint().includes(id))
  const run = (range = {}) => restored.execute(JSON.stringify({ id, ...range }), board)
  const result = await run({ start: 3, end: 3 })
  assert.equal(result.success, true)
  assert.match(result.formattedContent, /3\|third/)
  assert.doesNotMatch(result.formattedContent, /second|fourth/)
  assert.equal((await run({ start: 1 })).error, true)
  assert.equal((await run({ end: 4 })).error, true)
  board.setArtifact('config', { ...config, sessionId: 'other' })
  assert.equal((await run()).error, true)
  assert.equal(new RecallReadTool('other', root, saved).hint(), '')
  board.setArtifact('config', config)
  await fs.writeFile(file, 'replacement')
  const stale = await run()
  assert.equal(stale.error, true)
  assert.doesNotMatch(stale.formattedContent, /replacement/)
  const sample = saved.entries[0]
  for (let i = 0; i < 50; i++) index.remember({ ...sample, path: i + '.txt' }, 100)
  index.remember({ ...sample, path: '../forbidden' }, 100)
  index.remember({ ...sample, path: 'forbidden.txt' }, 8_000_001)
  const persisted = index.snapshot()
  assert.equal(persisted.entries.length, 32)
  assert.doesNotMatch(JSON.stringify(persisted), /forbidden/)
  persisted.entries.forEach(e => { e.createdAt = 0 })
  assert.equal(new RecallReadTool('session', root, persisted).hint(), '')
})

test('enabling a same-session recall index does not opt in to restoring an old paid operation', async t => {
  const { root, store } = await fixture(t)
  const readIndex = { sessionId: 'session', workspace: root, entries: [] }
  await store.updateProgress('session', { pendingOperation: 'payment', pendingSummary: 'signature',
    taskState: { ...task('Start'), readIndex } }, 'first')
  const next = await store.startRun({ runId: 'next', sessionId: 'session', requestId: 'next', workspacePath: root,
    agentId: 'zipply', taskState: task('Follow up'), recall: true, recoverCompaction: false,
    history: [{ role: 'user', content: 'Start' }, { role: 'user', content: 'Follow up' }] })
  assert.deepEqual(next.taskState.readIndex, readIndex)
  assert.equal(next.pendingOperation, undefined)
  assert.equal(next.pendingSummary, undefined)
})

test('C3 full, compacted and compacted with recall preserve the same task and avoid replaying the search', async t => {
  const { root, store } = await fixture(t)
  const { AgentRunService, AgentInteractionBroker } = mod.exports
  const files = { 'data.txt': 'FIND_EXPORT\nA=11\nB=72\n', 'rules.txt': 'CSV means comma', 'other.txt': 'unrelated' }
  for (const [file, text] of Object.entries(files)) await fs.writeFile(path.join(root, file), text)
  const goal = 'Locate the requested export value. Keep CSV compatibility.'
  const constraint = 'API_V1_MUST_REMAIN'
  const correction = 'Only report the value from column B.'
  const previous = process.env.ZIPPLY_HARNESS_EXPERIMENTS
  t.after(() => {
    if (previous == null) delete process.env.ZIPPLY_HARNESS_EXPERIMENTS
    else process.env.ZIPPLY_HARNESS_EXPERIMENTS = previous
  })
  for (const variant of ['full', 'compact', 'recall']) {
    const recall = variant === 'recall'
    process.env.ZIPPLY_HARNESS_EXPERIMENTS = recall ? 'recall' : ''
    const events = [], requests = [], summaries = []
    const actions = [
      ['grep_files', { pattern: 'FIND_EXPORT', glob: '*.txt' }],
      ...Object.keys(files).map(file => ['read_file', { path: file }])
    ]
    const requestTransport = async (_, init) => {
      const body = JSON.parse(init.body)
      const reply = message => Response.json({ choices: [{ message }] })
      if (body.messages[0].content.includes('## Objective')) {
        summaries.push(body.messages)
        // The summary deliberately omits the user's goal, correction and observed value.
        return reply({ content: summary('Search complete. Three files inspected.') })
      }
      const i = requests.push(body) - 1
      const call = (name, args) => reply({ content: null, tool_calls: [{ id: 'tool-' + i, type: 'function',
        function: { name, arguments: JSON.stringify(args) } }] })
      if (actions[i]) return call(...actions[i])
      const value = body.messages.filter(m => m.role === 'tool').map(m => m.content.match(/B=(\d+)/)?.[1]).find(Boolean)
      if (value) return reply({ content: 'B=' + value })
      if (i !== actions.length) return reply({ content: 'Value unavailable' })
      const hint = body.messages.find(m => typeof m.content === 'string' && m.content.startsWith('Previously read ranges'))
      if (!hint) return call('read_file', { path: 'data.txt', offset: 3, limit: 1 })
      const entry = JSON.parse(hint.content.split('\n')[1]).find(e => e.path === 'data.txt')
      return call('recall_read', { id: entry.id, start: 3, end: 3 })
    }
    const provider = { getChatConfig: () => ({ model: 'test', stream: false, requestTransport }) }
    const service = new AgentRunService(new AgentInteractionBroker(), provider, store)
    let accepted
    const sender = { id: 8, isDestroyed: () => false, once() {}, removeListener() {}, send(_, event) {
      events.push(event)
      if (event.type === 'tool_result' && events.filter(e => e.type === 'tool_result').length === actions.length) {
        accepted = service.steer(8, variant, variant, correction)
      }
    } }
    await service.execute(sender, { sessionId: variant, requestId: variant, history: [{ role: 'user', content: goal }],
      settings: { workspacePath: root, accessMode: 'read-only', runLimits: { rounds: 8 },
        taskState: { ...task(goal), constraints: [constraint] }, maxHistoryMessages: variant === 'full' ? 0 : 9 } })
    const saved = await store.load(variant)
    assert.equal(saved.status, 'completed', events.find(e => e.type === 'error')?.message)
    assert.equal(accepted, true)
    assert.equal(events.filter(e => e.type === 'steer_applied').length, 1)
    assert.equal(saved.pendingSteers.length, 0)
    assert.equal(saved.history.at(-1).content, 'B=72')
    assert.equal(summaries.length, variant === 'full' ? 0 : 1)
    const expected = actions.map(([name]) => name)
    if (variant !== 'full') expected.push(recall ? 'recall_read' : 'read_file')
    assert.deepEqual(events.filter(e => e.type === 'tool_start').map(e => e.toolName), expected)
    assert.ok(!events.some(e => e.type === 'tool_result' && e.error))
    for (const request of requests.slice(actions.length)) {
      const text = JSON.stringify(request.messages)
      for (const marker of [goal, constraint, correction]) assert.ok(text.includes(marker), variant + ' lost ' + marker)
    }
    const afterSteer = requests[actions.length]
    assert.equal(JSON.stringify(afterSteer.messages).includes('B=72'), variant === 'full')
    assert.equal(afterSteer.tools.some(t => t.function.name === 'recall_read'), recall)
    if (recall) {
      const index = saved.taskState.readIndex.entries.find(e => e.path === 'data.txt')
      const bytes = await fs.readFile(path.join(root, index.path))
      assert.equal(index.version, require('node:crypto').createHash('sha256').update(bytes).digest('hex'))
      assert.match(requests.at(-1).messages.find(m => m.tool_call_id === 'tool-4').content, /3\|B=72/)
    }
  }
})

test('compact keeps runtime and resume instructions once, outside the action summary', async () => {
  const messages = [sys, { role: 'user', content: 'my request' },
    { role: 'user', name: C.RUNTIME_CONTEXT_NAME, content: '<planning_mode> NEVER EDIT </planning_mode> extension-pin' },
    { role: 'user', name: C.RESUME_CONTEXT_NAME, content: 'recover-pin' }]
  for (let i = 0; i < 6; i++) messages.push(
    { role: 'assistant', content: '', tool_calls: [{ id: String(i), type: 'function', function: { name: 'grep_files', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: String(i), content: 'file' + i + 'x'.repeat(5000) })
  const result = await C.compactAsync(messages, {
    contextLength: 10000, preserveExistingPrefix: true,
    taskState: { ...task('my request'), nextStep: 'read files', planMode: true },
    summarize: async slice => {
      assert.doesNotMatch(JSON.stringify(slice), /extension-pin|recover-pin/)
      return summary('Keep CSV')
    }
  })
  const text = JSON.stringify(result)
  for (const token of ['extension-pin', 'recover-pin', '<planning_mode>', 'Keep CSV']) assert.ok(text.includes(token))
  for (const token of ['extension-pin', 'recover-pin', '<planning_mode>', 'my request']) assert.equal(text.split(token).length, 2)
  assert.equal(validSummary(summary('(none)')), false)
  assert.equal(validSummary(summary('(none)').replace('(none)', 'Keep CSV')), true)
  const old = [...messages, { role: 'user', content: 'new correction' }]
  for (const limits of [{ maxContextTokens: 700 }, { maxHistoryMessages: 3 }]) {
    const compacted = C.compact(old, { ...limits, taskState: { ...task('my request'), nextStep: 'Keep CSV' } })
    const projected = JSON.stringify(compacted)
    for (const token of ['my request', 'extension-pin', 'recover-pin', 'new correction']) {
      assert.equal(projected.split(token).length, 2)
    }
  }
})

test('rules reload after compaction, change, override and deletion without consuming the budget twice', async t => {
  const { root } = await fixture(t)
  const { ProjectRulesLoader: rules, Blackboard, MAX_PROJECT_RULES_BYTES } = mod.exports
  await fs.mkdir(path.join(root, 'sub'))
  const rule = path.join(root, 'sub/AGENTS.md')
  const override = path.join(root, 'sub/AGENTS.override.md')
  const project = path.join(root, 'zipply.md')
  await fs.writeFile(rule, 'keep csv')
  await fs.writeFile(project, 'root v1')
  const board = new Blackboard()
  const session = await rules.loadInitial(root, board)
  const read = isMutation => rules.loadForPaths(session, board, [{ path: 'sub/a.ts', isFile: true, isMutation }])
  const initial = await read(false)
  const initialBytes = session.usedBytes
  assert.match(initial, /keep csv/)
  assert.equal(await read(true), '')
  rules.afterCompaction(session, [{ name: 'zipply_system_reminder', content: initial }])
  assert.equal(await read(true), '')
  rules.afterCompaction(session, [])
  assert.equal(await read(true), initial)
  assert.equal(session.usedBytes, initialBytes)
  await fs.writeFile(rule, 'keep xml')
  await fs.writeFile(project, 'root v2')
  const updated = await read(true)
  assert.match(updated, /keep xml/)
  assert.match(session.initialPrompt, /root v2/)
  assert.doesNotMatch(session.initialPrompt, /root v1/)
  await fs.writeFile(override, 'A'.repeat(MAX_PROJECT_RULES_BYTES + 50))
  assert.match(await read(true), /усечено/)
  assert.ok(session.usedBytes <= MAX_PROJECT_RULES_BYTES)
  await fs.unlink(override)
  assert.match(await read(true), /keep xml/)
  assert.equal(session.usedBytes, initialBytes)
  await fs.unlink(rule)
  assert.match(await read(true), /Superseded/)
  assert.equal(session.usedBytes, 0)
  assert.equal(await read(true), '')
  assert.equal(await rules.loadForPaths(session, board, [{ path: '../outside.ts', isMutation: true }]), '')
})

test('rules changed during approval block the pending write and reach the next model round', async t => {
  const { root } = await fixture(t)
  const rule = path.join(root, 'AGENTS.md')
  await fs.writeFile(rule, 'Read before writing')
  let approved = false
  const sent = []
  await AgentRunner.run(new mod.exports.ZipplyAgent(), [{ role: 'user', content: 'Inspect the workspace' }], {
    workspacePath: root, accessMode: 'confirm', model: 'test', stream: false, runLimits: { rounds: 4 },
    confirmAction: async () => {
      approved = true
      await fs.writeFile(rule, 'No new files in this folder')
      return true
    },
    requestTransport: async (_, init) => {
      sent.push(JSON.parse(init.body).messages)
      const message = sent.length === 1 ? { content: null, tool_calls: [{ id: 'one', type: 'function',
        function: { name: 'write_file', arguments: JSON.stringify({ path: 'blocked.txt', content: 'NO' }) } }] }
        : { content: 'Stopped' }
      return Response.json({ choices: [{ message }] })
    }
  }, () => {})
  assert.equal(approved, true)
  await assert.rejects(fs.stat(path.join(root, 'blocked.txt')), { code: 'ENOENT' })
  assert.ok(sent.length >= 2)
  assert.match(sent[1][0].content, /No new files in this folder/)
  assert.doesNotMatch(sent[1][0].content, /Read before writing/)
})

test('longGoal fits 8000 tokens with the complete original request and no duplicate in state', async () => {
  const goal = 'X'.repeat(16000)
  const messages = [sys, { role: 'user', content: 'first' }, { role: 'assistant', content: 'Y'.repeat(9000) },
    { role: 'user', content: goal }]
  const taskState = task(goal)
  const result = await C.compactAsync(messages, { contextLength: 10000, taskState,
    preserveExistingPrefix: true, summarize: async () => summary('Keep CSV') })
  assert.equal(result.at(-1).content, goal)
  assert.equal(JSON.stringify(result).split(goal).length, 2)
  assert.equal(taskState.goal, goal)
  assert.ok(C._estimateTokens(result) <= 8000)
})

test('413 after steering retains planning mode, original goal and latest correction without a paid summary', async () => {
  const calls = []
  const corrections = ['Only CSV']
  await AgentRunner.run(agent, [{ role: 'user', content: 'Original goal' },
    { role: 'assistant', content: 'Earlier'.repeat(2000) }, { role: 'user', content: 'Keep my current goal' }], {
    model: 'test', stream: false, planMode: true, extensionRuntimeContext: 'pin-rules',
    consumeSteers: () => corrections.splice(0),
    requestTransport: async (_, init) => {
      calls.push(JSON.parse(init.body).messages)
      return calls.length === 1 ? Response.json({ error: { message: 'request too big' } }, { status: 413 })
        : Response.json({ choices: [{ message: { content: 'OK' } }] })
    }
  }, () => {})
  assert.equal(calls.length, 2)
  for (const sent of calls) {
    const text = JSON.stringify(sent)
    for (const pin of ['pin-rules', '<planning_mode>']) assert.equal(text.split(pin).length, 2)
    assert.match(text, /Keep my current goal/)
    assert.match(text, /Only CSV/)
  }
})
