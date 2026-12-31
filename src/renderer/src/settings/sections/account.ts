import type { ZipplyAuthState } from '../../../../shared/auth'
import { connectionFeedback } from '../../services/connectionFeedback'
import { allowanceName, modelAllowances, modelLimitLabel, modelLimitNote, nextWeek, percent, unavailableUntil } from '../../services/nativeUsage'
import { formatWallet, limitsFreshness, usageProgress, usageWindow } from '../../services/usage'
import {
  enterGuestMode,
  isElectronAuthAvailable,
  loadAuthState,
  openZipplySessionsWeb,
  refreshProfileAndLimits,
  bindAuthAvatar,
  signOutZipply,
  startZipplySignIn,
  subscribeAuthState
} from '../../services/authService'
import { bindTopUp } from '../../services/topUp'
import type { SettingsStatusState } from '../settings-controls'
import { askDecision } from '../../decision-dialog'
import { mountAccountActivity } from './account-activity'

export interface AccountSectionContext {
  root: HTMLElement
  showStatus: (message: string, state?: SettingsStatusState) => void
  onModeChanged?: () => void
}

export interface AccountSectionHandle {
  refresh(): Promise<void>
}

function expiryDate(iso?: string | null): string {
  if (!iso || !Number.isFinite(Date.parse(iso))) return ''
  return 'До ' + new Date(iso).toLocaleDateString('ru-RU', {
    day: 'numeric', month: 'long', year: 'numeric'
  }).replace(/\s*г\.$/, '')
}

function resetDate(iso: string | null): string {
  if (!iso || !Number.isFinite(Date.parse(iso))) return ''
  const date = new Date(iso)
  const day = date.toDateString() === new Date().toDateString()
    ? 'сегодня'
    : date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })
  return 'Сброс ' + day + ' в ' + date.toLocaleTimeString('ru-RU', { timeStyle: 'short' })
}

function quotaRow(name: string, note: string, value: string, remaining: number | null, expandable = false) {
  const row = document.createElement(expandable ? 'summary' : 'div')
  row.className = 'settings-limit-item'
  const caption = document.createElement('span')
  const title = document.createElement('span')
  title.textContent = name
  caption.append(title)
  const subtitle = document.createElement('small')
  subtitle.textContent = note
  if (note) caption.append(subtitle)
  const amount = document.createElement('strong')
  amount.textContent = value
  row.append(caption)
  if (remaining !== null) row.append(usageProgress(remaining))
  row.append(amount)
  return row
}

function renderQuotas(container: HTMLElement, state: ZipplyAuthState): void {
  const rows = (state.limits?.subscription?.windows ?? []).map(win => {
    const { name, value, remaining } = usageWindow(win)
    const row = quotaRow(name, resetDate(win.resetsAt), value, remaining)
    if (win.usedPercent != null) row.title = 'Использовано ' + percent(win.usedPercent)
    return row
  })
  const group = modelAllowances(state)
  if (group) {
    const { balance, models, status } = group
    const details = document.createElement('details')
    details.id = 'settings-account-native'
    details.open = !!container.querySelector('details[open]')
    const row = quotaRow(
      modelLimitLabel, status || modelLimitNote, balance ? percent(balance.remainingPercent) : 'По моделям',
      balance?.remainingPercent ?? null, true
    )
    row.title = 'Лимиты и доступность моделей'
    if (status) row.querySelector('small')?.setAttribute('role', 'status')
    details.append(row)
    for (const model of models) {
      const entry = document.createElement('div')
      entry.className = 'settings-allowance'
      const name = document.createElement('span')
      name.textContent = allowanceName(state, model)
      if (model.is_beta !== false) {
        const beta = document.createElement('span')
        beta.className = 'settings-account-beta'
        beta.textContent = 'Beta'
        name.append(beta)
      }
      entry.append(name)
      const info = document.createElement('small')
      const limit = model.balance
      info.textContent = [
        models.length > 1 && model.online === false ? unavailableUntil(model.resumeAtUtc) : '',
        !balance ? 'Осталось ' + percent(limit.remainingPercent) : '',
        !balance ? nextWeek(limit) : '',
        !balance && limit.heldPercent ? 'В резерве ' + percent(limit.heldPercent) : ''
      ].filter(Boolean).join(' · ')
      if (info.textContent) entry.append(info)
      details.append(entry)
    }
    if (balance) {
      const detail = document.createElement('small')
      detail.textContent = [
        nextWeek(balance), 'Использовано ' + percent(balance.usedPercent),
        balance.heldPercent ? 'В резерве ' + percent(balance.heldPercent) : ''
      ].filter(Boolean).join(' · ')
      details.append(detail)
    }
    rows.push(details)
  }
  container.replaceChildren(...rows)
  container.hidden = !rows.length
}

export function mountAccountSection(ctx: AccountSectionContext): AccountSectionHandle {
  const { root, showStatus, onModeChanged } = ctx
  const panel = root.querySelector<HTMLElement>('#settings-panel-account')
  if (!panel) return { refresh: async () => {} }

  const get = (id: string) => panel.querySelector<HTMLElement>('#settings-account-' + id)!
  const button = (id: string) => panel.querySelector<HTMLButtonElement>('#settings-account-' + id)!
  const syncAvatar = bindAuthAvatar(panel.querySelector<HTMLImageElement>('#settings-account-avatar'))
  const updateActivity = mountAccountActivity(panel)
  const refreshBtn = button('refresh')
  const webBtn = button('web')
  const topUp = button('topup')
  const switchGuestBtn = button('switch-guest')
  const signInBtn = button('signin')
  const signOutBtn = button('signout')
  const menu = get('menu')
  const paymentStatus = get('payment-status')
  const quotas = get('quotas')
  const initial = get('initial')
  let accountId = ''
  let busy = false

  bindTopUp(topUp, paymentStatus)
  menu.addEventListener('click', () => menu.hidePopover(), { capture: true })
  panel.addEventListener('keydown', event => {
    if (event.key === 'Escape' && panel.querySelector(':popover-open')) event.stopPropagation()
  })

  const setButtonsDisabled = (disabled: boolean): void => {
    busy = disabled
    for (const btn of [refreshBtn, switchGuestBtn, signInBtn, signOutBtn]) btn.disabled = disabled
  }

  const applyState = (state: ZipplyAuthState): void => {
    const isZipply = state.authMode === 'zipply'
    const isAuthed = isZipply && state.sessionStatus === 'authenticated'
    const isExpired = isZipply && state.sessionStatus === 'expired'
    const electron = isElectronAuthAvailable()
    const { profile, limits } = state
    const nextId = isAuthed && profile?.id ? String(profile.id) : ''
    if (accountId !== nextId || !isAuthed) {
      paymentStatus.hidden = true
      quotas.replaceChildren()
      for (const popover of panel.querySelectorAll<HTMLElement>(':popover-open')) popover.hidePopover()
    }
    accountId = nextId

    const name = isAuthed || isExpired
      ? profile?.displayName || (isExpired ? 'Сессия Zipply истекла' : 'Пользователь Zipply')
      : 'Гость'
    get('name').textContent = name
    get('meta').textContent = isAuthed
      ? profile?.username ? '@' + profile.username.replace(/^@/, '') : profile?.email || 'Аккаунт Zipply'
      : isExpired ? 'Сессия истекла' : 'Гостевой режим • свой API'
    get('mode-badge').hidden = !isAuthed || !state.sessionOnly
    initial.textContent = isAuthed ? (Array.from(name.trim())[0] || '').toUpperCase() : ''
    initial.toggleAttribute('data-letter-a', /^[АA]$/.test(initial.textContent))
    syncAvatar(state)

    get('telegram-alert').hidden = !(isZipply && limits?.requiresTelegramLink)
    get('limits-card').hidden = !isZipply
    if (isZipply) {
      const sub = limits?.subscription
      get('tier').textContent = sub?.planName || limits?.activePlanId || sub?.planId ||
        (sub ? 'Подписка' : limits ? 'Кошелёк' : 'Лимиты не загружены')
      const expiry = sub?.expiresAt || limits?.activeExpiresAt
      get('expiry').textContent = expiryDate(expiry)
      get('expiry').title = expiry && Number.isFinite(Date.parse(expiry)) ? new Date(expiry).toLocaleString('ru-RU') : ''
      get('money').hidden = !isAuthed && !limits?.wallet
      get('balance').textContent = formatWallet(limits?.wallet)
      get('wallet-note').textContent = limits?.wallet ? 'На балансе' : 'О списаниях'
      renderQuotas(quotas, state)
      get('remaining').textContent = quotas.hidden ? 'Баланс и подписка' : 'Осталось'
      get('updated').textContent = isAuthed ? limitsFreshness(state) : ''
      get('updated').title = state.limitsFetchedAt ? new Date(state.limitsFetchedAt).toLocaleString('ru-RU') : ''
    }
    void updateActivity(state.history)

    topUp.hidden = !isAuthed || !electron
    refreshBtn.hidden = !isZipply || !electron
    get('more').hidden = !isZipply || !electron
    get('footer').hidden = isAuthed
    signInBtn.hidden = isAuthed
    signInBtn.textContent = isExpired ? 'Войти снова через Zipply' : 'Войти через Zipply'
    webBtn.hidden = !electron
  }

  const refresh = async (): Promise<void> => {
    try {
      await loadAuthState()
    } catch {
      /* ignore */
    }
  }

  refreshBtn.addEventListener('click', async () => {
    if (busy) return
    setButtonsDisabled(true)
    try {
      const next = await refreshProfileAndLimits()
      if (next.sessionStatus === 'expired') {
        showStatus('Сессия Zipply истекла. Войдите снова.', 'error')
      } else if (next.limitsStale) {
        showStatus('Не удалось обновить баланс и лимиты.', 'error')
      } else {
        showStatus('')
      }
    } catch (error) {
      showStatus(connectionFeedback(error, 'Не удалось обновить лимиты'), 'error')
    } finally {
      setButtonsDisabled(false)
    }
  })

  webBtn.addEventListener('click', () => {
    void openZipplySessionsWeb().catch(() => showStatus('Не удалось открыть список сеансов.', 'error'))
  })

  signInBtn.addEventListener('click', async () => {
    if (!isElectronAuthAvailable()) {
      showStatus('Вход через Zipply доступен только в приложении Zipply Desktop', 'neutral')
      return
    }
    if (busy) return
    setButtonsDisabled(true)
    showStatus('Откройте окно браузера для входа в Zipply…', 'neutral')
    try {
      const next = await startZipplySignIn()
      if (next.sessionStatus === 'authenticated') {
        showStatus('Вход через Zipply выполнен', 'success')
        onModeChanged?.()
      } else if (next.lastError) {
        showStatus(connectionFeedback(next.lastError, 'Не удалось войти в Zipply.'), 'error')
      }
    } catch (error) {
      showStatus(connectionFeedback(error, 'Не удалось выполнить вход'), 'error')
    } finally {
      setButtonsDisabled(false)
    }
  })

  switchGuestBtn.addEventListener('click', async () => {
    if (busy) return
    const account = accountId
    if (!await askDecision({
      title: 'Перейти в гостевой режим?',
      detail: 'Для следующих запросов понадобится своё подключение API. История чатов останется на устройстве.',
      confirm: 'Перейти'
    }) || busy || account !== accountId || root.hidden) return
    setButtonsDisabled(true)
    try {
      await enterGuestMode()
      showStatus('Включён гостевой режим со своим API', 'success')
      onModeChanged?.()
    } catch (error) {
      showStatus(connectionFeedback(error, 'Не удалось переключиться в гостевой режим'), 'error')
    } finally {
      setButtonsDisabled(false)
    }
  })

  signOutBtn.addEventListener('click', async () => {
    if (busy) return
    const account = accountId
    if (!await askDecision({
      title: 'Выйти из аккаунта?',
      detail: 'Запросы к моделям Zipply могут прерваться. Для доступа к ним потребуется снова войти. Локальная история сохранится.',
      confirm: 'Выйти', danger: true
    }) || busy || account !== accountId || root.hidden) return
    setButtonsDisabled(true)
    try {
      await signOutZipply()
      showStatus('Вы вышли из аккаунта Zipply', 'neutral')
      onModeChanged?.()
    } catch (error) {
      showStatus(connectionFeedback(error, 'Не удалось выйти из аккаунта'), 'error')
    } finally {
      setButtonsDisabled(false)
    }
  })

  subscribeAuthState(applyState)
  void refresh()

  return { refresh }
}
