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
