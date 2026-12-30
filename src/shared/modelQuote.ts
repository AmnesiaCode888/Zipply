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

export function modelAdvice(q: ModelQuote): string {
  if (q.decision === 'busy') return ''
  return q.decision === 'exhausted' || q.minWallet > q.cash ? 'Лимит исчерпан.' : ''
}
