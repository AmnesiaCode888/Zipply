const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const { zipSync, strToU8 } = require('fflate')

function load(file) {
  const built = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('sanitizeDocumentHtml strips unsafe tags/attrs and extracts headings', () => {
  const { sanitizeDocumentHtml } = load('src/main/services/OfficeDocumentInspector.ts')
  const dirty =
    '<h1 onclick="alert(1)">Report</h1>' +
    '<script>evil()</script>' +
    '<style>body{display:none}</style>' +
    '<iframe src="https://evil.test">frame</iframe>' +
    '<p>' +
    '<a href="javascript:alert(1)">bad</a>' +
    '<a href="&#106;ava\tscript:alert(2)">bad2</a>' +
    '<a href="https://zipply.my">ok</a>' +
    '<a href="#doc-h-1">jump</a>' +
    '<img src="data:text/html,xss">' +
    '<img src="https://evil.test/x.png">' +
    '<img src="zipply-embedded://img-1" alt="Chart">' +
    '</p>' +
    '<table><tr><th colspan="2" rowspan="bad" onclick="x()">H</th></tr><tr><td rowspan="2">V</td></tr></table>'

  const clean = sanitizeDocumentHtml(dirty)
  assert.doesNotMatch(clean.html, /<script|evil\(\)|<style|display:none|<iframe|onclick|javascript:|data:text\/html|evil\.test/i)
  assert.match(clean.html, /id="doc-h-1"/)
  assert.match(clean.html, /zipply-embedded:\/\/img-1/)
  assert.match(clean.html, /rel="noopener noreferrer"/)
  assert.match(clean.html, /href="#doc-h-1"/)
  assert.match(clean.html, /colspan="2"/)
  assert.doesNotMatch(clean.html, /rowspan="bad"/)
  assert.match(clean.html, /rowspan="2"/)
  assert.deepEqual(clean.headings, [{ level: 1, text: 'Report', id: 'doc-h-1' }])
})

test('inspectOfficeDocumentBytes parses docx, odt, rtf, and doc safely', async () => {
  const { inspectOfficeDocumentBytes } = load('src/main/services/OfficeDocumentInspector.ts')
  const pngStub = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
  const docxBytes = zipSync({
    '[Content_Types].xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Default Extension="png" ContentType="image/png"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '</Types>'
    ),
    '_rels/.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '</Relationships>'
    ),
    'word/_rels/document.xml.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/pic.png"/>' +
      '</Relationships>'
    ),
    'word/media/pic.png': pngStub,
    'word/document.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
      'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
      'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
      '<w:body>' +
      '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Heading One</w:t></w:r></w:p>' +
      '<w:p><w:r><w:t>Hello Zipply</w:t></w:r></w:p>' +
      '<w:p><w:r><w:drawing><wp:inline><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:blipFill><a:blip r:embed="rImg1"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>' +
      '</w:body></w:document>'
    )
  })
  const docxRes = await inspectOfficeDocumentBytes(docxBytes, 'docx')
  assert.equal(docxRes.format, 'docx')
  assert.match(docxRes.plainText, /Hello Zipply/)
  assert.ok(docxRes.stats.words >= 3)
  assert.equal(docxRes.images.length, 1)
  assert.equal(docxRes.images[0].mime, 'image/png')
  assert.match(docxRes.html, /zipply-embedded:\/\//)
  assert.doesNotMatch(docxRes.html, /data:image/i)

  const odtBytes = zipSync({
    'content.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
      'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" ' +
      'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0">' +
      '<office:body><office:text>' +
      '<text:h text:outline-level="1">ODT Title</text:h>' +
      '<text:p>ODT Body</text:p>' +
      '<text:list><text:list-item><text:p>Item A</text:p></text:list-item></text:list>' +
      '<table:table><table:table-row><table:table-cell><text:p>Cell 1</text:p></table:table-cell></table:table-row></table:table>' +
      '</office:text></office:body></office:document-content>'
    )
  })
  const odtRes = await inspectOfficeDocumentBytes(odtBytes, 'odt')
  assert.equal(odtRes.headings[0].text, 'ODT Title')
  assert.match(odtRes.plainText, /ODT Body/)
  assert.match(odtRes.html, /<ul><li><p>Item A<\/p><\/li><\/ul>|<ul><li>Item A<\/li><\/ul>/)
  assert.match(odtRes.html, /<table>/)

  const rtfInput =
    '{\\rtf1\\ansi\\ansicpg1251' +
    '{\\fonttbl{\\f0 Arial;}}' +
    '{\\colortbl;\\red0\\green0\\blue0;}' +
    '{\\*\\generator Zipply;}' +
    '{\\b Bold} {\\i Ital} \\bullet \\u1055?\\\'f0\\\'e8\\\'e2\\\'e5\\\'f2\\line Next\\par Second line}'
  const rtfRes = await inspectOfficeDocumentBytes(Buffer.from(rtfInput, 'latin1'), 'rtf')
  assert.match(rtfRes.html, /<strong>Bold<\/strong>/)
  assert.match(rtfRes.html, /<em>Ital<\/em>/)
  assert.doesNotMatch(rtfRes.plainText, /Arial|Zipply/)
  assert.match(rtfRes.plainText, /Привет/)
  assert.match(rtfRes.plainText, /Second line/)

  const oleMagic = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
  const utf16Text = Buffer.from('Legacy Word Content\r', 'utf16le')
  const docBuf = Buffer.concat([oleMagic, Buffer.alloc(64, 0), utf16Text, Buffer.alloc(16, 0)])
  const docRes = await inspectOfficeDocumentBytes(docBuf, 'doc')
  assert.equal(docRes.format, 'doc')
  assert.ok(docRes.warning && docRes.warning.includes('.doc'))
  assert.match(docRes.plainText, /Legacy Word Content/)

  await assert.rejects(
    () => inspectOfficeDocumentBytes(Buffer.from('not-ole2-doc'), 'doc'),
    /OLE2|\.doc/i
  )
})

test('inspectPptxBytes extracts ordered slides, tables, notes, and embedded media', async () => {
  const { inspectPptxBytes } = load('src/main/services/OfficeDocumentInspector.ts')
  const pngStub = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
  const pptxBytes = zipSync({
    'ppt/presentation.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst>' +
      '</p:presentation>'
    ),
    'ppt/_rels/presentation.xml.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>' +
      '</Relationships>'
    ),
    'ppt/slides/slide1.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
      '<p:cSld><p:spTree>' +
      '<p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Deck Title</a:t></a:r></a:p></p:txBody></p:sp>' +
      '<p:sp><p:txBody><a:p><a:r><a:t>Bullet point</a:t></a:r></a:p></p:txBody></p:sp>' +
      '<p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>K</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>V</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>' +
      '</p:spTree></p:cSld></p:sld>'
    ),
    'ppt/slides/slide2.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
      '<p:cSld><p:spTree>' +
      '<p:sp><p:nvSpPr><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Second Slide</a:t></a:r></a:p></p:txBody></p:sp>' +
      '</p:spTree></p:cSld></p:sld>'
    ),
    'ppt/slides/_rels/slide1.xml.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>' +
      '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>' +
      '</Relationships>'
    ),
    'ppt/notesSlides/notesSlide1.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
      '<p:cSld><p:spTree>' +
      '<p:sp><p:txBody><a:p><a:r><a:t>Speaker note</a:t></a:r></a:p></p:txBody></p:sp>' +
      '<p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>1</a:t></a:r></a:p></p:txBody></p:sp>' +
      '</p:spTree></p:cSld></p:notes>'
    ),
    'ppt/media/image1.png': pngStub
  })

  const deck = await inspectPptxBytes(pptxBytes)
  assert.equal(deck.slides.length, 2)
  assert.equal(deck.slides[0].index, 1)
  assert.equal(deck.slides[0].title, 'Deck Title')
  assert.deepEqual(deck.slides[0].texts, ['Bullet point'])
  assert.deepEqual(deck.slides[0].tables, [[['K', 'V']]])
  assert.equal(deck.slides[0].notes, 'Speaker note')
  assert.equal(deck.slides[0].imageIds.length, 1)
  assert.equal(deck.slides[1].index, 2)
  assert.equal(deck.slides[1].title, 'Second Slide')
  assert.equal(deck.images.length, 1)
  assert.equal(deck.images[0].id, deck.slides[0].imageIds[0])
})

test('OfficeDocumentInspector enforces ZIP-bomb guard on docx, odt, and pptx', async () => {
  const { inspectOfficeDocumentBytes, inspectPptxBytes } = load('src/main/services/OfficeDocumentInspector.ts')
  const files = {}
  for (let i = 0; i < 5001; i++) {
    files[`e/${i}.xml`] = strToU8('x')
  }
  const bomb = zipSync(files)
  await assert.rejects(() => inspectOfficeDocumentBytes(bomb, 'docx'), /записей|лимит/i)
  await assert.rejects(() => inspectOfficeDocumentBytes(bomb, 'odt'), /записей|лимит/i)
  await assert.rejects(() => inspectPptxBytes(bomb), /записей|лимит/i)
})

test('OfficeDocumentInspector auto-detects RTF/HTML/DOCX saved as .doc and falls back to word/document.xml', async () => {
  const { inspectOfficeDocumentBytes } = load('src/main/services/OfficeDocumentInspector.ts')

  const rtfAsDoc = strToU8('{\\rtf1\\ansi{\\b Bold Doc}}')
  const rtfRes = await inspectOfficeDocumentBytes(rtfAsDoc, 'doc')
  assert.equal(rtfRes.format, 'doc')
  assert.match(rtfRes.plainText, /Bold Doc/)

  const htmlAsDoc = strToU8('<!DOCTYPE html><html><body><h1>Html Doc</h1><p>Hello</p></body></html>')
  const htmlRes = await inspectOfficeDocumentBytes(htmlAsDoc, 'doc')
  assert.equal(htmlRes.format, 'doc')
  assert.match(htmlRes.plainText, /Html Doc/)

  // Minimal DOCX without [Content_Types].xml / _rels to trigger mammoth error -> word/document.xml fallback
  const minimalDocx = zipSync({
    'word/document.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Fallback Title</w:t></w:r></w:p>' +
      '<w:p><w:r><w:t>Fallback Paragraph</w:t></w:r></w:p></w:body></w:document>'
    )
  })
  const docxRes = await inspectOfficeDocumentBytes(minimalDocx, 'docx')
  assert.equal(docxRes.format, 'docx')
  assert.match(docxRes.plainText, /Fallback Title/)
  assert.match(docxRes.plainText, /Fallback Paragraph/)
})
