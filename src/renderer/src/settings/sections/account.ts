import type { UsageWindowSnapshot, ZipplyAuthState } from '../../../../shared/auth'
import {
  enterGuestMode,
  isElectronAuthAvailable,
  loadAuthState,
  openZipplySessionsWeb,
  refreshProfileAndLimits,
  resolveAuthAvatarUrl,
  signOutZipply,
  startZipplySignIn,
  subscribeAuthState
} from '../../services/authService'
import { bindConfirmButton, type SettingsStatusState } from '../settings-controls'

import defaultAvatarUrl from '../../assets/sidebar-avatar.png'

export interface AccountSectionContext {
  root: HTMLElement
  showStatus: (message: string, state?: SettingsStatusState) => void
  onModeChanged?: () => void
}

export interface AccountSectionHandle {
  refresh(): Promise<void>
}

const DEFAULT_AVATAR_SRC = defaultAvatarUrl

function formatAmount(value: number): string {
  if (!Number.isFinite(value)) return '0'
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/\.?0+$/, '')
}

function formatResetAt(iso: string | null): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  return new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'short' }).format(date)
}

function renderUsageWindow(
  win: UsageWindowSnapshot | undefined,
  textEl: HTMLElement | null,
  fillEl: HTMLElement | null,
  resetEl: HTMLElement | null
): void {
  if (!win || win.limit <= 0) {
    if (textEl) textEl.textContent = 'Нет данных'
    if (fillEl) {
      fillEl.style.width = '0%'
      fillEl.removeAttribute('data-tone')
    }
    if (resetEl) resetEl.textContent = 'Сброс: —'
    return
  }

  const used = Math.max(0, win.spent + win.reserved)
  const pct = Math.max(0, Math.min(100, Math.round((used / win.limit) * 100)))
  if (textEl) {
    textEl.textContent = `${formatAmount(used)} / ${formatAmount(win.limit)} (${pct}%)`
  }
  if (fillEl) {
    fillEl.style.width = `${pct}%`
    if (pct >= 95) {
      fillEl.dataset.tone = 'danger'
    } else if (pct >= 80) {
      fillEl.dataset.tone = 'warn'
    } else {
      fillEl.removeAttribute('data-tone')
    }
  }
  if (resetEl) {
    resetEl.textContent = `Сброс: ${formatResetAt(win.resetsAt)}`
  }
}

export function mountAccountSection(ctx: AccountSectionContext): AccountSectionHandle {
  const { root, showStatus, onModeChanged } = ctx

  const panel = root.querySelector<HTMLElement>('#settings-panel-account')
  if (!panel) {
    return { refresh: async () => {} }
  }

  const avatarImg = panel.querySelector<HTMLImageElement>('#settings-account-avatar')
  avatarImg?.addEventListener('error', () => {
    if (avatarImg.src !== DEFAULT_AVATAR_SRC && !avatarImg.src.endsWith(DEFAULT_AVATAR_SRC)) {
      avatarImg.src = DEFAULT_AVATAR_SRC
    }
  })
  const nameEl = panel.querySelector<HTMLElement>('#settings-account-name')
  const metaEl = panel.querySelector<HTMLElement>('#settings-account-meta')
  const modeBadgeEl = panel.querySelector<HTMLElement>('#settings-account-mode-badge')
  const telegramAlertEl = panel.querySelector<HTMLElement>('#settings-account-telegram-alert')
  const limitsCardEl = panel.querySelector<HTMLElement>('#settings-account-limits-card')
  const planEl = panel.querySelector<HTMLElement>('#settings-account-plan')

  const fiveHoursTextEl = panel.querySelector<HTMLElement>('#settings-limit-5h-text')
  const fiveHoursFillEl = panel.querySelector<HTMLElement>('#settings-limit-5h-fill')
  const fiveHoursResetEl = panel.querySelector<HTMLElement>('#settings-limit-5h-reset')

  const weekTextEl = panel.querySelector<HTMLElement>('#settings-limit-week-text')
  const weekFillEl = panel.querySelector<HTMLElement>('#settings-limit-week-fill')
  const weekResetEl = panel.querySelector<HTMLElement>('#settings-limit-week-reset')

  const refreshBtn = panel.querySelector<HTMLButtonElement>('#settings-account-refresh')
  const webBtn = panel.querySelector<HTMLButtonElement>('#settings-account-web')
  const switchGuestBtn = panel.querySelector<HTMLButtonElement>('#settings-account-switch-guest')
  const signInBtn = panel.querySelector<HTMLButtonElement>('#settings-account-signin')
  const signOutBtn = panel.querySelector<HTMLButtonElement>('#settings-account-signout')

  let avatarSeq = 0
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
        const parts: string[] = []
        if (state.profile.username) parts.push(`@${state.profile.username.replace(/^@/, '')}`)
        if (state.profile.email) parts.push(state.profile.email)
        metaEl.textContent = parts.length > 0 ? parts.join(' • ') : 'Аккаунт Zipply подключён'
      } else if (isExpired) {
        metaEl.textContent = state.lastError || 'Требуется повторная авторизация через zipply.my'
      } else {
        metaEl.textContent = 'Используется собственный OpenAI-совместимый API'
      }
    }

    if (modeBadgeEl) {
      if (isAuthed) {
        modeBadgeEl.textContent = 'Аккаунт Zipply'
        modeBadgeEl.dataset.saved = 'true'
      } else if (isExpired) {
        modeBadgeEl.textContent = 'Сессия истекла'
        modeBadgeEl.dataset.saved = 'false'
      } else {
        modeBadgeEl.textContent = 'Гостевой режим'
        modeBadgeEl.dataset.saved = 'false'
      }
    }

    if (limitsCardEl) {
      limitsCardEl.hidden = !isZipply
    }

    if (telegramAlertEl) {
      telegramAlertEl.hidden = !(isZipply && state.limits?.requiresTelegramLink)
    }

    if (isZipply) {
      renderUsageWindow(state.limits?.fiveHours, fiveHoursTextEl, fiveHoursFillEl, fiveHoursResetEl)
      renderUsageWindow(state.limits?.week, weekTextEl, weekFillEl, weekResetEl)
      if (planEl) {
        if (state.limits?.activePlanId) {
          const avg = state.limits.averageCostPerRequest != null
            ? ` • ср. запрос ~${formatAmount(state.limits.averageCostPerRequest)}`
            : ''
          const exp = state.limits.activeExpiresAt ? ` (до ${formatResetAt(state.limits.activeExpiresAt)})` : ''
          planEl.textContent = `Тариф: ${state.limits.activePlanId}${exp}${avg}`
        } else {
          planEl.textContent = state.limits ? 'Бесплатный или стандартный лимит Zipply' : 'Лимиты не загружены'
        }
      }
    }

    if (refreshBtn) refreshBtn.hidden = !isZipply || !electron
    if (switchGuestBtn) switchGuestBtn.hidden = !isZipply || !electron
    if (signOutBtn) signOutBtn.hidden = !isZipply || !electron
    if (signInBtn) {
      signInBtn.hidden = isAuthed
      signInBtn.textContent = isExpired ? 'Войти снова через Zipply' : 'Войти через Zipply'
    }
    if (webBtn) webBtn.hidden = !electron

    const seq = ++avatarSeq
    void resolveAuthAvatarUrl(state).then(blobUrl => {
      if (seq !== avatarSeq || !avatarImg) return
      avatarImg.src = blobUrl || DEFAULT_AVATAR_SRC
    }).catch(() => {
      if (seq !== avatarSeq || !avatarImg) return
      avatarImg.src = DEFAULT_AVATAR_SRC
    })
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
    showStatus('Обновляем профиль и лимиты Zipply…', 'neutral')
    try {
      const next = await refreshProfileAndLimits()
      applyState(next)
      if (next.sessionStatus === 'expired') {
        showStatus(next.lastError || 'Сессия Zipply истекла — войдите снова', 'error')
      } else {
        showStatus('Данные аккаунта и лимиты обновлены', 'success')
      }
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'Не удалось обновить лимиты', 'error')
    } finally {
      setButtonsDisabled(false)
    }
  })

  webBtn?.addEventListener('click', () => {
    void openZipplySessionsWeb()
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
        showStatus(next.lastError, 'error')
      }
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'Не удалось выполнить вход', 'error')
    } finally {
      setButtonsDisabled(false)
    }
  })

  switchGuestBtn?.addEventListener('click', async () => {
    if (busy) return
    setButtonsDisabled(true)
    try {
      const next = await enterGuestMode()
      applyState(next)
      showStatus('Включён гостевой режим со своим API', 'success')
      onModeChanged?.()
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'Не удалось переключиться в гостевой режим', 'error')
    } finally {
      setButtonsDisabled(false)
    }
  })

  bindConfirmButton(signOutBtn, async () => {
    if (busy) return
    setButtonsDisabled(true)
    try {
      const next = await signOutZipply()
      applyState(next)
      showStatus('Вы вышли из аккаунта Zipply', 'neutral')
      onModeChanged?.()
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'Не удалось выйти из аккаунта', 'error')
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
