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

test('ReadFileTool reads zip archives, sqlite databases, bmp images, and uploaded files in .zipply/uploads', async () => {
  const { ReadFileTool } = load('src/main/agent/tools/ReadFileTool.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  const { createAttachmentResolutionMap, AttachmentResolver } = load('src/main/agent/core/AttachmentResolver.ts')
  const { saveAttachment } = load('src/main/services/DocumentUploads.ts')

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-read-att-'))
  try {
    const board = new Blackboard()
    const meta = createAttachmentResolutionMap()
    board.setArtifact('config', { workspacePath: dir, accessMode: 'automatic' })
    board.setArtifact('attachmentMeta', meta)
    const tool = new ReadFileTool()

    // ZIP archive inside workspace
    const zipBytes = zipSync({ 'hello.txt': strToU8('world'), 'src/app.ts': strToU8('export {}') })
    await fs.writeFile(path.join(dir, 'pack.zip'), zipBytes)
    const zipRes = await tool.execute(JSON.stringify({ path: 'pack.zip' }), board)
    assert.equal(zipRes.success, true)
    assert.match(zipRes.formattedContent, /hello\.txt/)
    assert.match(zipRes.formattedContent, /src\/app\.ts/)

    // SQLite database inside workspace
    const initSqlJs = require('sql.js')
    const SQL = await initSqlJs({ locateFile: f => require.resolve(`sql.js/dist/${f}`) })
    const db = new SQL.Database()
    db.run('CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT); INSERT INTO notes (title) VALUES ("alpha");')
    const sqliteBytes = Buffer.from(db.export())
    db.close()
    await fs.writeFile(path.join(dir, 'data.sqlite'), sqliteBytes)
    const dbRes = await tool.execute(JSON.stringify({ path: 'data.sqlite' }), board)
    assert.equal(dbRes.success, true)
    assert.match(dbRes.formattedContent, /notes/)
    assert.match(dbRes.formattedContent, /alpha/)

    // Uploaded code & SQLite files inside .zipply/uploads
    const uploadedPy = await saveAttachment(dir, 'notes.py', Buffer.from('print("ok")\n'))
    const uploadRead = await tool.execute(JSON.stringify({ path: uploadedPy.path }), board)
    assert.equal(uploadRead.success, true)
    assert.match(uploadRead.formattedContent, /print\("ok"\)/)

    // AttachmentResolver resolves zipply-document for code and sqlite
    const uploadedDb = await saveAttachment(dir, 'upload.db', sqliteBytes)
    const resolved = await AttachmentResolver.resolveMessages([
      {
        role: 'user',
        content: [
          { type: 'text', text: `zipply-document:${uploadedPy.path}` },
          { type: 'text', text: `zipply-document:${uploadedDb.path}` }
        ]
      }
    ], dir, meta)
    assert.match(resolved.texts.get(`zipply-document:${uploadedPy.path}`), /print\("ok"\)/)
    assert.match(resolved.texts.get(`zipply-document:${uploadedDb.path}`), /notes/)

    // BMP image inside workspace (1x1 BMP)
    const bmpBytes = Buffer.from(
      '424d3a000000000000003600000028000000010000000100000001001800000000000400000000000000000000000000000000000000ffffff00',
      'hex'
    )
    await fs.writeFile(path.join(dir, 'pixel.bmp'), bmpBytes)
    const bmpRes = await tool.execute(JSON.stringify({ path: 'pixel.bmp' }), board)
    assert.equal(bmpRes.success, true)
    assert.deepEqual(bmpRes.images, ['pixel.bmp'])
    assert.equal(bmpRes.data.filePath, 'pixel.bmp')
    await fs.writeFile(path.join(dir, 'second.bmp'), bmpBytes)
    const mixed = await tool.execute(JSON.stringify({ paths: ['pixel.bmp', uploadedPy.path, 'missing.png', 'second.bmp'] }), board)
    assert.deepEqual(mixed.data.imagePaths, ['pixel.bmp', 'second.bmp'])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
