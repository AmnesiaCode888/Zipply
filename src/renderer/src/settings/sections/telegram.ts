import type { TelegramBotState, TelegramSettingsActionResult } from '../../../../shared/telegram'
import { askDecision } from '../../decision-dialog'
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
  const telegram = window.api?.telegram
  let inFlight = false
  let revision = 0
  const stopNote = 'Бот перестанет принимать сообщения. Задачи, запущенные через него, получат команду остановиться.'
  const syncButtons = (): void => {
    const locked = !telegram || inFlight
    if (saveBtn) saveBtn.disabled = locked
    if (enabledSwitch) enabledSwitch.disabled = locked || !currentState?.hasToken
    if (clearBtn) clearBtn.disabled = locked || !currentState?.hasToken
    if (generateCodeBtn) generateCodeBtn.disabled = locked || !currentState?.hasToken
    for (const btn of usersList?.querySelectorAll('button') ?? []) btn.disabled = locked
  }
  syncButtons()
  if (!telegram && statusDesc) statusDesc.textContent = 'Подключение доступно в приложении Zipply.'
  const run = async (
    send: () => Promise<TelegramSettingsActionResult>,
    success: string,
    failure: string
  ): Promise<boolean> => {
    if (!telegram || inFlight) return false
    inFlight = true
    const seq = ++revision
    syncButtons()
    try {
      const result = await send()
      if (result?.state && seq === revision) renderState(result.state)
      if (!result?.ok || result.state?.status === 'error') {
        showStatus(failure, 'error')
        return false
      }
      showStatus(success, 'success')
      return true
    } catch {
      // Service messages may contain a request URL with the bot token.
      showStatus(failure, 'error')
      return false
    } finally {
      inFlight = false
      syncButtons()
    }
  }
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
    }
    if (statusTag) {
      statusTag.textContent = STATUS_LABELS[state.status]
    }
    if (statusDesc) {
      if (state.status === 'running' && state.botUsername) {
        statusDesc.textContent = `Активен бот @${state.botUsername}`
      } else if (state.status === 'error' && state.error) {
        statusDesc.textContent = 'Не удалось подключиться. Проверьте токен и доступ к сети.'
      } else if (state.hasToken) {
        statusDesc.textContent = 'Включите бота, чтобы получать сообщения из Telegram.'
      } else {
        statusDesc.textContent = 'Создайте бота через @BotFather и вставьте токен ниже'
      }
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
          if (!telegram || inFlight) return
          if (!await askDecision({
            title: 'Отвязать аккаунт?',
            subject: label.textContent || String(user.userId),
            detail: 'Пользователь потеряет доступ к боту. Для повторной привязки понадобится новый код.',
            confirm: 'Отвязать', danger: true
          }) || !unlinkBtn.isConnected) return
          await run(() => telegram.unlinkUser(user.userId), 'Аккаунт отвязан', 'Не удалось отвязать аккаунт.')
        })

        row.append(info, unlinkBtn)
        usersList.append(row)
      }
    }
    syncButtons()
  }

  saveBtn?.addEventListener('click', async () => {
    if (!telegram || inFlight) return
    const raw = tokenInput?.value.trim() || ''
    if (!raw) {
      showStatus('Введите токен бота от @BotFather', 'error')
      return
    }
    if (currentState?.hasToken && !await askDecision({
      title: 'Заменить токен?', detail: stopNote + ' После проверки нового токена бот запустится заново.',
      confirm: 'Заменить'
    })) return
    if (tokenInput?.value.trim() !== raw || root.hidden) return
    showStatus('Проверка токена…', 'neutral')
    const ok = await run(() => telegram.saveToken(raw), 'Telegram-бот подключён',
      'Не удалось подключить бота. Проверьте токен и доступ к сети.')
    if (ok && tokenInput.value.trim() === raw) tokenInput.value = ''
  })

  clearBtn?.addEventListener('click', async () => {
    if (!telegram || inFlight || !currentState?.hasToken) return
    if (!await askDecision({
      title: 'Удалить токен бота?', detail: stopNote + ' Для повторного подключения понадобится токен.',
      confirm: 'Удалить токен', danger: true
    }) || root.hidden) return
    if (await run(() => telegram.clearToken(), 'Токен удалён', 'Не удалось удалить токен.') && tokenInput) {
      tokenInput.value = ''
    }
  })

  enabledSwitch?.addEventListener('click', async () => {
    if (!telegram || !currentState?.hasToken || inFlight) return
    const next = !currentState.enabled
    if (!next && !await askDecision({ title: 'Остановить бота?', detail: stopNote, confirm: 'Остановить' })) return
    if (root.hidden || !currentState?.hasToken || currentState.enabled === next) return
    await run(() => telegram.setEnabled(next), next ? 'Бот включён' : 'Бот остановлен',
      'Не удалось изменить состояние бота. Повторите попытку.')
  })

  generateCodeBtn?.addEventListener('click', async () => {
    if (!telegram || !currentState?.hasToken) return
    await run(() => telegram.generatePairCode(), 'Код привязки создан', 'Не удалось создать код привязки.')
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

  telegram?.onStateChanged(state => {
    revision++
    renderState(state)
  })

  const refresh = async (): Promise<void> => {
    if (!telegram) return
    const seq = revision
    try {
      const state = await telegram.getState()
      if (state && seq === revision) renderState(state)
    } catch {
      if (seq === revision && statusDesc) statusDesc.textContent = 'Не удалось получить состояние бота.'
    }
  }

  return { refresh }
}
