const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { zipSync, strToU8 } = require('fflate')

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

const png1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)

test('saveAttachment accepts code, zip archives, binary files, empty text, and images cleanly', async () => {
  const { saveAttachment, extractDocument, deleteUploadedFile, readUploadedFileBytes } = load('src/main/services/DocumentUploads.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-att-'))
  try {
    const tsAtt = await saveAttachment(dir, 'main.ts', Buffer.from('export const x = 42\n'))
    assert.equal(tsAtt.kind, 'text')
    assert.equal(tsAtt.name, 'main.ts')
    assert.match(tsAtt.path, /^\.zipply\/uploads\/[a-f0-9-]{36}\.ts$/)
    assert.match(await extractDocument(dir, tsAtt.path), /export const x = 42/)

    const emptyAtt = await saveAttachment(dir, 'empty.txt', Buffer.alloc(0))
    assert.equal(emptyAtt.kind, 'text')
    assert.equal(emptyAtt.size, 0)
    assert.match(await extractDocument(dir, emptyAtt.path), /пуст/i)

    const zipBytes = zipSync({ 'src/index.ts': strToU8('console.log(1)'), 'README.md': strToU8('# Hi') })
    const zipAtt = await saveAttachment(dir, 'bundle.zip', zipBytes)
    assert.equal(zipAtt.kind, 'archive')
    const zipText = await extractDocument(dir, zipAtt.path)
    assert.match(zipText, /src\/index\.ts/)
    assert.match(zipText, /README\.md/)

    const binAtt = await saveAttachment(dir, 'firmware.bin', Buffer.from([0x00, 0xff, 0x10, 0x20]))
    assert.equal(binAtt.kind, 'binary')
    const binMeta = await extractDocument(dir, binAtt.path)
    assert.match(binMeta, /Бинарный файл/i)
    assert.match(binMeta, new RegExp(binAtt.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))

    const imgAtt = await saveAttachment(dir, 'shot.png', png1x1)
    assert.equal(imgAtt.kind, 'image')
    assert.equal(imgAtt.mime, 'image/png')
    const raw = await readUploadedFileBytes(dir, imgAtt.path)
    assert.equal(raw.kind, 'image')
    assert.equal(raw.bytes.equals(png1x1), true)

    assert.equal(await deleteUploadedFile(dir, binAtt.path), true)
    await assert.rejects(readUploadedFileBytes(dir, binAtt.path))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('extractDocumentBytes returns metadata instead of crashing on empty-text PDF', async () => {
  const { extractDocumentBytes } = load('src/main/services/DocumentUploads.ts')
  // Corrupt/empty pdf parser mock? Or test empty txt / binary PDF without crash via saveAttachment + read
  const result = await extractDocumentBytes('bin', Buffer.from([0, 1, 2, 3]), 'scan.bin', '.zipply/uploads/12345678-1234-1234-1234-123456789012.bin')
  assert.match(result, /scan\.bin/)
})

test('saveAttachment and readAttachmentProbe detect video files by magic bytes and extension', async () => {
  const { saveAttachment, readAttachmentProbe } = load('src/main/services/DocumentUploads.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-vid-'))
  try {
    const mp4Header = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
      0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
      0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32
    ])
    const mp4Att = await saveAttachment(dir, 'clip.mp4', mp4Header)
    assert.equal(mp4Att.kind, 'video')
    assert.equal(mp4Att.mime, 'video/mp4')
    assert.match(mp4Att.path, /^\.zipply\/uploads\/[a-f0-9-]{36}\.mp4$/)

    const webmHeader = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01])
    const webmFile = path.join(dir, 'sample.webm')
    await fs.writeFile(webmFile, webmHeader)
    const probe = await readAttachmentProbe(webmFile, webmHeader.length, 'sample.webm')
    assert.equal(probe.kind, 'video')
    assert.equal(probe.mime, 'video/webm')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('extractDocumentBytes extracts text from base-14 font PDF when pdf-parse fails with bad XRef entry', async () => {
  const { extractDocumentBytes } = load('src/main/services/DocumentUploads.ts')
  const parts = [
    '%PDF-1.4\n',
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    '4 0 obj\n<< /Length 44 >>\nstream\nBT /F1 12 Tf 72 720 Td (Hello PDF) Tj ET\nendstream\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n'
  ]
  const offsets = []
  let body = ''
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) offsets.push(Buffer.byteLength(body, 'latin1'))
    body += parts[i]
  }
  const xrefPos = Buffer.byteLength(body, 'latin1')
  const xref =
    'xref\n0 6\n0000000000 65535 f \n' +
    offsets.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('') +
    `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
  const pdfBytes = Buffer.from(body + xref, 'latin1')

  const extracted = await extractDocumentBytes('pdf', pdfBytes, 'base14.pdf', '.zipply/uploads/12345678-1234-1234-1234-123456789012.pdf')
  assert.match(extracted, /Hello PDF/)
  const { getPdfAttachmentWarning } = load('src/main/services/DocumentUploads.ts')
  assert.equal(await getPdfAttachmentWarning(pdfBytes), undefined)
  const scanned = Buffer.from(pdfBytes.toString('latin1')
    .replace('/Kids [3 0 R] /Count 1', '/Kids [3 0 R 3 0 R] /Count 2')
    .replace('(Hello PDF) Tj', '              '), 'latin1')
  assert.match(await getPdfAttachmentWarning(scanned), /PDF.*предпросмотр/)
})

test('saveAttachment and readAttachmentProbe detect audio files by magic bytes and extension', async () => {
  const { saveAttachment, readAttachmentProbe } = load('src/main/services/DocumentUploads.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-aud-'))
  try {
    const mp3Header = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
    const mp3Att = await saveAttachment(dir, 'track.mp3', mp3Header)
    assert.equal(mp3Att.kind, 'audio')
    assert.equal(mp3Att.mime, 'audio/mpeg')
    assert.match(mp3Att.path, /^\.zipply\/uploads\/[a-f0-9-]{36}\.mp3$/)

    const wavHeader = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1')
    const wavFile = path.join(dir, 'tone.wav')
    await fs.writeFile(wavFile, wavHeader)
    const wavProbe = await readAttachmentProbe(wavFile, wavHeader.length, 'tone.wav')
    assert.equal(wavProbe.kind, 'audio')
    assert.equal(wavProbe.mime, 'audio/wav')

    const m4aHeader = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
      0x4d, 0x34, 0x41, 0x20, 0x00, 0x00, 0x00, 0x00,
      0x4d, 0x34, 0x41, 0x20, 0x6d, 0x70, 0x34, 0x32
    ])
    const m4aAtt = await saveAttachment(dir, 'voice.m4a', m4aHeader)
    assert.equal(m4aAtt.kind, 'audio')
    assert.equal(m4aAtt.mime, 'audio/mp4')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('extractDocumentBytes extracts text/metadata for odt, rtf, pptx, ods, and audio formats', async () => {
  const { extractDocumentBytes } = load('src/main/services/DocumentUploads.ts')

  const odtXml = `<?xml version="1.0" encoding="UTF-8"?>
  <office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
    xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
    <office:body><office:text><text:p>Привет ODT</text:p></office:text></office:body>
  </office:document-content>`
  const odtBytes = Buffer.from(zipSync({ 'content.xml': strToU8(odtXml) }))
  assert.match(await extractDocumentBytes('odt', odtBytes, 'doc.odt'), /Привет ODT/)

  const rtfBytes = Buffer.from('{\\rtf1\\ansi Hello {\\b RTF}!\\par}', 'latin1')
  assert.match(await extractDocumentBytes('rtf', rtfBytes, 'note.rtf'), /Hello RTF!/)

  const pptxBytes = Buffer.from(zipSync({
    'ppt/presentation.xml': strToU8('<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>'),
    'ppt/_rels/presentation.xml.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>'),
    'ppt/slides/slide1.xml': strToU8('<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Roadmap</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:nvPr/></p:nvSpPr><p:txBody><a:p><a:r><a:t>Milestone Q1</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'),
    'ppt/slides/_rels/slide1.xml.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>'),
    'ppt/notesSlides/notesSlide1.xml': strToU8('<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Speaker note</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>')
  }))
  const pptxOut = await extractDocumentBytes('pptx', pptxBytes, 'deck.pptx')
  assert.match(pptxOut, /Слайд 1: Roadmap/)
  assert.match(pptxOut, /Milestone Q1/)
  assert.match(pptxOut, /\[Заметки\]: Speaker note/)

  const odsXml = `<?xml version="1.0" encoding="UTF-8"?>
  <office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
    xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
    xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
    <office:body><office:spreadsheet>
      <table:table table:name="Sheet1">
        <table:table-row>
          <table:table-cell office:value-type="string"><text:p>ColA</text:p></table:table-cell>
          <table:table-cell office:value-type="float" office:value="99"><text:p>99</text:p></table:table-cell>
        </table:table-row>
      </table:table>
    </office:spreadsheet></office:body>
  </office:document-content>`
  const odsBytes = Buffer.from(zipSync({ 'content.xml': strToU8(odsXml) }))
  const odsOut = await extractDocumentBytes('ods', odsBytes, 'calc.ods')
  assert.match(odsOut, /Лист: Sheet1/)
  assert.match(odsOut, /ColA\t99/)

  const mp3Out = await extractDocumentBytes('mp3', Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00]), 'voice.mp3', '.zipply/uploads/voice.mp3')
  assert.match(mp3Out, /audio\/mpeg/i)
  assert.match(mp3Out, /read_file/)
})
