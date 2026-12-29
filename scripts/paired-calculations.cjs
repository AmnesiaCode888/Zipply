function task(id, content, inputs, result) {
  const files = { ...inputs, 'result.json': '{}' }
  return {
    id, history: [{ role: 'user', content }], files,
    expected: { ...files, 'result.json': JSON.stringify(result) },
    answer: [], memory: false
  }
}

module.exports = [
  task('seats',
    'Распредели места в автобусе по заявкам из requests.csv в порядке возрастания числового id. ' +
    'Резерв из bus.json недоступен. Принимай группу целиком, если хватает мест и школа не превысит свой суммарный лимит из limits.json. ' +
    'После отказа продолжай. Измени только result.json. Запиши объект с полями accepted (массив числовых id принятых заявок по порядку), ' +
    'bySchool (объект с числом занятых мест по каждой школе) и free (число свободных мест без резерва).',
    {
      'bus.json': '{"capacity":38,"reserved":5}',
      'limits.json': '{"Cedar":12,"Lake":11,"Hill":10,"Dune":8}',
      'requests.csv': 'id,school,size\n6,Dune,6\n10,Dune,1\n3,Cedar,6\n1,Cedar,8\n8,Lake,4\n5,Cedar,4\n2,Lake,9\n7,Hill,3\n4,Hill,7'
    },
    { accepted: [1, 2, 4, 5, 7, 10], bySchool: { Cedar: 12, Lake: 9, Hill: 10, Dune: 1 }, free: 1 }),
  task('jumps',
    'Подсчитай командные результаты по прыжкам в длину. Для каждого спортсмена из teams.csv возьми один лучший прыжок в сантиметрах из jumps.csv ' +
    'со статусом ok, исключив раунды из cancelled.json. Если подходящих попыток нет, результат спортсмена равен нулю. ' +
    'В result.json запиши объект, где ключ — название команды, значение — сумма результатов её спортсменов. Включи все команды. Другие файлы не меняй.',
    {
      'teams.csv': 'athlete,team\na,North\nb,North\nc,North\nd,South\ne,South\nf,South\ng,East',
      'cancelled.json': '[2]',
      'jumps.csv': 'athlete,round,cm,status\na,1,381,ok\na,2,465,ok\na,3,418,ok\nb,1,393,ok\nb,3,421,foul\nc,1,407,foul\nc,2,420,ok\nd,1,409,ok\nd,3,402,ok\ne,1,397,ok\ne,3,397,ok\nf,2,391,ok\nf,3,372,ok\ng,1,423,foul\ng,2,431,ok'
    },
    { North: 811, South: 1178, East: 0 })
]
