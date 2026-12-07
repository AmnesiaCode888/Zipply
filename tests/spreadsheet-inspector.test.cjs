const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const ExcelJS = require('exceljs')
const { zipSync, strToU8 } = require('fflate')

function load(file) {
  const built = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('SpreadsheetInspector reads multi-sheet xlsx with formulas, merges, search, and paging', async () => {
  const { inspectSpreadsheetBytes, querySpreadsheetBytes } = load('src/main/services/SpreadsheetInspector.ts')
  const wb = new ExcelJS.Workbook()
  const s1 = wb.addWorksheet('Sales')
  s1.addRow(['Item', 'Qty', 'Price', 'Total'])
  s1.addRow(['Apple', 3, 10, { formula: 'B2*C2', result: 30 }])
  s1.addRow(['Banana', 2, 15, { formula: 'B3*C3', result: 30 }])
  s1.mergeCells('A4:D4')
  s1.getCell('A4').value = 'Summary'
  const s2 = wb.addWorksheet('Meta')
  s2.addRow(['Owner', 'Zipply'])

  const buf = new Uint8Array(await wb.xlsx.writeBuffer())
  const inspected = await inspectSpreadsheetBytes(buf, 'xlsx')
  assert.deepEqual(inspected.sheets.map(s => s.name), ['Sales', 'Meta'])
  assert.equal(inspected.activeSheet, 'Sales')
  assert.deepEqual(inspected.data.columns, ['A', 'B', 'C', 'D'])
  assert.equal(inspected.data.rows[1][0].text, 'Apple')
  assert.equal(inspected.data.rows[1][3].text, '30')
  assert.equal(inspected.data.rows[1][3].kind, 'number')
  assert.equal(inspected.data.rows[1][3].formula, 'B2*C2')
  assert.ok(inspected.data.merges.some(m => m.row === 3 && m.col === 0 && m.colSpan === 4))
  assert.equal(inspected.data.rows[3][1].kind, 'empty')
  assert.equal(inspected.data.rows[3][1].text, '')

  const secondSheet = await querySpreadsheetBytes(buf, 'xlsx', { sheet: 'Meta' })
  assert.equal(secondSheet.rows[0][1].text, 'Zipply')

  const filtered = await querySpreadsheetBytes(buf, 'xlsx', { sheet: 'Sales', search: 'banana' })
  assert.equal(filtered.rows.length, 1)
  assert.equal(filtered.rows[0][0].text, 'Banana')
  assert.deepEqual(filtered.merges, [])

  const paged = await querySpreadsheetBytes(buf, 'xlsx', { sheet: 'Sales', offset: 1, limit: 2 })
  assert.equal(paged.rows.length, 2)
  assert.equal(paged.rows[0][0].text, 'Apple')
  assert.equal(paged.truncated, true)

  const pageAtMerge = await querySpreadsheetBytes(buf, 'xlsx', { sheet: 'Sales', offset: 2, limit: 5 })
  assert.ok(pageAtMerge.merges.some(m => m.row === 1 && m.col === 0 && m.colSpan === 4))

  await assert.rejects(() => querySpreadsheetBytes(buf, 'xlsx', { sheet: 'Missing' }), /не найден/)
})

test('SpreadsheetInspector handles xlsm, dates, booleans, formula errors, and pagination caps', async () => {
  const { inspectSpreadsheetBytes, querySpreadsheetBytes } = load('src/main/services/SpreadsheetInspector.ts')
  const wb = new ExcelJS.Workbook()
  const s = wb.addWorksheet('Types')
  s.addRow([
    true,
    new Date('2026-01-15T00:00:00.000Z'),
    { richText: [{ text: 'Hello ' }, { text: 'World' }] },
    { formula: '1/0', result: { error: '#DIV/0!' } },
    0
  ])
  for (let i = 2; i <= 550; i++) {
    s.addRow([`Row ${i}`, i])
  }
  const buf = new Uint8Array(await wb.xlsx.writeBuffer())
  const inspected = await inspectSpreadsheetBytes(buf, 'xlsm')
  assert.equal(inspected.data.rows[0][0].kind, 'boolean')
  assert.equal(inspected.data.rows[0][0].text, 'true')
  assert.equal(inspected.data.rows[0][1].kind, 'date')
  assert.equal(inspected.data.rows[0][1].text, '2026-01-15')
  assert.equal(inspected.data.rows[0][2].text, 'Hello World')
  assert.equal(inspected.data.rows[0][3].kind, 'error')
  assert.equal(inspected.data.rows[0][3].text, '#DIV/0!')
  assert.equal(inspected.data.rows[0][4].text, '0')
  assert.equal(inspected.data.rows.length, 200)
  assert.equal(inspected.data.truncated, true)

  const capped = await querySpreadsheetBytes(buf, 'xlsm', { sheet: 'Types', limit: 999 })
  assert.equal(capped.limit, 500)
  assert.equal(capped.rows.length, 500)
})

test('SpreadsheetInspector reads .ods spreadsheets safely via fflate', async () => {
  const { inspectSpreadsheetBytes, querySpreadsheetBytes } = load('src/main/services/SpreadsheetInspector.ts')
  const contentXml = `<?xml version="1.0" encoding="UTF-8"?>
  <office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
    xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
    xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
    <office:body><office:spreadsheet>
      <table:table table:name="Budget">
        <table:table-row>
          <table:table-cell office:value-type="string"><text:p>Month &amp; Year</text:p></table:table-cell>
          <table:table-cell office:value-type="float" office:value="42"><text:p>42</text:p></table:table-cell>
        </table:table-row>
        <table:table-row>
          <table:table-cell table:number-columns-repeated="2" office:value-type="string"><text:p>Repeat</text:p></table:table-cell>
        </table:table-row>
        <table:table-row table:number-rows-repeated="2">
          <table:table-cell table:number-columns-spanned="2" table:number-rows-spanned="1" office:value-type="string"><text:p>Span</text:p></table:table-cell>
          <table:covered-table-cell/>
        </table:table-row>
        <table:table-row table:number-rows-repeated="1048570">
          <table:table-cell table:number-columns-repeated="1024"/>
        </table:table-row>
      </table:table>
    </office:spreadsheet></office:body>
  </office:document-content>`
  const odsBytes = zipSync({ 'content.xml': strToU8(contentXml) })
  const res = await inspectSpreadsheetBytes(odsBytes, 'ods')
  assert.equal(res.sheets[0].name, 'Budget')
  assert.equal(res.sheets[0].rowCount, 4)
  assert.equal(res.data.rows[0][0].text, 'Month & Year')
  assert.equal(res.data.rows[0][1].kind, 'number')
  assert.equal(res.data.rows[1][0].text, 'Repeat')
  assert.equal(res.data.rows[1][1].text, 'Repeat')
  assert.equal(res.data.rows[2][0].text, 'Span')
  assert.equal(res.data.rows[3][0].text, 'Span')
  assert.ok(res.data.merges.some(m => m.row === 2 && m.col === 0 && m.colSpan === 2))

  const searchOds = await querySpreadsheetBytes(odsBytes, 'ods', { sheet: 'Budget', search: 'month' })
  assert.equal(searchOds.rows.length, 1)
})

test('SpreadsheetInspector rejects ZIP bombs exceeding 5000 entries before parsing', async () => {
  const { inspectSpreadsheetBytes } = load('src/main/services/SpreadsheetInspector.ts')
  const files = {}
  for (let i = 0; i < 5001; i++) {
    files[`e/${i}.xml`] = strToU8('x')
  }
  const bomb = zipSync(files)
  await assert.rejects(() => inspectSpreadsheetBytes(bomb, 'xlsx'), /записей|лимит/i)
})

test('SpreadsheetInspector guards non-finite limit/offset and reads ODS office:time-value', async () => {
  const { querySpreadsheetBytes } = load('src/main/services/SpreadsheetInspector.ts')
  const contentXml = `<?xml version="1.0" encoding="UTF-8"?>
  <office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
    xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
    xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
    <office:body><office:spreadsheet>
      <table:table table:name="Times">
        <table:table-row>
          <table:table-cell office:value-type="time" office:time-value="PT14H30M00S"/>
        </table:table-row>
      </table:table>
    </office:spreadsheet></office:body>
  </office:document-content>`
  const odsBytes = zipSync({ 'content.xml': strToU8(contentXml) })
  const res = await querySpreadsheetBytes(odsBytes, 'ods', {
    sheet: 'Times',
    limit: Number.NaN,
    offset: Number.POSITIVE_INFINITY
  })
  assert.equal(res.limit, 200)
  assert.equal(res.offset, 0)
  assert.equal(res.rows.length, 1)
  assert.equal(res.rows[0][0].text, 'PT14H30M00S')
  assert.equal(res.rows[0][0].kind, 'date')
})
