const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file) {
  const built = buildSync({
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
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('csv-parser detects delimiters, handles RFC-4180 quotes/newlines, and sorts numerically', () => {
  const { detectCsvDelimiter, parseCsvText, sortCsvRows } = load('src/renderer/src/viewers/csv-parser.ts')
  assert.equal(detectCsvDelimiter('name;age;city\nAlice;30;Moscow\n'), ';')
  assert.equal(detectCsvDelimiter('a\tb\tc\n1\t2\t3\n'), '\t')
  assert.equal(detectCsvDelimiter('col1|col2|col3\n10|20|30\n'), '|')

  const parsed = parseCsvText('\uFEFFname,note,score\r\n"Doe, John","Line 1\n""Line 2""",10\r\nAlice,Ok,2\r\n', 'auto')
  assert.equal(parsed.delimiter, ',')
  assert.equal(parsed.maxCols, 3)
  assert.equal(parsed.rows.length, 3)
  assert.deepEqual(parsed.rows[0], ['name', 'note', 'score'])
  assert.deepEqual(parsed.rows[1], ['Doe, John', 'Line 1\n"Line 2"', '10'])
  assert.deepEqual(parsed.rows[2], ['Alice', 'Ok', '2'])

  const body = parsed.rows.slice(1)
  const sortedAsc = sortCsvRows(body, 2, 'asc')
  assert.equal(sortedAsc[0][0], 'Alice')
  assert.equal(sortedAsc[1][0], 'Doe, John')

  const sortedDesc = sortCsvRows(body, 2, 'desc')
  assert.equal(sortedDesc[0][0], 'Doe, John')
  assert.equal(sortedDesc[1][0], 'Alice')
})

test('csv-parser places empty cells at bottom when sorting and respects maxRows', () => {
  const { parseCsvText, sortCsvRows } = load('src/renderer/src/viewers/csv-parser.ts')
  const parsed = parseCsvText('k,v\na,20\nb,\nc,5\nd,100\n', ',', 3)
  assert.equal(parsed.rows.length, 3)

  const full = parseCsvText('k,v\na,20\nb,\nc,5\n', ',')
  const body = full.rows.slice(1)
  const asc = sortCsvRows(body, 1, 'asc')
  assert.deepEqual(asc.map(r => r[0]), ['c', 'a', 'b'])

  const desc = sortCsvRows(body, 1, 'desc')
  assert.deepEqual(desc.map(r => r[0]), ['a', 'c', 'b'])
})

test('csv-parser treats unquoted mid-field quotes as literal characters', () => {
  const { parseCsvText } = load('src/renderer/src/viewers/csv-parser.ts')
  const parsed = parseCsvText('item,price\n15" Monitor,100\nMouse,20\n', ',')
  assert.equal(parsed.rows.length, 3)
  assert.deepEqual(parsed.rows[1], ['15" Monitor', '100'])
  assert.deepEqual(parsed.rows[2], ['Mouse', '20'])
})

test('CSV file edits keep the BOM, line endings and empty quoted records', () => {
  const { parseCsvText, serializeCsvFile } = load('src/renderer/src/viewers/csv-parser.ts')
  for (const original of ['Name\r\n""', '\uFEFFName,Score\r\nAlice,10\r\n', '""', 'Name\n""\n']) {
    const table = parseCsvText(original)
    assert.equal(serializeCsvFile(table, original), original)
  }
})

test('csv-parser serializeCsvRows round-trips delimiters, quotes, and newlines', () => {
  const { parseCsvText, serializeCsvRows } = load('src/renderer/src/viewers/csv-parser.ts')
  const rows = [
    ['name', 'note', 'score'],
    ['Doe, John', 'Line 1\n"Line 2"', '10'],
    ['Alice', 'Ok', '2']
  ]
  const csv = serializeCsvRows(rows, ',')
  const reparsed = parseCsvText(csv, ',')
  assert.deepEqual(reparsed.rows, rows)
})
