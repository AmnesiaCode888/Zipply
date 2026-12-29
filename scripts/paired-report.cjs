// Offline. node scripts/paired-report.cjs output/paired-... > report.md
const {loadRuns,sum,money,pct,cases,checkRuns}=require('./paired-metrics.cjs')
const runs=checkRuns(loadRuns(process.argv[2]), cases, 2)
const log=console.log
const table=(cols,rows)=>{log('| '+cols.join(' | ')+' |');log('|'+cols.map(()=>'---').join('|')+'|');rows.forEach(row=>log('| '+row.join(' | ')+' |'));log('')}
const pairs=[]
for(let i=0;i<runs.length;i+=2)pairs.push(runs.slice(i,i+2))
const groups=[0,1].map(i=>pairs.map(p=>p[i]))
log('## Сводка парных прогонов\n')
const metrics={'Успех':'pass','Файлы соответствуют эталону':'valid','Раунды модели':'rounds','Запросы с учётом сжатия':'api','Только управление':'control','Только stage_message':'status','Только update_plan':'plan','Повторные чтения':'repeated','Ошибки инструментов':'errors','Заблокированные вызовы':'blocked','Отброшенные черновики':'discard','Входные токены':'inputTokens','Из них из кеша':'cache','Выходные токены':'outputTokens'}
table(['Метрика','Выкл.','Вкл.'],[
 ['Эталон и ответ по условиям задачи',...groups.map(g=>sum(g,r=>r.delivered))],
 ['Правильные файлы в 16 задачах с изменениями',...groups.map(g=>sum(g,r=>r.changes))],
 ['Управление после последнего рабочего инструмента',...groups.map(g=>sum(g,r=>r.tail))],
 ...Object.entries(metrics).map(([k,v])=>[k,...groups.map(g=>sum(g,r=>r[v]))]),
 ...[.5,.95].flatMap(p=>[['Раунды p'+p*100,...groups.map(g=>pct(g.map(r=>r.rounds),p))],['Секунды p'+p*100,...groups.map(g=>(pct(g.map(r=>r.ms),p)/1000).toFixed(1))]]),
 ['Первый вызов edit_file, p50',...groups.map(g=>pct(g.map(r=>r.first).filter(Boolean),.5))],
 ['Секунды запросов только с update_plan',...groups.map(g=>(sum(g,r=>r.planMs)/1000).toFixed(1))],
 ['Цена запросов только с update_plan, $',...groups.map(g=>money(sum(g,r=>r.planCost)))],
 ['Цена, $',...groups.map(g=>money(sum(g,r=>r.cost)))],
 ['Цена за успех с учётом неудач, $',...groups.map(g=>money(sum(g,r=>r.cost)/sum(g,r=>r.pass)))]
])
log('## Результаты по задачам\n')
table(['Задача','Повтор','Первым','Раунды выкл. → вкл.','Управление','Успех','Эталон и ответ','Секунды','Цена, $'],pairs.map(([a,b])=>[a.id,a.rep+1,a.requests[0].n<b.requests[0].n?'выкл.':'вкл.',...[x=>x.rounds,x=>x.control,x=>x.pass?'✓':'×',x=>x.delivered?'✓':'×',x=>(x.ms/1000).toFixed(1),x=>money(x.cost)].map(f=>[a,b].map(f).join(' → '))]))
log('## Трассы\n\nS — stage_message, P — update_plan, R — чтение, E — правка, F — поиск файлов, G — поиск текста, A — ответ без инструментов, C — сжатие. Пробел разделяет запросы. Знак ! отмечает ошибку, * — блокировку стендом, ? — неизвестный инструмент, ~ — отброшенный черновик.\n')
table(['Задача','Повтор','Режим','Завершение','Расхождения на диске','Ход работы'],pairs.flat().map(r=>[r.id,r.rep+1,r.autoStages?'вкл.':'выкл.',r.reason,Object.keys(r.diff).join(', ')||'—','\x60'+r.trace+'\x60']))
