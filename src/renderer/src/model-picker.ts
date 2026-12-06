import type { AuthMode, ZipplyAuthState, ZipplyCodeModel } from '../../shared/auth'
import { formatReasoningLabel, resolveModelBrand, type ModelBrandKey } from '../../shared/models'
import type { ProviderStatus } from '../../shared/provider'
import {
  getCachedAuthState,
  isElectronAuthAvailable,
  loadAuthState,
  subscribeAuthState
} from './services/authService'
import {
  loadRouterStatus,
  PROVIDER_CHANGED_EVENT,
  saveActiveModel
} from './services/settingsService'
import { registerStartupTask } from './startup-loader'
import { rollText } from './text-reel'

const GUEST_REASONING_LEVELS: readonly string[] = ['low', 'medium', 'max']
const DEFAULT_REASONING_LABELS: readonly string[] = ['Low', 'Pro', 'Max']

const BRAND_ORDER: readonly ModelBrandKey[] = [
  'zipply',
  'openai',
  'claude',
  'gemini',
  'deepseek',
  'zai',
  'hunyuan',
  'minimax',
  'kimi'
]

const BRAND_GROUP_LABELS: Record<ModelBrandKey, string> = {
  zipply: 'Zipply',
  openai: 'OpenAI',
  claude: 'Anthropic',
  gemini: 'Google',
  deepseek: 'DeepSeek',
  zai: 'Z.AI',
  hunyuan: 'Tencent Hunyuan',
  minimax: 'MiniMax',
  kimi: 'Moonshot Kimi'
}

function toSafeHttpsIconUrl(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null
  try {
    const parsed = new URL(raw.trim())
    return parsed.protocol === 'https:' ? parsed.toString() : null
  } catch {
    return null
  }
}

const picker = document.querySelector<HTMLElement>('#model-picker')
const reasoning = picker?.querySelector<HTMLElement>('.model-reasoning')
const catalog = picker?.querySelector<HTMLElement>('#model-catalog')
const options = catalog?.querySelector<HTMLElement>('.model-options')
const track = picker?.querySelector<HTMLElement>('.model-slider')
const sliderTrack = track?.querySelector<HTMLElement>('.model-slider-track')
const thumb = track?.querySelector<HTMLElement>('.model-slider-thumb')
const slider = track?.querySelector<HTMLInputElement>('#model-effort')
const select = picker?.querySelector<HTMLButtonElement>('.model-picker-select')
const back = catalog?.querySelector<HTMLButtonElement>('.model-picker-back')
const currentModel = document.querySelector<HTMLElement>('#composer-model')
const modelTrigger = currentModel?.closest<HTMLButtonElement>('.composer-model-trigger')
const modelLabel = reasoning?.querySelector<HTMLElement>('#model-name-label')
const levelLabel = reasoning?.querySelector<HTMLElement>('#model-level-label')

if (
  picker &&
  reasoning &&
  catalog &&
  options &&
  track &&
  thumb &&
  slider &&
  select &&
  back &&
  currentModel &&
  modelTrigger &&
  modelLabel &&
  levelLabel
) {
  let activeLevels: string[] = [...DEFAULT_REASONING_LABELS]
  let selectedModelId = ''
  let selectedModelName = ''
  let currentAuthMode: AuthMode = isElectronAuthAvailable() ? 'unselected' : 'guest'
  let zipplyModels: ZipplyCodeModel[] = []
  let providerStatus: ProviderStatus | null = null
  const levelsByModel = new Map<string, number>()

  let renderedLevel = -1
  let drag: { pointerId: number; startX: number; thumbOffset: number | undefined } | undefined

  const getMaxLevel = (): number => Math.max(0, activeLevels.length - 1)

  const syncSliderTicks = (): void => {
    const maxLevel = getMaxLevel()
    slider.min = '0'
    slider.max = String(maxLevel)
    slider.step = '1'
    if (sliderTrack && isElectronAuthAvailable()) {
      sliderTrack.replaceChildren()
      const count = Math.max(2, activeLevels.length)
      for (let i = 0; i < count; i++) {
        sliderTrack.appendChild(document.createElement('span'))
      }
    }
    if (activeLevels.length <= 1) {
      picker.dataset.noReasoning = 'true'
    } else {
      delete picker.dataset.noReasoning
    }
  }

  const getSelectedButton = (): HTMLButtonElement | null =>
    options.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')

  const formatLevelDisplay = (raw: string): string =>
    isElectronAuthAvailable() ? formatReasoningLabel(raw) : raw

  const renderLevel = (position = slider.valueAsNumber): void => {
    const maxLevel = getMaxLevel()
    const clampedPos = maxLevel > 0 ? Math.max(0, Math.min(maxLevel, position)) : 0
    track.style.setProperty('--model-level-progress', String(maxLevel > 0 ? clampedPos / maxLevel : 0))

    const levelIdx = Math.max(0, Math.min(maxLevel, Math.round(slider.valueAsNumber || 0)))
    if (levelIdx === renderedLevel && activeLevels.length > 0) return

    const rawLevel = activeLevels[levelIdx] ?? ''
    const display = rawLevel ? formatLevelDisplay(rawLevel) : ''
    slider.ariaValueText = display
    if (display) rollText(levelLabel, display)
    renderedLevel = levelIdx
  }

  const getDefaultLevelIndex = (): number => {
    if (!isElectronAuthAvailable()) {
      return Math.min(1, getMaxLevel())
    }
    if (currentAuthMode === 'zipply') {
      const serverModel = zipplyModels.find(m => m.id === selectedModelId)
      const def = serverModel?.default_reasoning_effort || activeLevels[0]
      const idx = def ? activeLevels.indexOf(def) : -1
      return idx >= 0 ? idx : 0
    }
    const idx = activeLevels.indexOf('medium')
    return idx >= 0 ? idx : Math.min(1, getMaxLevel())
  }

  const chooseLevel = (level: number, persist = true): void => {
    const maxLevel = getMaxLevel()
    const clamped = Math.max(0, Math.min(maxLevel, Math.round(level)))
    slider.valueAsNumber = clamped
    if (selectedModelId) {
      levelsByModel.set(selectedModelId, clamped)
    }
    renderLevel(clamped)
    if (persist && isElectronAuthAvailable() && selectedModelId) {
      const rawEffort = activeLevels[clamped] || 'default'
      void saveActiveModel(selectedModelId, rawEffort).catch(() => {})
    }
  }

  const restoreLevel = (): void => {
    const stored = selectedModelId ? levelsByModel.get(selectedModelId) : undefined
    const fallback = getDefaultLevelIndex()
    const maxLevel = getMaxLevel()
    const target = stored !== undefined ? Math.max(0, Math.min(maxLevel, stored)) : fallback
    slider.valueAsNumber = target
    renderedLevel = -1
    renderLevel(target)
  }

  const positionAt = (clientX: number): number => {
    const maxLevel = getMaxLevel()
    if (maxLevel <= 0) return 0
    const { left, width } = track.getBoundingClientRect()
    const diameter = thumb.offsetWidth
    const span = width - diameter
    if (span <= 0) return 0
    const position = (clientX - left - diameter / 2) / span
    return Math.max(0, Math.min(maxLevel, position * maxLevel))
  }

  const endDrag = (): void => {
    if (!drag) return
    const { pointerId } = drag
    drag = undefined
    delete track.dataset.dragging
    if (slider.hasPointerCapture(pointerId)) slider.releasePointerCapture(pointerId)
  }

  const showCatalog = (visible: boolean): void => {
    reasoning.inert = visible
    catalog.inert = !visible
    picker.ariaLabel = visible ? 'Выбор модели' : 'Настройки модели'
  }

  const goBack = (): void => {
    showCatalog(false)
    select.focus({ preventScroll: true })
  }

  const setActiveModelDisplay = (id: string, displayName: string, brand: string): void => {
    selectedModelId = id
    selectedModelName = displayName
    modelTrigger.dataset.modelBrand = brand
    select.ariaLabel = `Выбрать модель (${displayName})`
    rollText(currentModel, displayName)
    rollText(modelLabel, displayName)
  }

  const applySelectionToDom = (btn: HTMLButtonElement, persist: boolean): void => {
    for (const other of options.querySelectorAll<HTMLButtonElement>('button[aria-pressed="true"]')) {
      other.ariaPressed = 'false'
    }
    btn.ariaPressed = 'true'
    const nextId = btn.value || btn.dataset.modelId || btn.textContent?.trim() || ''
    const nextName = btn.dataset.displayName || btn.querySelector('.model-option-label')?.textContent?.trim() || btn.textContent?.trim() || nextId
    const nextBrand = btn.dataset.modelBrand || resolveModelBrand(nextId)

    if (isElectronAuthAvailable()) {
      if (currentAuthMode === 'zipply') {
        const modelInfo = zipplyModels.find(m => m.id === nextId)
        const levels = Array.isArray(modelInfo?.reasoning_levels)
          ? modelInfo!.reasoning_levels.map(s => s.trim()).filter(Boolean)
          : []
        activeLevels = levels.length > 1 ? levels : []
      } else {
        activeLevels = [...GUEST_REASONING_LEVELS]
      }
      syncSliderTicks()
    }

    setActiveModelDisplay(nextId, nextName, nextBrand)
    restoreLevel()

    if (persist && isElectronAuthAvailable() && nextId) {
      const idx = Math.max(0, Math.min(getMaxLevel(), Math.round(slider.valueAsNumber || 0)))
      const rawEffort = activeLevels[idx]
      void saveActiveModel(nextId, rawEffort).catch(() => {})
    }
  }

  const renderElectronCatalog = (): void => {
    options.replaceChildren()

    if (currentAuthMode === 'zipply') {
      const chatList = zipplyModels.filter(m => m.category === 'chat')
      const grouped = new Map<ModelBrandKey, ZipplyCodeModel[]>()
      for (const brand of BRAND_ORDER) grouped.set(brand, [])

      if (chatList.length > 0) {
        for (const m of chatList) {
          const brand = resolveModelBrand(m.id, m.icon_key)
          grouped.get(brand)?.push(m)
        }
      } else if (selectedModelId) {
        const brand = resolveModelBrand(selectedModelId)
        grouped.get(brand)?.push({
          id: selectedModelId,
          display_name: selectedModelName || selectedModelId,
          category: 'chat',
          context_length: 0
        })
      }

      for (const brand of BRAND_ORDER) {
        const list = grouped.get(brand)
        if (!list || list.length === 0) continue

        const group = document.createElement('div')
        group.className = 'model-company'

        const heading = document.createElement('span')
        heading.className = 'model-company-name'
        heading.textContent = BRAND_GROUP_LABELS[brand]
        group.appendChild(heading)

        for (const m of list) {
          const btn = document.createElement('button')
          btn.type = 'button'
          btn.value = m.id
          btn.dataset.modelId = m.id
          btn.dataset.displayName = m.display_name || m.id
          btn.dataset.modelBrand = resolveModelBrand(m.id, m.icon_key)
          btn.ariaPressed = m.id === selectedModelId ? 'true' : 'false'

          const safeIcon = toSafeHttpsIconUrl(m.icon_url)
          if (safeIcon) {
            btn.dataset.customIcon = 'true'
            const img = document.createElement('img')
            img.className = 'model-option-icon'
            img.width = 16
            img.height = 16
            img.alt = ''
            img.src = safeIcon
            img.addEventListener('error', () => {
              img.remove()
              delete btn.dataset.customIcon
            })
            btn.appendChild(img)
          }

          const labelSpan = document.createElement('span')
          labelSpan.className = 'model-option-label'
          labelSpan.textContent = m.display_name || m.id
          btn.appendChild(labelSpan)

          if (m.is_cybersecurity) {
            const badge = document.createElement('span')
            badge.className = 'model-cyber-badge'
            badge.textContent = 'Cyber'
            btn.appendChild(badge)
          }

          group.appendChild(btn)
        }

        options.appendChild(group)
      }

      if (chatList.length === 0) {
        const note = document.createElement('div')
        note.className = 'model-guest-note'
        note.textContent = 'Список моделей обновится после подключения к серверу Zipply.'
        options.appendChild(note)
      }
      return
    }

    const activeId = selectedModelId || providerStatus?.model || 'gpt-4.1'
    const guestGroup = document.createElement('div')
    guestGroup.className = 'model-company'

    const heading = document.createElement('span')
    heading.className = 'model-company-name'
    heading.textContent = 'Гостевой API'
    guestGroup.appendChild(heading)

    const guestBtn = document.createElement('button')
    guestBtn.type = 'button'
    guestBtn.value = activeId
    guestBtn.dataset.modelId = activeId
    guestBtn.dataset.displayName = activeId
    guestBtn.dataset.modelBrand = resolveModelBrand(activeId)
    guestBtn.ariaPressed = 'true'

    const guestLabel = document.createElement('span')
    guestLabel.className = 'model-option-label'
    guestLabel.textContent = activeId
    guestBtn.appendChild(guestLabel)
    guestGroup.appendChild(guestBtn)
    options.appendChild(guestGroup)

    const note = document.createElement('div')
    note.className = 'model-guest-note'
    note.textContent = 'Гостевой режим использует модель из настроек вашего API.'

    const openSettingsBtn = document.createElement('button')
    openSettingsBtn.type = 'button'
    openSettingsBtn.className = 'model-catalog-settings-btn'
    openSettingsBtn.textContent = 'Изменить в Настройках'
    openSettingsBtn.addEventListener('click', () => {
      picker.hidePopover?.()
      document.getElementById('sidebar-profile')?.click()
      document.getElementById('settings-tab-providers')?.click()
    })
    note.appendChild(openSettingsBtn)
    options.appendChild(note)
  }

  const syncElectronState = (authState: ZipplyAuthState, status: ProviderStatus): void => {
    currentAuthMode = authState.authMode
    zipplyModels = authState.models
    providerStatus = status

    selectedModelId = status.model
    const byModel = status.reasoningByModel || {}

    if (authState.authMode === 'zipply') {
      const chatModels = zipplyModels.filter(m => m.category === 'chat')
      const matched = chatModels.find(m => m.id === status.model)
      selectedModelName = matched?.display_name || status.model

      for (const m of chatModels) {
        const levels = Array.isArray(m.reasoning_levels)
          ? m.reasoning_levels.map(s => s.trim()).filter(Boolean)
          : []
        if (levels.length > 1) {
          const preferred = byModel[m.id] || m.default_reasoning_effort || levels[0]
          const idx = levels.indexOf(preferred)
          if (idx >= 0) levelsByModel.set(m.id, idx)
        }
      }

      const activeLevelsList = Array.isArray(matched?.reasoning_levels)
        ? matched!.reasoning_levels.map(s => s.trim()).filter(Boolean)
        : []
      activeLevels = activeLevelsList.length > 1 ? activeLevelsList : []
      syncSliderTicks()
      if (activeLevels.length > 1) {
        const eff = status.reasoningEffort || matched?.default_reasoning_effort || activeLevels[0]
        const idx = activeLevels.indexOf(eff)
        levelsByModel.set(selectedModelId, idx >= 0 ? idx : 0)
      }

      setActiveModelDisplay(
        selectedModelId,
        selectedModelName,
        resolveModelBrand(selectedModelId, matched?.icon_key)
      )
    } else {
      activeLevels = [...GUEST_REASONING_LEVELS]
      syncSliderTicks()
      const idx = GUEST_REASONING_LEVELS.indexOf(status.reasoningEffort)
      levelsByModel.set(selectedModelId, idx >= 0 ? idx : 1)
      setActiveModelDisplay(selectedModelId, selectedModelId, resolveModelBrand(selectedModelId))
    }

    renderElectronCatalog()
    restoreLevel()
  }

  picker.addEventListener('beforetoggle', event => {
    endDrag()
    if (event.newState === 'open') showCatalog(false)
    restoreLevel()
  })

  picker.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || catalog.inert) return
    event.preventDefault()
    goBack()
  })

  slider.addEventListener('input', () => chooseLevel(slider.valueAsNumber, true))

  slider.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary || drag || getMaxLevel() <= 0) return
    event.preventDefault()
    slider.focus({ preventScroll: true })
    const bounds = thumb.getBoundingClientRect()
    const center = bounds.left + bounds.width / 2
    const offset = event.clientX - center
    const thumbOffset = Math.abs(offset) <= bounds.width / 2 ? offset : undefined
    drag = { pointerId: event.pointerId, startX: event.clientX, thumbOffset }
    slider.setPointerCapture(event.pointerId)
    if (thumbOffset !== undefined) {
      track.dataset.dragging = ''
      renderLevel(positionAt(center))
    }
  })

  slider.addEventListener('pointermove', event => {
    if (drag?.pointerId !== event.pointerId) return
    const position = positionAt(event.clientX - (drag.thumbOffset ?? 0))
    track.dataset.dragging = ''
    slider.valueAsNumber = Math.round(position)
    renderLevel(position)
  })

  slider.addEventListener('pointerup', event => {
    if (drag?.pointerId !== event.pointerId) return
    const heldThumb = drag.thumbOffset !== undefined && Math.abs(event.clientX - drag.startX) < 2
    const level = Math.round(positionAt(event.clientX - (drag.thumbOffset ?? 0)))
    endDrag()
    if (heldThumb) {
      restoreLevel()
    } else {
      chooseLevel(level, true)
    }
  })

  slider.addEventListener('lostpointercapture', event => {
    if (drag?.pointerId !== event.pointerId) return
    endDrag()
    restoreLevel()
  })

  select.addEventListener('click', () => {
    endDrag()
    restoreLevel()
    showCatalog(true)

    const selectedBtn = getSelectedButton()
    if (!selectedBtn) return
    const style = getComputedStyle(picker)
    const availableHeight = window.innerHeight - parseFloat(style.insetBlockStart) - parseFloat(style.insetBlockEnd)
    const expandedHeight = Math.min(availableHeight, parseFloat(style.getPropertyValue('--model-catalog-height')))
    const listHeight = Math.max(0, expandedHeight - (picker.clientHeight - options.clientHeight))
    const model = selectedBtn.getBoundingClientRect()
    const modelTop = model.top - options.getBoundingClientRect().top + options.scrollTop
    const centeredTop = modelTop + (model.height - listHeight) / 2
    options.scrollTop = Math.max(0, Math.min(centeredTop, options.scrollHeight - listHeight))
    selectedBtn.focus({ preventScroll: true })
  })

  back.addEventListener('click', goBack)

  options.addEventListener('click', event => {
    const target = event.target instanceof Element ? event.target : null
    const btn = target?.closest<HTMLButtonElement>('.model-company button')
    if (!btn || !options.contains(btn)) return
    applySelectionToDom(btn, true)
    showCatalog(false)
    if (activeLevels.length > 1) {
      slider.focus({ preventScroll: true })
    } else {
      select.focus({ preventScroll: true })
    }
  })

  if (!isElectronAuthAvailable()) {
    const initialModelBtn = getSelectedButton()
    if (initialModelBtn) {
      selectedModelId = initialModelBtn.value || initialModelBtn.textContent?.trim() || ''
      selectedModelName = initialModelBtn.textContent?.trim() || selectedModelId
    }
    renderedLevel = slider.valueAsNumber
    syncSliderTicks()
    restoreLevel()
  } else {
    const refreshFromBackend = async (authOverride?: ZipplyAuthState): Promise<void> => {
      const [authState, status] = await Promise.all([
        authOverride ? Promise.resolve(authOverride) : loadAuthState(),
        loadRouterStatus()
      ])
      syncElectronState(authState, status)
    }

    subscribeAuthState(nextAuth => {
      void refreshFromBackend(nextAuth).catch(() => {})
    })

    window.addEventListener(PROVIDER_CHANGED_EVENT, event => {
      const status = (event as CustomEvent<ProviderStatus>).detail
      const authState = getCachedAuthState()
      if (status) {
        syncElectronState(authState, status)
      } else {
        void refreshFromBackend().catch(() => {})
      }
    })

    registerStartupTask(
      refreshFromBackend().catch(() => {
        restoreLevel()
      })
    )
  }
}
