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

const VALID_PATH_IMG = '.zipply/uploads/11111111-1111-1111-1111-111111111111.png'
const VALID_PATH_DOC = '.zipply/uploads/22222222-2222-2222-2222-222222222222.pdf'

test('normalizeUserEntryPayload preserves attachments-only messages and JSON dataset round-trips', () => {
  const { normalizeUserEntryPayload, toPersistedUserFields } = load('src/renderer/src/composer-segments.ts')
  const attachments = [
    { id: 'img-1', name: 'shot.png', path: VALID_PATH_IMG, kind: 'image', mime: 'image/png', size: 2048 },
    { id: 'doc-1', name: 'spec.pdf', path: VALID_PATH_DOC, kind: 'document', mime: 'application/pdf', size: 8192 }
  ]
  const segments = [
    { type: 'text', text: 'Проверь ' },
    { type: 'attachment', attachmentId: 'img-1' },
    { type: 'attachment', attachmentId: 'missing-id' }
  ]

  const emptyTextPayload = normalizeUserEntryPayload({
    content: '',
    rawAttachmentsJson: JSON.stringify([attachments[0]])
  })
  assert.equal(emptyTextPayload.hasContentOrAttachments, true)
  assert.equal(emptyTextPayload.text, '')
  assert.equal(emptyTextPayload.attachments.length, 1)

  const rich = normalizeUserEntryPayload({
    content: 'Проверь [shot.png]',
    rawAttachmentsJson: JSON.stringify(attachments),
    rawSegmentsJson: JSON.stringify(segments)
  })
  assert.equal(rich.attachments.length, 2)
  assert.deepEqual(rich.segments, [
    { type: 'text', text: 'Проверь ' },
    { type: 'attachment', attachmentId: 'img-1' }
  ])

  const persisted = toPersistedUserFields(rich)
  assert.equal(persisted.content, 'Проверь [shot.png]')
  assert.equal(persisted.attachments.length, 2)
  assert.equal(persisted.segments.length, 2)

  const plainPersisted = toPersistedUserFields(normalizeUserEntryPayload({ content: 'Обычный текст' }))
  assert.deepEqual(plainPersisted, { content: 'Обычный текст' })
})

test('normalizeUserEntryPayload upgrades legacy persisted attachments', () => {
  const { normalizeUserEntryPayload } = load('src/renderer/src/composer-segments.ts')
  const parsed = normalizeUserEntryPayload({
    content: 'Старое вложение',
    attachments: [{ name: 'old.png', path: VALID_PATH_IMG }]
  })
  assert.equal(parsed.attachments.length, 1)
  assert.equal(parsed.attachments[0].kind, 'image')
  assert.equal(parsed.attachments[0].path, VALID_PATH_IMG)
  assert.ok(parsed.attachments[0].id)
})

test('resolveUserEntryCopyText preserves inline chips and tray-only attachments', () => {
  const { resolveUserEntryCopyText } = load('src/renderer/src/composer-segments.ts')
  const img = { id: 'a1', name: 'pic.png', path: VALID_PATH_IMG, kind: 'image' }
  const doc = { id: 'a2', name: 'notes.pdf', path: VALID_PATH_DOC, kind: 'document' }

  assert.equal(resolveUserEntryCopyText({ rawText: 'Привет мир' }), 'Привет мир')
  assert.equal(
    resolveUserEntryCopyText({
      rawText: 'Смотри',
      attachments: [img, doc],
      segments: [{ type: 'text', text: 'Смотри ' }, { type: 'attachment', attachmentId: 'a1' }]
    }),
    'Смотри [pic.png] [Файл: notes.pdf]'
  )
  assert.equal(
    resolveUserEntryCopyText({ rawText: '', attachments: [img] }),
    '[Фото: pic.png]'
  )
})

test('buildRestoredComposerDraft reconstructs ready items, cached preview URLs, and segments for revert', () => {
  const { buildRestoredComposerDraft, normalizeUserEntryPayload } = load('src/renderer/src/composer-segments.ts')
  const img = { id: 'img-1', name: 'shot.png', path: VALID_PATH_IMG, kind: 'image', mime: 'image/png', size: 120 }
  const previewUrls = new Map([[VALID_PATH_IMG, 'blob:https://app/preview-1']])

  const restored = buildRestoredComposerDraft({
    rawText: 'Поправь [shot.png]',
    attachments: [img],
    segments: [{ type: 'text', text: 'Поправь ' }, { type: 'attachment', attachmentId: 'img-1' }],
    previewUrls
  })
  assert.equal(restored.items.length, 1)
  assert.equal(restored.items[0].status, 'ready')
  assert.equal(restored.items[0].previewUrl, 'blob:https://app/preview-1')
  assert.deepEqual(restored.segments, [
    { type: 'text', text: 'Поправь ' },
    { type: 'attachment', attachmentId: 'img-1' }
  ])

  const plainRestored = buildRestoredComposerDraft({ rawText: 'Только текст' })
  assert.deepEqual(plainRestored, {
    items: [],
    segments: [{ type: 'text', text: 'Только текст' }]
  })

  const demoImg = { id: 'demo-1', name: 'clipboard.png', path: 'demo://demo-1', kind: 'image', mime: 'image/png' }
  const demoParsed = normalizeUserEntryPayload({
    content: 'Глянь [clipboard.png]',
    rawAttachmentsJson: JSON.stringify([demoImg]),
    rawSegmentsJson: JSON.stringify([{ type: 'text', text: 'Глянь ' }, { type: 'attachment', attachmentId: 'demo-1' }])
  })
  assert.equal(demoParsed.attachments.length, 1)
  const demoDraft = buildRestoredComposerDraft({
    rawText: demoParsed.text,
    attachments: demoParsed.attachments,
    segments: demoParsed.segments,
    previewUrls: new Map([['demo://demo-1', 'blob:https://app/demo-preview']])
  })
  assert.equal(demoDraft.items[0].previewUrl, 'blob:https://app/demo-preview')
})
