const { test } = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const { setTimeout: delay } = require('node:timers/promises')
const { buildSync } = require('esbuild')
const file = path.resolve('src/main/services/FolderWatcher.ts')
const mod = new Module(file,module)
mod._compile(buildSync({entryPoints:[file],bundle:true,format:'cjs',platform:'node',write:false}).outputFiles[0].text,file)
const { FolderWatcher } = mod.exports

test('file watcher reattaches after errors and rescans when only a nonrecursive watcher is available', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'zipply-watch-'))
  let recursive = true
  const created = []
  const notices = []
  const modes = []
  const watcher = new FolderWatcher({ healthIntervalMs: 15, notifyDebounceMs: 1, watchDirectory: (_, options) => {
    if (typeof options !== 'function' && !recursive) throw Error('unsupported')
    const watch = new EventEmitter()
    watch.close = () => {}
    created.push(watch)
    return watch
  } })
  t.after(async () => { watcher.closeAll(); await fs.rm(dir,{recursive:true,force:true}) })
  watcher.watch(dir,(_, paths, mode) => { notices.push(paths); modes.push(mode) })
  recursive = false
  created[0].emit('error',Error('disconnected'))
  for (let i=0;i<50 && (created.length < 2 || notices.length < 2);i++) await delay(10)
  assert.equal(created.length,2)
  assert.ok(notices.length >= 2)
  assert.deepEqual(notices[0],[])
  assert.equal(modes.at(-1), 'polling')
  created[1].emit('error', Error('offline'))
  recursive = true
  for (let i=0;i<50 && modes.at(-1) !== 'live';i++) await delay(10)
  assert.equal(modes.at(-1), 'live')
})
