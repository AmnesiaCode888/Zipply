export interface ModelQuote {
  decision?: 'ready' | 'busy' | 'exhausted'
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

export function modelAdvice(q: ModelQuote): string {
  if (q.decision === 'busy') return ''
  if (q.minWallet > q.cash) return q.included ? 'Лимит исчерпан.' : 'Недостаточно средств.'
  if (q.hasPlan && !q.included) return 'Модель не входит в тариф. Оплата из кошелька.'
  return ''
}
