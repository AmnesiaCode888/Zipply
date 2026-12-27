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

test('ArchiveInspector lists entries and extracts single safe entry without traversal', () => {
  const { inspectZipArchiveBytes, readZipEntryBytes } = load('src/main/services/ArchiveInspector.ts')
  const archive = zipSync({
    'docs/readme.md': strToU8('# Hello ZIP'),
    'data/items.csv': strToU8('id,name\n1,Zipply\n')
  })
  const info = inspectZipArchiveBytes(archive)
  assert.equal(info.totalEntries, 2)
  assert.ok(info.entries.some(e => e.path === 'docs/readme.md' && e.ext === 'md'))

  const entry = readZipEntryBytes(archive, 'docs/readme.md')
  assert.equal(Buffer.from(entry.bytes).toString('utf8'), '# Hello ZIP')
  assert.equal(entry.name, 'readme.md')
  assert.throws(() => readZipEntryBytes(archive, '../secret.txt'), /Недопустимый/)
  assert.throws(() => readZipEntryBytes(archive, '/etc/passwd'), /Недопустимый/)
  assert.throws(() => readZipEntryBytes(archive, 'C:\\secret.txt'), /Недопустимый/)
  assert.throws(() => readZipEntryBytes(archive, 'docs\0readme.md'), /Недопустимый/)
  assert.throws(() => readZipEntryBytes(archive, 'missing.txt'), /не найден/)
})

test('ArchiveInspector enforces ZIP-bomb limits, single-entry maxBytes, and 2000-entry sort cap', () => {
  const { assertSafeZipArchive, inspectZipArchiveBytes, readZipEntryBytes } = load('src/main/services/ArchiveInspector.ts')

  const smallArchive = zipSync({
    'z-last.txt': strToU8('last'),
    'sub/': new Uint8Array(0),
    'a-first.txt': strToU8('1234567890')
  })
  const summary = assertSafeZipArchive(smallArchive)
  assert.equal(summary.totalEntries, 3)
  assert.equal(summary.totalUncompressed, 14)

  const listed = inspectZipArchiveBytes(smallArchive)
  assert.equal(listed.truncated, false)
  assert.equal(listed.entries[0].dir, true)
  assert.equal(listed.entries[0].name, 'sub')
  assert.equal(listed.entries[1].path, 'a-first.txt')
  assert.equal(listed.entries[2].path, 'z-last.txt')

  assert.throws(() => assertSafeZipArchive(smallArchive, { maxEntries: 2 }), /записей|лимит/i)
  assert.throws(() => assertSafeZipArchive(smallArchive, { maxTotalBytes: 10 }), /объём|лимит/i)
  assert.throws(() => readZipEntryBytes(smallArchive, 'a-first.txt', 5), /размер/i)
  assert.throws(() => readZipEntryBytes(smallArchive, 'sub/'), /Недопустимый/)

  const manyFiles = {}
  for (let i = 0; i < 2005; i++) {
    manyFiles[`file-${String(i).padStart(4, '0')}.txt`] = strToU8('x')
  }
  const bigListZip = zipSync(manyFiles)
  const capped = inspectZipArchiveBytes(bigListZip)
  assert.equal(capped.totalEntries, 2005)
  assert.equal(capped.truncated, true)
  assert.equal(capped.entries.length, 2000)
  assert.equal(capped.entries[0].path, 'file-0000.txt')
})

test('ExternalFileRegistry isolates opaque tokens per sender WebContents and caps at 32 per sender', () => {
  const { ExternalFileRegistry } = load('src/main/services/ExternalFileRegistry.ts')
  assert.equal(ExternalFileRegistry.MAX_PER_SENDER, 32)
  const reg = new ExternalFileRegistry()
  const docs = path.resolve('docs')
  const target = reg.register(10, path.join(docs, 'report.pdf'), 1200)
  assert.ok(target.token)
  assert.equal(target.name, 'report.pdf')
  assert.equal(target.size, 1200)
  assert.equal(reg.resolve(10, target.token), path.join(docs, 'report.pdf'))
  assert.throws(() => reg.resolve(99, target.token), /Внешний файл недоступен или сессия закрыта\./)
  reg.clearSender(10)
  assert.throws(() => reg.resolve(10, target.token), /Внешний файл недоступен или сессия закрыта\./)

  const tokens = []
  for (let i = 0; i < 33; i++) {
    tokens.push(reg.register(20, path.join(docs, `file-${i}.txt`), i).token)
  }
  assert.throws(() => reg.resolve(20, tokens[0]), /недоступен/)
  assert.equal(reg.resolve(20, tokens[1]), path.join(docs, 'file-1.txt'))
  assert.equal(reg.resolve(20, tokens[32]), path.join(docs, 'file-32.txt'))
  assert.throws(() => reg.register(20, path.join(docs, 'bad\0file.txt'), 10), /Некорректный путь/)
})

test('ArchiveInspector safeUnzipSelected aborts when actual inflated bytes exceed maxTotalBytes even if header originalSize is spoofed', () => {
  const { safeUnzipSelected } = load('src/main/services/ArchiveInspector.ts')
  assert.equal(typeof safeUnzipSelected, 'function')
  const payload = strToU8('A'.repeat(256))
  const archive = zipSync({ 'payload.txt': payload })
  // Spoof originalSize (uncompressed size) to 0 in both local file header and central directory
  const buf = Buffer.from(archive)
  // Local file header signature 0x04034b50 -> uncompressed size at offset +22 (4 bytes)
  const lfhIdx = buf.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]))
  assert.ok(lfhIdx >= 0)
  buf.writeUInt32LE(0, lfhIdx + 22)
  // Central directory header signature 0x02014b50 -> uncompressed size at offset +24 (4 bytes)
  const cdhIdx = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  assert.ok(cdhIdx >= 0)
  buf.writeUInt32LE(0, cdhIdx + 24)

  assert.throws(
    () => safeUnzipSelected(new Uint8Array(buf), name => name === 'payload.txt', { maxTotalBytes: 64 }),
    /превышает допустимый|лимит|размер/i
  )
})
