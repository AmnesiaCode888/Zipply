const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { tasks, repeats, stages, rule, setHint, analyze } = require('../scripts/paired-calculation-report.cjs')
const { measure, checkRuns, pairedTrials } = require('../scripts/paired-metrics.cjs')

test('a calculations trial adds a single rule only to the verification section and is reversible', () => {
  const request = [
    { role: 'system', content: '<verification_and_honesty>\nCheck the result.\n</verification_and_honesty>' },
    ...tasks[0].history
  ]
  const copy = structuredClone(request)
  setHint(copy, false)
  assert.deepEqual(copy, request)
  setHint(copy, true)
  setHint(copy, true)
  assert.equal(copy[0].content.split(rule).length, 2)
  assert.deepEqual(copy.slice(1), request.slice(1))
  setHint(copy, false)
  assert.deepEqual(copy, request)
  assert.throws(() => setHint([request[1]], true))
  assert.throws(() => setHint([{ role: 'system', content: 'No section.' }], true))
})

test('calculation matches keep the same autoStages setting and balance order within each setting', () => {
  const rows = []
  for (const { task: t, rep, sides } of pairedTrials(tasks, repeats)) {
    const input = createHash('sha256').update(JSON.stringify([t.history, t.files])).digest('hex')
    for (const calculationHint of sides) rows.push(measure({
      id: t.id, rep, input, autoStages: stages(rep), calculationHint, rule, agentDigest: 'same-build',
      diff: {}, commits: 1, answer: 'Done.', reason: 'completed', outcome: 'answered', pass: true,
      requests: [{ n: rows.length+1, errors: [], actions: [], model: 'deepseek/deepseek-v4.1-flash-1214', cost: 0.001 }]
    }))
  }
  for (const t of tasks) for (const flag of [false, true]) {
    const first = rows.filter((r,i) => !(i % 2) && r.id === t.id && r.autoStages === flag)
    assert.equal(first.length, repeats / 2)
    assert.equal(first.filter(r => r.calculationHint).length, first.length / 2)
  }
  assert.match(analyze(rows), /Всего \| 24 \| 24 → 24/)
  assert.throws(() => checkRuns(rows, tasks, repeats))
  rows[0].autoStages = !rows[0].autoStages
  assert.throws(() => analyze(rows))
  rows[0].autoStages = !rows[0].autoStages
  rows[0].rule = 'advice changed'
  assert.throws(() => analyze(rows))
})
