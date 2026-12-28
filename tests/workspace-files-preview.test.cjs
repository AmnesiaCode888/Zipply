const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

function load(file) {
  const built = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file); mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('readWorkspacePreview handles text, safe image/video, too-large, binary and blocks traversal', async () => {
  const { readWorkspacePreview, resolveWorkspaceRevealPath } = load('src/main/services/WorkspaceFiles.ts')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zipply-preview-'))
  try {
    fs.writeFileSync(path.join(tmp, 'hello.ts'), 'export const x = 1\n', 'utf8')
    fs.writeFileSync(path.join(tmp, 'photo.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    fs.writeFileSync(path.join(tmp, 'clip.mp4'), Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]))
    fs.writeFileSync(path.join(tmp, 'data.bin'), Buffer.from([1, 2, 0, 4]))
    fs.writeFileSync(path.join(tmp, 'huge.log'), Buffer.alloc(2_100_000, 65))

    const txt = await readWorkspacePreview(tmp, 'hello.ts')
    assert.equal(txt.kind, 'text')
    assert.equal(txt.text, 'export const x = 1\n')

    const img = await readWorkspacePreview(tmp, 'photo.png')
    assert.equal(img.kind, 'image')
    assert.equal(img.mime, 'image/png')

    const vid = await readWorkspacePreview(tmp, 'clip.mp4')
    assert.equal(vid.kind, 'video')
    assert.equal(vid.mime, 'video/mp4')

    const bin = await readWorkspacePreview(tmp, 'data.bin')
    assert.equal(bin.kind, 'binary')

    const large = await readWorkspacePreview(tmp, 'huge.log')
    assert.equal(large.kind, 'text')
    assert.equal(large.truncated, true)
    assert.equal(large.chunked, true)
    assert.ok(large.text.length > 0)

    const { readWorkspaceTextChunk } = load('src/main/services/WorkspaceFiles.ts')
    fs.writeFileSync(path.join(tmp, 'big.csv'), Array.from({ length: 120000 }, (_, i) => `row_${i},${i * 2},value_${i}`).join('\n') + '\n')
    const csvFirst = await readWorkspacePreview(tmp, 'big.csv')
    assert.equal(csvFirst.kind, 'csv')
    assert.equal(csvFirst.truncated, true)
    assert.equal(csvFirst.chunked, true)
    const chunk2 = await readWorkspaceTextChunk(tmp, 'big.csv', { offsetBytes: csvFirst.nextOffsetBytes || 0, direction: 'forward' })
    assert.equal(chunk2.hasPrev, true)
    assert.ok(chunk2.text.includes('row_'))
    const searchHit = await readWorkspaceTextChunk(tmp, 'big.csv', { offsetBytes: 0, search: 'row_119990' })
    assert.ok(searchHit.matchOffsetBytes !== null && searchHit.matchOffsetBytes > 0)
    assert.ok(searchHit.text.includes('row_119990'))

    const hugeImg = path.join(tmp, 'huge.png')
    const imgFd = fs.openSync(hugeImg, 'w')
    fs.ftruncateSync(imgFd, 16_000_000)
    fs.closeSync(imgFd)
    const tooBigImg = await readWorkspacePreview(tmp, 'huge.png')
    assert.equal(tooBigImg.kind, 'too-large')
    assert.equal(tooBigImg.mediaType, 'image')

    const revealed = await resolveWorkspaceRevealPath(tmp, 'huge.log')
    assert.equal(revealed, fs.realpathSync(path.join(tmp, 'huge.log')))

    await assert.rejects(() => readWorkspacePreview(tmp, '..'), /вне рабочей папки/)
    await assert.rejects(() => resolveWorkspaceRevealPath(tmp, '..'), /вне рабочей папки/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('readWorkspacePreview and queryWorkspaceSqlite inspect SQLite databases safely', async () => {
  const initSqlJs = require('sql.js')
  const { readWorkspacePreview, queryWorkspaceSqlite } = load('src/main/services/WorkspaceFiles.ts')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zipply-sqlite-'))
  try {
    const SQL = await initSqlJs({ locateFile: f => require.resolve(`sql.js/dist/${f}`) })
    const db = new SQL.Database()
    db.run('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, score REAL);')
    db.run("INSERT INTO users (name, score) VALUES ('Alice', 9.5), ('Bob', NULL);")
    db.run('CREATE VIEW top_users AS SELECT id, name FROM users WHERE score > 5;')
    fs.writeFileSync(path.join(tmp, 'app.sqlite'), Buffer.from(db.export()))
    db.close()

    const preview = await readWorkspacePreview(tmp, 'app.sqlite')
    assert.equal(preview.kind, 'sqlite')
    assert.equal(preview.tables.length, 2)
    assert.equal(preview.tables[0].name, 'users')
    assert.equal(preview.tables[0].rowCount, 2)
    assert.equal(preview.initialTable, 'users')
    assert.equal(preview.initialData.rows.length, 2)
    assert.equal(preview.initialData.rows[0][1], 'Alice')
    assert.equal(preview.initialData.rows[1][2], null)

    const paged = await queryWorkspaceSqlite(tmp, 'app.sqlite', { table: 'users', limit: 1, offset: 1 })
    assert.equal(paged.rows.length, 1)
    assert.equal(paged.rows[0][1], 'Bob')
    assert.equal(paged.totalRows, 2)

    const custom = await queryWorkspaceSqlite(tmp, 'app.sqlite', { sql: 'SELECT name FROM top_users' })
    assert.deepEqual(custom.columns, ['name'])
    assert.deepEqual(custom.rows, [['Alice']])

    await assert.rejects(() => queryWorkspaceSqlite(tmp, 'app.sqlite', { sql: 'DELETE FROM users' }), /Разрешены только SELECT/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('shared attachment contracts accept audio kind and summarize it clearly', () => {
  const { isChatAttachment, summarizeAttachmentsForTitle, ATTACHMENT_KINDS } = load('src/shared/attachments.ts')
  assert.ok(ATTACHMENT_KINDS.includes('audio'))
  assert.equal(isChatAttachment({
    id: 'att-audio',
    name: 'voice-note.mp3',
    path: '.zipply/uploads/12345678-1234-1234-1234-123456789012.mp3',
    kind: 'audio',
    mime: 'audio/mpeg',
    size: 1024
  }), true)
  assert.match(summarizeAttachmentsForTitle([{ name: 'voice-note.mp3', kind: 'audio' }]), /Аудио: voice-note\.mp3/)
})

test('readWorkspacePreview, queryWorkspaceSpreadsheet, readWorkspaceArchiveEntry, and external path helpers handle all new formats', async () => {
  const ExcelJS = require('exceljs')
  const { zipSync, strToU8 } = require('fflate')
  const {
    readWorkspacePreview,
    queryWorkspaceSpreadsheet,
    readWorkspaceArchiveEntry,
    inspectPreviewForPath,
    querySpreadsheetAtPath,
    readArchiveEntryAtPath
  } = load('src/main/services/WorkspaceFiles.ts')

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zipply-preview-v2-'))
  try {
    // 1. CSV <= 2MB stays 'text', > 2MB becomes 'csv' truncated
    fs.writeFileSync(path.join(tmp, 'small.csv'), 'a,b\n1,2\n', 'utf8')
    const smallCsv = await readWorkspacePreview(tmp, 'small.csv')
    assert.equal(smallCsv.kind, 'text')

    const bigCsvLine = 'col1,col2,col3\n'
    const bigCsvBuf = Buffer.from(bigCsvLine.repeat(160_000), 'utf8') // > 2MB
    fs.writeFileSync(path.join(tmp, 'big.csv'), bigCsvBuf)
    const bigCsv = await readWorkspacePreview(tmp, 'big.csv')
    assert.equal(bigCsv.kind, 'csv')
    assert.equal(bigCsv.truncated, true)
    assert.equal(bigCsv.size, bigCsvBuf.byteLength)

    // 2. PDF & Audio
    fs.writeFileSync(path.join(tmp, 'doc.pdf'), Buffer.from('%PDF-1.4\n%%EOF\n', 'latin1'))
    const pdfPrev = await readWorkspacePreview(tmp, 'doc.pdf')
    assert.equal(pdfPrev.kind, 'pdf')
    assert.ok(pdfPrev.bytes.byteLength > 0)

    fs.writeFileSync(path.join(tmp, 'song.mp3'), Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00]))
    const audPrev = await readWorkspacePreview(tmp, 'song.mp3')
    assert.equal(audPrev.kind, 'audio')
    assert.equal(audPrev.mime, 'audio/mpeg')

    // 3. Spreadsheet + query
    const wb = new ExcelJS.Workbook()
    const sheet = wb.addWorksheet('Sheet1')
    sheet.addRow(['Name', 'Val'])
    sheet.addRow(['Alpha', 10])
    sheet.addRow(['Beta', 20])
    fs.writeFileSync(path.join(tmp, 'book.xlsx'), Buffer.from(await wb.xlsx.writeBuffer()))
    const xlsxPrev = await readWorkspacePreview(tmp, 'book.xlsx')
    assert.equal(xlsxPrev.kind, 'spreadsheet')
    assert.equal(xlsxPrev.format, 'xlsx')
    assert.equal(xlsxPrev.activeSheet, 'Sheet1')

    const xlsxQuery = await queryWorkspaceSpreadsheet(tmp, 'book.xlsx', { search: 'beta' })
    assert.equal(xlsxQuery.rows.length, 1)
    assert.equal(xlsxQuery.rows[0][0].text, 'Beta')

    // 4. Office document (RTF)
    fs.writeFileSync(path.join(tmp, 'note.rtf'), '{\\rtf1\\ansi Hello RTF\\par}', 'latin1')
    const rtfPrev = await readWorkspacePreview(tmp, 'note.rtf')
    assert.equal(rtfPrev.kind, 'docx')
    assert.equal(rtfPrev.format, 'rtf')
    assert.match(rtfPrev.plainText, /Hello RTF/)

    // 5. PPTX
    fs.writeFileSync(path.join(tmp, 'slides.pptx'), Buffer.from(zipSync({
      'ppt/presentation.xml': strToU8('<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>'),
      'ppt/_rels/presentation.xml.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>'),
      'ppt/slides/slide1.xml': strToU8('<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Intro</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>')
    })))
    const pptxPrev = await readWorkspacePreview(tmp, 'slides.pptx')
    assert.equal(pptxPrev.kind, 'pptx')
    assert.equal(pptxPrev.slides[0].title, 'Intro')

    // 6. Archive + readWorkspaceArchiveEntry + nested zip block
    const nestedZip = zipSync({ 'inner.txt': strToU8('secret') })
    fs.writeFileSync(path.join(tmp, 'bundle.zip'), Buffer.from(zipSync({
      'docs/readme.md': strToU8('# Archive Readme'),
      'nested.zip': nestedZip
    })))
    const zipPrev = await readWorkspacePreview(tmp, 'bundle.zip')
    assert.equal(zipPrev.kind, 'archive')
    assert.equal(zipPrev.totalEntries, 2)

    const entryPrev = await readWorkspaceArchiveEntry(tmp, 'bundle.zip', 'docs/readme.md')
    assert.equal(entryPrev.kind, 'text')
    assert.equal(entryPrev.text, '# Archive Readme')

    await assert.rejects(() => readWorkspaceArchiveEntry(tmp, 'bundle.zip', 'nested.zip'), /вложенн/i)

    // 7. Direct path helpers (for ExternalFileRegistry)
    const extPrev = await inspectPreviewForPath(path.join(tmp, 'book.xlsx'))
    assert.equal(extPrev.kind, 'spreadsheet')
    const extQuery = await querySpreadsheetAtPath(path.join(tmp, 'book.xlsx'), { search: 'alpha' })
    assert.equal(extQuery.rows.length, 1)
    const extEntry = await readArchiveEntryAtPath(path.join(tmp, 'bundle.zip'), 'docs/readme.md')
    assert.equal(extEntry.kind, 'text')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('large-file search separates a bounded scan from the real end of the file', async t => {
  const { readTextChunkForPath } = load('src/main/services/WorkspaceFiles.ts')
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'zipply-search-'))
  t.after(() => fs.promises.rm(dir, {recursive:true, force:true}))
  const filename = path.join(dir,'large.log')
  const offset = 1024 * 1024 + 30
  await fs.promises.writeFile(filename, Buffer.concat([Buffer.alloc(offset, 65), Buffer.from(' sole-result')]))
  const first = await readTextChunkForPath(filename, {offsetBytes:0, search:'sole-result'}, 1024 * 1024)
  assert.equal(first.matchOffsetBytes, null)
  assert.ok(first.searchNextOffsetBytes > 0)
  const second = await readTextChunkForPath(filename, {offsetBytes:first.searchNextOffsetBytes, search:'sole-result'})
  assert.equal(second.matchOffsetBytes, offset + 1)
  const end = await readTextChunkForPath(filename, {offsetBytes:first.searchNextOffsetBytes, search:'missing'})
  assert.equal(end.matchOffsetBytes, null)
  assert.equal(end.searchNextOffsetBytes, undefined)
})
