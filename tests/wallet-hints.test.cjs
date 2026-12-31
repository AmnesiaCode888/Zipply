const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const { runInNewContext } = require('node:vm')

function load(file, context = {}) {
  const { outputFiles } = buildSync({ entryPoints: [file], format: 'cjs', write: false })
  const module = { exports: {} }
  runInNewContext(outputFiles[0].text, { module, ...context })
  return module.exports
}

test('wallet warnings depend only on available money and response size', () => {
  const { modelAdvice } = load('src/shared/modelQuote.ts')
  const quote = { wallet: 3e9, cash: 5e9, minWallet: 2e9, minimum: 2e9, total: 3e9, included: false, hasPlan: false }
  assert.equal(modelAdvice(quote, false), '')
  assert.equal(modelAdvice({ ...quote, cash: 1 }), 'Недостаточно средств на балансе.')
  assert.equal(modelAdvice({ ...quote, cash: 0, hasWalletBalance: true }), 'Недостаточно средств на балансе.')
  assert.equal(modelAdvice({ ...quote, cash: 0, hasWalletBalance: false }), 'Баланс закончился.')
  assert.equal(modelAdvice({ ...quote, cash: 0, included: true }), 'Лимит исчерпан.')
  assert.equal(modelAdvice({ ...quote, cash: 0, decision: 'busy' }), '')
  assert.equal(modelAdvice({ ...quote, cash: 2e9 }), '')
})
