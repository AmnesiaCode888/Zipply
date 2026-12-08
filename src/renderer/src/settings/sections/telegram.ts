import type { TelegramBotState } from '../../../../shared/telegram'
import type { SettingsStatusState } from '../settings-controls'

export interface TelegramSectionDeps {
  root: HTMLElement
  showStatus: (message: string, state?: SettingsStatusState) => void
}

export interface TelegramSectionApi {
  refresh: () => Promise<void>
}

const STATUS_LABELS: Record<TelegramBotState['status'], string> = {
  unconfigured: 'Не настроен',
  stopped: 'Остановлен',
  starting: 'Запуск…',
  running: 'Запущен',
  error: 'Ошибка'
}

export function mountTelegramSection(deps: TelegramSectionDeps): TelegramSectionApi {
  const { root, showStatus } = deps
  const tokenInput = root.querySelector<HTMLInputElement>('#settings-telegram-token')
  const tokenBadge = root.querySelector<HTMLElement>('#settings-telegram-token-badge')
  const saveBtn = root.querySelector<HTMLButtonElement>('#settings-telegram-save')
  const clearBtn = root.querySelector<HTMLButtonElement>('#settings-telegram-clear')
  const enabledSwitch = root.querySelector<HTMLButtonElement>('#settings-telegram-enabled')
  const statusTag = root.querySelector<HTMLElement>('#settings-telegram-status')
  const statusDesc = root.querySelector<HTMLElement>('#settings-telegram-status-desc')
  const generateCodeBtn = root.querySelector<HTMLButtonElement>('#settings-telegram-pair-btn')
  const pairCodeBox = root.querySelector<HTMLElement>('#settings-telegram-pair-box')
  const pairCodeValue = root.querySelector<HTMLElement>('#settings-telegram-pair-code')
  const pairCodeCopyBtn = root.querySelector<HTMLButtonElement>('#settings-telegram-pair-copy')
  const pairCodeExpiry = root.querySelector<HTMLElement>('#settings-telegram-pair-expiry')
  const usersList = root.querySelector<HTMLElement>('#settings-telegram-users-list')
  const usersEmpty = root.querySelector<HTMLElement>('#settings-telegram-users-empty')

  let currentState: TelegramBotState | undefined
  let countdownTimer: number | undefined

  const clearCountdown = (): void => {
    if (countdownTimer !== undefined) {
      window.clearInterval(countdownTimer)
      countdownTimer = undefined
    }
  }

  const updateExpiryLabel = (): void => {
    const code = currentState?.pairingCode
    if (!pairCodeBox || !pairCodeExpiry || !code) {
      if (pairCodeBox) pairCodeBox.hidden = true
      clearCountdown()
      return
    }
    const remainingSec = Math.max(0, Math.ceil((code.expiresAt - Date.now()) / 1000))
    if (remainingSec <= 0) {
      pairCodeBox.hidden = true
      clearCountdown()
      return
    }
    const mins = Math.floor(remainingSec / 60)
    const secs = String(remainingSec % 60).padStart(2, '0')
    pairCodeExpiry.textContent = `Действует ещё ${mins}:${secs}`
  }

  const renderState = (state: TelegramBotState): void => {
    currentState = state

    if (tokenBadge) {
      tokenBadge.textContent = state.hasToken ? 'Токен сохранён' : 'Не задан'
    }
    if (clearBtn) {
      clearBtn.hidden = !state.hasToken
    }
    if (enabledSwitch) {
      enabledSwitch.setAttribute('aria-checked', String(state.enabled))
      enabledSwitch.disabled = !state.hasToken
    }
    if (statusTag) {
      statusTag.textContent = STATUS_LABELS[state.status]
    }
    if (statusDesc) {
      if (state.status === 'running' && state.botUsername) {
        statusDesc.textContent = `Активен бот @${state.botUsername}`
      } else if (state.status === 'error' && state.error) {
        statusDesc.textContent = state.error
      } else if (state.hasToken) {
        statusDesc.textContent = 'Включите тумблер, чтобы запустить опрос обновлений'
      } else {
        statusDesc.textContent = 'Создайте бота через @BotFather и вставьте токен выше'
      }
    }

    if (generateCodeBtn) {
      generateCodeBtn.disabled = !state.hasToken
    }

    if (pairCodeBox && pairCodeValue) {
      if (state.pairingCode && state.pairingCode.expiresAt > Date.now()) {
        pairCodeBox.hidden = false
        pairCodeValue.textContent = `/start ${state.pairingCode.code}`
        clearCountdown()
        updateExpiryLabel()
        countdownTimer = window.setInterval(updateExpiryLabel, 1000)
      } else {
        pairCodeBox.hidden = true
        clearCountdown()
      }
    }

    if (usersList && usersEmpty) {
      usersList.innerHTML = ''
      usersEmpty.hidden = state.pairedUsers.length > 0
      for (const user of state.pairedUsers) {
        const row = document.createElement('div')
        row.className = 'settings-row'

        const info = document.createElement('div')
        info.className = 'settings-row-info'

        const label = document.createElement('span')
        label.className = 'settings-row-label'
        const displayName = user.firstName || (user.username ? `@${user.username}` : `ID ${user.userId}`)
        label.textContent = user.username && user.firstName ? `${user.firstName} (@${user.username})` : displayName

        const desc = document.createElement('p')
        desc.className = 'settings-row-desc'
        desc.textContent = `Telegram ID: ${user.userId}`

        info.append(label, desc)

        const unlinkBtn = document.createElement('button')
        unlinkBtn.className = 'settings-action-btn settings-action-danger'
        unlinkBtn.type = 'button'
        unlinkBtn.textContent = 'Отвязать'
        unlinkBtn.addEventListener('click', async () => {
          const res = await window.api?.telegram?.unlinkUser(user.userId)
          if (res?.state) renderState(res.state)
          showStatus('Аккаунт отвязан', 'neutral')
        })

        row.append(info, unlinkBtn)
        usersList.append(row)
      }
    }
  }

  saveBtn?.addEventListener('click', async () => {
    const raw = tokenInput?.value.trim() || ''
    if (!raw) {
      showStatus('Введите токен бота от @BotFather', 'error')
      return
    }
    saveBtn.disabled = true
    showStatus('Проверка токена…', 'neutral')
    try {
      const res = await window.api?.telegram?.saveToken(raw)
      if (res?.state) renderState(res.state)
      if (res?.ok) {
        if (tokenInput) tokenInput.value = ''
        showStatus('Telegram-бот подключён', 'success')
      } else {
        showStatus(res?.error || 'Не удалось проверить токен', 'error')
      }
    } finally {
      saveBtn.disabled = false
    }
  })

  clearBtn?.addEventListener('click', async () => {
    const res = await window.api?.telegram?.clearToken()
    if (res?.state) renderState(res.state)
    if (tokenInput) tokenInput.value = ''
    showStatus('Токен удалён', 'neutral')
  })

  enabledSwitch?.addEventListener('click', async () => {
    if (!currentState?.hasToken) return
    const next = !currentState.enabled
    const res = await window.api?.telegram?.setEnabled(next)
    if (res?.state) renderState(res.state)
    showStatus(next ? 'Telegram-бот запускается…' : 'Telegram-бот остановлен', 'neutral')
  })

  generateCodeBtn?.addEventListener('click', async () => {
    const res = await window.api?.telegram?.generatePairCode()
    if (res?.state) renderState(res.state)
    showStatus('Код привязки создан на 5 минут', 'success')
  })

  pairCodeCopyBtn?.addEventListener('click', async () => {
    const cmd = pairCodeValue?.textContent?.trim()
    if (!cmd) return
    try {
      await navigator.clipboard.writeText(cmd)
      showStatus('Команда скопирована', 'success')
    } catch {
      showStatus('Не удалось скопировать', 'error')
    }
  })

  window.api?.telegram?.onStateChanged(renderState)

  const refresh = async (): Promise<void> => {
    const state = await window.api?.telegram?.getState()
    if (state) renderState(state)
  }

  return { refresh }
}
