import { syncLimitNotice } from './services/limitNotice'
import { connectionFeedback, endpointIssue } from './services/connectionFeedback'
import { reducedMotion } from './motion-preference'
import {
  API_PRESETS,
  getApiPreset,
  isApiPresetId,
  matchApiPresetByBaseUrl,
  type ApiPresetId
} from '../../shared/apiPresets'
import type { ZipplyAuthState } from '../../shared/auth'
import { syncSidebarUsage } from './sidebar-usage'
import {
  cancelZipplySignIn,
  enterGuestMode,
  getCachedAuthState,
  isElectronAuthAvailable,
  loadAuthState,
  bindAuthAvatar,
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
import { rollText } from './text-reel'

const CANCELLED_MESSAGE = 'Авторизация отменена.'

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
const syncSidebarAvatar = bindAuthAvatar(sidebarProfileBtn?.querySelector('img') ?? null)
const sidebarProfileNameEl = sidebarProfileBtn?.querySelector('.sidebar-profile-name') ?? null

let guestFormOpen = false
let selectedGuestPresetId: ApiPresetId = 'custom'
let guestModelEditedManually = false
let busy = false
let cancelledByUser = false
let signInSequence = 0
let prefillSequence = 0
let stageHeightTimer: number | undefined
let lastGateLocked: boolean | null = null
let lastGateView: string | null = null
let gateState = getCachedAuthState()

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
  if (cardEl) cardEl.ariaBusy = String(nextBusy)
  for (const btn of [zipplySignInBtn, deviceSignInBtn, openGuestBtn, guestSubmitBtn, guestSkipBtn,
    guestBackBtn, guestBaseUrlInput, guestApiKeyInput, guestModelInput,
    document.getElementById('auth-guest-preset-trigger') as HTMLButtonElement | null]) {
    if (btn) btn.disabled = nextBusy
  }
  if (guestSubmitBtn) guestSubmitBtn.textContent = guestFormOpen && nextBusy ? 'Подключение…' : 'Продолжить'
  if (deviceSignInBtn) deviceSignInBtn.hidden = !window.api?.auth?.signInDevice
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
  const sequence = ++prefillSequence
  try {
    const status = await loadRouterStatus()
    if (prefillSequence !== sequence || !guestFormOpen) return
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
    if (prefillSequence !== sequence || !guestFormOpen) return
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
    (!state.limits?.wallet?.available && !state.limits?.wallet?.reserved &&
      Boolean(state.limits?.subscription?.windows.some(w => w.remainingPercent !== null && w.remainingPercent <= 15)))
  )
  if (warn) {
    sidebarProfileBtn.setAttribute('data-limit-warning', 'true')
  } else {
    sidebarProfileBtn.removeAttribute('data-limit-warning')
  }

  syncSidebarAvatar(state)
  syncSidebarUsage(state)
}

function applyGateView(state: ZipplyAuthState): void {
  gateState = state
  syncSidebarProfile(state)
  syncLimitNotice(state)

  if (!gateEl) return
  const visible = shouldShowGate(state)
  gateEl.hidden = !visible
  if (visible) {
    document.body.setAttribute('data-auth-gate', 'true')
    if (document.body.dataset.section === 'settings' || document.body.dataset.section === 'plugins') {
      window.dispatchEvent(new CustomEvent('zipply:set-section', { detail: { section: 'workspace' } }))
    }
    if (deviceSignInBtn) deviceSignInBtn.hidden = !window.api?.auth?.signInDevice
  } else {
    document.body.removeAttribute('data-auth-gate')
    guestFormOpen = false
    if (guestApiKeyInput) guestApiKeyInput.value = ''
    if (deviceCodeEl) deviceCodeEl.textContent = ''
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
    if (prevGateView !== null) closeAllSettingsDropdowns()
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
  if (prevGateView !== viewMode) {
    closeAllSettingsDropdowns()
    gateEl.scrollTop = 0
    gateEl.ownerDocument?.defaultView?.requestAnimationFrame(() => {
      if (prevGateView === null || gateEl.hidden || lastGateView !== viewMode || gateEl.contains(document.activeElement)) return
      const first = isAuthorizing ? cancelAuthBtn : guestFormOpen
        ? document.getElementById('auth-guest-preset-trigger') : zipplySignInBtn
      first?.focus({ preventScroll: true })
    })
  }

  if (titleEl && subtitleEl) {
    let nextTitle = 'Вход в Zipply'
    let nextSubtitle = ''

    if (isAuthorizing) {
      nextTitle = state.deviceFlow ? 'Введите код на сайте' : 'Подтвердите вход'
    } else if (guestFormOpen) {
      nextTitle = 'Свой API'
      nextSubtitle = 'Укажите адрес API и название модели.'
    } else if (isExpired) {
      nextTitle = 'Сессия истекла'
      nextSubtitle = 'Войдите снова или подключите свой API.'
    }
    if (state.sessionOnly && !isAuthorizing) {
      nextSubtitle = guestFormOpen
        ? 'Системное хранилище недоступно. Ключ и настройки API сохранятся только до закрытия Zipply.'
        : 'Системное хранилище недоступно. После перезапуска Zipply нужно будет войти снова.'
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

  const nextZipplyLabel = isExpired ? 'Войти снова' : 'Через Zipply'
  if (zipplySignInLabelEl) {
    zipplySignInLabelEl.textContent = nextZipplyLabel
  } else if (zipplySignInBtn) {
    zipplySignInBtn.textContent = nextZipplyLabel
  }

  if (!guestFormOpen) {
    const cleanErr = cancelledByUser && state.lastError === CANCELLED_MESSAGE ? null : state.lastError
    setErrorMessage(cleanErr ? connectionFeedback(cleanErr, 'Не удалось войти. Повторите попытку.') : null)
  }
}

async function startSignIn(device = false): Promise<void> {
  if (busy) return
  const sequence = ++signInSequence
  cancelledByUser = false
  guestFormOpen = false
  setErrorMessage(null)
  setControlsBusy(true)
  try {
    await (device ? startZipplyDeviceSignIn() : startZipplySignIn())
  } catch (error) {
    if (sequence !== signInSequence) return
    if (getCachedAuthState().sessionStatus === 'authorizing') {
      applyGateView({ ...getCachedAuthState(), sessionStatus: 'signed_out', lastError: null })
    }
    setErrorMessage(connectionFeedback(error, device ? 'Не удалось войти по коду.' : 'Не удалось войти через Zipply.'))
  } finally {
    if (sequence === signInSequence) setControlsBusy(false)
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

  const issue = endpointIssue(baseUrl)
  if (issue) {
    setErrorMessage(issue)
    guestBaseUrlInput?.focus()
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
    await enterGuestMode()
  } catch (err) {
    setErrorMessage(connectionFeedback(err, 'Не удалось сохранить подключение. Проверьте адрес сервера и модель.'))
  } finally {
    setControlsBusy(false)
  }
}

async function handleGuestSkip(): Promise<void> {
  if (busy) return
  setErrorMessage(null)
  setControlsBusy(true)
  try {
    await enterGuestMode()
  } catch (err) {
    setErrorMessage(connectionFeedback(err, 'Не удалось перейти в гостевой режим.'))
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
  applyGateView(gateState)
}

function cancelSignIn(useGuest: boolean): void {
  if (cancelledByUser) return
  cancelledByUser = true
  signInSequence++
  cancelZipplySignIn()
  setControlsBusy(false)
  guestFormOpen = useGuest
  setErrorMessage(null)
  if (useGuest) void prefillGuestInputs()
  applyGateView({ ...getCachedAuthState(), sessionStatus: 'signed_out', lastError: null })
}

zipplySignInBtn?.addEventListener('click', () => void startSignIn())
deviceSignInBtn?.addEventListener('click', () => void startSignIn(true))
openGuestBtn?.addEventListener('click', openGuestForm)
cancelAuthBtn?.addEventListener('click', () => cancelSignIn(false))
authGuestFallbackBtn?.addEventListener('click', () => cancelSignIn(true))

gateEl?.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing ||
      stageEl?.dataset.dropdownOpen === 'true') return
  event.preventDefault()
  event.stopPropagation()
  if (lastGateView === 'authorizing') cancelAuthBtn?.click()
  else if (guestFormOpen) guestBackBtn?.click()
})

guestBackBtn?.addEventListener('click', () => {
  closeAllSettingsDropdowns()
  guestFormOpen = false
  if (guestApiKeyInput) guestApiKeyInput.value = ''
  setErrorMessage(null)
  applyGateView(gateState)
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
    .catch(() => {
      if (!isElectronAuthAvailable()) return
      applyGateView({ ...getCachedAuthState(), authMode: 'unselected', sessionStatus: 'signed_out', lastError: null })
      setErrorMessage('Не удалось проверить вход. Войдите снова или подключите свой API.')
    })
)
