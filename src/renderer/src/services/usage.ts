import type { ZipplyAuthState, ZipplyLimitsSnapshot } from '../../../shared/auth'

export const usageLabels: Record<string, string> = {
  '5h': '5 часов', fiveHours: '5 часов', day: 'День', week: 'Неделя', month: 'Месяц', cycle: 'Срок подписки'
}

export function formatWallet(wallet: ZipplyLimitsSnapshot['wallet']): string {
  if (!wallet) return ''
  const total = wallet.balance ?? (wallet.available + wallet.reserved)
  if (total > 0 && total < 0.01) return '< $0.01'
  return (total < 0 ? '−$' : '$') + Math.abs(total).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: total < 0 && total > -0.01 ? 9 : 2,
    useGrouping: false
  })
}

export function limitsFreshness(state: ZipplyAuthState): string {
  const stamp = state.limitsFetchedAt
    ? new Date(state.limitsFetchedAt).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'medium' })
    : ''
  if (state.limitsStale) {
    if (!state.limits) return 'Не удалось загрузить баланс и лимиты.'
    return stamp ? 'Данные могут быть устаревшими. Обновлено ' + stamp : 'Данные могут быть устаревшими.'
  }
  return stamp ? 'Обновлено ' + stamp : ''
}

export function displayPercent(value: number, status?: string): number {
  if (status === 'exhausted' || value <= 3) return 0
  return value >= 97 ? 100 : Math.round(value)
}

export function quotaPeriod(sub: ZipplyLimitsSnapshot['subscription']): string | null {
  const window = sub?.windows.find(w => w.status === 'exhausted')
  return window ? JSON.stringify([sub?.planId, window.window, window.resetsAt]) : null
}
