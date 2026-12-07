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

test('resolveUserMediaLayout caps grid at 4 tiles, computes overflow count, and clamps single-image aspect ratios', () => {
  const { resolveUserMediaLayout, clampSingleMediaAspectRatio } = load('src/renderer/src/user-attachment-layout.ts')

  assert.equal(clampSingleMediaAspectRatio(574, 470), 574 / 470)
  assert.equal(clampSingleMediaAspectRatio(1000, 100), 2.2)
  assert.equal(clampSingleMediaAspectRatio(100, 1000), 0.75)
  assert.equal(clampSingleMediaAspectRatio(0, 100), undefined)
  assert.equal(clampSingleMediaAspectRatio(undefined, 100), undefined)

  const single = resolveUserMediaLayout([{ width: 574, height: 470 }])
  assert.deepEqual(single, {
    visibleCount: 1,
    overflowCount: 0,
    totalCount: 1,
    singleAspectRatio: 574 / 470
  })

  const two = resolveUserMediaLayout([{ width: 400, height: 300 }, { width: 400, height: 300 }])
  assert.deepEqual(two, {
    visibleCount: 2,
    overflowCount: 0,
    totalCount: 2,
    singleAspectRatio: undefined
  })

  const four = resolveUserMediaLayout([{}, {}, {}, {}])
  assert.deepEqual(four, {
    visibleCount: 4,
    overflowCount: 0,
    totalCount: 4,
    singleAspectRatio: undefined
  })

  const five = resolveUserMediaLayout([{}, {}, {}, {}, {}])
  assert.deepEqual(five, {
    visibleCount: 4,
    overflowCount: 1,
    totalCount: 5,
    singleAspectRatio: undefined
  })

  const twelve = resolveUserMediaLayout(Array.from({ length: 12 }, () => ({})))
  assert.deepEqual(twelve, {
    visibleCount: 4,
    overflowCount: 8,
    totalCount: 12,
    singleAspectRatio: undefined
  })
})

test('resolveUserFilesLayout collapses 4+ files after 3 visible items with Russian plural labels', () => {
  const { resolveUserFilesLayout, formatExtraFilesLabel } = load('src/renderer/src/user-attachment-layout.ts')

  assert.equal(formatExtraFilesLabel(1), 'Ещё 1 файл')
  assert.equal(formatExtraFilesLabel(2), 'Ещё 2 файла')
  assert.equal(formatExtraFilesLabel(5), 'Ещё 5 файлов')
  assert.equal(formatExtraFilesLabel(11), 'Ещё 11 файлов')
  assert.equal(formatExtraFilesLabel(21), 'Ещё 21 файл')

  assert.deepEqual(resolveUserFilesLayout(2), {
    visibleCount: 2,
    hiddenCount: 0,
    collapsible: false,
    expandLabel: ''
  })

  assert.deepEqual(resolveUserFilesLayout(3), {
    visibleCount: 3,
    hiddenCount: 0,
    collapsible: false,
    expandLabel: ''
  })

  assert.deepEqual(resolveUserFilesLayout(4), {
    visibleCount: 3,
    hiddenCount: 1,
    collapsible: true,
    expandLabel: 'Ещё 1 файл'
  })

  assert.deepEqual(resolveUserFilesLayout(8), {
    visibleCount: 3,
    hiddenCount: 5,
    collapsible: true,
    expandLabel: 'Ещё 5 файлов'
  })
})
