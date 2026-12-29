// Same files, literals, read-only permissions and one tool round in every arm.
// Only the provider is scripted. The answer must come from the tool outputs.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { buildSync } = require('esbuild')

const mod = new Module(path.resolve(__dirname, 'batch-fixture.cjs'), module)
mod.filename = mod.id
mod.paths = module.paths
mod._compile(buildSync({
  stdin: { contents: [
    'export * from "./services/AgentRunService"',
    'export * from "./ipc/AgentInteractionBroker"'
  ].join('\n'), resolveDir: path.resolve(__dirname, '../src/main') },
  platform: 'node', bundle: true, format: 'cjs', write: false, packages: 'external'
}).outputFiles[0].text, mod.filename)

const terms = ['ERR', 'WARN', 'a.*b', 'ЁЖ', 'MISSING']
const grep = { glob: '*.txt', literal: true, case_sensitive: true, output_mode: 'count' }
const code = `
const counts = []
for (const term of ${JSON.stringify(terms)}) {
  const result = await tools.grep_files({ pattern: term, glob: '*.txt', literal: true, case_sensitive: true, output_mode: 'count' })
  let lines = 0
  let files = 0
  for (const row of result.split('\\n')) {
    if (row.startsWith('bucket-') && row.includes('.txt: ')) {
      files += 1
      lines += Number(row.split(': ')[1])
    }
  }
  counts.push({ term, lines, files })
}
return counts`

function countFromGrep(text, term) {
  const rows = [...text.matchAll(/^bucket-\d+\.txt: (\d+)$/gm)]
  if (!rows.length) assert.match(text, /не найдены/)
  return { term, lines: rows.reduce((sum, m) => sum + Number(m[1]), 0), files: rows.length }
}

async function trial(root, paths, variant) {
  const { AgentRunService, AgentInteractionBroker } = mod.exports
  process.env.ZIPPLY_HARNESS_EXPERIMENTS = variant === 'separate' ? '' : variant
  const queue = variant === 'code' ? [['code_exec', { code }]]
    : variant === 'aggregate' ? [['aggregate_matches', { paths, terms }]]
      : terms.map(pattern => ['grep_files', { ...grep, pattern }])
  const calls = queue.map(([name, args], i) => ({ id: 'tool-' + i, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }))
  const events = [], requests = []
  const transport = async (_, init) => {
    const body = JSON.parse(init.body)
    const n = requests.push(body)
    const reply = message => Response.json({ choices: [{ message }] })
    if (n === 1) return reply({ content: null, tool_calls: calls })
    const results = calls.map(c => body.messages.find(m => m.role === 'tool' && m.tool_call_id === c.id).content)
    const answer = variant === 'separate' ? results.map((text, i) => countFromGrep(text, terms[i]))
      : variant === 'aggregate' ? JSON.parse(results[0].split('\n')[0]).counts
        : JSON.parse(results[0].slice(0, results[0].lastIndexOf(']') + 1))
    return reply({ content: JSON.stringify(answer) })
  }
  const provider = { getChatConfig: () => ({ model: 'test', stream: false, requestTransport: transport }) }
  const service = new AgentRunService(new AgentInteractionBroker(), provider)
  const sender = { id: 8, isDestroyed: () => false, once() {}, removeListener() {}, send(_, event) { events.push(event) } }
  await service.execute(sender, { sessionId: variant, requestId: variant,
    settings: { workspacePath: root, accessMode: 'read-only', runLimits: { rounds: 2 } },
    history: [{ role: 'user', content: 'Count matching lines and distinct files per case-sensitive literal across *.txt. ' +
      'Count repeated matches on one line once. Return JSON for ' + JSON.stringify(terms) }] })
  const results = events.filter(e => e.type === 'tool_result')
  const done = events.find(e => e.type === 'run_summary')?.summary
  assert.equal(done?.reason, 'completed', events.find(e => e.type === 'error')?.message)
  assert.equal(requests.length, 2)
  assert.equal(results.length, calls.length)
  assert.ok(results.every(e => !e.error && !e.data?.partial && !e.data?.truncated), JSON.stringify(results))
  const names = new Set(requests[0].tools.map(t => t.function.name))
  assert.equal(names.has('code_exec'), variant === 'code')
  assert.equal(names.has('aggregate_matches'), variant === 'aggregate')
  if (variant === 'aggregate') assert.equal(results[0].data.scanned, paths.length)
  if (variant === 'code') {
    assert.equal(results[0].data.calls, terms.length)
    assert.deepEqual(results[0].data.toolsUsed, ['grep_files'])
  }
  const messages = requests[1].messages.filter(m => m.role === 'tool')
  assert.equal(messages.length, calls.length)
  const answer = JSON.parse(events.find(e => e.type === 'answer_committed').content)
  return { answer, metrics: { variant, modelRequests: requests.length, toolCalls: results.length,
    nestedCalls: results[0].data?.calls ?? 0,
    argumentBytes: calls.reduce((sum, c) => sum + Buffer.byteLength(c.function.arguments), 0),
    outputBytes: messages.reduce((sum, m) => sum + Buffer.byteLength(m.content), 0) } }
}

test('C4 separate grep counts, aggregate_matches and built-in code_exec return the same literal line/file counts', async t => {
  const temp = path.resolve(os.tmpdir())
  const root = await fs.mkdtemp(path.join(temp, 'zipply-batch-'))
  const previous = process.env.ZIPPLY_HARNESS_EXPERIMENTS
  t.after(async () => {
    if (previous == null) delete process.env.ZIPPLY_HARNESS_EXPERIMENTS
    else process.env.ZIPPLY_HARNESS_EXPERIMENTS = previous
    assert.equal(path.dirname(root), temp)
    assert.match(path.basename(root), /^zipply-batch-/)
    await fs.rm(root, { force: true, recursive: true, maxRetries: 3 })
  })
  const paths = Array.from({ length: 12 }, (_, i) => 'bucket-' + i + '.txt')
  const files = paths.map((_, i) => [
    'ERR repeated ERR', 'err and warn', 'a123b', 'ёж',
    i % 2 ? 'WARN' : 'ERR', i % 3 ? 'a.*b' : 'WARN', i % 4 ? 'plain' : 'ЁЖ ERR'
  ].join(i % 2 ? '\r\n' : '\n'))
  for (const [i, file] of paths.entries()) await fs.writeFile(path.join(root, file), files[i])
  // Independent oracle over the fixture itself, with no tool parsing or model input.
  const expected = terms.map(term => {
    const hits = files.map(text => text.split(/\r?\n/).filter(line => line.includes(term)).length)
    return { term, lines: hits.reduce((a, b) => a + b, 0), files: hits.filter(Boolean).length }
  })
  for (const variant of ['separate', 'aggregate', 'code']) {
    const { answer, metrics } = await trial(root, paths, variant)
    assert.deepEqual(answer, expected, variant)
    t.diagnostic('batch-metrics ' + JSON.stringify(metrics))
  }
  assert.deepEqual((await fs.readdir(root)).sort(), paths.slice().sort())
  for (const [i, file] of paths.entries()) assert.equal(await fs.readFile(path.join(root, file), 'utf8'), files[i])
})
