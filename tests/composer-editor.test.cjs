const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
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

test('buildContextualModelParts binds inline chips to their exact text positions and appends unreferenced tray files', () => {
  const { buildContextualModelParts, segmentsToPlainText, segmentsToPromptText } = load('src/renderer/src/composer-segments.ts')

  const img1 = {
    id: 'a1',
    name: 'before.png',
    path: '.zipply/uploads/11111111-1111-1111-1111-111111111111.png',
    kind: 'image',
    mime: 'image/png',
    size: 1200
  }
  const doc1 = {
    id: 'a2',
    name: 'spec.pdf',
    path: '.zipply/uploads/22222222-2222-2222-2222-222222222222.pdf',
    kind: 'document',
    size: 4500
  }
  const trayOnlyImg = {
    id: 'a3',
    name: 'extra.jpg',
    path: '.zipply/uploads/33333333-3333-3333-3333-333333333333.jpg',
    kind: 'image',
    mime: 'image/jpeg',
    size: 800
  }

  const segments = [
    { type: 'text', text: 'Сравни ' },
    { type: 'attachment', attachmentId: 'a1' },
    { type: 'text', text: ' с ' },
    { type: 'attachment', attachmentId: 'a2' },
    { type: 'text', text: ' и ещё раз посмотри ' },
    { type: 'attachment', attachmentId: 'a2' }
  ]
  const attachments = [img1, doc1, trayOnlyImg]

  const parts = buildContextualModelParts(segments, attachments)
  assert.equal(parts[0].type, 'text')
  assert.match(parts[0].text, /^Сравни \[Вложение-фото #1: "before\.png"/)
  assert.equal(parts[1].type, 'image_url')
  assert.equal(parts[1].image_url.url, `zipply-upload:${img1.path}`)
  assert.equal(parts[2].type, 'text')
  assert.match(parts[2].text, /с \[Вложение-файл #2: "spec\.pdf"/)
  assert.equal(parts[3].type, 'text')
  assert.equal(parts[3].text, `zipply-document:${doc1.path}`)

  // Second mention of spec.pdf should NOT duplicate zipply-document:... body ref
  const docBodyParts = parts.filter(p => p.type === 'text' && p.text.startsWith('zipply-document:'))
  assert.equal(docBodyParts.length, 1)
  assert.equal(docBodyParts[0].text, `zipply-document:${doc1.path}`)

  // Unreferenced tray image appears at the end
  const lastImage = parts.filter(p => p.type === 'image_url').pop()
  assert.equal(lastImage.image_url.url, `zipply-upload:${trayOnlyImg.path}`)

  const plain = segmentsToPlainText(segments, attachments)
  assert.match(plain, /Сравни \[before\.png\] с \[spec\.pdf\]/)

  const emptyTextPrompt = segmentsToPromptText([], [img1])
  assert.match(emptyTextPrompt, /before\.png/)
})
