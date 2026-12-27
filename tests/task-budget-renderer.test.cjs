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

test('interactive task cap is opt-in, persists explicit $1 and clears only through reset', () => {
  const settings = new Map()
  const key = 'zipply.taskBudgetCents'
  const window = new EventTarget()
  const { mountTaskBudget, taskBudgetCents, taskBudgetNano, TASK_BUDGET_CHANGED } =
    load('src/renderer/src/task-budget.ts', {
      window, Event,
      localStorage: {
        getItem: k => settings.get(k) ?? null,
        setItem: (k, v) => settings.set(k, v),
        removeItem: k => settings.delete(k)
      }
    })
  const field = {
    get valueAsNumber() { return Number(this.value) },
    reportValidity() { return this.valueAsNumber >= 0.01 && this.valueAsNumber <= 10 }
  }
  const reset = {}
  const panel = { querySelector: id => ({ '#settings-task-budget': field, '#settings-task-budget-reset': reset })[id] }
  const changes = []
  window.addEventListener(TASK_BUDGET_CHANGED, () => changes.push(taskBudgetCents()))
  mountTaskBudget(panel)
  assert.equal(taskBudgetCents(), null)
  assert.equal(taskBudgetNano(), null)
  assert.equal(field.value, '')
  assert.equal(reset.hidden, true)

  for (const invalid of ['0', 'NaN', '1001']) {
    settings.set(key, invalid)
    assert.equal(taskBudgetCents(), 100)
  }
  settings.set(key, '100')
  mountTaskBudget(panel)
  assert.equal(field.value, '1.00')
  assert.equal(taskBudgetNano(), 1e9)
  assert.equal(reset.hidden, false)
  for (const invalid of ['', '0', '11']) {
    field.value = invalid
    field.onchange()
    assert.equal(field.value, '1.00')
    assert.equal(taskBudgetCents(), 100)
  }

  reset.onclick()
  assert.equal(settings.has(key), false)
  assert.equal(taskBudgetCents(), null)
  assert.equal(reset.hidden, true)
  for (const value of ['0.01', '2.30', '10.00']) {
    field.value = value
    field.onchange()
    assert.equal(field.value, value)
    assert.equal(reset.hidden, false)
  }
  assert.deepEqual(changes, [null, 1, 230, 1000])
  assert.equal(settings.get(key), '1000')
})

test('no cap removes task warnings but still warns about insufficient wallet funds', () => {
  const { modelAdvice } = load('src/shared/modelQuote.ts')
  const quote = { wallet: 3e9, cash: 5e9, minWallet: 2e9, minimum: 2e9, total: 3e9, included: false, hasPlan: false }
  assert.equal(modelAdvice(quote, null, false), '')
  assert.match(modelAdvice(quote, 1e9, false), /лимит задачи/)
  assert.match(modelAdvice({ ...quote, cash: 1e9 }, null, false), /средств не хватит/)
  assert.match(modelAdvice({ ...quote, cash: 2e9 }, null, false), /длинный ответ/)
})
