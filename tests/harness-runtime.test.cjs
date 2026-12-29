const { test } = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { buildSync } = require('esbuild')

const mod = new Module(path.resolve('runtime-fixtures.cjs'), module)
mod.filename = mod.id
mod.paths = module.paths
mod._compile(buildSync({
  stdin: { contents: ['index', 'core/RunBudget', 'core/RoundProgress', 'services/chat/types', 'core/CompletionDecision', 'tools/AggregateMatchesTool']
    .map(name => 'export * from "./src/main/agent/' + name + '.ts"').join('\n'), resolveDir: process.cwd() },
  bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external'
}).outputFiles[0].text, mod.filename)
const { AgentRunner, ZipplyAgent, Blackboard, RunBudget, normalizeUsage, RoundProgress } = mod.exports

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-harness-'))
  t.after(() => fs.rm(root, { force: true, recursive: true, maxRetries: 3 }))
  const board = new Blackboard()
  board.setArtifact('config', { workspacePath: root, accessMode: 'read-only' })
  const agent = new ZipplyAgent()
  return { root, board, call: (name, args) => agent.getHandler(name).execute(JSON.stringify(args), board) }
}

test('A3 B5: 5001 paths, zero hits, resume find and grep, reject changed prefix', async t => {
  const { root, call } = await fixture(t)
  for (let i = 0; i < 5000; i += 50) {
    await Promise.all(Array.from({ length: 50 }, (_, j) => fs.writeFile(path.join(root, 'a' + (i + j)), '')))
  }
  await fs.writeFile(path.join(root, 'z.ts'), 'needle\nneedle')
  for (const [tool, query] of [['find_files', { pattern: '*.ts' }], ['grep_files', { pattern: 'needle', glob: '*.ts', max_results: 1 }]]) {
    const first = await call(tool, query)
    assert.equal(first.data.truncated, true)
    assert.equal(first.data.partial, true)
    assert.equal(first.data.visited, 5000)
    assert.doesNotMatch(first.formattedContent, /не найдены/)
    const cursor = first.data.nextCursor
    assert.ok(cursor && first.formattedContent.includes(cursor))
    const found = await call(tool, { ...query, cursor })
    assert.match(found.formattedContent, /z\.ts/)
    assert.equal((await call(tool, { ...query, cursor, pattern: 'changed' })).error, true)
    if (tool === 'grep_files') {
      assert.equal(found.data.nextOffset, 1)
      const last = await call(tool, { ...query, cursor, offset: found.data.nextOffset })
      assert.match(last.formattedContent, /2: needle/)
      assert.ok(!last.data.nextOffset && !last.data.nextCursor && !last.data.truncated)
    }
  }
  const cursor = (await call('find_files', { pattern: '*.ts' })).data.nextCursor
  await fs.writeFile(path.join(root, '000.txt'), '')
  assert.equal((await call('find_files', { pattern: '*.ts', cursor })).error, true)
})

test('B5: sorted continuation is lossless inside a search window', async t => {
  const { root, call } = await fixture(t)
  for (const name of ['a','b','c','d','e']) await fs.writeFile(path.join(root, name + '.ts'), 'abc')
  let cursor
  const files = []
  do {
    const page = await call('find_files', { pattern: '*.ts', limit: 2, sort_by: 'name', cursor })
    files.push(...page.formattedContent.match(/^[a-e]\.ts$/gm))
    cursor = page.data.nextCursor
    assert.ok(files.length <= 5)
  } while (cursor)
  assert.deepEqual(files, ['a.ts','b.ts','c.ts','d.ts','e.ts'])
})

test('A6: summation of reported and missing counts, child reservations, exact zero and authoritative totals', () => {
  const budget = new RunBudget({ maxTokens: 1000 })
  const child = budget.tryReserveChild(900)
  const estimate = { promptTokens: 500, completionTokens: 100, totalTokens: 600, complete: false }
  budget.recordUsage(normalizeUsage({ prompt_tokens: 75, completion_tokens: 25, total_tokens: 100 }), estimate, 'primary', 20)
  assert.throws(() => budget.assertCanGenerate())
  child.budget.assertCanGenerate()
  child.budget.recordUsage(undefined, estimate, 'discarded', 40)
  assert.equal(budget.getDisplayUsage().totalTokens, 700)
  child.budget.recordUsage(normalizeUsage({ prompt_tokens: 0 }), estimate, 'fallback')
  child.budget.recordUsage(normalizeUsage({ total_tokens: 150 }), estimate, 'summary')
  child.release()
  const tree = budget.getTreeUsage()
  assert.equal(tree.totalTokens, 950)
  assert.equal(tree.reportedTokens, 250)
  assert.equal(tree.estimatedMissingTokens, 700)
  assert.equal(tree.summaryTokens, 150)
  assert.equal(tree.cumulativeSchemaTokens, 60)
  assert.equal(tree.childTokens, 850)
  assert.equal(child.budget.getUsage().childTokens, undefined)
  assert.deepEqual(tree.generationCounts, { primary: 1, discarded: 1, fallback: 1, summary: 1 })
  assert.equal(budget.remainingTokens(), 50)
  tree.generationCounts.primary = 99
  assert.equal(budget.getUsage().generationCounts.primary, 1)
})

test('A6: 5100/5000 summary stops before primary generation', async () => {
  const calls = []
  const saved = []
  let final
  await AgentRunner.run({ id: 'zipply', getTools: () => [], getHandler: () => undefined },
    [{ role: 'user', content: 'Keep CSV.' }, { role: 'assistant', content: 'x'.repeat(27000) },
      { role: 'user', content: 'Modify code' }],
    { model: 'test', contextLength: 10000, stream: false, runLimits: { tokens: 5000 },
      onRunCheckpoint: async cp => { if (cp.compactionSummaries) saved.push(...Object.values(cp.compactionSummaries)) },
      requestTransport: async (_, options) => {
        calls.push(JSON.parse(options.body).messages[0].content.includes('## Objective') ? 'summary' : 'primary')
        const content = ['Objective','Requirements','Decisions','Work State','Next Move','Relevant Files','Important Context']
          .map(h => '## ' + h + '\nKeep CSV').join('\n')
        return Response.json({ choices: [{ message: { content } }], usage: { prompt_tokens: 4600, completion_tokens: 500, total_tokens: 5100 } })
      } }, e => { if (e.type === 'run_summary') final = e.summary })
  assert.deepEqual(calls, ['summary'])
  assert.ok(saved.some(part => part.includes('Keep CSV')))
  assert.equal(final.reason, 'limit_tokens')
  assert.equal(final.usage.totalTokens, 5100)
  assert.equal(final.usage.generationCounts.summary, 1)
})

test('B6: four failing actions stop after three cycles, 60 useful reads are preserved', () => {
  const observe = (loop, key, failed) => loop.observe([{ key, failed, idle: false, discovery: !failed }])
  const recent = []
  let loop = new RoundProgress(recent)
  for (let i = 0; i < 12; i++) {
    if (i === 8) loop = new RoundProgress([...recent])
    const result = observe(loop, 'ABCD'[i % 4], true)
    assert.equal(!!result?.stop, i === 11)
    if (i === 7) assert.ok(result.hint)
  }
  for (let i = 0; i < 60; i++) assert.ok(!observe(loop, 'file_' + i, false)?.stop)
})

const tool = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
const response = message => Response.json({ choices: [{ finish_reason: message.tool_calls ? 'tool_calls' : 'stop', message }] })

test('A6: charged empty response cannot trigger another POST, partial usage can cross the cap', async () => {
  const b = new RunBudget({ maxTokens: 50 })
  let paid = 0
  await assert.rejects(mod.exports.ChatService.chat({
    model: 'test', stream: false, retryBaseDelayMs: 0, maxAttempts: 2,
    requestTransport: async () => {
      paid++
      return Response.json({ choices: [{ message: { content: '' } }], usage: { prompt_tokens: 32 } })
    },
    beforeGeneration: () => b.assertCanGenerate(),
    onDiscardedGeneration: r => b.recordUsage(r.usage, { promptTokens: 29, completionTokens: 19, totalTokens: 48 }, 'discarded')
  }, [{ role: 'user', content: 'hello' }]), /бюджет/)
  assert.equal(paid, 1)
  assert.equal(b.getTreeUsage().totalTokens, 51)
})

test('A6: a limit reached while checkpointing clears the unsent operation', async () => {
  let paid = 0
  const keys = []
  const b = new RunBudget({ maxTokens: 25 })
  await assert.rejects(mod.exports.ChatService.chat({
    authMode: 'zipply', model: 'test', stream: false, retryBaseDelayMs: 0,
    requestTransport: async () => { paid++; return response({ content: 'late' }) },
    beforeGeneration: () => b.assertCanGenerate(),
    trackOperation: async key => {
      keys.push(key)
      if (key) b.recordUsage({ promptTokens: 21, completionTokens: 4, totalTokens: 25 })
    }
  }, [{ role: 'user', content: 'hello' }]), /бюджет/)
  assert.ok(keys[0])
  assert.deepEqual(keys.slice(1), [null])
  assert.equal(paid, 0)
})

test('C2: deferred schemas activate next turn, never promote a hidden call in the same batch or change the singleton', async t => {
  const { root } = await fixture(t)
  const run = async (harnessExperiments, next) => {
    const requests = []
    let summary
    await mod.exports.runAgent('zipply', [{ role: 'user', content: 'List available capabilities.' }], {
      model: 'test', stream: false, workspacePath: root, accessMode: 'read-only', harnessExperiments,
      requestTransport: async (_, options) => {
        requests.push(JSON.parse(options.body))
        return response(next(requests.length))
      }
    }, e => { if (e.type === 'run_summary') summary = e.summary })
    assert.equal(summary.reason, 'completed', summary.message)
    return requests
  }
  const done = { content: 'OK' }
  const [before, after] = await run({ deferredTools: true }, i =>
    i === 1 ? { tool_calls: [tool('act', 'discover_tools', { query: 'web_fetch' })] } : done)
  const has = (r, name) => r.tools.some(d => d.function.name === name)
  assert.ok(has(before, 'discover_tools') && !has(before, 'web_fetch'))
  assert.ok(has(after, 'web_fetch') && !has(after, 'delete_file'))
  assert.doesNotMatch(JSON.stringify(before.tools.find(d => d.function.name === 'discover_tools')), /delete_file/)
  const [, blocked] = await run({ deferredTools: true }, i => i === 1 ? {
    tool_calls: [tool('act', 'discover_tools', { query: 'web_fetch' }), tool('no', 'web_fetch', {})]
  } : done)
  assert.ok(!has(blocked, 'web_fetch'))
  assert.equal(blocked.messages.filter(m => m.role === 'tool' && m.content.includes('недоступен')).length, 2)
  const [base] = await run({}, () => done)
  assert.ok(has(base, 'web_fetch') && !has(base, 'discover_tools'))
  assert.ok(JSON.stringify(before.tools).length < JSON.stringify(base.tools).length)
})

test('C4: bounded aggregation counts lines without interpreting literals, discloses every skip', async t => {
  const { root } = await fixture(t)
  await fs.writeFile(path.join(root, 'a'), 'x x\nx .* \n')
  await fs.writeFile(path.join(root, 'b'), 'other x')
  await fs.writeFile(path.join(root, 'bin'), Buffer.from([0,1,2]))
  await fs.writeFile(path.join(root, 'huge'), Buffer.alloc(1024 * 1024 + 1, 120))
  const requests = []
  let confirmations = 0
  await mod.exports.runAgent('zipply', [{ role: 'user', content: 'Count lines' }], {
    confirmAction: async () => { confirmations++; return false },
    model: 'test', stream: false, workspacePath: root, accessMode: 'read-only', harnessExperiments: { batch: 'aggregate' },
    requestTransport: async (_, options) => {
      requests.push(JSON.parse(options.body))
      return response(requests.length === 1 ? { tool_calls: [tool('a', 'aggregate_matches', {
        paths: ['a','b','bin','huge','./a', '../outside'], terms: ['x','.*']
      })] } : { content: 'OK' })
    }
  }, () => {})
  assert.ok(!requests[0].tools.some(d => d.function.name === 'code_exec'))
  // The runner may append a separate context reminder after the JSON line.
  const output = JSON.parse(requests[1].messages.find(m => m.role === 'tool').content.split('\n')[0])
  assert.equal(output.partial, true)
  assert.deepEqual(output.counts, [{ term: 'x', files: 2, lines: 3 }, { term: '.*', files: 1, lines: 1 }])
  assert.deepEqual(output.skipped.map(s => s.reason), ['binary', 'size_limit', 'duplicate_or_not_file', 'external'])
  assert.equal(confirmations, 0)
})

test('C4: adjacent 64-bit file IDs are distinct and an alias is counted once', async t => {
  const { root, board } = await fixture(t)
  const ids = new Map([['alpha', 9007199254740992n], ['beta', 9007199254740993n]])
  for (const file of ids.keys()) await fs.writeFile(path.join(root, file), 'match')
  const stat = fs.stat.bind(fs), open = fs.open.bind(fs)
  function withId(file, result, options) {
    const id = ids.get(path.basename(file))
    if (id) result.ino = options?.bigint ? id : Number(id)
    return result
  }
  t.mock.method(fs, 'stat', async (file, options) => withId(file, await stat(file, options), options))
  t.mock.method(fs, 'open', async (file, ...args) => {
    const handle = await open(file, ...args)
    const inspect = handle.stat.bind(handle)
    handle.stat = async options => withId(file, await inspect(options), options)
    return handle
  })
  const tool = new mod.exports.AggregateMatchesTool()
  const { data } = await tool.execute(JSON.stringify({ paths: ['alpha', 'beta', './beta'], terms: ['match'] }),
    board)
  assert.equal(data.scanned, 2)
  assert.deepEqual(data.skipped, [{ index: 2, reason: 'duplicate_or_not_file' }])
})

test('B6: alternating stale discoveries and check status cannot evade both guards', () => {
  const guard = new RoundProgress([])
  let result
  for (let i = 0; i < 6; i++) result = guard.observe([{
    key: i % 2 ? 'verify(status)' : 'read:a@same', failed: false, idle: false, discovery: !(i % 2)
  }])
  assert.ok(result.stop)
})

test('B6: stop the team before publication when the last available round cannot incorporate its result', async t => {
  const { root } = await fixture(t)
  const order = []
  let summary
  await AgentRunner.run(new ZipplyAgent(), [{ role: 'user', content: 'Inspect the project' }], {
    model: 'test', stream: false, workspacePath: root, runLimits: { rounds: 1 },
    hasRunningTeam: () => true,
    closeTeam: async () => { order.push('closed') },
    requestTransport: async () => response({ content: 'Done' })
  }, e => {
    if (e.type === 'run_summary') { order.push('summary'); summary = e.summary }
    if (e.type === 'answer_committed') order.push('premature')
  })
  assert.equal(summary.reason, 'limit_rounds')
  assert.equal(summary.taskOutcome, 'unverified')
  assert.deepEqual(order, ['closed', 'summary'])
})

test('B2: failed batch members are separate obligations and cannot disappear behind a successful member', async t => {
  const { root } = await fixture(t)
  await fs.writeFile(path.join(root, 'present.txt'), 'OK')
  const steps = [{ id: 'a', text: 'Read absent.txt and present.txt', kind: 'research', status: 'in_progress' }]
  const replies = [
    tool('set', 'update_plan', { steps }),
    tool('read', 'read_file', { paths: ['absent.txt', 'present.txt'] }),
    tool('done', 'update_plan', { steps: [{ ...steps[0], status: 'completed', result: 'OK' }] })
  ]
  let state, summary
  await AgentRunner.run(new ZipplyAgent(), [{ role: 'user', content: steps[0].text }], {
    model: 'test', stream: false, workspacePath: root, runLimits: { rounds: 6 },
    onRunCheckpoint: async checkpoint => { state = checkpoint.taskState },
    requestTransport: async () => response(replies.length ? { tool_calls: [replies.shift()] } : { content: 'Done' })
  }, e => { if (e.type === 'run_summary') summary = e.summary })
  assert.equal(summary.taskOutcome, 'unverified')
  assert.deepEqual(Object.fromEntries(state.plan[0].obligations.map(o => [o.target, o.outcome])),
    { 'absent.txt': 'failed', 'present.txt': 'ok' })
})

test('B6: model-proposed checks cannot replace a requested edit, queued user input has priority', () => {
  const { decideCompletion } = mod.exports
  const proposed = { expectsChange: true, changed: false, criteria: true, explicitCriteria: true,
    status: 'verified', hasText: true }
  assert.equal(decideCompletion(proposed).action, 'recover')
  assert.equal(decideCompletion({ ...proposed, pendingInput: true }).action, 'steer')
  assert.equal(decideCompletion({ ...proposed, deliveryRetried: true }).outcome, 'unverified')
  assert.equal(decideCompletion({ ...proposed, overBudget: true }).reason, 'limit_tokens')
  assert.equal(decideCompletion({ ...proposed, changed: true }).outcome, 'verified')
  assert.equal(decideCompletion({ hasText: true, status: 'unverified' }).outcome, 'answered')
})

test('C2 pilot: price a rare built-in including discovery and the extra round', async t => {
  const { root } = await fixture(t)
  const folder = path.join(root, '.agents', 'skills', 'local-fixture')
  await fs.mkdir(folder, { recursive: true })
  await fs.writeFile(path.join(folder, 'SKILL.md'), '---\ndescription: Test data\n---\nreference-value-731')
  const rows = []
  for (const deferredTools of [false, true]) {
    const requests = []
    let summary
    await mod.exports.runAgent('zipply', [{ role: 'user', content: 'Explain local-fixture.' }], {
      model: 'test', stream: false, workspacePath: root, accessMode: 'automatic', harnessExperiments: { deferredTools },
      runLimits: { rounds: 4 },
      requestTransport: async (_, options) => {
        const input = JSON.parse(options.body)
        requests.push(input)
        const found = input.messages.find(m => m.role === 'tool' && m.content.includes('reference-value-731'))
        if (found) return response({ content: 'reference-value-731' })
        const has = name => input.tools.some(d => d.function.name === name)
        if (has('load_skill')) return response({ tool_calls: [tool('load', 'load_skill', { name: 'local-fixture' })] })
        assert.ok(has('discover_tools'))
        return response({ tool_calls: [tool('find', 'discover_tools', { query: 'load_skill' })] })
      }
    }, e => { if (e.type === 'run_summary') summary = e.summary })
    assert.equal(summary.reason, 'completed', summary.message)
    assert.equal(requests.length, deferredTools ? 3 : 2)
    assert.ok(requests.at(-1).messages.some(m => m.role === 'tool' && m.content.includes('reference-value-731')))
    const schemas = requests.reduce((n, r) => n + Math.ceil(JSON.stringify(r.tools).length / 3.2), 0)
    assert.equal(summary.usage.cumulativeSchemaTokens, schemas)
    rows.push({ deferredTools, rounds: requests.length, schemas, estimatedTokens: summary.usage.totalTokens })
  }
  t.diagnostic('C2 pilot ' + JSON.stringify(rows))
})
