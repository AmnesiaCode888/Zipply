import type { ZipplyAuthState } from '../../shared/auth'
import { allowanceName, modelAllowances, modelLimitLabel, modelLimitNote, nextWeek, percent } from './services/nativeUsage'
import { refreshProfileAndLimits } from './services/authService'
import { bindTopUp } from './services/topUp'
import { formatWallet, limitsFreshness, usageProgress, usageWindow } from './services/usage'

const trigger = document.querySelector<HTMLButtonElement>('#sidebar-usage')!
const card = document.getElementById('usage-card')!
const title = document.getElementById('usage-title')!
const rows = document.getElementById('usage-rows')!
const error = document.getElementById('usage-error')!
const topUp = document.querySelector<HTMLButtonElement>('#usage-topup')!
const ring = trigger.querySelector('circle:last-of-type')!

bindTopUp(topUp, error)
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
    if (error.hidden) {
      error.textContent = 'Не удалось обновить данные'
      error.hidden = false
    }
  } finally {
    refreshing = false
  }
})

function addRow(label: string, value: string, remaining: number | null): HTMLElement {
  const row = document.createElement('div')
  const name = document.createElement('span')
  name.textContent = label
  const amount = document.createElement('strong')
  amount.textContent = value
  row.append(name, amount)
  if (remaining !== null) row.append(usageProgress(remaining))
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
  title.textContent = plan || (sub ? 'Подписка' : 'Кошелёк')
  const amount = document.getElementById('usage-balance')!
  amount.textContent = formatWallet(limits?.wallet) || (limits ? 'Недоступен' : 'Нет данных')
  amount.parentElement!.hidden = !limits?.wallet && !!(sub || plan)
  topUp.hidden = !limits?.wallet

  const native = modelAllowances(state)
  const freshness = limitsFreshness(state)
  const hasLimits = !!(sub || plan || native)
  if (hasLimits || freshness) {
    const meta = document.createElement('div')
    meta.className = 'usage-meta'
    const time = document.createElement('span')
    time.textContent = freshness
    if (state.limitsFetchedAt) time.title = new Date(state.limitsFetchedAt).toLocaleString('ru-RU')
    meta.append(hasLimits ? 'Осталось' : '', time)
    rows.append(meta)
  }

  let lowest: number | null = null
  for (const win of sub?.windows ?? []) {
    const { name, value, remaining } = usageWindow(win)
    addRow(name, value, remaining)
    if (remaining !== null) lowest = Math.min(lowest ?? remaining, remaining)
  }
  if ((sub || plan) && !sub?.windows.length) addRow('Лимиты', 'Нет данных', null)
  if (native) {
    const { balance, models } = native
    const row = addRow(modelLimitLabel, balance ? percent(balance.remainingPercent) : '', balance?.remainingPercent ?? null)
    row.title = modelLimitNote
    row.ariaDescription = row.title
    if (native.status) {
      const status = document.createElement('small')
      status.setAttribute('role','status')
      status.className = 'native-service-pause'
      status.textContent = native.status
      row.append(status)
    }
    if (!balance) {
      for (const model of models) {
        const detail = document.createElement('small')
        const value = document.createElement('span')
        value.textContent = percent(model.balance.remainingPercent)
        detail.append(allowanceName(state, model), value)
        detail.title = nextWeek(model.balance)
        row.append(detail)
      }
    } else {
      const detail = document.createElement('small')
      detail.title = nextWeek(balance)
      detail.textContent = 'Сброс ' + new Date(balance.resetsAtUtc).toLocaleString('ru-RU', {
        day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'
      })
      if (balance.heldPercent) {
        const reserved = document.createElement('span')
        reserved.textContent = 'Резерв ' + percent(balance.heldPercent)
        detail.append(reserved)
      }
      row.append(detail)
      lowest ??= balance.remainingPercent
    }
  }
  ring.setAttribute('stroke-dasharray', (state.limitsStale ? 0 : lowest ?? 0) + ' 100')
  trigger.title = state.limitsStale ? 'Лимиты и баланс требуют обновления' : 'Лимиты и баланс'
}
