import {
  API_PRESETS,
  getApiPreset,
  isApiPresetId,
  matchApiPresetByBaseUrl,
  type ApiPresetId
} from '../../shared/apiPresets'
import type { UsageWindowSnapshot, ZipplyAuthState } from '../../shared/auth'
import {
  cancelZipplySignIn,
  enterGuestMode,
  getCachedAuthState,
  isElectronAuthAvailable,
  loadAuthState,
  resolveAuthAvatarUrl,
  startZipplyDeviceSignIn,
  startZipplySignIn,
  subscribeAuthState
} from './services/authService'
import { loadRouterStatus, saveRouterSettings } from './services/settingsService'
import {
  bindCustomSelect,
  closeAllSettingsDropdowns,
  initDropdownGlobalDismiss
} from './settings/settings-controls'
import { registerStartupTask } from './startup-loader'
import defaultAvatarUrl from './assets/sidebar-avatar.png'
import { rollText } from './text-reel'

const DEFAULT_AVATAR_SRC = defaultAvatarUrl
const CANCELLED_MESSAGE = 'Авторизация отменена.'
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')

const gateEl = document.getElementById('auth-gate')
const cardEl = gateEl?.querySelector('.auth-gate-card') as HTMLElement | null
const stageEl = document.getElementById('auth-gate-stage')
const titleEl = document.getElementById('auth-gate-title')
const titleReelEl = document.getElementById('auth-gate-title-reel')
const subtitleEl = document.getElementById('auth-gate-subtitle')
const errorEl = document.getElementById('auth-gate-error')
const choicesPane = document.getElementById('auth-gate-choices')
const authorizingPane = document.getElementById('auth-gate-authorizing')
const guestFormPane = document.getElementById('auth-gate-guest-form') as HTMLFormElement | null

const zipplySignInBtn = document.getElementById('auth-gate-zipply') as HTMLButtonElement | null
const zipplySignInLabelEl = document.getElementById('auth-gate-zipply-label')
const deviceSignInBtn = document.getElementById('auth-gate-device') as HTMLButtonElement | null
const deviceCodeEl = document.getElementById('auth-gate-device-code')
const waitTextEl = document.getElementById('auth-gate-wait-text')
const openGuestBtn = document.getElementById('auth-gate-guest') as HTMLButtonElement | null
const cancelAuthBtn = document.getElementById('auth-gate-cancel') as HTMLButtonElement | null
const authGuestFallbackBtn = document.getElementById('auth-gate-authorizing-guest') as HTMLButtonElement | null

const guestPresetSelectEl = document.getElementById('auth-guest-preset-select')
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
let selectedGuestPresetId: ApiPresetId = 'custom'
let guestModelEditedManually = false
let avatarSeq = 0
let busy = false
let cancelledByUser = false
let stageHeightTimer: number | undefined
let lastGateLocked: boolean | null = null
let lastGateView: string | null = null

function transitionStageTo(previousView: string | null, nextView: string, applyDomChanges: () => void): void {
  if (!stageEl || previousView === null || previousView === nextView || reducedMotion.matches) {
    applyDomChanges()
    stageEl?.style.removeProperty('block-size')
    return
  }

  const startHeight = stageEl.getBoundingClientRect().height
  applyDomChanges()
  const activePane = [choicesPane, authorizingPane, guestFormPane].find(p => p && !p.hidden)
  const endHeight = activePane ? activePane.offsetHeight : stageEl.scrollHeight

  if (startHeight <= 0 || endHeight <= 0 || Math.abs(startHeight - endHeight) < 1) {
    stageEl.style.removeProperty('block-size')
    return
  }

  window.clearTimeout(stageHeightTimer)
  stageEl.style.blockSize = `${startHeight}px`
  void stageEl.offsetHeight
  stageEl.style.blockSize = `${endHeight}px`

  const settle = (): void => {
    stageEl.style.removeProperty('block-size')
  }
  stageEl.addEventListener('transitionend', event => {
    if (event.target === stageEl && event.propertyName === 'block-size') settle()
  }, { once: true })
  stageHeightTimer = window.setTimeout(settle, 280)
}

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

const applyGuestPresetSelection = (presetId: ApiPresetId, updateUrlAndModel: boolean): void => {
  selectedGuestPresetId = presetId
  const preset = getApiPreset(presetId)
  if (guestApiKeyInput) {
    guestApiKeyInput.placeholder = preset.keyPlaceholder
  }
  if (updateUrlAndModel) {
    if (guestBaseUrlInput) guestBaseUrlInput.value = preset.baseUrl
    if (guestModelInput && !guestModelEditedManually) {
      guestModelInput.value = preset.defaultModels.model
    }
  }
}

const guestPresetSelect = bindCustomSelect(
  guestPresetSelectEl,
  value => {
    const nextPreset = isApiPresetId(value) ? value : 'custom'
    applyGuestPresetSelection(nextPreset, true)
  },
  open => {
    if (stageEl) stageEl.dataset.dropdownOpen = String(open)
  }
)

if (guestPresetSelect) {
  guestPresetSelect.setOptions(
    API_PRESETS.map(p => ({ value: p.id, label: p.label, group: p.group })),
    selectedGuestPresetId
  )
}

if (gateEl) {
  initDropdownGlobalDismiss(gateEl)
}

guestModelInput?.addEventListener('input', () => {
  guestModelEditedManually = guestModelInput.value.trim().length > 0
})

guestBaseUrlInput?.addEventListener('input', () => {
  const matched = matchApiPresetByBaseUrl(guestBaseUrlInput.value)
  if (matched !== selectedGuestPresetId) {
    selectedGuestPresetId = matched
    guestPresetSelect?.setValue(matched)
    applyGuestPresetSelection(matched, false)
  }
})

async function prefillGuestInputs(): Promise<void> {
  try {
    const status = await loadRouterStatus()
    if (guestBaseUrlInput && !guestBaseUrlInput.value.trim() && status.baseUrl && status.authMode === 'guest') {
      guestBaseUrlInput.value = status.baseUrl
      const matched = isApiPresetId(status.presetId) ? status.presetId : matchApiPresetByBaseUrl(status.baseUrl)
      selectedGuestPresetId = matched
      guestPresetSelect?.setValue(matched)
      applyGuestPresetSelection(matched, false)
    }
    if (guestModelInput && !guestModelInput.value.trim()) {
      guestModelInput.value = status.model || getApiPreset(selectedGuestPresetId).defaultModels.model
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

  const isAuthorizing = state.sessionStatus === 'authorizing'
  const isExpired = state.authMode === 'zipply' && state.sessionStatus === 'expired'
  const viewMode = isAuthorizing
    ? 'authorizing'
    : guestFormOpen
      ? 'guest'
      : isExpired
        ? 'expired'
        : 'choices'

  const prevGateView = lastGateView
  if (lastGateLocked !== visible || (visible && lastGateView !== viewMode)) {
    lastGateLocked = visible
    lastGateView = visible ? viewMode : null
    window.dispatchEvent(new CustomEvent('zipply:auth-gate-changed', {
      detail: { locked: visible, view: viewMode }
    }))
  }

  if (!visible) {
    closeAllSettingsDropdowns()
    if (stageEl) stageEl.dataset.dropdownOpen = 'false'
    return
  }

  const isFirstView = prevGateView === null
  if (cardEl) cardEl.dataset.view = viewMode

  transitionStageTo(prevGateView, viewMode, () => {
    if (choicesPane) choicesPane.hidden = isAuthorizing || guestFormOpen
    if (authorizingPane) authorizingPane.hidden = !isAuthorizing
    if (guestFormPane) guestFormPane.hidden = isAuthorizing || !guestFormOpen
  })

  if (titleEl && subtitleEl) {
    let nextTitle = 'Как войдешь?'
    let nextSubtitle = ''

    if (isAuthorizing) {
      nextTitle = state.deviceFlow ? 'Введи код на сайте' : 'Подтверди в браузере'
    } else if (guestFormOpen) {
      nextTitle = 'Своя API'
      nextSubtitle = 'Укажи OpenAI-совместимый Base URL и модель.'
    } else if (isExpired) {
      nextTitle = 'Сессия истекла'
      nextSubtitle = 'Войди снова через Zipply или переключись на свою API.'
    }

    if (titleReelEl) {
      rollText(titleReelEl, nextTitle, isFirstView ? '' : undefined)
    } else {
      titleEl.textContent = nextTitle
    }
    subtitleEl.textContent = nextSubtitle
    subtitleEl.hidden = nextSubtitle.length === 0
  }

  if (deviceCodeEl) {
    if (isAuthorizing && state.deviceFlow?.userCode) {
      deviceCodeEl.textContent = state.deviceFlow.userCode
      deviceCodeEl.hidden = false
      if (waitTextEl) waitTextEl.textContent = 'Ожидаем подтверждения на zipply.my…'
    } else {
      deviceCodeEl.hidden = true
      deviceCodeEl.textContent = ''
      if (waitTextEl) waitTextEl.textContent = 'Открыта ссылка на zipply.my…'
    }
  }

  const nextZipplyLabel = isExpired ? 'Снова через Zipply' : 'Через Zipply'
  if (zipplySignInLabelEl) {
    zipplySignInLabelEl.textContent = nextZipplyLabel
  } else if (zipplySignInBtn) {
    zipplySignInBtn.textContent = nextZipplyLabel
  }

  if (!guestFormOpen) {
    const cleanErr = cancelledByUser && state.lastError === CANCELLED_MESSAGE ? null : state.lastError
    setErrorMessage(cleanErr)
  }
}

async function handleStartZipplySignIn(): Promise<void> {
  if (busy) return
  cancelledByUser = false
  guestFormOpen = false
  setErrorMessage(null)
  setControlsBusy(true)
  try {
    const next = await startZipplySignIn()
    applyGateView(next)
  } catch (err) {
    if (cancelledByUser && err instanceof Error && err.message === CANCELLED_MESSAGE) {
      setErrorMessage(null)
    } else {
      setErrorMessage(err instanceof Error ? err.message : 'Не удалось выполнить вход через Zipply.')
    }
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
  const preset = getApiPreset(selectedGuestPresetId)
  const model = guestModelInput?.value.trim() || preset.defaultModels.model

  if (!baseUrl) {
    setErrorMessage('Укажите Base URL OpenAI-совместимого API или нажмите «Настроить позже».')
    return
  }

  closeAllSettingsDropdowns()
  setControlsBusy(true)
  try {
    await saveRouterSettings({
      authMode: 'guest',
      presetId: selectedGuestPresetId,
      baseUrl,
      apiMode: preset.defaultApiMode,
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
  cancelledByUser = false
  guestFormOpen = true
  setErrorMessage(null)
  void prefillGuestInputs()
  applyGateView(getCachedAuthState())
}

async function handleStartZipplyDeviceSignIn(): Promise<void> {
  if (busy) return
  cancelledByUser = false
  guestFormOpen = false
  setErrorMessage(null)
  setControlsBusy(true)
  try {
    const next = await startZipplyDeviceSignIn()
    applyGateView(next)
  } catch (err) {
    if (cancelledByUser && err instanceof Error && err.message === CANCELLED_MESSAGE) {
      setErrorMessage(null)
    } else {
      setErrorMessage(err instanceof Error ? err.message : 'Не удалось выполнить вход по коду.')
    }
  } finally {
    setControlsBusy(false)
  }
}

zipplySignInBtn?.addEventListener('click', () => {
  void handleStartZipplySignIn()
})

deviceSignInBtn?.addEventListener('click', () => {
  void handleStartZipplyDeviceSignIn()
})

openGuestBtn?.addEventListener('click', openGuestForm)

cancelAuthBtn?.addEventListener('click', () => {
  cancelledByUser = true
  cancelZipplySignIn()
  setControlsBusy(false)
  setErrorMessage(null)
})

authGuestFallbackBtn?.addEventListener('click', () => {
  cancelledByUser = true
  cancelZipplySignIn()
  setControlsBusy(false)
  guestFormOpen = true
  setErrorMessage(null)
  void prefillGuestInputs()
  applyGateView({ ...getCachedAuthState(), sessionStatus: 'signed_out', lastError: null })
})

guestBackBtn?.addEventListener('click', () => {
  closeAllSettingsDropdowns()
  guestFormOpen = false
  setErrorMessage(null)
  applyGateView(getCachedAuthState())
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
      if (lastGateLocked !== false) {
        lastGateLocked = false
        window.dispatchEvent(new CustomEvent('zipply:auth-gate-changed', { detail: { locked: false } }))
      }
    })
)
