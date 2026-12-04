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

test('draft store isolates unsent attachments and inline chips per chat session', () => {
  const { createComposerDraftStore } = load('src/renderer/src/composer-segments.ts')
  const store = createComposerDraftStore()

  store.save('chat-1', {
    segments: [{ type: 'text', text: 'Проверь ' }, { type: 'attachment', attachmentId: 'att-1' }],
    items: [{ id: 'att-1', name: 'a.png', kind: 'image', status: 'ready' }]
  })

  assert.equal(store.take('chat-2'), undefined)
  const restored = store.take('chat-1')
  assert.equal(restored.items.length, 1)
  assert.equal(restored.segments.length, 2)
  assert.equal(store.take('chat-1'), undefined)
})

test('applyVoiceSegmentInsertion preserves inline chips before and after voice transcript', () => {
  const { applyVoiceSegmentInsertion } = load('src/renderer/src/composer-segments.ts')
  const prefix = [{ type: 'text', text: 'Глянь' }, { type: 'attachment', attachmentId: 'a1' }]
  const suffix = [{ type: 'attachment', attachmentId: 'a2' }, { type: 'text', text: 'пожалуйста' }]

  const next = applyVoiceSegmentInsertion(prefix, suffix, 'и сравни с')
  assert.deepEqual(next, [
    { type: 'text', text: 'Глянь' },
    { type: 'attachment', attachmentId: 'a1' },
    { type: 'text', text: ' и сравни с ' },
    { type: 'attachment', attachmentId: 'a2' },
    { type: 'text', text: 'пожалуйста' }
  ])
})
