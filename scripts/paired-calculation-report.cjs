// Standalone A/B. The two sides of each pair have the same autoStages setting.
// The system rule is the only intervention. No changes to the task or result.
const { cases, loadRuns, checkRuns, sum, money } = require('./paired-metrics.cjs')
const tasks = [cases.find(t => t.id === 'ledger'), ...require('./paired-calculations.cjs')]
const rule = 'Before saving computed results, check each step against the input constraints and independently reconcile totals. A valid file alone cannot confirm the calculation.'
const repeats = 8
const stages = rep => Math.floor(rep / 2) % 2 === 1

function setHint(messages, enabled) {
  const section = '</verification_and_honesty>'
  const prefix = messages[0]
  if (!['system', 'developer'].includes(prefix?.role) || typeof prefix.content !== 'string' ||
      prefix.content.split(section).length !== 2) throw Error('Expected one verification section')
  prefix.content = prefix.content.replace(rule + '\n', '')
  if (prefix.content.includes(rule)) throw Error('Duplicate calculation rule')
  if (enabled) prefix.content = prefix.content.replace(section, rule + '\n' + section)
}

function analyze(rows) {
  const runs = checkRuns(rows, tasks, repeats, false, 'calculationHint')
  if (!runs[0].agentDigest || runs.some(r => r.autoStages !== stages(r.rep) || r.rule !== rule)) {
    throw Error('Wrong build, mode or calculation rule')
  }
  const lines = [
    '| Задача | Пар | Успех | Диск | Раунды | Запросы | Цена, $ | Только без подсказки | Только с подсказкой |',
    '|---|---|---|---|---|---|---|---|---|'
  ]
  for (const id of [...tasks.map(t => t.id), 'Всего']) {
    const group = runs.filter(r => id === 'Всего' || r.id === id)
    const a = group.filter(r => !r.calculationHint)
    const b = group.filter(r => r.calculationHint)
    const stat = k => [a,b].map(rs => k === 'cost' ? money(sum(rs,r => r.cost)) : sum(rs,r => r[k])).join(' → ')
    const only = (x,y) => x.filter((r,i) => r.pass && !y[i].pass).length
    lines.push('| ' + [id,a.length,...['pass','valid','rounds','api','cost'].map(stat),only(a,b),only(b,a)].join(' | ') + ' |')
  }
  return lines.join('\n')
}

if (require.main === module) console.log(analyze(loadRuns(process.argv[2])))
module.exports = { tasks, repeats, rule, stages, setHint, analyze }
