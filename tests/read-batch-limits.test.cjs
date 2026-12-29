const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs/promises')
const Module = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { buildSync } = require('esbuild')

const root = path.resolve(__dirname, '..')
const bundle = new Module(path.join(root, 'read-batch-limits.cjs'), module)
bundle.filename = bundle.id
bundle.paths = module.paths
bundle._compile(buildSync({
  entryPoints: [path.join(root, 'src/main/agent/index.ts')],
  write: false, platform: 'node', bundle: true, packages: 'external', format: 'cjs'
}).outputFiles[0].text, bundle.filename)
const { AgentRunner, ZipplyAgent, Blackboard, ToolExecutor } = bundle.exports

async function fixture(t, count = 7) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-batch-'))
  t.after(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 }))
  const dir = path.join(tmp, 'workspace')
  await fs.mkdir(dir)
  const agent = new ZipplyAgent()
  const tool = agent.getHandler('read_file')
  const board = new Blackboard()
  board.setArtifact('config', { workspacePath: dir, accessMode: 'automatic' })
  const remembered = []
  board.setArtifact('recallRead', { remember: r => remembered.push(r.path) })
  const paths = Array.from({ length: count }, (_, i) => 'part-' + i + '.txt')
  const put = (file, data) => fs.writeFile(path.join(dir, file), data)
  await Promise.all(paths.map(file => put(file, 'contents ' + file)))
  const read = (args = {}, signal) => tool.execute(JSON.stringify({ paths, ...args }), board, signal)
  const cache = new Map()
  const execute = async entries => {
    const messages = []
    await ToolExecutor.executeCalls(agent, [
      { id: 'batch', name: 'read_file', argumentsJson: JSON.stringify({ paths: entries }) }
    ], messages, board, () => {}, undefined, cache)
    return messages[0].content
  }
  return { agent, tool, board, remembered, paths, dir, put, read, execute, cache }
}

function assertRefused(result, board, remembered) {
  assert.equal(result.error, true, result.formattedContent)
  assert.match(result.formattedContent, /до 6 файлов в одном раунде/)
  assert.doesNotMatch(result.formattedContent, /contents |secret/)
  assert.equal(result.images, undefined)
  assert.equal(result.readVersions, undefined)
  assert.equal(board.getArtifact('readFileHashes'), undefined)
  assert.deepEqual(remembered, [])
}

test('serialized search schemas expose integer bounds distinct from the 5000-path walk', () => {
  const agent = new ZipplyAgent()
  const defs = ToolExecutor.buildToolDefs(agent)
  for (const [name, field, min, max] of [
    ['find_files', 'limit', 1, 500], ['grep_files', 'max_results', 1, 200],
    ['grep_files', 'context_lines', 0, 5], ['grep_files', 'offset', 0, undefined]
  ]) {
    const schema = defs.find(d => d.function.name === name).function.parameters.properties[field]
    assert.deepEqual([schema.type, schema.minimum, schema.maximum], ['integer', min, max])
    const validate = n => agent.getHandler(name).validate(JSON.stringify({ pattern: 'a', [field]: n }))
    assert.equal(validate(max ?? min), null)
    assert.ok(validate(1.5))
    if (field === 'limit' || field === 'max_results') assert.ok(validate(max + 1))
  }
})

test('the model schema and runtime agree on 1–16 non-empty paths', async t => {
  const { agent, tool, paths, read } = await fixture(t, 16)
  for (const readOnly of [false, true]) {
    const def = ToolExecutor.buildToolDefs(agent, [], readOnly).find(d => d.function.name === 'read_file')
    const schema = def.function.parameters.properties.paths
    assert.equal(schema.minItems, 1)
    assert.equal(schema.maxItems, 16)
    assert.equal(schema.items.minLength, 1)
  }
  for (const n of [1, 6, 7, 10, 16]) {
    const result = await read({ paths: paths.slice(0, n) })
    assert.equal(result.success, true, result.formattedContent)
    assert.equal(result.readVersions.length, n)
    assert.equal(tool.getTargetPaths({ paths: paths.slice(0, n) }).length, n)
  }
  for (const invalid of [[], [''], ['   '], [null], [...paths, 'extra.txt']]) {
    assert.equal((await read({ paths: invalid })).error, true)
  }
  assert.match((await read({ paths: [...paths, 'extra.txt'] })).formattedContent, /до 6 файлов в одном раунде/)
  assert.equal((await read({ column: 1 })).error, true)
})

test('hashes match source bytes including BOM, CRLF and empty files, and stale edits fail', async t => {
  const { agent, board, paths, put, read, dir } = await fixture(t, 10)
  await put(paths[0], '\ufeffпервая\r\nвторая')
  await put(paths[1], '')
  const result = await read()
  assert.match(result.formattedContent, /CRLF, BOM/)
  assert.match(result.formattedContent, /первая/)
  assert.equal(result.data.ranges[1].end, 0)
  assert.equal(board.getArtifact('readFileHashes').size, paths.length)
  for (const [i, file] of paths.entries()) {
    const abs = path.join(dir, file)
    const bytes = await fs.readFile(abs)
    const hash = createHash('sha256').update(bytes).digest('hex')
    assert.deepEqual(result.readVersions[i], { path: await fs.realpath(abs), size: bytes.length, sha256: hash })
    assert.equal(result.data.ranges[i].version, hash)
    assert.equal(result.data.ranges[i].complete, true)
  }
  const write = file => agent.getHandler('write_file').execute(JSON.stringify({ path: file, content: 'updated' }), board)
  await put(paths[8], 'other version')
  assert.equal((await write(paths[8])).error, true)
  assert.equal((await write(paths[9])).success, true)
})

test('accepts 16 KiB per member and 64 KiB total, rejects an extra byte before opening a file', async t => {
  const { paths, read, put, board, remembered } = await fixture(t)
  for (const file of paths) await put(file, '')
  const exact = 'я'.repeat(8192)
  await put(paths[0], exact + 'x')
  const open = t.mock.method(fs, 'open')
  assertRefused(await read(), board, remembered)
  for (const file of paths.slice(0, 4)) await put(file, exact)
  await put(paths[6], 'x')
  assertRefused(await read(), board, remembered)
  assert.equal(open.mock.callCount(), 0)
  await put(paths[6], '')
  const result = await read()
  assert.equal(result.readVersions.reduce((n, stamp) => n + stamp.size, 0), 65536)
  assert.equal(result.data.ranges[0].complete, false)
  assert.equal(result.data.ranges[6].complete, true)
  assert.equal(open.mock.callCount(), paths.length)
})

test('bad last member invalidates the batch before recall, attachments or edit permission', async t => {
  const { paths, read, put, board, remembered } = await fixture(t)
  const firstSix = paths.slice(0, 6)
  const withLast = last => read({ paths: [...firstSix, last] })
  for (const ext of ['png', 'PDF', 'mp3', 'mp4', 'sqlite', 'zip', 'ipynb']) {
    const file = 'doc.' + ext
    await put(file, 'secret')
    assertRefused(await withLast(file), board, remembered)
  }
  for (const last of ['.', 'missing.txt']) assertRefused(await withLast(last), board, remembered)
  for (const data of [Buffer.from([0xc3, 0x28]), 'z'.repeat(1200) + '\x00secret']) {
    await put(paths[6], data)
    assertRefused(await read(), board, remembered)
  }
  await put(paths[6], 'secret')
  board.setArtifact('userPromptCanonicalPath', await fs.realpath(path.join(board.getArtifact('config').workspacePath, paths[6])))
  assertRefused(await read(), board, remembered)
})

test('external paths and junctions are rejected without requesting an access grant', async t => {
  const { paths, read, board, remembered, dir, execute } = await fixture(t)
  const outside = path.join(dir, '..', 'outside')
  await fs.mkdir(outside)
  await fs.writeFile(path.join(outside, 'other.txt'), 'secret')
  await fs.symlink(outside, path.join(dir, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
  let confirmations = 0
  for (const accessMode of ['automatic', 'unrestricted']) {
    board.setArtifact('config', { workspacePath: dir, accessMode, confirmAction: async () => { confirmations++; return true } })
    for (const last of ['../outside/other.txt', path.join(outside, 'other.txt'), 'link/other.txt']) {
      const entries = [...paths.slice(0, 6), last]
      assertRefused(await read({ paths: entries }), board, remembered)
      const message = await execute(entries)
      assert.doesNotMatch(message, /contents |secret/)
      assert.match(message, /до 6/)
    }
  }
  assert.equal(confirmations, 0)
})

test('file growth between inspection and opening rejects the entire batch', async t => {
  const { paths, read, board, remembered, put } = await fixture(t)
  const original = fs.open
  t.mock.method(fs, 'open', async (file, ...args) => {
    if (path.basename(file) === paths[6]) await put(paths[6], 'X'.repeat(16385))
    return original(file, ...args)
  })
  assertRefused(await read(), board, remembered)
  await assert.rejects(read({}, AbortSignal.abort()), { name: 'AbortError' })
})

test('the aggregate limit counts separators and skipped files have no evidence or edit grant', async t => {
  const { agent, paths, read, board, remembered, put } = await fixture(t, 16)
  for (const file of paths) await put(file, Array(3).fill('x'.repeat(1150)).join('\n'))
  const result = await read()
  assert.ok(result.formattedContent.length <= 30_000)
  assert.match(result.formattedContent, /Пропущено/)
  assert.equal(result.success, true)
  assert.equal(result.data.partial, true)
  assert.equal(result.readVersions, undefined)
  const shown = result.data.ranges.map(r => r.path)
  assert.ok(shown.length > 0 && shown.length < paths.length)
  assert.deepEqual(shown, paths.slice(0, shown.length))
  assert.deepEqual(result.data.failedPaths, paths.slice(shown.length))
  assert.deepEqual(remembered, shown)
  assert.equal(board.getArtifact('readFileHashes').size, shown.length)
  for (const file of result.data.failedPaths) assert.equal(result.formattedContent.includes(file), false)
  const write = await agent.getHandler('write_file').execute(JSON.stringify({ path: paths[shown.length], content: 'lost' }), board)
  assert.equal(write.error, true)
})

test('a short last section fits exactly at 30,000 characters, then drops atomically at 30,001', async t => {
  const { paths, read, put } = await fixture(t)
  paths[6] = 'z'
  await put('z', '')
  const body = ('x'.repeat(1580) + '\n').repeat(3) + '.'
  for (const file of paths.slice(0, 6)) await put(file, body)
  const padding = 30_000 - (await read()).formattedContent.length
  assert.ok(padding > 0 && padding < 1998)
  await put(paths[0], body + 'a'.repeat(padding))
  const exact = await read()
  assert.equal(exact.formattedContent.length, 30_000)
  assert.equal(exact.data.ranges.length, 7)
  assert.equal(exact.readVersions.length, 7)
  await put(paths[0], body + 'a'.repeat(padding + 1))
  const over = await read()
  assert.ok(over.formattedContent.length <= 30_000)
  assert.deepEqual(over.data.failedPaths, ['z'])
  assert.equal(over.data.ranges.length, 6)
  assert.equal(over.readVersions, undefined)
  assert.match(over.formattedContent, /Пропущено с пути №7/)
})

test('line limits and out-of-bounds pages retain per-file completeness', async t => {
  const { paths, read, put } = await fixture(t)
  await put(paths[0], Array.from({ length: 91 }, (_, i) => 'row ' + (i + 1)).join('\n'))
  const first = await read({ limit: 1000 })
  assert.equal(first.data.ranges[0].end, 90)
  assert.equal(first.data.ranges[0].complete, false)
  assert.match(first.formattedContent, /offset=91/)
  assert.doesNotMatch(first.formattedContent, /row 91/)
  assert.ok(first.data.ranges.slice(1).every(r => r.complete))
  const last = await read({ offset: 91 })
  assert.equal(last.data.partial, true)
  assert.deepEqual(last.data.failedPaths, paths.slice(1))
  assert.equal(last.data.ranges.length, 1)
  assert.equal(last.data.ranges[0].complete, false)
  assert.equal(last.readVersions, undefined)
  assert.match(last.formattedContent, /row 91/)
})

test('extended reads recheck versions and sizes on every invocation, small batches retain attachments', async t => {
  const { paths, execute, cache, put, read } = await fixture(t)
  await put(paths[0], 'OLD')
  assert.match(await execute(paths), /OLD/)
  await put(paths[0], 'NEW')
  assert.match(await execute(paths), /NEW/)
  await put(paths[0], 'x'.repeat(16385))
  assert.match(await execute(paths), /до 6 файлов/)
  assert.equal(cache.size, 0)
  await put('img.png', 'fake image')
  const result = await read({ paths: [...paths.slice(0, 5), 'img.png'] })
  assert.equal(result.success, true)
  assert.deepEqual(result.images, ['img.png'])
  assert.equal(result.data.ranges.length, 5)
  const dir = await read({ paths: ['.'] })
  assert.match(dir.formattedContent, /read_file/)
  assert.doesNotMatch(dir.formattedContent, /list_dir/)
})

test('directory probes expose typed errors for individual paths and both batch modes', async t => {
  const { paths, tool, board, read } = await fixture(t)
  const single = await tool.execute(JSON.stringify({ path: '.' }), board)
  assert.equal(single.error, true)
  assert.deepEqual(single.data, { errorCode: 'EISDIR', filePath: '.' })
  const mixed = await read({ paths: ['./', 'missing.txt', paths[0]] })
  assert.equal(mixed.data.partial, true)
  assert.deepEqual(mixed.data.failedPaths, ['./', 'missing.txt'])
  assert.deepEqual(mixed.data.pathErrors, [
    { path: './', errorCode: 'EISDIR' }, { path: 'missing.txt', errorCode: 'ENOENT' }
  ])
  assert.deepEqual(mixed.data.ranges.map(r => r.path), [paths[0]])
  const extended = await read({ paths: ['missing.txt', ...paths, '.'] })
  assert.equal(extended.error, true)
  assert.deepEqual(extended.data.pathErrors, [
    { path: 'missing.txt', errorCode: 'ENOENT' }, { path: '.', errorCode: 'EISDIR' }
  ])
})

async function runPlan({ dir, agent }, targets, rounds) {
  let id = 0
  const call = (name, args) => ({ id: 'tool-' + ++id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
  const script = [
    [call('update_plan', { expectedRevision: 0, operations: [
      { op: 'add', id: 'review', text: 'Review input files', kind: 'research', targets }
    ] })],
    ...rounds.map(batch => batch.map(args => call(args.pattern ? 'find_files' : 'read_file', args))),
    [call('update_plan', { expectedRevision: 1, operations: [{ op: 'complete', id: 'review', result: 'Reviewed inputs.' }] })]
  ]
  let checkpoint
  const errors = []
  await AgentRunner.run(agent, [{ role: 'user', content: 'Review input files.' }], {
    workspacePath: dir, accessMode: 'automatic', model: 'test', stream: false, maxAttempts: 1, runLimits: { rounds: 8 },
    onRunCheckpoint: async cp => { checkpoint = cp },
    requestTransport: async () => {
      const tools = script.shift()
      return Response.json({ choices: [{ message: tools ? { tool_calls: tools } : { content: 'Reviewed.' } }] })
    }
  }, event => { if (event.type === 'tool_result' && event.error) errors.push(event.result) })
  assert.equal(script.length, 0)
  assert.equal(checkpoint.taskState.plan?.[0]?.id, 'review', errors.join('\n'))
  return checkpoint.taskState.plan[0]
}

test('a failed directory probe in targetless research remains evidence without becoming a file requirement', async t => {
  const f = await fixture(t, 4)
  const step = await runPlan(f, [], [[{ pattern: '*' }, { path: '.' }], [{ paths: f.paths }]])
  assert.equal(step.status, 'completed')
  assert.ok(step.evidence.some(e => e.tool === 'read_file' && e.outcome === 'failed'))
  assert.deepEqual(step.obligations.map(o => o.target).sort(), f.paths)
  assert.ok(step.obligations.every(o => o.outcome === 'ok' && o.version))
})

test('a mixed batch skips only confirmed directories and preserves failed file obligations across searches', async t => {
  const f = await fixture(t, 2)
  const step = await runPlan(f, [], [[{ paths: ['.', 'missing.txt', f.paths[0]] }], [{ pattern: '*' }], [{ path: f.paths[1] }]])
  assert.notEqual(step.status, 'completed')
  assert.ok(step.evidence.some(e => e.tool === 'read_file' && e.outcome === 'failed'))
  assert.deepEqual(Object.fromEntries(step.obligations.map(o => [o.target, o.outcome])), {
    [f.paths[0]]: 'ok', [f.paths[1]]: 'ok', 'missing.txt': 'failed'
  })
})

test('an explicit directory still requires an inventory and all file reads, even after another failed probe', async t => {
  const f = await fixture(t, 2)
  const missingInventory = await runPlan(f, ['.'], [[{ path: '.' }], [{ paths: f.paths }]])
  assert.notEqual(missingInventory.status, 'completed')
  assert.equal(missingInventory.obligations.find(o => o.target === '.').outcome, 'pending')
  const partial = await runPlan(f, ['.'], [[{ pattern: '*' }], [{ paths: ['.', f.paths[0]] }]])
  assert.notEqual(partial.status, 'completed')
  assert.equal(partial.obligations.find(o => o.target === f.paths[1]).outcome, 'pending')
  const complete = await runPlan(f, ['.'], [[{ pattern: '*' }], [{ path: '.' }], [{ paths: ['.', ...f.paths] }]])
  assert.equal(complete.status, 'completed')
  const scope = complete.obligations.filter(o => o.target === '.')
  assert.equal(scope.length, 1)
  assert.equal(scope[0].proof, 'scope')
  assert.equal(scope[0].outcome, 'ok')
  assert.ok(complete.evidence.some(e => e.tool === 'read_file' && e.outcome === 'failed'))
})
