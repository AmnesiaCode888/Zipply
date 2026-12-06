import type { AuthMode, ZipplyAuthState, ZipplyCodeModel } from '../../shared/auth'
import {
  REAL_ZIPPLY_FALLBACK_MODELS,
  formatModelContextCompact,
  formatReasoningLabel,
  resolveModelBrand,
  type ModelBrandKey
} from '../../shared/models'
import type { ProviderStatus } from '../../shared/provider'
import {
  getCachedAuthState,
  isElectronAuthAvailable,
  loadAuthState,
  refreshZipplyModels,
  subscribeAuthState
} from './services/authService'
import {
  importRouterModels,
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
const catalogInfo = catalog?.querySelector<HTMLElement>('#model-catalog-info')
const track = picker?.querySelector<HTMLElement>('.model-slider')
const sliderTrack = track?.querySelector<HTMLElement>('.model-slider-track')
const thumb = track?.querySelector<HTMLElement>('.model-slider-thumb')
const slider = track?.querySelector<HTMLInputElement>('#model-effort')
const select = picker?.querySelector<HTMLButtonElement>('.model-picker-select')
const activeCyberBadge = picker?.querySelector<HTMLElement>('#model-active-cyber')
const activeInfoEl = picker?.querySelector<HTMLElement>('#model-active-info')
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
  let catalogModels: ZipplyCodeModel[] = [...REAL_ZIPPLY_FALLBACK_MODELS]
  let isFallbackCatalog = false
  let providerStatus: ProviderStatus | null = null
  const levelsByModel = new Map<string, number>()

  let renderedLevel = -1
  let drag: { pointerId: number; startX: number; thumbOffset: number | undefined } | undefined

  const getMaxLevel = (): number => Math.max(0, activeLevels.length - 1)

  const findModelMeta = (id: string): ZipplyCodeModel | undefined =>
    catalogModels.find(m => m.id === id) ?? REAL_ZIPPLY_FALLBACK_MODELS.find(m => m.id === id)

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

  const renderActiveCyberInfo = (meta: ZipplyCodeModel | undefined, domCyber = false): void => {
    const isCyber = Boolean(meta?.is_cybersecurity || domCyber)
    if (activeCyberBadge) activeCyberBadge.hidden = !isCyber
    if (!activeInfoEl) return
    if (!isCyber) {
      activeInfoEl.hidden = true
      activeInfoEl.textContent = ''
      delete picker.dataset.cyberInfo
      return
    }
    const ctxText = formatModelContextCompact(meta?.context_length)
    const desc = meta?.description?.trim() || 'Модель для задач кибербезопасности и без фильтр-ограничений'
    activeInfoEl.textContent = ctxText ? `${ctxText} · ${desc}` : desc
    activeInfoEl.title = activeInfoEl.textContent
    activeInfoEl.hidden = false
    picker.dataset.cyberInfo = 'true'
  }

  const renderCatalogInfoFor = (modelId: string, domCyber = false): void => {
    if (!catalogInfo) return
    const meta = findModelMeta(modelId)
    const isCyber = Boolean(meta?.is_cybersecurity || domCyber)
    const ctxText = formatModelContextCompact(meta?.context_length)
    const desc = meta?.description?.trim() || (isCyber ? 'Модель для задач кибербезопасности' : '')

    if (!isCyber && !desc && !ctxText) {
      catalogInfo.hidden = true
      catalogInfo.replaceChildren()
      return
    }

    catalogInfo.replaceChildren()
    const head = document.createElement('div')
    head.className = 'model-catalog-info-head'

    if (isCyber) {
      const cyberBadge = document.createElement('span')
      cyberBadge.className = 'model-cyber-badge'
      cyberBadge.textContent = 'Cybersecurity'
      head.appendChild(cyberBadge)
    }

    if (ctxText) {
      const ctxBadge = document.createElement('span')
      ctxBadge.className = 'model-catalog-ctx'
      ctxBadge.textContent = ctxText
      head.appendChild(ctxBadge)
    }

    if (head.childElementCount > 0) {
      catalogInfo.appendChild(head)
    }

    if (desc) {
      const descEl = document.createElement('p')
      descEl.className = 'model-catalog-desc'
      descEl.textContent = desc
      descEl.title = desc
      catalogInfo.appendChild(descEl)
    }

    catalogInfo.hidden = false
  }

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
    const modelMeta = findModelMeta(selectedModelId)
    if (currentAuthMode === 'zipply' || modelMeta?.default_reasoning_effort) {
      const def = modelMeta?.default_reasoning_effort || activeLevels[0]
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
    if (visible) {
      const selectedBtn = getSelectedButton()
      const targetId = selectedBtn?.value || selectedModelId
      renderCatalogInfoFor(targetId, selectedBtn?.dataset.cybersecurity === 'true')
    }
  }

  const goBack = (): void => {
    showCatalog(false)
    select.focus({ preventScroll: true })
  }

  const setActiveModelDisplay = (id: string, displayName: string, brand: string, domCyber = false): void => {
    selectedModelId = id
    selectedModelName = displayName
    modelTrigger.dataset.modelBrand = brand
    select.ariaLabel = `Выбрать модель (${displayName})`
    rollText(currentModel, displayName)
    rollText(modelLabel, displayName)
    const meta = findModelMeta(id)
    renderActiveCyberInfo(meta, domCyber)
    renderCatalogInfoFor(id, domCyber)
  }

  const applySelectionToDom = (btn: HTMLButtonElement, persist: boolean): void => {
    for (const other of options.querySelectorAll<HTMLButtonElement>('button[aria-pressed="true"]')) {
      other.ariaPressed = 'false'
    }
    btn.ariaPressed = 'true'
    const nextId = btn.value || btn.dataset.modelId || btn.textContent?.trim() || ''
    const nextName =
      btn.dataset.displayName ||
      btn.querySelector('.model-option-label')?.textContent?.trim() ||
      btn.textContent?.trim() ||
      nextId
    const nextBrand = btn.dataset.modelBrand || resolveModelBrand(nextId)
    const domCyber = btn.dataset.cybersecurity === 'true'

    if (isElectronAuthAvailable()) {
      const modelInfo = findModelMeta(nextId)
      const levels = Array.isArray(modelInfo?.reasoning_levels)
        ? modelInfo.reasoning_levels.map(s => s.trim()).filter(Boolean)
        : []
      if (levels.length > 1) {
        activeLevels = levels
      } else if (currentAuthMode === 'zipply') {
        activeLevels = []
      } else {
        activeLevels = [...GUEST_REASONING_LEVELS]
      }
      syncSliderTicks()
    }

    setActiveModelDisplay(nextId, nextName, nextBrand, domCyber)
    restoreLevel()

    if (persist && isElectronAuthAvailable() && nextId) {
      const idx = Math.max(0, Math.min(getMaxLevel(), Math.round(slider.valueAsNumber || 0)))
      const rawEffort = activeLevels[idx]
      void saveActiveModel(nextId, rawEffort).catch(() => {})
    }
  }

  const renderGroupedCatalog = (chatList: readonly ZipplyCodeModel[]): void => {
    const grouped = new Map<ModelBrandKey, ZipplyCodeModel[]>()
    for (const brand of BRAND_ORDER) grouped.set(brand, [])

    for (const m of chatList) {
      const brand = resolveModelBrand(m.id, m.icon_key)
      grouped.get(brand)?.push(m)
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
        if (m.is_cybersecurity) btn.dataset.cybersecurity = 'true'
        btn.ariaPressed = m.id === selectedModelId ? 'true' : 'false'

        const descParts: string[] = []
        if (m.is_cybersecurity) descParts.push('Cybersecurity')
        const ctx = formatModelContextCompact(m.context_length)
        if (ctx) descParts.push(ctx)
        if (m.description) descParts.push(m.description)
        if (descParts.length > 0) btn.title = descParts.join(' · ')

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
          badge.textContent = 'Cybersec'
          btn.appendChild(badge)
        }

        group.appendChild(btn)
      }

      options.appendChild(group)
    }
  }

  const renderElectronCatalog = (): void => {
    options.replaceChildren()

    const chatList = catalogModels.filter(m => m.category === 'chat')
    if (chatList.length > 0) {
      renderGroupedCatalog(chatList)
      if (currentAuthMode === 'zipply') {
        const footer = document.createElement('div')
        footer.className = 'model-guest-note'
        if (isFallbackCatalog) {
          footer.textContent = 'Показан базовый каталог Zipply. Нажмите для синхронизации с сервером:'
        }
        const refreshBtn = document.createElement('button')
        refreshBtn.type = 'button'
        refreshBtn.className = 'model-catalog-settings-btn'
        refreshBtn.textContent = 'Обновить список моделей'
        refreshBtn.addEventListener('click', () => {
          refreshBtn.disabled = true
          refreshBtn.textContent = 'Обновляем…'
          void refreshZipplyModels()
            .catch(() => {})
            .finally(() => {
              refreshBtn.disabled = false
              refreshBtn.textContent = 'Обновить список моделей'
            })
        })
        footer.appendChild(refreshBtn)
        options.appendChild(footer)
        return
      }

      const footer = document.createElement('div')
      footer.className = 'model-guest-note'
      footer.textContent = 'Список импортирован из вашего API.'
      const reimportBtn = document.createElement('button')
      reimportBtn.type = 'button'
      reimportBtn.className = 'model-catalog-settings-btn'
      reimportBtn.textContent = 'Обновить из API'
      reimportBtn.addEventListener('click', () => {
        reimportBtn.disabled = true
        reimportBtn.textContent = 'Импорт…'
        void importRouterModels()
          .catch(() => {})
          .finally(() => {
            reimportBtn.disabled = false
            reimportBtn.textContent = 'Обновить из API'
          })
      })
      footer.appendChild(reimportBtn)
      options.appendChild(footer)
      return
    }

    const activeId = selectedModelId || providerStatus?.model || 'gpt-4.1'
    const fallbackMeta = findModelMeta(activeId)
    renderGroupedCatalog([
      fallbackMeta ?? {
        id: activeId,
        display_name: activeId,
        category: 'chat',
        context_length: 0
      }
    ])

    const note = document.createElement('div')
    note.className = 'model-guest-note'
    note.textContent = providerStatus?.baseUrl
      ? 'Модели ещё не импортированы с этого сервера.'
      : 'Укажите Base URL в Настройках для импорта моделей.'

    if (providerStatus?.baseUrl) {
      const importBtn = document.createElement('button')
      importBtn.type = 'button'
      importBtn.className = 'model-catalog-settings-btn'
      importBtn.textContent = 'Импортировать из API'
      importBtn.addEventListener('click', () => {
        importBtn.disabled = true
        importBtn.textContent = 'Импорт…'
        void importRouterModels()
          .catch(() => {})
          .finally(() => {
            importBtn.disabled = false
            importBtn.textContent = 'Импортировать из API'
          })
      })
      note.appendChild(importBtn)
    }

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
    providerStatus = status

    if (authState.authMode === 'zipply') {
      const serverModels = Array.isArray(authState.models) ? authState.models : []
      isFallbackCatalog = serverModels.length === 0
      catalogModels = serverModels.length > 0 ? serverModels : [...REAL_ZIPPLY_FALLBACK_MODELS]
    } else {
      isFallbackCatalog = false
      catalogModels = Array.isArray(status.models) ? status.models : []
    }

    selectedModelId = status.model
    const byModel = status.reasoningByModel || {}
    const matched = findModelMeta(status.model)
    selectedModelName = matched?.display_name || status.model

    for (const m of catalogModels.filter(entry => entry.category === 'chat')) {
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
      ? matched.reasoning_levels.map(s => s.trim()).filter(Boolean)
      : []
    if (activeLevelsList.length > 1) {
      activeLevels = activeLevelsList
    } else if (authState.authMode === 'zipply') {
      activeLevels = []
    } else {
      activeLevels = [...GUEST_REASONING_LEVELS]
    }

    syncSliderTicks()
    if (activeLevels.length > 1) {
      const eff = status.reasoningEffort || matched?.default_reasoning_effort || activeLevels[0]
      const idx = activeLevels.indexOf(eff)
      levelsByModel.set(selectedModelId, idx >= 0 ? idx : 0)
    }

    setActiveModelDisplay(
      selectedModelId,
      selectedModelName,
      resolveModelBrand(selectedModelId, matched?.icon_key),
      Boolean(matched?.is_cybersecurity)
    )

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

  const previewCatalogOption = (target: EventTarget | null): void => {
    const el = target instanceof Element ? target : null
    const btn = el?.closest<HTMLButtonElement>('.model-company button')
    if (!btn || !options.contains(btn)) return
    const modelId = btn.value || btn.dataset.modelId || ''
    if (modelId) renderCatalogInfoFor(modelId, btn.dataset.cybersecurity === 'true')
  }

  options.addEventListener('mouseover', event => previewCatalogOption(event.target))
  options.addEventListener('focusin', event => previewCatalogOption(event.target))
  options.addEventListener('mouseleave', () => {
    renderCatalogInfoFor(selectedModelId, findModelMeta(selectedModelId)?.is_cybersecurity === true)
  })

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
      selectedModelName =
        initialModelBtn.querySelector('.model-option-label')?.textContent?.trim() ||
        initialModelBtn.textContent?.trim() ||
        selectedModelId
      renderActiveCyberInfo(findModelMeta(selectedModelId), initialModelBtn.dataset.cybersecurity === 'true')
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
