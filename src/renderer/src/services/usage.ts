import type { SubscriptionWindowSnapshot, ZipplyAuthState, ZipplyLimitsSnapshot } from '../../../shared/auth'
import { percent } from './nativeUsage'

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
  if (state.limitsStale && !state.limits) return 'Не удалось загрузить баланс и лимиты'
  const date = state.limitsFetchedAt ? new Date(state.limitsFetchedAt) : null
  const stale = state.limitsStale ? 'Данные могут быть устаревшими' : ''
  if (!date || !Number.isFinite(date.getTime())) return stale
  const day = date.toDateString() === new Date().toDateString()
    ? ''
    : date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' }) + ' '
  const time = date.toLocaleTimeString('ru-RU', { timeStyle: 'short' })
  return [stale, 'Обновлено ' + day + 'в ' + time].filter(Boolean).join(' · ')
}

export function usageWindow(win: SubscriptionWindowSnapshot) {
  const name = Object.hasOwn(usageLabels, win.window) ? usageLabels[win.window] : win.window
  const unlimited = win.status === 'unlimited'
  const remaining = unlimited || win.remainingPercent == null ? null
    : win.status === 'exhausted' ? 0 : Math.max(0, Math.min(100, win.remainingPercent))
  const value = remaining === null ? (unlimited ? 'Без лимита' : 'Нет данных') : percent(remaining)
  return { name, value, remaining }
}

export function usageProgress(remaining: number): HTMLProgressElement {
  const bar = document.createElement('progress')
  bar.max = 100
  bar.value = remaining
  bar.setAttribute('aria-hidden', 'true')
  return bar
}

export function quotaPeriod(sub: ZipplyLimitsSnapshot['subscription']): string | null {
  const window = sub?.windows.find(w => w.status === 'exhausted')
  return window ? JSON.stringify([sub?.planId, window.window, window.resetsAt]) : null
}
