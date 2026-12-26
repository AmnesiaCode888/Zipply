const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

function load(file) {
  const result = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(result.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('hashline formats tags deterministically and rejects stale or overlapping anchor edits', () => {
  const {
    computeLineHashTag,
    formatHashlinedLines,
    parseLineAnchor,
    applyAnchorEdits
  } = load('src/main/agent/tools/fs/hashline.ts')

  const lines = ['const a = 1', 'const b = 2', 'const c = 3']
  const formatted = formatHashlinedLines(lines, 1)
  assert.equal(formatted.length, 3)
  assert.match(formatted[0], /^1#[0-9A-Z]{2}\|const a = 1$/)
  assert.equal(computeLineHashTag('const a = 1'), computeLineHashTag('const a = 1'))
  assert.notEqual(computeLineHashTag('const a = 1'), computeLineHashTag('const a = 2'))

  const tag1 = computeLineHashTag(lines[0])
  const tag2 = computeLineHashTag(lines[1])
  const tag3 = computeLineHashTag(lines[2])

  assert.deepEqual(parseLineAnchor(`2#${tag2.toLowerCase()}`), { line: 2, tag: tag2 })
  assert.deepEqual(parseLineAnchor(`2#${tag2}|const b = 2`), { line: 2, tag: tag2 })
  assert.equal(parseLineAnchor('invalid'), null)

  // Successful multi-anchor edit (replace range + insert_after)
  const okRes = applyAnchorEdits([...lines], [
    { start_anchor: `1#${tag1}`, end_anchor: `2#${tag2}`, mode: 'replace', new_content: 'const ab = 12' },
    { start_anchor: `3#${tag3}`, mode: 'insert_after', new_content: 'const d = 4' }
  ])
  assert.equal(okRes.ok, true)
  assert.deepEqual(okRes.lines, ['const ab = 12', 'const c = 3', 'const d = 4'])

  // Stale tag mismatch
  const staleRes = applyAnchorEdits([...lines], [
    { start_anchor: '2#ZZ', mode: 'replace', new_content: 'x' }
  ])
  assert.equal(staleRes.ok, false)
  assert.match(staleRes.error, /2#/)

  // Overlapping ranges rejected
  const overlapRes = applyAnchorEdits([...lines], [
    { start_anchor: `1#${tag1}`, end_anchor: `2#${tag2}`, mode: 'replace', new_content: 'x' },
    { start_anchor: `2#${tag2}`, mode: 'delete' }
  ])
  assert.equal(overlapRes.ok, false)
  assert.match(overlapRes.error, /пересека/i)

  // Out-of-bounds anchor includes tail context
  const oobRes = applyAnchorEdits([...lines], [
    { start_anchor: '99#AA', mode: 'replace', new_content: 'x' }
  ])
  assert.equal(oobRes.ok, false)
  assert.match(oobRes.error, /Tail:/)
  assert.match(oobRes.error, /3#/)
})

test('fuzzyEdit applies exact, trailing-space, dedent/reindent, typographic, and multi-edit cascades', () => {
  const { applyStringEdits } = load('src/main/agent/tools/fs/fuzzyEdit.ts')

  // 1. Exact + replace_all
  const exact = applyStringEdits('foo = 1\nbar = foo + 1\n', [
    { old_string: 'foo', new_string: 'baz', replace_all: true }
  ])
  assert.equal(exact.ok, true)
  assert.equal(exact.content, 'baz = 1\nbar = baz + 1\n')
  assert.equal(exact.replacements, 2)

  // 2. Ambiguous without replace_all reports candidate line numbers
  const ambiguous = applyStringEdits('alpha\nbeta\nalpha\n', [
    { old_string: 'alpha', new_string: 'gamma' }
  ])
  assert.equal(ambiguous.ok, false)
  assert.match(ambiguous.error, /1.*3/)

  // 3. Indentation-flexible (dedent/reindent) preserves target indentation
  const indentedSource = 'function demo() {\n    const x = 1\n    return x\n}\n'
  const reindent = applyStringEdits(indentedSource, [
    {
      old_string: 'const x = 1\nreturn x',
      new_string: 'const x = 2\nreturn x * 2'
    }
  ])
  assert.equal(reindent.ok, true)
  assert.equal(reindent.content, 'function demo() {\n    const x = 2\n    return x * 2\n}\n')
  assert.equal(reindent.strategies[0], 'dedent')

  // 4. Trailing whitespace tolerance
  const trailing = applyStringEdits('line1   \nline2\t\n', [
    { old_string: 'line1\nline2', new_string: 'next1\nnext2' }
  ])
  assert.equal(trailing.ok, true)
  assert.equal(trailing.content, 'next1\nnext2\n')

  // 5. Sequential multi-edit atomicity (second fails -> no partial result returned)
  const failedBatch = applyStringEdits('a\nb\nc\n', [
    { old_string: 'a', new_string: 'A' },
    { old_string: 'missing', new_string: 'Z' }
  ])
  assert.equal(failedBatch.ok, false)

  // 6. Rejects LINE#HASH| in new_string so service anchors are never written to file
  const pollutedNew = applyStringEdits('const a = 1\n', [
    { old_string: 'const a = 1', new_string: '1#K9|const a = 2' }
  ])
  assert.equal(pollutedNew.ok, false)
  assert.match(pollutedNew.error, /НОМЕР#ХЭШ\|/)

  // 7. Mismatch hint points out the exact differing line
  const mismatch = applyStringEdits('function sum(a, b) {\n  const total = a + b\n  return total\n}\n', [
    { old_string: 'function sum(a, b) {\n  const total = a - b\n  return total\n}' , new_string: 'x' }
  ])
  assert.equal(mismatch.ok, false)
  assert.match(mismatch.error, /Первое расхождение на строке 2/)
})

test('large replacements can omit preview while small changes retain accurate counts', () => {
  const { buildFileDiff } = load('src/main/agent/tools/fs/diffBuilder.ts')
  const input = prefix => Array.from({length: 3000}, (_, i) => prefix + i).join('\n')
  const before = input('a')
  assert.equal(buildFileDiff('f', before, input('b')), undefined)
  assert.equal(buildFileDiff('f', before, before.replace('a1234', 'b1234')).summary.additions, 1)
  assert.equal(buildFileDiff('f', '', 'x'.repeat(2_000_001)), undefined)
})

test('diffBuilder builds unified diff and bounded UI hunk summary', () => {
  const { buildFileDiff } = load('src/main/agent/tools/fs/diffBuilder.ts')
  const before = 'line1\nline2\nline3\n'
  const after = 'line1\nline2_changed\nline3\nline4\n'
  const res = buildFileDiff('src/app.ts', before, after)

  assert.equal(res.summary.additions, 2)
  assert.equal(res.summary.deletions, 1)
  assert.ok(res.summary.hunks.length >= 1)
  assert.match(res.unifiedDiff, /\+line2_changed/)
  assert.match(res.unifiedDiff, /-line2/)
})

test('fsShared handles CRLF/BOM preservation, ENOENT suggestions, and .ipynb extraction', async () => {
  const {
    detectLineEndingAndBom,
    applyLineEndingAndBom,
    findSimilarPaths,
    extractIpynbText
  } = load('src/main/agent/tools/fs/fsShared.ts')

  const sample = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('a\r\nb\r\n', 'utf8')])
  const decoded = detectLineEndingAndBom(sample)
  assert.equal(decoded.bom, true)
  assert.equal(decoded.eol, '\r\n')
  assert.equal(decoded.text, 'a\nb\n')

  const reencoded = applyLineEndingAndBom('a\nc\n', decoded.eol, decoded.bom)
  assert.equal(reencoded.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), true)
  assert.equal(reencoded.subarray(3).toString('utf8'), 'a\r\nc\r\n')

  const notebookJson = JSON.stringify({
    cells: [
      { cell_type: 'markdown', source: ['# Title\n', 'Intro'] },
      { cell_type: 'code', execution_count: 3, source: ['print(42)'], outputs: [{ output_type: 'stream', text: ['42\n'] }] }
    ]
  })
  const nbText = extractIpynbText(Buffer.from(notebookJson, 'utf8'))
  assert.match(nbText, /\[markdown\]/)
  assert.match(nbText, /print\(42\)/)
  assert.match(nbText, /42/)

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-fs-shared-'))
  try {
    await fs.mkdir(path.join(dir, 'src'), { recursive: true })
    await fs.writeFile(path.join(dir, 'src', 'UserProfile.ts'), 'export {}\n')
    await fs.writeFile(path.join(dir, 'src', 'UserSettings.ts'), 'export {}\n')
    const suggestions = await findSimilarPaths(dir, dir, 'src/UserProfil.ts')
    assert.ok(suggestions.some(s => s.endsWith('UserProfile.ts')))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('searchEngine lists directory trees, globs by mtime, and greps with context while skipping binaries and .gitignore', async () => {
  const {
    listDirectoryTree,
    findWorkspaceFiles,
    grepWorkspaceFiles
  } = load('src/main/agent/tools/fs/searchEngine.ts')

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-search-'))
  try {
    await fs.writeFile(path.join(dir, '.gitignore'), 'ignored.log\n')
    await fs.mkdir(path.join(dir, 'src'), { recursive: true })
    await fs.writeFile(path.join(dir, 'ignored.log'), 'needle ignored\n')
    await fs.writeFile(path.join(dir, 'src', 'alpha.ts'), 'const alpha = 1\nconst needle = "hit"\nconst omega = 2\n')
    await fs.writeFile(path.join(dir, 'src', 'beta.ts'), 'const beta = 2\n')
    await fs.writeFile(path.join(dir, 'src', 'bin.dat'), Buffer.from([0, 1, 2, 0, 110, 101, 101, 100, 108, 101]))

    const tree = await listDirectoryTree(dir, dir, { depth: 2, includeHidden: false })
    assert.ok(tree.entries.some(e => e.relativePath === 'src' && e.kind === 'directory'))
    assert.ok(tree.entries.some(e => e.relativePath === 'src/alpha.ts'))
    assert.ok(!tree.entries.some(e => e.relativePath === 'ignored.log'))

    const found = await findWorkspaceFiles(dir, dir, '**/*.ts', { sortBy: 'name', limit: 20 })
    assert.deepEqual(found.files.map(f => f.relativePath), ['src/alpha.ts', 'src/beta.ts'])

    const grepped = await grepWorkspaceFiles(dir, dir, 'needle', {
      contextLines: 1,
      outputMode: 'content'
    })
    assert.equal(grepped.totalMatches, 1)
    assert.equal(grepped.files[0].relativePath, 'src/alpha.ts')
    assert.equal(grepped.files[0].matches[0].line, 2)
    assert.deepEqual(grepped.files[0].matches[0].before, ['const alpha = 1'])
    assert.deepEqual(grepped.files[0].matches[0].after, ['const omega = 2'])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
