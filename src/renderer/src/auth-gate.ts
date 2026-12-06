import type { UsageWindowSnapshot, ZipplyAuthState } from '../../shared/auth'
import {
  cancelZipplySignIn,
  enterGuestMode,
  isElectronAuthAvailable,
  loadAuthState,
  resolveAuthAvatarUrl,
  startZipplySignIn,
  subscribeAuthState
} from './services/authService'
import { loadRouterStatus, saveRouterSettings } from './services/settingsService'
import { registerStartupTask } from './startup-loader'

const DEFAULT_AVATAR_SRC = './src/assets/sidebar-avatar.png'

const gateEl = document.getElementById('auth-gate')
const titleEl = document.getElementById('auth-gate-title')
const subtitleEl = document.getElementById('auth-gate-subtitle')
const errorEl = document.getElementById('auth-gate-error')
const choicesPane = document.getElementById('auth-gate-choices')
const authorizingPane = document.getElementById('auth-gate-authorizing')
const guestFormPane = document.getElementById('auth-gate-guest-form') as HTMLFormElement | null

const zipplySignInBtn = document.getElementById('auth-gate-zipply') as HTMLButtonElement | null
const openGuestBtn = document.getElementById('auth-gate-guest') as HTMLButtonElement | null
const cancelAuthBtn = document.getElementById('auth-gate-cancel') as HTMLButtonElement | null
const authGuestFallbackBtn = document.getElementById('auth-gate-authorizing-guest') as HTMLButtonElement | null

const guestBaseUrlInput = document.getElementById('auth-guest-base-url') as HTMLInputElement | null
const guestApiKeyInput = document.getElementById('auth-guest-api-key') as HTMLInputElement | null
const guestModelInput = document.getElementById('auth-guest-model') as HTMLInputElement | null
const guestSubmitBtn = document.getElementById('auth-guest-submit') as HTMLButtonElement | null
const guestSkipBtn = document.getElementById('auth-guest-skip') as HTMLButtonElement | null
const guestBackBtn = document.getElementById('auth-guest-back') as HTMLButtonElement | null

const sidebarProfileBtn = document.getElementById('sidebar-profile')
const sidebarProfileImg = sidebarProfileBtn?.querySelector('img') ?? null
const sidebarProfileNameEl = sidebarProfileBtn?.querySelector('.sidebar-profile-name') ?? null

let guestFormOpen = false
let avatarSeq = 0
let busy = false

function isWindowNearLimit(win: UsageWindowSnapshot | undefined): boolean {
  if (!win || win.limit <= 0) return false
  return (win.spent + win.reserved) / win.limit >= 0.85
}

function shouldShowGate(state: ZipplyAuthState): boolean {
  if (!isElectronAuthAvailable()) return false
  if (state.authMode === 'guest') return false
  if (state.authMode === 'zipply' && state.sessionStatus === 'authenticated') return false
  return true
}

function setErrorMessage(message: string | null): void {
  if (!errorEl) return
  const clean = message?.trim() || ''
  errorEl.textContent = clean
  errorEl.hidden = clean.length === 0
}

function setControlsBusy(nextBusy: boolean): void {
  busy = nextBusy
  for (const btn of [zipplySignInBtn, openGuestBtn, guestSubmitBtn, guestSkipBtn, guestBackBtn]) {
    if (btn) btn.disabled = nextBusy
  }
}

async function prefillGuestInputs(): Promise<void> {
  try {
    const status = await loadRouterStatus()
    if (guestBaseUrlInput && !guestBaseUrlInput.value.trim() && status.baseUrl && status.authMode === 'guest') {
      guestBaseUrlInput.value = status.baseUrl
    }
    if (guestModelInput && !guestModelInput.value.trim()) {
      guestModelInput.value = status.model || 'gpt-4.1'
    }
  } catch {
    if (guestModelInput && !guestModelInput.value.trim()) {
      guestModelInput.value = 'gpt-4.1'
    }
  }
}

function syncSidebarProfile(state: ZipplyAuthState): void {
  if (!sidebarProfileBtn) return

  if (sidebarProfileNameEl) {
    if (state.authMode === 'zipply' && state.sessionStatus === 'authenticated') {
      sidebarProfileNameEl.textContent = state.profile?.displayName || 'Zipply'
    } else if (state.authMode === 'zipply') {
      sidebarProfileNameEl.textContent = state.profile?.displayName || 'Zipply (не в сети)'
    } else {
      sidebarProfileNameEl.textContent = 'Гость'
    }
  }

  const warn = state.authMode === 'zipply' && (
    Boolean(state.limits?.requiresTelegramLink) ||
    isWindowNearLimit(state.limits?.fiveHours) ||
    isWindowNearLimit(state.limits?.week)
  )
  if (warn) {
    sidebarProfileBtn.setAttribute('data-limit-warning', 'true')
  } else {
    sidebarProfileBtn.removeAttribute('data-limit-warning')
  }

  const seq = ++avatarSeq
  void resolveAuthAvatarUrl(state).then(blobUrl => {
    if (seq !== avatarSeq || !sidebarProfileImg) return
    sidebarProfileImg.src = blobUrl || DEFAULT_AVATAR_SRC
  }).catch(() => {
    if (seq !== avatarSeq || !sidebarProfileImg) return
    sidebarProfileImg.src = DEFAULT_AVATAR_SRC
  })
}

function applyGateView(state: ZipplyAuthState): void {
  syncSidebarProfile(state)

  if (!gateEl) return
  const visible = shouldShowGate(state)
  gateEl.hidden = !visible
  if (visible) {
    document.body.setAttribute('data-auth-gate', 'true')
  } else {
    document.body.removeAttribute('data-auth-gate')
    guestFormOpen = false
  }

  if (!visible) return

  const isAuthorizing = state.sessionStatus === 'authorizing'
  const isExpired = state.authMode === 'zipply' && state.sessionStatus === 'expired'

  if (choicesPane) choicesPane.hidden = isAuthorizing || guestFormOpen
  if (authorizingPane) authorizingPane.hidden = !isAuthorizing
  if (guestFormPane) guestFormPane.hidden = isAuthorizing || !guestFormOpen

  if (titleEl && subtitleEl) {
    if (isAuthorizing) {
      titleEl.textContent = 'Подтвердите вход в браузере'
      subtitleEl.textContent = 'После подтверждения на zipply.my приложение автоматически разблокируется.'
    } else if (guestFormOpen) {
      titleEl.textContent = 'Гостевой режим со своим API'
      subtitleEl.textContent = 'Укажите OpenAI-совместимый Base URL и модель. Вы сможете сменить режим в настройках.'
    } else if (isExpired) {
      titleEl.textContent = 'Сессия Zipply истекла'
      subtitleEl.textContent = 'Войдите снова через Zipply или переключитесь на свой API в гостевом режиме.'
    } else {
      titleEl.textContent = 'Добро пожаловать в Zipply'
      subtitleEl.textContent = 'Войдите в аккаунт Zipply для доступа к моделям и лимитам или подключите свой OpenAI-совместимый API.'
    }
  }

  if (zipplySignInBtn) {
    zipplySignInBtn.textContent = isExpired ? 'Войти снова через Zipply' : 'Войти через Zipply'
  }

  if (!guestFormOpen) {
    setErrorMessage(state.lastError)
  }
}

async function handleStartZipplySignIn(): Promise<void> {
  if (busy) return
  guestFormOpen = false
  setErrorMessage(null)
  setControlsBusy(true)
  try {
    const next = await startZipplySignIn()
    applyGateView(next)
  } catch (err) {
    setErrorMessage(err instanceof Error ? err.message : 'Не удалось выполнить вход через Zipply.')
  } finally {
    setControlsBusy(false)
  }
}

async function handleGuestSubmit(event: SubmitEvent): Promise<void> {
  event.preventDefault()
  if (busy) return
  setErrorMessage(null)

  const baseUrl = guestBaseUrlInput?.value.trim() || ''
  const apiKey = guestApiKeyInput?.value.trim() || ''
  const model = guestModelInput?.value.trim() || 'gpt-4.1'

  if (!baseUrl) {
    setErrorMessage('Укажите Base URL OpenAI-совместимого API или нажмите «Настроить позже».')
    return
  }

  setControlsBusy(true)
  try {
    await saveRouterSettings({
      authMode: 'guest',
      baseUrl,
      apiMode: 'chat_completions',
      model,
      ...(apiKey ? { apiKey } : {})
    })
    const state = await enterGuestMode()
    applyGateView(state)
  } catch (err) {
    setErrorMessage(err instanceof Error ? err.message : 'Не удалось сохранить настройки гостевого API.')
  } finally {
    setControlsBusy(false)
  }
}

async function handleGuestSkip(): Promise<void> {
  if (busy) return
  setErrorMessage(null)
  setControlsBusy(true)
  try {
    const state = await enterGuestMode()
    applyGateView(state)
  } catch (err) {
    setErrorMessage(err instanceof Error ? err.message : 'Не удалось переключиться в гостевой режим.')
  } finally {
    setControlsBusy(false)
  }
}

function openGuestForm(): void {
  if (busy) return
  guestFormOpen = true
  setErrorMessage(null)
  void prefillGuestInputs()
  void loadAuthState().then(applyGateView).catch(() => {})
}

zipplySignInBtn?.addEventListener('click', () => {
  void handleStartZipplySignIn()
})

openGuestBtn?.addEventListener('click', openGuestForm)

cancelAuthBtn?.addEventListener('click', () => {
  cancelZipplySignIn()
  setControlsBusy(false)
})

authGuestFallbackBtn?.addEventListener('click', () => {
  cancelZipplySignIn()
  setControlsBusy(false)
  guestFormOpen = true
  void prefillGuestInputs()
  void loadAuthState().then(applyGateView).catch(() => {})
})

guestBackBtn?.addEventListener('click', () => {
  guestFormOpen = false
  setErrorMessage(null)
  void loadAuthState().then(applyGateView).catch(() => {})
})

guestSkipBtn?.addEventListener('click', () => {
  void handleGuestSkip()
})

guestFormPane?.addEventListener('submit', event => {
  void handleGuestSubmit(event)
})

subscribeAuthState(state => {
  applyGateView(state)
})

registerStartupTask(
  loadAuthState()
    .then(state => {
      applyGateView(state)
    })
    .catch(() => {
      if (gateEl) gateEl.hidden = true
      document.body.removeAttribute('data-auth-gate')
    })
)
