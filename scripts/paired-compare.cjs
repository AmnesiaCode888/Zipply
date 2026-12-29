// Offline comparison. Arguments: baseline directory, candidate directory, [--diagnostic].
const { loadRuns, sum, pct, money, cases, checkRuns } = require('./paired-metrics.cjs')
const diagnostic = process.argv.includes('--diagnostic')
const tasks = cases.filter(t => !diagnostic || ['edit', 'join', 'inherit', 'fleet'].includes(t.id))
const repeats = diagnostic ? 1 : 2
const checkedSeries = dir => checkRuns(loadRuns(dir), tasks, repeats)

const baseline = checkedSeries(process.argv[2])
const candidate = checkedSeries(process.argv[3])
const group = (series, mode) => series.filter(r => r.autoStages === mode)
const groups = [false, true].flatMap(b => [group(baseline, b), group(candidate, b)])
function table(head, rows) {
  console.log('| ' + head.join(' | ') + ' |')
  console.log('|' + head.map(() => '---').join('|') + '|')
  for (const row of rows) console.log('| ' + row.join(' | ') + ' |')
  console.log()
}

const metrics = {
  'Строгий успех': 'pass',
  'Эталон и ответ': 'delivered',
  'Оба критерия и подтверждённое завершение': r => r.pass && r.delivered && ['answered','verified'].includes(r.outcome),
  'Финальные ответы с taskOutcome=unverified': r => r.commits && r.outcome === 'unverified',
  'Правильный диск в задачах с правкой': 'changes',
  'Основные раунды': 'rounds',
  'Сжатия': r => r.api - r.rounds,
  'Все запросы': 'api',
  'Только управление': 'control',
  'Только update_plan': 'plan',
  'Только stage_message': 'status',
  'Управление после последнего действия': 'tail',
  'Повторные чтения': 'repeated',
  'Повторные вызовы правки сверх числа целевых файлов': r => {
    const t = tasks.find(t => t.id === r.id)
    const needed = Object.keys(t.files).filter(f => t.files[f] !== t.expected[f]).length
    return Math.max(0, sum(r.requests, q => q.actions.filter(a => a.name === 'edit_file').length) - needed)
  },
  'Ошибки инструментов': 'errors',
  'Вызовы вне стенда': 'blocked',
  'Отброшенные черновики': 'discard',
  'Нет финального ответа': r => !r.commits,
  'Лимит раундов': r => r.reason === 'limit_rounds',
  'Нет прогресса': r => r.reason === 'no_progress',
  'Незавершённый план или ответ': r => r.reason === 'incomplete',
  'Ошибка запуска или транспорта': r => r.reason === 'error',
  'Входные токены': 'inputTokens',
  'Кешированные токены': 'cache',
  'Выходные токены': 'outputTokens'
}
const count = r => r.pass
const rows = Object.entries(metrics).map(([name, metric]) =>
  [name, ...groups.map(g => sum(g, typeof metric === 'function' ? metric : r => r[metric]))])
for (const p of [.5, .95]) {
  rows.push(['Раунды p' + p*100, ...groups.map(g => pct(g.map(r => r.rounds), p))])
  rows.push(['Секунды p' + p*100, ...groups.map(g => (pct(g.map(r => r.ms), p)/1000).toFixed(1))])
}
rows.push(['Раунд первой попытки правки p50', ...groups.map(g => pct(g.map(r => r.first).filter(Boolean), .5) ?? '—')])
rows.push(['Цена чистого update_plan, $', ...groups.map(g => money(sum(g, r => r.planCost)))])
rows.push(['Цена, $', ...groups.map(g => money(sum(g, r => r.cost)))])
rows.push(['Цена за строгий успех, $', ...groups.map(g => sum(g,count) ? money(sum(g, r => r.cost)/sum(g,count)) : '—')])
table(['Метрика', 'Выкл. до', 'Выкл. после', 'Вкл. до', 'Вкл. после'], rows)

const sign = v => v ? '✓' : '×'
const change = (a,b,f) => f(a) + ' → ' + f(b)
table(['Задача', 'Повтор', 'Этапы', 'Раунды', 'Управление', 'Успех', 'Эталон и ответ', 'Секунды', 'Цена, $'],
  baseline.map((a,i) => {
    const b = candidate[i]
    return [a.id, a.rep+1, a.autoStages ? 'вкл.' : 'выкл.',
      ...[r => r.rounds, r => r.control, r => sign(r.pass), r => sign(r.delivered), r => (r.ms/1000).toFixed(1), r => money(r.cost)]
        .map(f => change(a,b,f))]
  }))

const score = (a,b,f) => [1,0,-1].map(s => a.filter((v,i) => Math.sign(f(b[i])-f(v)) === s).length)
table(['Метрика', 'Этапы', 'Лучше', 'Равно', 'Хуже'], [false,true].flatMap(b =>
  [['Строгий успех', count], ['Эталон и ответ', r => r.delivered], ['Раунды', r => -r.rounds],
    ['Цена', r => -r.cost], ['Время', r => -r.ms]].map(([name,f]) =>
    [name, b ? 'вкл.' : 'выкл.', ...score(group(baseline,b), group(candidate,b), f)])))
