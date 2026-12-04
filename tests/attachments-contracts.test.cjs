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

test('attachment path validation accepts arbitrary safe extensions and blocks traversal', () => {
  const { isSafeUploadRelativePath, isChatAttachment, summarizeAttachmentsForTitle } = load('src/shared/attachments.ts')
  assert.equal(isSafeUploadRelativePath('.zipply/uploads/12345678-1234-1234-1234-123456789012.ts'), true)
  assert.equal(isSafeUploadRelativePath('.zipply/uploads/12345678-1234-1234-1234-123456789012.sqlite3'), true)
  assert.equal(isSafeUploadRelativePath('.zipply/uploads/12345678-1234-1234-1234-123456789012'), true)
  assert.equal(isSafeUploadRelativePath('.zipply/uploads/12345678-1234-1234-1234-123456789012.png'), true)
  assert.equal(isSafeUploadRelativePath('../secret.txt'), false)
  assert.equal(isSafeUploadRelativePath('.zipply/uploads/../../x.png'), false)
  assert.equal(isSafeUploadRelativePath('.zipply/uploads/not-a-uuid.png'), false)

  assert.equal(isChatAttachment({
    id: 'att-1',
    name: 'archive.zip',
    path: '.zipply/uploads/12345678-1234-1234-1234-123456789012.zip',
    kind: 'archive',
    size: 420
  }), true)

  assert.equal(isChatAttachment({
    id: '',
    name: 'bad.zip',
    path: '.zipply/uploads/12345678-1234-1234-1234-123456789012.zip',
    kind: 'archive'
  }), false)

  assert.match(
    summarizeAttachmentsForTitle([
      { name: 'cat.png', kind: 'image' },
      { name: 'app.ts', kind: 'text' }
    ]),
    /cat\.png/
  )
})

test('chatValidation accepts messages with arbitrary attachments, segments, and empty text', () => {
  const { isValidChatSessions } = load('src/shared/chatValidation.ts')
  const valid = isValidChatSessions([{
    id: 'chat-1',
    title: 'Files',
    createdAt: 1,
    updatedAt: 2,
    messages: [{
      id: 'm1',
      role: 'user',
      content: '',
      attachments: [{
        id: 'att-1',
        name: 'schema.sqlite',
        path: '.zipply/uploads/12345678-1234-1234-1234-123456789012.sqlite',
        kind: 'sqlite',
        size: 1024
      }],
      segments: [
        { type: 'text', text: 'Проверь ' },
        { type: 'attachment', attachmentId: 'att-1' }
      ]
    }]
  }])
  assert.equal(valid, true)

  const legacyValid = isValidChatSessions([{
    id: 'chat-2',
    title: 'Legacy',
    createdAt: 1,
    updatedAt: 2,
    messages: [{
      id: 'm1',
      role: 'user',
      content: 'Look',
      attachments: [{
        name: 'photo.png',
        path: '.zipply/uploads/12345678-1234-1234-1234-123456789012.png'
      }]
    }]
  }])
  assert.equal(legacyValid, true)
})
