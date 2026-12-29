// Deterministic contract suite. No live model or user sessions.
// Usage: npm run test:harness -- --repeat=2 --variant=deferredTools
const path = require('node:path')
const { run } = require('node:test')
const { parseArgs } = require('node:util')

const { values } = parseArgs({ options: {
  repeat: { type: 'string', default: '1' },
  variant: { type: 'string', default: 'deferredTools' },
  json: { type: 'boolean', default: false }
} })
const repeat = Number(values.repeat)
if (!Number.isInteger(repeat) || repeat < 1 || repeat > 10) throw Error('Expected --repeat=1..10')
if (!values.variant.split(',').every(t => ['deferredTools', 'autoStages', 'aggregate'].includes(t))) {
  throw Error('Long task replay supports --variant=deferredTools,autoStages,aggregate or a subset.')
}

const contracts = [
  ...[1,2,3,4].map(i => ['L' + i, 'harness-long', 'L' + i + ' ']),
  ['M1','agent-review','three 512K compactions'],
  ['M2','harness-context','longGoal fits'],
  ['M3','harness-context','rules changed during approval'],
  ['M4','harness-context','413 after steering'],
  ['P1','harness-messages','phases and savedReplay preserve commentary without mixing into final, stream=false'],
  ['P2','harness-messages','Responses commentary and a read precede one final answer across two rounds and replay, stream=true'],
  ['P3','harness-messages','sameRound and nextRound'],
  ['P4','harness-messages','service message redaction'],
  ['F1','agent-reliability','HTTP 413 gets one local retry only'],
  ['F2','agent-review','interruption after writing but before publication'],
  ['F3','agent-review','a lost summary is recovered silently'],
  ['F4','harness-context','ordered duplicate-text steers'],
  ['T1','team-execution','revoking access during a worker model request'],
  ['T2','team-execution','solo and parallel-read deny worker creation'],
  ['T3','team-execution','one delegated edit is recorded with its owner'],
  ['T4','subagent-team','team messages stay in their team'],
  ['V1','harness-runtime','A3 B5: 5001 paths'],
  ['V2','check-specs','AgentRunner separates two real node test runs'],
  ['V3','mcp-tool-search','MCP admission filters read-only'],
  ['V4','harness-runtime','B6: four failing actions']
]

async function replay(variant, cases, iteration) {
  const files = [...new Set(cases.map(([,suite]) => path.resolve(__dirname, '../tests/' + suite + '.test.cjs')))]
  const rows = new Map(cases.map(([id,,name]) => [id, { variant, iteration, id, name, pass: false }]))
  const errors = []
  process.env.ZIPPLY_EVAL_VARIANT = variant
  const stream = run({ files, concurrency: 1, timeout: 90000,
    testNamePatterns: cases.map(([, ,name]) => new RegExp('^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))) })
  let last
  for await (const { type, data } of stream) {
    if (type === 'test:diagnostic' && data.message.startsWith('harness-metrics ')) {
      if (!last || !last.id.startsWith('L') || last.metrics) throw Error('Unexpected long-run metrics')
      last.metrics = JSON.parse(data.message.slice('harness-metrics '.length))
    }
    if (!['test:pass','test:fail'].includes(type)) continue
    const id = cases.find(([, ,prefix]) => data.name.startsWith(prefix))?.[0]
    if (type === 'test:fail') errors.push(data.name + ' ' + String(data.details.error?.cause ?? data.details.error))
    if (!id) continue
    last = rows.get(id)
    if (last.ms !== undefined) throw Error('Ambiguous case ' + id)
    last.name = data.name
    last.pass = type === 'test:pass' && !data.skip && !data.todo
    last.ms = Math.round(data.details.duration_ms)
  }
  for (const row of rows.values()) {
    if (row.id.startsWith('L') && !row.metrics) row.pass = false
    if (!row.pass) errors.push('Failed or missing: ' + row.id + ' ' + row.name)
  }
  if (errors.length) {
    console.error(errors.join('\n'))
    process.exitCode = 1
  }
  return [...rows.values()]
}

async function main() {
  const results = []
  const pairs = []
  for (let i = 1; i <= repeat; i++) {
    const baseline = await replay('baseline', contracts, i)
    const candidate = await replay(values.variant, contracts.slice(0,4), i)
    results.push(...baseline, ...candidate)
    candidate.forEach((updated, j) => {
      const current = baseline[j]
      pairs.push({ iteration: i, id: current.id, baseline: current.pass, candidate: updated.pass,
        tokensBefore: current.metrics?.usage.totalTokens, tokensAfter: updated.metrics?.usage.totalTokens,
        msBefore: current.ms, msAfter: updated.ms })
    })
  }
  const summary = {}
  for (const variant of ['baseline', values.variant]) {
    const selected = results.filter(r => r.variant === variant && r.id.startsWith('L'))
    const ms = selected.map(r => r.ms).sort((a,b) => a - b)
    const pass = selected.filter(r => r.pass).length
    summary[variant] = { pass, attempts: selected.length,
      medianMs: (ms[ms.length / 2 - 1] + ms[ms.length / 2]) / 2, p95Ms: ms[Math.ceil(ms.length * 0.95)-1],
      estimatedTokensPerSuccess: pass ? Math.round(selected.reduce((n,r) => n + (r.metrics?.usage.totalTokens ?? 0), 0) / pass) : null }
  }
  if (values.json) console.log(JSON.stringify({ results, pairs, summary }, null, 2))
  else {
    console.log('Offline contracts passed: ' + results.filter(r => r.pass && r.variant === 'baseline').length + '/' + (24 * repeat))
    console.table(pairs)
    console.table(summary)
    console.log('Scripted long tasks only. Times include fixture setup. Tokens are local estimates, not billed usage.')
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
