export interface ModelQuote {
  model: string
  plan: number
  wallet: number
  output: number
  included: boolean
  hasPlan: boolean
  available: number
  cash: number
  minWallet: number
  minimum: number
  total: number
  reference: number
  allowance: number
}

export function dollars(nano: number): string {
  if (nano > 0 && nano < 10000) return 'меньше $0,00001'
  return '$' + (nano / 1e9).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 5 })
}

export function modelAdvice(q: ModelQuote, cap: number | null, history: boolean, canShorten = history): string {
  const cheaper = canShorten ? 'Передайте историю кратко или выберите модель дешевле.' : 'Попробуйте модель дешевле.'
  const expensive = q.included && q.allowance > 0 && q.reference >= q.allowance / 5
  const outside = q.hasPlan && !q.included ? 'Модель не входит в тариф. ' : ''
  const intro = expensive ? 'Эта модель дорогая для вашего тарифа. ' : outside
  const reason = history ? 'Новой модели может понадобиться заново прочитать переписку. ' : ''
  if (q.minWallet > q.cash) {
    const left = q.included ? 'На тарифе осталось ' + dollars(q.available) + '. ' : ''
    return intro + 'По оценке, средств не хватит даже на короткий ответ. ' + reason + left +
      'Из кошелька нужно ' + dollars(q.minWallet) + ', доступно ' + dollars(q.cash) + '. ' + cheaper
  }
  if (cap !== null && q.minimum > cap) return intro + 'Запрос может не пройти. ' + reason +
    'Даже с коротким ответом нужно около ' + dollars(q.minimum) + ', а лимит задачи — ' + dollars(cap) + '. ' + cheaper
  if (q.minWallet > 0 && q.included) return intro + 'Лимита тарифа может не хватить даже на короткий ответ. ' +
    reason + 'Осталось ' + dollars(q.available) + '. Понадобится доплата из кошелька от ' + dollars(q.minWallet) + ' с вашего разрешения. ' + cheaper
  if ((cap !== null && q.total > cap) || q.wallet > q.cash || (q.included && q.wallet > 0)) {
    return intro + 'На длинный ответ может не хватить лимита. ' + reason +
      (q.included ? 'На тарифе осталось ' + dollars(q.available) + '. ' : '') +
      'Оценка на длинный ответ — ' + dollars(q.total) + '. ' +
      'Модель может остановиться раньше, чем закончит задачу. ' + cheaper
  }
  if (outside) return intro + 'На ответ может понадобиться до ' + dollars(q.total) + ' из кошелька. Оплата только с вашего разрешения.'
  if (expensive)
    return intro + 'На один ответ может понадобиться ' + dollars(q.total) + ', осталось ' + dollars(q.available) + '. Можно продолжить или выбрать модель дешевле.'
  if (q.included && q.available > 0 && q.plan >= q.available / 3)
    return 'На тарифе осталось ' + dollars(q.available) + '. На один ответ может понадобиться ' + dollars(q.plan) +
      '. На следующие шаги может не хватить лимита. ' + cheaper
  return ''
}
