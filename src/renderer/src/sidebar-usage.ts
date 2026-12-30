import type { ZipplyAuthState } from '../../shared/auth'
import { refreshProfileAndLimits } from './services/authService'
import { bindTopUp } from './services/topUp'
import { displayPercent, formatWallet, limitsFreshness, usageLabels } from './services/usage'

const trigger = document.querySelector<HTMLButtonElement>('#sidebar-usage')!
const card = document.getElementById('usage-card')!
const title = document.getElementById('usage-title')!
const rows = document.getElementById('usage-rows')!
const error = document.getElementById('usage-error')!
const topUp = document.querySelector<HTMLButtonElement>('#usage-topup')!
const ring = trigger.querySelector('circle:last-of-type')!

function showError(message: string): void {
  error.textContent = message
  error.hidden = false
}

bindTopUp(topUp, showError)
document.getElementById('usage-settings')!.addEventListener('click', () => {
  card.hidePopover()
  window.dispatchEvent(new CustomEvent('zipply:open-settings', { detail: { panel: 'account' } }))
})

let refreshing = false
card.addEventListener('toggle', async () => {
  if (!card.matches(':popover-open') || refreshing) return
  refreshing = true
  error.hidden = true
  try {
    await refreshProfileAndLimits()
  } catch {
    showError('Не удалось обновить данные')
  } finally {
    refreshing = false
  }
})

function addRow(label: string, value: string, percent?: number): HTMLElement {
  const row = document.createElement('div')
  const amount = document.createElement('strong')
  amount.textContent = value
  row.append(label, amount)
  if (percent !== undefined) {
    const bar = document.createElement('progress')
    bar.max = 100
    bar.value = percent
    bar.setAttribute('aria-hidden', 'true')
    row.append(bar)
  }
  rows.append(row)
  return row
}

export function syncSidebarUsage(state: ZipplyAuthState): void {
  trigger.hidden = state.authMode !== 'zipply' || state.sessionStatus !== 'authenticated'
  rows.replaceChildren()
  if (trigger.hidden) {
    card.hidePopover()
    return
  }

  const limits = state.limits
  const sub = limits?.subscription
  const plan = sub?.planName || limits?.activePlanId || sub?.planId
  title.textContent = plan ? 'Тариф · ' + plan : sub ? 'Подписка Zipply' : 'Кошелёк Zipply'
  let lowest: number | null = null
  for (const win of sub?.windows ?? []) {
    const label = Object.hasOwn(usageLabels, win.window) ? usageLabels[win.window] : win.window
    if (win.status === 'unlimited') addRow(label, 'Без лимита')
    else if (win.remainingPercent == null) addRow(label, 'Нет данных')
    else {
      const remaining = displayPercent(win.remainingPercent, win.status)
      lowest = Math.min(lowest ?? remaining, remaining)
      const row = addRow(label, 'Свободно ' + remaining + '%', remaining)
      if (win.heldPercent) {
        const held = document.createElement('small')
        held.textContent = 'Временно занято ' + win.heldPercent + '%'
        row.append(held)
      }
    }
  }
  ring.setAttribute('stroke-dasharray', (state.limitsStale ? 0 : lowest ?? 0) + ' 100')
  trigger.title = state.limitsStale ? 'Лимиты и баланс требуют обновления' : 'Лимиты и баланс'
  if ((sub || plan) && !rows.childElementCount) addRow('Лимиты', 'Нет данных')
  if (limits?.wallet || (!sub && !plan)) {
    const balance = addRow('Баланс', formatWallet(limits?.wallet) || (limits ? 'Недоступен' : 'Нет данных'))
    if (limits?.wallet && !limits.wallet.reserved) balance.className = 'usage-available'
  }
  if (limits?.wallet?.reserved) {
    addRow('Временно занято', '$' + limits.wallet.reserved.toFixed(4))
    addRow('Свободно', '$' + limits.wallet.available.toFixed(4)).className = 'usage-available'
  }
  const freshness = limitsFreshness(state)
  if (freshness) {
    const note = document.createElement('small')
    note.textContent = freshness
    rows.append(note)
  }
  topUp.hidden = !limits?.wallet
}
