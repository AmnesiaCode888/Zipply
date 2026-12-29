const { test } = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { buildSync } = require('esbuild')

const root = path.resolve(__dirname, '..')
const bundle = new Module(path.join(root, 'json-edits.cjs'), module)
bundle.filename = bundle.id
bundle.paths = module.paths
bundle._compile(buildSync({
  stdin: { contents: ['index', 'tools/fs/jsonEditValidation', 'tools/fs/hashline']
    .map(name => 'export * from "./src/main/agent/' + name + '.ts"').join('\n'), resolveDir: root },
  write: false, platform: 'node', bundle: true, packages: 'external', format: 'cjs'
}).outputFiles[0].text, bundle.filename)
const { AgentRunner, ZipplyAgent, Blackboard, validateJsonEdit, computeLineHashTag } = bundle.exports

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-json-edit-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const board = new Blackboard()
  board.setArtifact('config', { workspacePath: dir, accessMode: 'automatic' })
  const agent = new ZipplyAgent()
  const call = (name, args) => agent.getHandler(name).execute(JSON.stringify(args), board)
  const file = name => path.join(dir, name)
  return {
    board, file, agent, dir,
    contents: name => fs.readFile(file(name), 'utf8'),
    read: path => call('read_file', { path }),
    edit: (path, args) => call('edit_file', { path, ...args }),
    write: (path, content) => call('write_file', { path, content })
  }
}

function rejected(result, position, line, column) {
  assert.equal(result.error, true)
  assert.ok(!result.success)
  assert.deepEqual(result.data, { errorCode: 'invalid_json', position, line, column })
  assert.match(result.formattedContent, /JSON.*Строка \d+, столбец \d+.*не изменён/)
}

test('ledger: correct amounts with a literal backslash-n are rejected before disk mutation, then recover in one edit', async t => {
  const { board, file, read, edit, contents } = await fixture(t)
  const ledger = require('../scripts/paired-fixtures.cjs').find(c => c.id === 'ledger')
  const name = 'result.json'
  const expected = JSON.parse(ledger.expected[name])
  const document = JSON.stringify(expected)
  await fs.writeFile(file(name), ledger.files[name])
  assert.ok((await read(name)).success)
  const before = new Map(board.getArtifact('readFileHashes'))
  const malformed = await edit(name, { old_string: ledger.files[name], new_string: document + '\\n' })
  rejected(malformed, document.length, 1, document.length + 1)
  assert.match(malformed.formattedContent, /перенос/)
  assert.equal(await contents(name), ledger.files[name])
  assert.deepEqual(board.getArtifact('readFileHashes'), before)
  assert.ok((await edit(name, { old_string: ledger.files[name], new_string: document + '\n' })).success)
  assert.equal(await contents(name), document + '\n')
  assert.deepEqual(JSON.parse(await contents(name)), expected)
  // Numerical correctness is independent of syntax validation.
  const wrong = { ...expected, balances: { ...expected.balances, A: expected.balances.A + 1 } }
  assert.equal(validateJsonEdit(name, document, Buffer.from(JSON.stringify(wrong))).error, undefined)
  assert.notDeepEqual(wrong, expected)
})

test('write_file rejects a new invalid document without creating parents or leaking parser excerpts', async t => {
  const { write, file } = await fixture(t)
  const text = '{\r\n  "secret-private-field": }'
  const result = await write('new/private.JSON', text)
  rejected(result, text.indexOf('}'), 2, text.split('\n')[1].length)
  assert.doesNotMatch(JSON.stringify(result), /secret-private-field/)
  await assert.rejects(fs.stat(file('new')), { code: 'ENOENT' })
  const bad = await write('empty.json', '')
  rejected(bad, 0, 1, 1)
  await assert.rejects(fs.stat(file('empty.json')), { code: 'ENOENT' })
})

test('the runner rejects completion after invalid JSON and accepts a corrected write on the same revision', async t => {
  const { dir, agent, contents } = await fixture(t)
  const update = (expectedRevision, operation) => ['update_plan', { expectedRevision, operations: [operation] }]
  const write = content => ['write_file', { path: 'report.json', content }]
  const complete = update(1, { op: 'complete', id: 'report', result: 'Created.' })
  const script = [
    update(0, { op: 'add', id: 'report', text: 'Write report.json', kind: 'edit', targets: ['report.json'] }),
    write('{"private-key": }'), complete, write('{"count":3}'), complete
  ]
  const events = [], replies = []
  await AgentRunner.run(agent, [{ role: 'user', content: 'Write report.json.' }], {
    workspacePath: dir, accessMode: 'automatic', model: 'test', stream: false, maxAttempts: 1, runLimits: { rounds: 8 },
    requestTransport: async (_, options) => {
      replies.push(JSON.parse(options.body).messages.filter(m => m.role === 'tool').at(-1)?.content)
      const next = script.shift()
      const message = next ? { tool_calls: [{ id: 'call-' + replies.length, type: 'function',
        function: { name: next[0], arguments: JSON.stringify(next[1]) } }] } : { content: 'Finished.' }
      return Response.json({ choices: [{ message }] })
    }
  }, event => events.push(event))
  assert.match(replies[2], /invalid_json/)
  assert.doesNotMatch(replies[2], /private-key/)
  const reports = events.filter(e => e.type === 'tool_result' && e.data?.rejected)
  assert.equal(reports[1].data.currentRevision, 1)
  assert.equal(reports[1].data.rejected[0].code, 'evidence_failed')
  assert.equal(reports[2].data.currentRevision, 2)
  assert.equal(reports[2].data.rejected.length, 0)
  assert.equal(events.find(e => e.type === 'run_summary').summary.reason, 'completed')
  assert.equal(await contents('report.json'), '{"count":3}')
})

test('whole-file overwrite validates final bytes, preserves one BOM and CRLF, and accepts escaped values', async t => {
  const { write, edit, file, read, contents } = await fixture(t)
  const name = 'data.json'
  const before = '\uFEFF{\r\n  "count": 1\r\n}\r\n'
  await fs.writeFile(file(name), before)
  assert.ok((await read(name)).success)
  assert.equal((await write(name, before)).data.changed, false)
  const bad = await write(name, '{\n  "count": 2\n}\\n')
  rejected(bad, '{\r\n  "count": 2\r\n}'.length, 3, 2)
  assert.equal(await contents(name), before)
  const good = await write(name, '{\n  "value": "literal \\\\n, escaped \\n"\n}\n')
  assert.ok(good.success)
  assert.equal(good.data.diagnosticsCount, 0)
  assert.equal(await contents(name), '\uFEFF{\r\n  "value": "literal \\\\n, escaped \\n"\r\n}\r\n')
  assert.ok((await write('utf8.json', '\uFEFF[false, null, 0]')).success)
  assert.ok((await write('utf8.json', '\uFEFF[true]')).success)
  assert.equal(await contents('utf8.json'), '\uFEFF[true]')
  assert.ok((await edit('utf8.json', { old_string: '[true]', new_string: '\uFEFF[null]' })).success)
  assert.equal(await contents('utf8.json'), '\uFEFF[null]')
})

test('sequential edits validate once after the last operation, including hashline replacements', async t => {
  const { edit, write, contents } = await fixture(t)
  const name = 'values.json'
  assert.ok((await write(name, '{"x":1}')).success)
  const batch = await edit(name, { edits: [
    { old_string: ':1', new_string: ':' }, { old_string: ':}', new_string: ':2}' }
  ] })
  assert.ok(batch.success, batch.formattedContent)
  const badBatch = await edit(name, { edits: [
    { old_string: ':2', new_string: ':3' }, { old_string: '}', new_string: '}extra' }
  ] })
  rejected(badBatch, 7, 1, 8)
  const line = '{"x":2}'
  const badAnchor = await edit(name, { anchor_edits: [
    { start_anchor: '1#' + computeLineHashTag(line), new_string: '[1,]' }
  ] })
  rejected(badAnchor, 3, 1, 4)
  assert.equal(await contents(name), line)
})

test('JSONC preserves comments, literal slash sequences, escapes and trailing commas only in supported formats', async t => {
  const { write, contents } = await fixture(t)
  const document = [
    '/* config */ {',
    '  "address": "https://example.test/a/*text*/", // comment',
    '  "text": "quote \\" and // still text,} \\u0041",',
    '  "array": [null, 1.2e-2, true, /* trailing */],',
    '}'
  ].join('\n')
  for (const name of ['config.jsonc', 'tsconfig.json', 'packages/a/tsconfig.prod.json', 'jsconfig.json',
    '.vscode/settings.json', 'repo/.vscode/tasks.json', '.devcontainer/devcontainer.json']) {
    const saved = await write(name, document)
    assert.ok(saved.success, name + ' ' + saved.formattedContent)
    assert.equal(saved.data.diagnosticsCount, 0)
    assert.equal(await contents(name), document)
  }
  rejected(await write('strict.json', document), 0, 1, 1)
  for (const invalid of ['[1,,]', '[,]', '{,}', '{"x":1 /* unfinished', '{"x":42}trailing', '{"x":"\\q"}', '{"x": bad}']) {
    const result = await write('config.jsonc', invalid)
    assert.equal(result.error, true, invalid)
    assert.equal(result.data.errorCode, 'invalid_json')
    assert.equal(await contents('config.jsonc'), document)
  }
})

test('a pre-existing malformed specimen remains editable with a warning until fixed', async t => {
  const { edit, read, write, file, contents } = await fixture(t)
  const name = 'negative.json'
  await fs.writeFile(file(name), '{"x":bad}')
  assert.ok((await read(name)).success)
  const warning = await edit(name, { old_string: '"x"', new_string: '"y"' })
  assert.ok(warning.success)
  assert.equal(warning.data.diagnosticsCount, 1)
  assert.match(warning.formattedContent, /1:6.*Warning/)
  const fixed = await edit(name, { old_string: 'bad', new_string: '42' })
  assert.ok(fixed.success)
  assert.equal(fixed.data.diagnosticsCount, 0)
  assert.equal(await contents(name), '{"y":42}')
  await fs.writeFile(file('placeholder.json'), '')
  rejected(await write('placeholder.json', 'invalid'), 0, 1, 1)
  assert.equal(await contents('placeholder.json'), '')
  assert.ok((await write('events.jsonl', '{}\n{}\n')).success)
})

test('large JSONC strings and deeply nested arrays validate without recursive descent or truncation', () => {
  const document = '// notes\n' + '['.repeat(10_000) + '"' + 'x'.repeat(10_000_000) + '"' + ']'.repeat(10_000)
  assert.equal(validateJsonEdit('big.jsonc', '', Buffer.from(document)).error, undefined)
  const result = validateJsonEdit('big.jsonc', '', Buffer.from(document + '!'))
  rejected(result.error, document.length, 2, document.length - document.indexOf('\n'))
})
