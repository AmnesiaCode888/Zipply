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
  hasWalletBalance?: boolean
  minWallet: number
  minimum: number
  total: number
  reference: number
  allowance: number
}

export type FundingIssue = 'insufficient' | 'empty' | 'limit'

// cash is spendable capacity, which can be zero while a hold is open.
// Prefer the server's unrounded balance flag. Older Workers only sent cash.
export function fundingIssue(q: Partial<ModelQuote>): FundingIssue {
  if (q.hasWalletBalance === true || (q.cash ?? 0) > 0) return 'insufficient'
  if (q.included || (q.hasPlan === true && q.included === undefined)) return 'limit'
  return q.hasWalletBalance === false && q.included === false ? 'empty' : 'insufficient'
}

export function fundingMessage(issue: FundingIssue): string {
  if (issue === 'insufficient') return 'Недостаточно средств на балансе.'
  if (issue === 'empty') return 'Баланс закончился.'
  return 'Лимит исчерпан.'
}

export function modelAdvice(q: ModelQuote): string {
  if (q.decision === 'busy' || q.decision === 'ready') return ''
  return q.decision === 'exhausted' || q.minWallet > q.cash ? fundingMessage(fundingIssue(q)) : ''
}
