const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function loadBudget() {
  const file = path.resolve('src/main/agent/core/RunBudget.ts')
  const built = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const mod = new Module(file, module)
  mod.filename = file
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, file)
  return mod.exports
}

test('RunBudget enforces hard per-child token cap and frees unspent reserve on release', () => {
  const { RunBudget } = loadBudget()
  const parent = new RunBudget({ maxTokens: 10_000 })
  const first = parent.tryReserveChild(2_000, 1_500)
  assert.ok(first)
  assert.equal(first.budget.getOwnLimitTokens(), 1_500)
  assert.equal(parent.remainingTokens(), 8_000)

  first.budget.recordUsage({ promptTokens: 900, completionTokens: 600, totalTokens: 1_500, complete: true })
  assert.equal(first.budget.isOwnTokenLimitExceeded(), true)
  assert.equal(first.budget.isTokenLimitExceeded(), true)
  assert.equal(parent.isTokenLimitExceeded(), false)
  assert.equal(parent.remainingTokens(), 8_000)

  first.release()
  assert.equal(parent.remainingTokens(), 8_500)
  assert.deepEqual(parent.getTreeUsage(), { promptTokens: 900, completionTokens: 600, totalTokens: 1_500,
    childTokens: 1_500, complete: true })
})

test('RunBudget enforces child hard cap even when parent has no total limit and tracks estimated usage', () => {
  const { RunBudget } = loadBudget()
  const parent = new RunBudget({})
  const child = parent.tryReserveChild(undefined, 500)
  assert.ok(child)
  assert.equal(child.budget.getOwnLimitTokens(), 500)

  child.budget.recordUsage(undefined, { promptTokens: 400, completionTokens: 120, totalTokens: 520, complete: false })
  assert.equal(child.budget.isTokenLimitExceeded(), true)
  const usage = child.budget.getDisplayUsage()
  assert.equal(usage.estimated, true)
  assert.equal(usage.totalTokens, 520)
  assert.equal(usage.complete, false)
  assert.equal(parent.getTreeUsage().estimated, true)
})

test('RunBudget aggregates reasoningTokens and computes cacheHitRate across parent and children', () => {
  const { RunBudget } = loadBudget()
  const parent = new RunBudget({ maxTokens: 50_000 })
  parent.recordUsage({ promptTokens: 1000, cachedTokens: 750, completionTokens: 200, reasoningTokens: 80, totalTokens: 1200, complete: true })
  const child = parent.tryReserveChild(10_000, 10_000)
  child.budget.recordUsage({ promptTokens: 1000, cachedTokens: 250, completionTokens: 100, reasoningTokens: 40, totalTokens: 1100, complete: true })
  child.release()

  const tree = parent.getTreeUsage()
  assert.equal(tree.cachedTokens, 1000)
  assert.equal(tree.reasoningTokens, 120)
  assert.equal(tree.cacheHitRate, 0.5)
  assert.equal(child.budget.getUsage().cacheHitRate, 0.25)
})
