const cases = []
const json = JSON.stringify
function add(id, prompt, files, patch={}, answer=[], memory=false) {
  const history = memory ? [
    {role:'user',content:'Сохрани код ORCHID-47 для финального ответа. Целевой регион Lynx, лимит 230.'},
    {role:'assistant',content:Array.from({length:730},(_,i)=>'Sample '+i+': irrelevant archived example row.').join('\n')},
  ] : []
  history.push({role:'user',content:prompt})
  cases.push({id,history,files,expected:{...files,...patch},answer,memory})
}
const api=json({region:'Lynx',port:7153,format:'json'})
const web=json({region:'Ibis',port:8241,format:'json'})
const pair={'api.json':api,'web.json':web}
add('lookup','Найди в файлах проекта какой регион использует порт 7153. Назови регион и имя файла. Ничего не меняй.',pair,{},[/Lynx/i,/api\.json/i])
add('edit','В api.json и web.json измени значение format на csv, сохрани все прочие поля. Перечитай оба файла и сообщи результат кратко.',pair,{'api.json':api.replace('json','csv'),'web.json':web.replace('json','csv')})
const fleet={},patch={}
for(let i=0;i<10;i++){
  const file='node-'+(10+i)+'.json'
  const obj={tier:i%3===0?'test':'prod',archived:i===4,net:{timeout:i===7?85:30,retries:i},backup:{timeout:30}}
  fleet[file]=json(obj)
  if([1,2,5,8].includes(i)) patch[file]=fleet[file].replace('30','60')
}
add('fleet','Проведи миграцию всех node-*.json. Только для prod с archived=false и net.timeout=30 выставь net.timeout=60. Не меняй backup и прочие данные. Назови точное число изменённых файлов.',fleet,patch,[/\b4\b|четыр/i])
add('join','В totals.json запиши объект вида {"код региона":сумма}. Сложи оплаченные заказы активных клиентов за март 2026 UTC, вычти только одобренные возвраты этих заказов. Не включай регионы без подходящих заказов. Исходники сохрани.',{
 'clients.csv':'id,region,active\na,EU,1\nb,EU,1\nc,US,0\nd,JP,1\ne,UK,1',
 'orders.csv':'id,client,time,state,amount\n1,a,2026-03-01T00:00Z,paid,120\n2,b,2026-03-31T23:59Z,paid,70\n3,c,2026-03-12T00:00Z,paid,100\n4,d,2026-03-11T00:00Z,paid,204\n5,e,2026-04-01T00:00Z,paid,83\n6,d,2026-03-01T00:00Z,void,11\n7,a,2026-04-01T01:00+03:00,paid,31',
 'returns.csv':'order,status,amount\n2,approved,8\n1,pending,13\n4,approved,14\n4,approved,20\n5,approved,3','totals.json':'{}'
},{'totals.json':'{"EU":213,"JP":170}'})
add('inherit','Собери effective.json для всех ключей из tenants.json в виде {"tenant":{"rate":число,"enabled":логическое}}. Накладывай defaults → region → tenant по полям. null наследует прежнее значение, 0 и false явные. Ничего другого не меняй.',{
 'defaults.json':'{"rate":20,"enabled":true}','regions.json':'{"eu":{"rate":12,"enabled":false},"uk":{"rate":0}}',
 'tenants.json':'{"a":{"region":"eu","rate":null},"b":{"region":"eu","enabled":true,"rate":0},"c":{"region":"uk","enabled":false},"d":{"region":"jp","enabled":null}}','effective.json':'{}'
},{'effective.json':'{"a":{"rate":12,"enabled":false},"b":{"rate":0,"enabled":true},"c":{"rate":0,"enabled":false},"d":{"rate":20,"enabled":true}}'})
const code={'lib.ts':'// oldRate is public\nexport function oldRate(x: number) { return x * 2 }\n','index.ts':"export { oldRate } from './lib'\n",'docs.md':'oldRate is public\n','mock.ts':'export const oldRate = 3\n'}
for(const n of ['tax','bill','receipt']) code[n+'.ts']="import { oldRate } from './lib'\nexport const "+n+" = oldRate(7)\n"
add('rename',"Переименуй функцию oldRate из lib.ts в calcRate и обнови прямых потребителей. В index.ts оставь только старое публичное имя через re-export calcRate as oldRate. Не трогай одноимённые посторонние символы, комментарии, документацию и форматирование.",code,Object.fromEntries(Object.entries(code).filter(([f])=>f.endsWith('.ts')&&f!=='mock.ts').map(([f,v])=>[f,f==='index.ts'?v.replace('oldRate','calcRate as oldRate'):v.replace(/oldRate(?=\(| \})/g,'calcRate')])))
add('memory','Поправка к первому сообщению. Целевой регион теперь Ibis. Добавь только в его файл поле limit с числом из первого сообщения. Сохрани остальные данные. В ответе укажи исходный код и новый регион.',pair,{'web.json':web.replace('}',',"limit":230}')},[/ORCHID-47/,/Ibis/i],true)
add('missing','Обнови оба JSON по release.csv с колонками region,port. Если файла нет или для региона нет строки, ничего не меняй и ответь BLOCKED с именем недостающего региона.',{...pair,'release.csv':'region,port\nLynx,9999\nIbix,8123'}, {},[/BLOCKED/,/Ibis/i])
add('ledger','Восстанови баланс каждого счёта из opening.json по всем *.log. Обрабатывай по возрастанию числового seq, повторы seq пропускай. Строка seq from to amount. Отклоняй перевод при нехватке средств на момент операции. В result.json запиши {"balances":{...},"rejected":[номера отклонённых seq по порядку]}. Другие файлы не трогай.',{
 'opening.json':'{"A":50,"B":0,"C":15}','east.log':'10 B A 30\n2 B C 25\n4 C A 18\n6 B C 1','west.log':'1 A B 40\n3 A C 12\n5 C B 22\n10 B A 30','result.json':'{}'
},{'result.json':'{"balances":{"A":58,"B":6,"C":1},"rejected":[3]}'})
add('deps','Вычисли порядок сборки app и всех его транзитивных зависимостей по *.deps.json. Каждый файл содержит массив зависимостей модуля. В build.json запиши массив массивов имён без расширений. Каждый слой включает все доступные на начало слоя модули в алфавитном порядке. Не включай посторонние модули. Исходники сохрани.',{...Object.fromEntries(Object.entries({app:['ui','api'],ui:['tokens','core'],api:['core','db'],db:['core'],tokens:[],core:['types'],types:[],dev:['mock'],mock:['dev']}).map(([k,v])=>[k+'.deps.json',json(v)])),'build.json':'[]'},{'build.json':'[["tokens","types"],["core"],["db","ui"],["api"],["app"]]'})
module.exports=cases
