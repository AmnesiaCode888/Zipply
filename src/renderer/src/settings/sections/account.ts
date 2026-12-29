import { connectionFeedback } from '../../services/connectionFeedback'
import { appStorage } from '../../services/appStorage'
import { formatWallet, limitsFreshness, usageLabels as names } from '../../services/usage'
import type {
  SubscriptionWindowSnapshot,
  UsageHistory,
  UsageHistoryDay,
  ZipplyAuthState
} from '../../../../shared/auth'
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
import { CHAT_STORAGE_KEY } from '../../../../shared/chatSession'
import { loadPersistedSessions } from '../../services/chatPersistence'
import type { SettingsStatusState } from '../settings-controls'
import { askDecision } from '../../decision-dialog'

export interface AccountSectionContext {
  root: HTMLElement
  showStatus: (message: string, state?: SettingsStatusState) => void
  onModeChanged?: () => void
}

export interface AccountSectionHandle {
  refresh(): Promise<void>
}

function formatResetAt(iso: string | null): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  return new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'short' }).format(date)
}

function renderSubscriptionWindow(
  label: string,
  win: SubscriptionWindowSnapshot | undefined,
  textEl: HTMLElement | null,
  fillEl: HTMLElement | null,
  resetEl: HTMLElement | null
): void {
  if (!win || win.remainingPercent === null) {
    if (textEl) textEl.textContent = `${label} · ${win?.status === 'unlimited' ? 'без лимита' : 'нет данных'}`
    if (fillEl) {
      fillEl.style.width = '0%'
      fillEl.removeAttribute('data-tone')
    }
    if (resetEl) resetEl.textContent = win?.resetsAt ? `Сброс ${formatResetAt(win.resetsAt)}` : ''
    return
  }
  const remaining = Math.max(0, Math.min(100, Math.round(win.remainingPercent)))
  const used = Math.max(0, Math.min(100, Math.round(win.usedPercent ?? 100 - remaining)))
  if (textEl) {
    textEl.textContent = `${label} · осталось ${remaining}% (исп. ${used}%)`
  }
  if (fillEl) {
    fillEl.style.width = `${remaining}%`
    if (used >= 95) fillEl.dataset.tone = 'danger'
    else if (used >= 80) fillEl.dataset.tone = 'warn'
    else fillEl.removeAttribute('data-tone')
  }
  if (resetEl) {
    resetEl.textContent = win.resetsAt ? `Сброс ${formatResetAt(win.resetsAt)}` : ''
  }
}

const ACTIVITY_COLS = 28
const ACTIVITY_ROWS = 7
const DAY_FORMATTER = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' })
const MONTH_FORMATTER = new Intl.DateTimeFormat('ru-RU', { month: 'short' })

function dayKey(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function parseIsoDate(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(y, (m || 1) - 1, d || 1)
}

function formatDayMeta(day: UsageHistoryDay): string {
  if (!day.requests && !day.tokens) return 'Нет активности'
  const parts = [`${day.requests} запр.`]
  if (typeof day.tokens !== 'number' || (day.missing && day.missing === day.requests)) {
    parts.push('Нет данных о токенах')
  } else {
    parts.push(`${day.tokens.toLocaleString('ru-RU')} ток.${day.missing ? ' (частично)' : ''}`)
  }
  return parts.join(' · ')
}

async function buildFallbackDays(): Promise<UsageHistoryDay[]> {
  const counts = new Map<string, number>()
  try {
    let sessions = window.api?.workspace?.loadSessions?.()?.sessions
    if (!sessions || sessions.length === 0) {
      const loaded = await loadPersistedSessions()
      sessions = loaded.sessions
    }
    if ((!sessions || sessions.length === 0) && typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(CHAT_STORAGE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw)
        if (Array.isArray(parsed)) sessions = parsed
      }
    }
    for (const session of sessions ?? []) {
      const weight = Math.max(1, session.messages?.length ?? 1)
      const timestamps = new Set<number>()
      if (session.createdAt) timestamps.add(session.createdAt)
      if (session.updatedAt) timestamps.add(session.updatedAt)
      for (const ts of timestamps) {
        const key = dayKey(new Date(ts))
        counts.set(key, (counts.get(key) ?? 0) + weight)
      }
    }
  } catch {
    // Ignore storage read errors in standalone/demo contexts.
  }

  const totalDays = ACTIVITY_COLS * ACTIVITY_ROWS
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const days: UsageHistoryDay[] = []
  for (let offset = totalDays - 1; offset >= 0; offset--) {
    const dt = new Date(today)
    dt.setDate(today.getDate() - offset)
    const key = dayKey(dt)
    const requests = counts.get(key) ?? 0
    const level = requests === 0 ? 0 : requests <= 3 ? 1 : requests <= 8 ? 2 : requests <= 16 ? 3 : 4
    days.push({ date: key, requests, units: 0, level })
  }
  return days
}

async function renderDailyActivityGrid(
  history: UsageHistory | null | undefined,
  gridEl: HTMLElement | null,
  monthsEl: HTMLElement | null,
  tooltipEl: HTMLElement | null,
  tooltipDateEl: HTMLElement | null,
  tooltipMetaEl: HTMLElement | null
): Promise<void> {
  if (!gridEl) return
  const days = history?.days?.length ? history.days : await buildFallbackDays()
  if (days.length === 0) return

  const firstDate = parseIsoDate(days[0].date)
  const leadingEmpty = (firstDate.getDay() + 6) % 7
  const padded: Array<UsageHistoryDay | null> = [
    ...Array.from({ length: leadingEmpty }, () => null),
    ...days
  ]

  const cols: Array<Array<UsageHistoryDay | null>> = []
  for (let i = 0; i < padded.length; i += 7) {
    const slice = padded.slice(i, i + 7)
    while (slice.length < 7) slice.push(null)
    cols.push(slice)
  }

  gridEl.style.gridTemplateColumns = `repeat(${cols.length}, minmax(0, 1fr))`

  const showTooltip = (day: UsageHistoryDay, colIdx: number): void => {
    if (!tooltipEl || !tooltipDateEl || !tooltipMetaEl) return
    tooltipDateEl.textContent = DAY_FORMATTER.format(parseIsoDate(day.date))
    tooltipMetaEl.textContent = formatDayMeta(day)
    const xPct = ((colIdx + 0.5) / Math.max(1, cols.length)) * 100
    tooltipEl.style.left = `${xPct}%`
    tooltipEl.dataset.align = xPct < 18 ? 'left' : xPct > 82 ? 'right' : 'center'
    tooltipEl.hidden = false
  }

  const colNodes = cols.map((col, colIdx) => {
    const colEl = document.createElement('div')
    colEl.className = 'settings-activity-col'
    for (const day of col) {
      if (!day) {
        const emptyEl = document.createElement('span')
        emptyEl.className = 'settings-activity-dot-empty'
        colEl.append(emptyEl)
        continue
      }
      const effectiveLevel = day.level > 0 ? day.level : day.requests > 0 || day.units > 0 ? 1 : 0
      const level = Math.max(0, Math.min(4, Math.round(effectiveLevel)))
      const dot = document.createElement('span')
      dot.className = 'settings-activity-dot'
      dot.dataset.level = String(level)
      dot.addEventListener('mouseenter', () => showTooltip(day, colIdx))
      colEl.append(dot)
    }
    return colEl
  })

  gridEl.replaceChildren(...colNodes)

  if (monthsEl) {
    const rawLabels: Array<{ col: number; label: string }> = []
    let lastMonth = -1
    cols.forEach((col, colIdx) => {
      const firstReal = col.find((d): d is UsageHistoryDay => d !== null)
      if (!firstReal) return
      const dt = parseIsoDate(firstReal.date)
      const month = dt.getMonth()
      if (month !== lastMonth) {
        const raw = MONTH_FORMATTER.format(dt)
        rawLabels.push({ col: colIdx, label: raw.endsWith('.') ? raw : `${raw}.` })
        lastMonth = month
      }
    })
    const labels: Array<{ col: number; label: string }> = []
    for (let i = 0; i < rawLabels.length; i++) {
      const curr = rawLabels[i]
      const next = rawLabels[i + 1]
      if (next && next.col - curr.col < 3) continue
      if (cols.length - curr.col < 2) continue
      labels.push(curr)
    }
    monthsEl.replaceChildren(
      ...labels.map(m => {
        const span = document.createElement('span')
        span.className = 'settings-activity-month'
        span.style.left = `${(m.col / Math.max(1, cols.length)) * 100}%`
        span.textContent = m.label
        return span
      })
    )
  }
}

export function mountAccountSection(ctx: AccountSectionContext): AccountSectionHandle {
  const { root, showStatus, onModeChanged } = ctx

  const panel = root.querySelector<HTMLElement>('#settings-panel-account')
  if (!panel) {
    return { refresh: async () => {} }
  }

  const syncAvatar = bindAuthAvatar(panel.querySelector<HTMLImageElement>('#settings-account-avatar'))
  const nameEl = panel.querySelector<HTMLElement>('#settings-account-name')
  const metaEl = panel.querySelector<HTMLElement>('#settings-account-meta')
  const modeBadgeEl = panel.querySelector<HTMLElement>('#settings-account-mode-badge')
  const telegramAlertEl = panel.querySelector<HTMLElement>('#settings-account-telegram-alert')
  const overageRow = panel.querySelector<HTMLElement>('#settings-wallet-overage')
  const overage = overageRow?.querySelector<HTMLInputElement>('input')
  let accountId = ''
  overage?.addEventListener('change', () => {
    if (!accountId) return
    try {
      appStorage.setItem('zipply_wallet_overage_account', overage.checked ? accountId : '')
    } catch {
      overage.checked = !overage.checked
      showStatus('Не удалось сохранить настройку доплаты.', 'error')
    }
  })
  const limitsCardEl = panel.querySelector<HTMLElement>('#settings-account-limits-card')
  const planEl = panel.querySelector<HTMLElement>('#settings-account-plan')
  const freshness = document.createElement('small')
  freshness.setAttribute('role', 'status')
  freshness.hidden = true
  planEl?.after(freshness)
  const activityWrapEl = panel.querySelector<HTMLElement>('#settings-account-activity-wrap')
  const activityGridEl = panel.querySelector<HTMLElement>('#settings-account-activity-grid')
  const activityMonthsEl = panel.querySelector<HTMLElement>('#settings-account-activity-months')
  const activityTooltipEl = panel.querySelector<HTMLElement>('#settings-account-activity-tooltip')
  const activityTooltipDateEl = panel.querySelector<HTMLElement>('#settings-activity-tooltip-date')
  const activityTooltipMetaEl = panel.querySelector<HTMLElement>('#settings-activity-tooltip-meta')

  activityWrapEl?.addEventListener('mouseleave', () => {
    if (activityTooltipEl) activityTooltipEl.hidden = true
  })

  const fiveHoursTextEl = panel.querySelector<HTMLElement>('#settings-limit-5h-text')
  const fiveHoursFillEl = panel.querySelector<HTMLElement>('#settings-limit-5h-fill')
  const fiveHoursResetEl = panel.querySelector<HTMLElement>('#settings-limit-5h-reset')

  const weekTextEl = panel.querySelector<HTMLElement>('#settings-limit-week-text')
  const weekFillEl = panel.querySelector<HTMLElement>('#settings-limit-week-fill')
  const weekResetEl = panel.querySelector<HTMLElement>('#settings-limit-week-reset')

  const refreshBtn = panel.querySelector<HTMLButtonElement>('#settings-account-refresh')
  const webBtn = panel.querySelector<HTMLButtonElement>('#settings-account-web')
  const topUp = panel.querySelector<HTMLButtonElement>('#settings-account-topup')
  const fundingHint = panel.querySelector<HTMLElement>('.settings-funding-hint')
  if (topUp) bindTopUp(topUp, message => showStatus(message, 'error'))
  const switchGuestBtn = panel.querySelector<HTMLButtonElement>('#settings-account-switch-guest')
  const signInBtn = panel.querySelector<HTMLButtonElement>('#settings-account-signin')
  const signOutBtn = panel.querySelector<HTMLButtonElement>('#settings-account-signout')

  let busy = false

  const setButtonsDisabled = (disabled: boolean): void => {
    busy = disabled
    for (const btn of [refreshBtn, switchGuestBtn, signInBtn, signOutBtn]) {
      if (btn) btn.disabled = disabled
    }
  }

  const applyState = (state: ZipplyAuthState): void => {
    const isZipply = state.authMode === 'zipply'
    const isAuthed = isZipply && state.sessionStatus === 'authenticated'
    const isExpired = isZipply && state.sessionStatus === 'expired'
    const electron = isElectronAuthAvailable()

    if (nameEl) {
      if (isAuthed) {
        nameEl.textContent = state.profile?.displayName || 'Пользователь Zipply'
      } else if (isExpired) {
        nameEl.textContent = state.profile?.displayName || 'Сессия Zipply истекла'
      } else {
        nameEl.textContent = 'Гость'
      }
    }

    if (metaEl) {
      if (isAuthed && state.profile) {
        const handle = state.profile.username ? `@${state.profile.username.replace(/^@/, '')}` : state.profile.email || 'Аккаунт Zipply'
        metaEl.textContent = handle
        metaEl.dataset.accent = state.profile.username ? 'true' : 'false'
      } else if (isExpired) {
        metaEl.textContent = 'Сессия истекла'
        metaEl.dataset.accent = 'false'
      } else {
        metaEl.textContent = 'Гостевой режим • свой API'
        metaEl.dataset.accent = 'false'
      }
    }

    if (modeBadgeEl) {
      modeBadgeEl.hidden = false
      if (isAuthed) {
        modeBadgeEl.textContent = 'Аккаунт Zipply'
        modeBadgeEl.dataset.saved = 'true'
        modeBadgeEl.dataset.state = 'zipply'
      } else if (isExpired) {
        modeBadgeEl.textContent = 'Сессия истекла'
        modeBadgeEl.dataset.saved = 'false'
        modeBadgeEl.dataset.state = 'expired'
      } else {
        modeBadgeEl.textContent = 'Гостевой режим'
        modeBadgeEl.dataset.saved = 'false'
        modeBadgeEl.dataset.state = 'guest'
      }
    }

    if (limitsCardEl) {
      limitsCardEl.hidden = !isZipply
    }

    if (telegramAlertEl) {
      telegramAlertEl.hidden = !(isZipply && state.limits?.requiresTelegramLink)
    }

    freshness.textContent = isAuthed ? limitsFreshness(state) : ''
    freshness.hidden = !freshness.textContent
    if (isZipply) {
      const sub = state.limits?.subscription
      const windows = sub?.windows.filter(w => Object.hasOwn(names, w.window)) ?? []
      const rows = [
        [fiveHoursTextEl, fiveHoursFillEl, fiveHoursResetEl],
        [weekTextEl, weekFillEl, weekResetEl]
      ]
      rows.forEach(([label, fill, reset], index) => {
        const win = windows[index]
        const item = label?.closest<HTMLElement>('.settings-limit-item')
        if (item) item.hidden = !win
        if (win) renderSubscriptionWindow(names[win.window], win, label, fill, reset)
      })
      if (planEl) {
        const amount = formatWallet(state.limits?.wallet)
        const balance = amount ? 'Баланс ' + amount : ''
        const walletSuffix = balance ? ' · ' + balance : ''
        if (sub?.planName || state.limits?.activePlanId) {
          const name = sub?.planName || state.limits?.activePlanId
          const expRaw = sub?.expiresAt || state.limits?.activeExpiresAt
          const exp = expRaw ? ` (до ${formatResetAt(expRaw)})` : ''
          planEl.textContent = `Тариф: ${name}${exp}${walletSuffix}`
        } else {
          planEl.textContent = state.limits
            ? balance || 'Баланс недоступен'
            : 'Лимиты не загружены'
        }
      }
    }
    void renderDailyActivityGrid(
      state.history,
      activityGridEl,
      activityMonthsEl,
      activityTooltipEl,
      activityTooltipDateEl,
      activityTooltipMetaEl
    )

    if (topUp) topUp.hidden = !isAuthed || !electron
    accountId = isAuthed && state.profile?.id ? String(state.profile.id) : ''
    if (fundingHint) fundingHint.hidden = !isAuthed || !!state.limits?.subscription
    if (overageRow) overageRow.hidden = !accountId || !state.limits?.subscription
    if (overage) {
      try { overage.checked = !!accountId && appStorage.getItem('zipply_wallet_overage_account') === accountId }
      catch { overage.checked = false }
    }
    if (refreshBtn) refreshBtn.hidden = !isZipply || !electron
    if (switchGuestBtn) switchGuestBtn.hidden = !isZipply || !electron
    if (signOutBtn) signOutBtn.hidden = !isZipply || !electron
    if (signInBtn) {
      signInBtn.hidden = isAuthed
      signInBtn.textContent = isExpired ? 'Войти снова через Zipply' : 'Войти через Zipply'
    }
    if (webBtn) webBtn.hidden = !electron

    syncAvatar(state)
  }

  const refresh = async (): Promise<void> => {
    try {
      const state = await loadAuthState()
      applyState(state)
    } catch {
      /* ignore */
    }
  }

  refreshBtn?.addEventListener('click', async () => {
    if (busy) return
    setButtonsDisabled(true)
    try {
      const next = await refreshProfileAndLimits()
      applyState(next)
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

  webBtn?.addEventListener('click', () => {
    void openZipplySessionsWeb().catch(() => showStatus('Не удалось открыть список сеансов.', 'error'))
  })

  signInBtn?.addEventListener('click', async () => {
    if (!isElectronAuthAvailable()) {
      showStatus('Вход через Zipply доступен только в приложении Zipply Desktop', 'neutral')
      return
    }
    if (busy) return
    setButtonsDisabled(true)
    showStatus('Откройте окно браузера для входа в Zipply…', 'neutral')
    try {
      const next = await startZipplySignIn()
      applyState(next)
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

  switchGuestBtn?.addEventListener('click', async () => {
    if (busy) return
    const account = accountId
    if (!await askDecision({
      title: 'Перейти в гостевой режим?',
      detail: 'Для следующих запросов понадобится своё подключение API. История чатов останется на устройстве.',
      confirm: 'Перейти'
    }) || busy || account !== accountId || root.hidden) return
    setButtonsDisabled(true)
    try {
      const next = await enterGuestMode()
      applyState(next)
      showStatus('Включён гостевой режим со своим API', 'success')
      onModeChanged?.()
    } catch (error) {
      showStatus(connectionFeedback(error, 'Не удалось переключиться в гостевой режим'), 'error')
    } finally {
      setButtonsDisabled(false)
    }
  })

  signOutBtn?.addEventListener('click', async () => {
    if (busy) return
    const account = accountId
    if (!await askDecision({
      title: 'Выйти из аккаунта?',
      detail: 'Запросы к моделям Zipply могут прерваться. Для доступа к ним потребуется снова войти. Локальная история сохранится.',
      confirm: 'Выйти', danger: true
    }) || busy || account !== accountId || root.hidden) return
    setButtonsDisabled(true)
    try {
      const next = await signOutZipply()
      applyState(next)
      showStatus('Вы вышли из аккаунта Zipply', 'neutral')
      onModeChanged?.()
    } catch (error) {
      showStatus(connectionFeedback(error, 'Не удалось выйти из аккаунта'), 'error')
    } finally {
      setButtonsDisabled(false)
    }
  })

  subscribeAuthState(state => {
    applyState(state)
  })

  void refresh()

  return { refresh }
}
