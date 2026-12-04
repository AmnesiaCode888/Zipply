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

test('lightbox viewport controller clamps zoom, pans only when zoomed, and navigates items', () => {
  const { createLightboxViewportController } = load('src/renderer/src/attachment-viewer.ts')
  const ctrl = createLightboxViewportController(3, 1)
  assert.equal(ctrl.getState().index, 1)
  assert.equal(ctrl.getState().fitMode, true)
  assert.equal(ctrl.getState().zoom, 1)

  ctrl.panBy(20, 30)
  assert.equal(ctrl.getState().panX, 0)
  assert.equal(ctrl.getState().panY, 0)

  ctrl.zoomBy(2)
  assert.equal(ctrl.getState().fitMode, false)
  assert.equal(ctrl.getState().zoom, 2)

  ctrl.panBy(24, -12)
  assert.equal(ctrl.getState().panX, 24)
  assert.equal(ctrl.getState().panY, -12)

  ctrl.setZoom(100)
  assert.equal(ctrl.getState().zoom, 6)
  ctrl.setZoom(0.01)
  assert.equal(ctrl.getState().zoom, 0.25)

  ctrl.next()
  assert.equal(ctrl.getState().index, 2)
  assert.equal(ctrl.getState().fitMode, true)
  ctrl.next()
  assert.equal(ctrl.getState().index, 0)
  ctrl.prev()
  assert.equal(ctrl.getState().index, 2)
})
