// Script only provider replies. Requests, admission, live filesystem tools and
// completion go through runAgent. The checks below run outside the transcript.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { buildSync } = require('esbuild')

const mod = new Module(path.resolve(__dirname, 'long-run-fixture.cjs'), module)
mod.filename = mod.id
mod.paths = module.paths
mod._compile(buildSync({
  entryPoints: [path.resolve(__dirname, '../src/main/agent/index.ts')],
  platform: 'node', bundle: true, format: 'cjs', write: false, packages: 'external'
}).outputFiles[0].text, mod.filename)

const read = file => ({ name: 'read_file', args: { path: file } })
const edit = (file, before, after) => ({
  name: 'edit_file', args: { path: file, old_string: before, new_string: after }
})

async function fixture(t, files) {
  const temp = path.resolve(os.tmpdir())
  const root = await fs.mkdtemp(path.join(temp, 'zipply-long-'))
  t.after(async () => {
    assert.equal(path.dirname(root), temp)
    assert.match(path.basename(root), /^zipply-long-/)
    await fs.rm(root, { force: true, recursive: true, maxRetries: 3 })
  })
  const file = name => path.join(root, name)
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(file(name)), { recursive: true })
    await fs.writeFile(file(name), content)
  }
  async function run(goal, actions, beforeReply) {
    const requests = [], events = []
    const rounds = actions.map((batch, i) => [batch].flat().map(({ name, args }, j) => ({
      id: 'tool-' + i + '-' + j, type: 'function', function: { name, arguments: JSON.stringify(args) }
    })))
    await mod.exports.runAgent('zipply', [{ role: 'user', content: goal }], {
      workspacePath: root, accessMode: 'automatic', model: 'test', stream: false,
      harnessExperiments: mod.exports.harnessExperiments(process.env.ZIPPLY_EVAL_VARIANT || ''),
      runLimits: { rounds: rounds.length + 2 },
      requestTransport: async (_, init) => {
        const i = requests.push(JSON.parse(init.body)) - 1
        await beforeReply?.(i)
        const message = rounds[i] ? { content: null, tool_calls: rounds[i] } : { content: 'Changes applied.' }
        return Response.json({ choices: [{ message }] })
      }
    }, event => events.push(event))
    const summaries = events.filter(e => e.type === 'run_summary').map(e => e.summary)
    assert.equal(summaries.length, 1)
    const [summary] = summaries
    assert.equal(summary.reason, 'completed', summary.message)
    assert.notEqual(summary.taskOutcome, 'verified', 'external tests are not evidence available to the model')
    assert.equal(requests.length, rounds.length + 1)
    const results = events.filter(e => e.type === 'tool_result')
    if (process.env.ZIPPLY_EVAL_VARIANT) {
      t.diagnostic('harness-metrics ' + JSON.stringify({ rounds: summary.rounds, usage: summary.usage, tools: results.length }))
    }
    const failures = results.filter(r => r.error)
    assert.equal(failures.length, actions.flat().filter(a => a.reject).length, failures.map(r => r.result).join('\n'))
    // UI execution IDs are local. Correlate provider IDs separately below.
    const starts = events.filter(e => e.type === 'tool_start')
    assert.equal(new Set(starts.map(e => e.callId)).size, rounds.flat().length)
    assert.deepEqual(results.map(r => r.callId).sort(), starts.map(e => e.callId).sort())
    const edits = actions.flat().filter(a => a.name === 'edit_file' && !a.reject)
    assert.deepEqual(summary.filesTouched?.slice().sort(), edits.map(a => a.args.path).sort())
    for (const [i, batch] of rounds.entries()) {
      const defs = new Set(requests[i].tools.map(t => t.function.name))
      const feedback = requests[i + 1].messages.filter(m => m.role === 'tool')
      for (const call of batch) {
        assert.ok(defs.has(call.function.name))
        assert.equal(feedback.filter(m => m.tool_call_id === call.id).length, 1, call.id)
      }
    }
    return { failures, requests }
  }
  return { file, text: name => fs.readFile(file(name), 'utf8'), run }
}

test('L1 CSV export across two packages preserves JSON and escapes cells', async t => {
  const format = 'packages/format/index.js', report = 'packages/report/index.js'
  const { file, run } = await fixture(t, {
    'packages/format/package.json': '{"name":"@local/format"}',
    'packages/report/package.json': '{"name":"@local/report"}',
    [format]: 'exports.json = JSON.stringify\n',
    [report]: "const format = require('../format')\nexports.render = rows => format.json(rows)\n"
  })
  const quote = "const quote = v => '\"' + String(v ?? '').replaceAll('\"', '\"\"') + '\"'"
  const csv = "exports.csv = rows => rows.map(row => row.map(quote).join(',')).join('\\r\\n')"
  await run('Add CSV export to format and report while keeping JSON the default.', [
    [read(format), read(report)],
    edit(format, 'exports.json = JSON.stringify', ['exports.json = JSON.stringify', quote, csv].join('\n')),
    edit(report, 'rows => format.json(rows)', "(rows, type = 'json') => format[type](rows)")
  ])
  const { render } = require(file(report))
  const rows = [['x,y', 'a"b', null], ['n\nm', 'ёж', 0]]
  const expected = '"x,y","a""b",""\r\n"n\nm","ёж","0"'
  assert.equal(require(file(format)).csv(rows), expected)
  assert.equal(render(rows, 'csv'), expected)
  assert.equal(render([], 'csv'), '')
  assert.equal(render(rows), JSON.stringify(rows))
})

test('L2 refactor 20 consumers over 40 tool rounds without missing or repeating a write', async t => {
  const names = Array.from({ length: 20 }, (_, i) => 'part-' + i + '.cjs')
  const files = Object.fromEntries(names.map((name, i) =>
    [name, 'module.exports = input => input.trim().toLowerCase() + ":" + ' + i + '\n']))
  const shared = 'module.exports = text => text.trim().toLowerCase()\n'
  const { file, text, run } = await fixture(t, { ...files, 'normalize.cjs': shared })
  const cases = ['  Text ', '\tЁж', '', 'A B\n']
  const actions = names.flatMap(name => [
    read(name), edit(name, 'input.trim().toLowerCase()', "require('./normalize.cjs')(input)")
  ])
  await run('Refactor all 20 consumers to use the existing normalize helper, preserving the suffixes.', actions)
  assert.equal(await text('normalize.cjs'), shared)
  for (const [i, name] of names.entries()) {
    assert.match(await text(name), /require\('\.\/normalize\.cjs'\)/)
    for (const input of cases) assert.equal(require(file(name))(input), input.trim().toLowerCase() + ':' + i)
  }
})

test('L3 migrate the internal store to Map without changing the public API', async t => {
  const name = 'store.cjs'
  const original = [
    'const store = Object.create(null)',
    'exports.set = (key, value) => { store[key] = value }',
    'exports.get = key => store[key]',
    'exports.has = key => Object.hasOwn(store, key)'
  ].join('\n')
  const { file, text, run } = await fixture(t, { [name]: original })
  async function snapshot() {
    // Re-load the actual bytes after migration, bypassing the CommonJS cache.
    const instance = new Module(file(name), module)
    instance._compile(await text(name), file(name))
    const api = instance.exports
    const surface = Object.keys(api).sort().map(k => [k, typeof api[k], api[k].length])
    const behavior = [api.has('x'), api.get('x'), api.set(1, 0), api.get('1'), api.set('1', false),
      api.get(1), api.set('__proto__', null), api.has('__proto__'), api.get('__proto__')]
    return { surface, behavior }
  }
  const before = await snapshot()
  await run('Migrate store internals to Map without changing the public API.', [
    read(name), edit(name, original, [
      'const store = new Map()',
      'exports.set = (key, value) => { store.set(String(key), value) }',
      'exports.get = key => store.get(String(key))',
      'exports.has = key => store.has(String(key))'
    ].join('\n'))
  ])
  assert.match(await text(name), /new Map\(\)/)
  assert.deepEqual(await snapshot(), before)
})

test('L4 fix a dirty file without losing earlier or concurrent user changes', async t => {
  const name = 'price.cjs', untouched = 'notes.md'
  const base = 'exports.price = cents => cents / 10\r\n'
  const dirty = '\uFEFF// local change\r\n' + base + 'exports.currency = "EUR"\r\n'
  const notes = 'my local notes\n'
  const external = dirty + 'exports.vat = 0.21\r\n'
  const { file, text, run } = await fixture(t, { [name]: dirty, [untouched]: notes })
  const fix = edit(name, 'cents / 10', 'cents / 100')
  let afterRefusal
  const { failures, requests } = await run('Fix cents conversion and keep all my edits.', [
    read(name), { ...fix, reject: true }, read(name), fix
  ], async i => {
    if (i === 1) await fs.writeFile(file(name), external)
    if (i === 2) afterRefusal = await text(name)
  })
  assert.match(failures[0].result, /изменился с момента последнего чтения/)
  assert.equal(afterRefusal, external)
  assert.ok(requests[3].messages.some(m => m.role === 'tool' && m.content.includes('exports.vat')))
  assert.equal(await text(name), external.replace(base, 'exports.price = cents => cents / 100\r\n'))
  assert.equal(await text(untouched), notes)
  const api = require(file(name))
  assert.equal(api.price(250), 2.5)
  assert.equal(api.currency, 'EUR')
  assert.equal(api.vat, 0.21)
})
