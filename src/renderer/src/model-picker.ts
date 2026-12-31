import {
  formatModelLockMessage,
  formatModelPerformance,
  isModelLocked,
  type AuthMode,
  type ZipplyAuthState,
  type ZipplyCodeModel
} from '../../shared/auth'
import {
  REAL_ZIPPLY_FALLBACK_MODELS,
  formatModelContextCompact,
  formatModelDisplayName,
  formatReasoningLabel,
  getModelContextLength,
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
import { clearHoverMarquee, syncHoverMarquee } from './hover-marquee'
import { registerStartupTask } from './startup-loader'
import { rollText } from './text-reel'
import { reservedNativeId } from '../../shared/native'
import { syncModelNotice } from './services/limitNotice'
import { nativeBetaBadge, nativeSummary, nextWeek } from './services/nativeUsage'
import { planHandoff } from './model-handoff'
import { effortFor, levelsFor, nameOf } from './model-options'

const DEFAULT_REASONING_LABELS: readonly string[] = ['Low', 'Pro', 'Max']

type CatalogBrandKey = ModelBrandKey

const BRAND_ORDER: readonly CatalogBrandKey[] = [
  'zipply',
  'openai',
  'claude',
  'gemini',
  'deepseek',
  'zai',
  'hunyuan',
  'minimax',
  'kimi',
  'qwen',
  'other'
]

const BRAND_GROUP_LABELS: Record<CatalogBrandKey, string> = {
  zipply: 'Zipply',
  openai: 'OpenAI',
  claude: 'Anthropic',
  gemini: 'Google',
  deepseek: 'DeepSeek',
  zai: 'Z.ai',
  hunyuan: 'Tencent Hunyuan',
  minimax: 'MiniMax',
  kimi: 'Moonshot AI',
  qwen: 'Qwen',
  other: 'Другие'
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
const refreshBtn = catalog?.querySelector<HTMLButtonElement>('#model-catalog-refresh')
const hoverCard = document.querySelector<HTMLElement>('#model-hover-card')
const hoverTitle = hoverCard?.querySelector<HTMLElement>('#model-hover-title')
const hoverCyber = hoverCard?.querySelector<HTMLElement>('#model-hover-cyber')
const hoverMeta = hoverCard?.querySelector<HTMLElement>('#model-hover-meta')
const hoverPerformance = hoverCard?.querySelector<HTMLElement>('#model-hover-performance')
const hoverLock = hoverCard?.querySelector<HTMLElement>('#model-hover-lock')
const hoverDesc = hoverCard?.querySelector<HTMLElement>('#model-hover-desc')
const track = picker?.querySelector<HTMLElement>('.model-slider')
const sliderTrack = track?.querySelector<HTMLElement>('.model-slider-track')
const thumb = track?.querySelector<HTMLElement>('.model-slider-thumb')
const slider = track?.querySelector<HTMLInputElement>('#model-effort')
const select = picker?.querySelector<HTMLButtonElement>('.model-picker-select')
const activeCyberBadge = picker?.querySelector<HTMLElement>('#model-active-cyber')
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
  const native = isElectronAuthAvailable() || !!window.api?.provider?.getStatus
  let currentAuthMode: AuthMode = native ? 'unselected' : 'guest'
  let catalogModels: ZipplyCodeModel[] = [...REAL_ZIPPLY_FALLBACK_MODELS]
  let providerStatus: ProviderStatus | null = null
  const levelsByModel = new Map<string, number>()

  let renderedLevel = -1
  let drag: { pointerId: number; startX: number; thumbOffset: number | undefined } | undefined

  const beta = nativeBetaBadge()
  beta.hidden = true
  select.append(beta)
  const mode = document.createElement('div')
  mode.className = 'native-mode'
  mode.hidden = true
  const queueOptions = document.createElement('div')
  queueOptions.setAttribute('role', 'group')
  queueOptions.setAttribute('aria-label', 'Очередь генерации')
  const summary = document.createElement('div')
  mode.append(queueOptions, summary)
  reasoning.append(mode)
  const setTier = (tier: 'priority' | 'flex'): void => {
    currentModel.dataset.nativeTier = tier
    for (const button of queueOptions.querySelectorAll('button')) button.ariaPressed = String(button.value === tier)
  }
  for (const value of ['priority', 'flex'] as const) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = value === 'priority' ? 'Priority' : 'Flex'
    button.value = value
    button.title = value === 'priority' ? 'Основная очередь' : 'Только при свободных слотах. Расходуется тот же лимит.'
    button.onclick = () => setTier(value)
    queueOptions.append(button)
  }
  const syncNative = (model: ZipplyCodeModel | undefined): void => {
    const limit = model?.native_limit
    mode.hidden = !limit
    beta.hidden = !limit || model?.is_beta === false
    if (!model || !limit) {
      delete currentModel.dataset.nativeTier
      delete currentModel.dataset.nativeId
      return
    }
    const flex = currentModel.dataset.nativeId === model.id && currentModel.dataset.nativeTier === 'flex'
    currentModel.dataset.nativeId = model.id
    queueOptions.hidden = !limit.allowFlex || model.is_available === false
    summary.classList.toggle('native-service-pause', model.is_available === false)
    setTier(flex && limit.allowFlex ? 'flex' : 'priority')
    summary.textContent = nativeSummary(model)
    summary.title = nextWeek(limit)
  }

  const getMaxLevel = (): number => Math.max(0, activeLevels.length - 1)

  const findModelMeta = (id: string): ZipplyCodeModel | undefined =>
    catalogModels.find(m => m.id === id) ?? REAL_ZIPPLY_FALLBACK_MODELS.find(m => m.id === id)

  const syncSliderTicks = (): void => {
    const maxLevel = getMaxLevel()
    slider.min = '0'
    slider.max = String(maxLevel)
    slider.step = '1'
    if (sliderTrack && native) {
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
    reservedNativeId(selectedModelId) && raw === 'medium' ? 'Medium' : native ? formatReasoningLabel(raw) : raw

  const toCatalogBrand = (modelId: string, iconKey?: string | null): CatalogBrandKey => {
    const resolved = resolveModelBrand(modelId, iconKey)
    return resolved
  }

  const renderActiveCyberBadge = (_meta: ZipplyCodeModel | undefined, _domCyber = false): void => {
    if (activeCyberBadge) {
      activeCyberBadge.hidden = true
    }
    select.removeAttribute('title')
  }

  const ensureOptionLabelText = (btn: HTMLButtonElement): { label: HTMLElement; text: HTMLElement } => {
    let label = btn.querySelector<HTMLElement>('.model-option-label')
    if (!label) {
      label = document.createElement('span')
      label.className = 'model-option-label'
      const rawNodes = [...btn.childNodes].filter(node => node.nodeType === Node.TEXT_NODE)
      const rawText = rawNodes.map(n => n.textContent || '').join('').trim()
      for (const n of rawNodes) n.remove()
      const textSpan = document.createElement('span')
      textSpan.className = 'model-option-text'
      textSpan.textContent = rawText
      label.appendChild(textSpan)
      const cyber = btn.querySelector('.model-cyber-badge')
      if (cyber) btn.insertBefore(label, cyber)
      else btn.appendChild(label)
      return { label, text: textSpan }
    }
    let text = label.querySelector<HTMLElement>('.model-option-text')
    if (!text) {
      const rawText = label.textContent?.trim() || ''
      label.textContent = ''
      text = document.createElement('span')
      text.className = 'model-option-text'
      text.textContent = rawText
      label.appendChild(text)
    }
    return { label, text }
  }

  const syncButtonOverflow = (btn: HTMLButtonElement): void => {
    const { label, text } = ensureOptionLabelText(btn)
    syncHoverMarquee(btn, label, text)
  }

  const hideHoverCard = (): void => {
    if (!hoverCard) return
    try {
      if (hoverCard.matches(':popover-open')) hoverCard.hidePopover?.()
    } catch { /* ignore browsers without popover API */ }
  }

  hoverCard?.addEventListener('toggle', event => {
    if ((event as ToggleEvent).newState !== 'closed') return
    if (hoverCard.matches(':popover-open')) return
    hoverCard.style.inlineSize = ''
    hoverCard.style.blockSize = ''
    delete hoverCard.dataset.cybersecurity
    delete hoverCard.dataset.locked
    if (hoverTitle) {
      delete hoverTitle.dataset.reelValue
    }
  })

  const showHoverCard = (anchorEl: HTMLElement, modelId: string, fallbackName: string, _domCyber = false): void => {
    if (!hoverCard || !hoverTitle || !hoverCyber || !hoverMeta || !hoverDesc) return
    const meta = findModelMeta(modelId)
    const displayName = formatModelDisplayName(modelId, meta?.display_name || fallbackName) || modelId
    const isLocked = isModelLocked(meta)

    const wasOpen = hoverCard.matches(':popover-open')
    const prevRect = wasOpen ? hoverCard.getBoundingClientRect() : null
    const prevWidth = prevRect ? Math.round(prevRect.width) : 0
    const prevHeight = prevRect ? Math.round(prevRect.height) : 0
    const prevTitle = wasOpen ? (hoverTitle.dataset.reelValue || hoverTitle.textContent?.trim() || '') : ''

    hoverCard.style.transition = 'none'
    hoverCard.style.inlineSize = 'max-content'
    hoverCard.style.blockSize = 'auto'

    delete hoverTitle.dataset.reelValue
    rollText(hoverTitle, displayName, '')
    hoverCyber.hidden = true
    delete hoverCard.dataset.cybersecurity
    if (isLocked) hoverCard.dataset.locked = 'true'
    else delete hoverCard.dataset.locked

    const metaParts: string[] = []
    const ctxText = formatModelContextCompact(getModelContextLength(modelId, meta?.context_length))
    if (ctxText) metaParts.push(ctxText)
    if (meta?.is_default) metaParts.push('По умолчанию')
    if (meta?.native_limit) metaParts.push(nativeSummary(meta))

    const levels = Array.isArray(meta?.reasoning_levels)
      ? meta.reasoning_levels.map(lv => formatReasoningLabel(lv)).filter(Boolean)
      : []
    if (levels.length > 0) metaParts.push(levels.join(' / '))

    hoverMeta.textContent = metaParts.join(' · ')
    hoverMeta.hidden = metaParts.length === 0
    if (hoverPerformance) {
      hoverPerformance.textContent = formatModelPerformance(meta)
      hoverPerformance.hidden = !hoverPerformance.textContent
    }

    if (hoverLock) {
      const lockMsg = formatModelLockMessage(meta)
      hoverLock.textContent = lockMsg
      hoverLock.hidden = !lockMsg
    }

    const desc = meta?.description?.trim() || ''
    hoverDesc.textContent = desc
    hoverDesc.hidden = !desc

    try {
      if (!hoverCard.matches(':popover-open')) hoverCard.showPopover?.()
    } catch { /* ignore browsers without popover API */ }

    const nextRect = hoverCard.getBoundingClientRect()
    const nextWidth = Math.min(236, Math.ceil(nextRect.width))
    const nextHeight = Math.ceil(nextRect.height)

    const pickerRect = picker.getBoundingClientRect()
    const anchorRect = anchorEl.getBoundingClientRect()

    let nextLeft = Math.round(pickerRect.left - nextWidth - 10)
    if (nextLeft < 12) {
      const rightSide = Math.round(pickerRect.right + 10)
      if (rightSide + nextWidth <= window.innerWidth - 12) {
        nextLeft = rightSide
      } else {
        nextLeft = Math.max(12, Math.min(Math.round(pickerRect.left), window.innerWidth - nextWidth - 12))
      }
    }
    const nextTop = Math.max(12, Math.min(Math.round(anchorRect.top - 4), window.innerHeight - nextHeight - 12))

    if (wasOpen && prevWidth > 0 && prevHeight > 0) {
      hoverCard.style.inlineSize = `${prevWidth}px`
      hoverCard.style.blockSize = `${prevHeight}px`
      if (prevTitle && prevTitle !== displayName) {
        delete hoverTitle.dataset.reelValue
        rollText(hoverTitle, prevTitle, '')
      }
      void hoverCard.offsetWidth
      hoverCard.style.transition = ''

      if (prevTitle && prevTitle !== displayName) {
        rollText(hoverTitle, displayName, prevTitle)
      }
      hoverCard.style.inlineSize = `${nextWidth}px`
      hoverCard.style.blockSize = `${nextHeight}px`
      hoverCard.style.left = `${nextLeft}px`
      hoverCard.style.top = `${nextTop}px`
    } else {
      hoverCard.style.inlineSize = `${nextWidth}px`
      hoverCard.style.blockSize = `${nextHeight}px`
      hoverCard.style.left = `${nextLeft}px`
      hoverCard.style.top = `${nextTop}px`
      void hoverCard.offsetWidth
      hoverCard.style.transition = ''
    }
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
    if (!native) {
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
    if (persist && native && selectedModelId) {
      const rawEffort = activeLevels[clamped] || 'default'
      void saveLevel(selectedModelId, rawEffort)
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
    hideHoverCard()
    reasoning.inert = visible
    catalog.inert = !visible
    picker.ariaLabel = visible ? 'Выбор модели' : 'Настройки модели'
  }

  const goBack = (): void => {
    showCatalog(false)
    select.focus({ preventScroll: true })
  }

  const setActiveModelDisplay = (id: string, displayName: string, brand: string, domCyber = false): void => {
    selectedModelId = id
    currentModel.dataset.modelId = id
    currentModel.dataset.displayId = id
    currentModel.dataset.displayName = displayName
    selectedModelName = displayName
    modelTrigger.dataset.modelBrand = brand
    select.ariaLabel = `Выбрать модель (${displayName})`
    rollText(currentModel, displayName)
    rollText(modelLabel, displayName)
    const meta = findModelMeta(id)
    renderActiveCyberBadge(meta, domCyber)
    syncNative(meta)
    syncModelNotice()
  }

  const applySelectionToDom = (btn: HTMLButtonElement): void => {
    for (const other of options.querySelectorAll<HTMLButtonElement>('button[aria-pressed="true"]')) {
      other.ariaPressed = 'false'
    }
    btn.ariaPressed = 'true'
    const nextId = btn.value || btn.dataset.modelId || btn.textContent?.trim() || ''
    const nextName =
      btn.dataset.displayName ||
      btn.querySelector('.model-option-label')?.textContent?.trim() ||
      formatModelDisplayName(nextId, btn.textContent?.trim())
    const nextBrand = btn.dataset.modelBrand || toCatalogBrand(nextId)
    const domCyber = btn.dataset.cybersecurity === 'true'

    setActiveModelDisplay(nextId, nextName, nextBrand, domCyber)
    restoreLevel()
  }

  let changingModel = false
  const notice = document.createElement('p')
  notice.className = 'model-selection-error'
  notice.setAttribute('role', 'status')
  notice.hidden = true
  catalog.append(notice)
  function inform(message: string): void {
    notice.textContent = message
    notice.hidden = false
    if (picker?.matches(':popover-open')) showCatalog(true)
  }

  let lastLevel = 0
  async function saveLevel(id: string, value: string): Promise<void> {
    const revision = ++lastLevel
    try {
      const confirmed = await saveActiveModel(id, value)
      if (confirmed.model !== id || confirmed.reasoningEffort !== value) throw new Error('Unconfirmed effort')
    } catch {
      if (revision !== lastLevel || selectedModelId !== id) return
      const previous = activeLevels.indexOf(providerStatus?.reasoningEffort || '')
      levelsByModel.set(id, previous >= 0 ? previous : getDefaultLevelIndex())
      restoreLevel()
      inform('Не удалось сохранить выбор. Повторите попытку.')
    }
  }

  const renderGroupedCatalog = (chatList: readonly ZipplyCodeModel[]): void => {
    const grouped = new Map<CatalogBrandKey, ZipplyCodeModel[]>()
    for (const brand of BRAND_ORDER) grouped.set(brand, [])

    for (const m of chatList) {
      const brand = toCatalogBrand(m.id, m.icon_key)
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
        const displayName = formatModelDisplayName(m.id, m.display_name)
        const itemBrand = toCatalogBrand(m.id, m.icon_key)
        const locked = isModelLocked(m)
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.value = m.id
        btn.dataset.modelId = m.id
        btn.dataset.displayName = displayName
        btn.dataset.modelBrand = itemBrand
        if (m.native_limit) {
          btn.ariaDescription = nativeSummary(m) + '. ' + nextWeek(m.native_limit)
          btn.dataset.unavailable = String(!m.is_available || !m.native_limit.remainingPercent)
        }
        if (m.native_limit && m.is_available === false) btn.setAttribute('aria-disabled', 'true')
        if (locked) {
          btn.dataset.locked = 'true'
          btn.setAttribute('aria-disabled', 'true')
        }
        btn.ariaPressed = !locked && m.id === selectedModelId ? 'true' : 'false'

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
        const textSpan = document.createElement('span')
        textSpan.className = 'model-option-text'
        textSpan.textContent = displayName
        labelSpan.appendChild(textSpan)
        btn.appendChild(labelSpan)
        if (m.native_limit && m.is_beta !== false) btn.append(nativeBetaBadge())
        if (m.native_limit && m.is_available === false) {
          const note = document.createElement('small')
          note.className = 'native-service-pause'
          note.textContent = nativeSummary(m)
          btn.dataset.offline = 'true'
          btn.append(note)
        }

        group.appendChild(btn)
      }

      options.appendChild(group)
    }
  }

  const syncCatalogRefreshButton = (): void => {
    if (!refreshBtn) return
    if (!native) {
      refreshBtn.hidden = true
      return
    }
    if (currentAuthMode === 'zipply') {
      refreshBtn.hidden = false
      refreshBtn.title = 'Обновить список моделей'
      refreshBtn.ariaLabel = 'Обновить список моделей'
      return
    }
    if (currentAuthMode === 'guest' && Boolean(providerStatus?.baseUrl)) {
      refreshBtn.hidden = false
      refreshBtn.title = 'Импортировать модели из API'
      refreshBtn.ariaLabel = 'Импортировать модели из API'
      return
    }
    refreshBtn.hidden = true
  }

  const renderElectronCatalog = (): void => {
    options.replaceChildren()
    notice.hidden = true
    syncCatalogRefreshButton()

    const chatList = catalogModels.filter(m => m.category === 'chat')
    if (chatList.length > 0) {
      renderGroupedCatalog(chatList)
      return
    }

    notice.textContent = currentAuthMode === 'guest' && !providerStatus?.baseUrl
      ? 'Укажите адрес провайдера в настройках.' : 'Провайдер не вернул список моделей.'
    notice.hidden = false
  }

  const syncElectronState = (authState: ZipplyAuthState, status: ProviderStatus): void => {
    currentAuthMode = status.authMode || authState.authMode
    if (!changingModel) modelTrigger.removeAttribute('aria-busy')
    providerStatus = status

    if (currentAuthMode === 'zipply') {
      const serverModels = Array.isArray(authState.models) ? authState.models : []
      catalogModels = authState.sessionStatus === 'authenticated' ? serverModels : []
    } else {
      catalogModels = Array.isArray(status.models) ? status.models : []
    }

    selectedModelId = status.model
    const byModel = status.reasoningByModel || {}
    const matched = findModelMeta(status.model)
    selectedModelName = !matched && reservedNativeId(status.model) ? 'Нет доступа'
      : status.model ? nameOf(matched || { id: status.model }) : 'Выбрать модель'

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

    activeLevels = levelsFor(catalogModels.find(item => item.id === status.model))
    syncSliderTicks()
    if (activeLevels.length > 1) {
      const eff = status.reasoningEffort || matched?.default_reasoning_effort || activeLevels[0]
      const idx = activeLevels.indexOf(eff)
      levelsByModel.set(selectedModelId, idx >= 0 ? idx : 0)
    }

    setActiveModelDisplay(
      selectedModelId,
      selectedModelName,
      toCatalogBrand(selectedModelId, matched?.icon_key),
      false
    )

    renderElectronCatalog()
    restoreLevel()
  }

  picker.addEventListener('beforetoggle', event => {
    endDrag()
    hideHoverCard()
    if (event.newState === 'open') {
      showCatalog(false)
      if (currentAuthMode === 'zipply' && isElectronAuthAvailable() &&
          (reservedNativeId(selectedModelId) || catalogModels.some(m => m.native_limit && m.is_available === false) ||
           Date.now() - (getCachedAuthState().modelsFetchedAt ?? 0) > 30000)) {
        void refreshZipplyModels().catch(() => undefined)
      }
    }
    restoreLevel()
  })

  picker.addEventListener('keydown', event => {
    if (catalog.inert) return
    if (event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey && !event.isComposing && event.key.trim()) {
      const target = Array.from(options.querySelectorAll<HTMLButtonElement>('button[data-model-id]')).find(row =>
        row.dataset.displayName?.toLocaleLowerCase().startsWith(event.key.toLocaleLowerCase()))
      if (target) {
        event.preventDefault()
        target.focus()
      }
      return
    }
    if (event.key !== 'Escape') return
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

  select.addEventListener('mouseenter', () => {
    if (!selectedModelId) return
    showHoverCard(select, selectedModelId, selectedModelName, Boolean(activeCyberBadge && !activeCyberBadge.hidden))
  })
  select.addEventListener('focusin', () => {
    if (!selectedModelId) return
    showHoverCard(select, selectedModelId, selectedModelName, Boolean(activeCyberBadge && !activeCyberBadge.hidden))
  })
  select.addEventListener('mouseleave', hideHoverCard)
  select.addEventListener('blur', hideHoverCard)

  let activeHoverBtn: HTMLButtonElement | null = null

  const handleCatalogHover = (target: EventTarget | null): void => {
    const el = target instanceof Element ? target : null
    const btn = el?.closest<HTMLButtonElement>('.model-company button')
    if (!btn || !options.contains(btn)) return
    if (btn === activeHoverBtn) return
    if (activeHoverBtn) {
      clearHoverMarquee(activeHoverBtn, activeHoverBtn.querySelector<HTMLElement>('.model-option-text'))
    }
    activeHoverBtn = btn
    syncButtonOverflow(btn)
    const modelId = btn.value || btn.dataset.modelId || ''
    const fallbackName =
      btn.dataset.displayName ||
      btn.querySelector('.model-option-text')?.textContent?.trim() ||
      btn.querySelector('.model-option-label')?.textContent?.trim() ||
      modelId
    if (modelId) {
      showHoverCard(btn, modelId, fallbackName, btn.dataset.cybersecurity === 'true')
    }
  }

  const handleCatalogLeaveItem = (event: MouseEvent | FocusEvent): void => {
    const target = event.target instanceof Element ? event.target : null
    const btn = target?.closest<HTMLButtonElement>('.model-company button')
    if (!btn || btn !== activeHoverBtn) return
    const related = event.relatedTarget instanceof Node ? event.relatedTarget : null
    if (related && btn.contains(related)) return
    clearHoverMarquee(btn, btn.querySelector<HTMLElement>('.model-option-text'))
    activeHoverBtn = null
  }

  options.addEventListener('mouseover', event => handleCatalogHover(event.target))
  options.addEventListener('focusin', event => handleCatalogHover(event.target))
  options.addEventListener('mouseout', handleCatalogLeaveItem)
  options.addEventListener('focusout', handleCatalogLeaveItem)
  options.addEventListener('mouseleave', () => {
    if (activeHoverBtn) {
      clearHoverMarquee(activeHoverBtn, activeHoverBtn.querySelector<HTMLElement>('.model-option-text'))
      activeHoverBtn = null
    }
    hideHoverCard()
  })
  options.addEventListener('scroll', () => {
    activeHoverBtn = null
    hideHoverCard()
  })

  refreshBtn?.addEventListener('click', () => {
    if (!native || refreshBtn.disabled) return
    const action = currentAuthMode === 'zipply'
      ? refreshZipplyModels()
      : currentAuthMode === 'guest' && providerStatus?.baseUrl
        ? importRouterModels()
        : null
    if (!action) return
    refreshBtn.disabled = true
    refreshBtn.setAttribute('aria-busy', 'true')
    void action
      .catch(() => inform('Список моделей не обновился. Повторите попытку.'))
      .finally(() => {
        refreshBtn.disabled = false
        refreshBtn.removeAttribute('aria-busy')
      })
  })

  modelTrigger.addEventListener('contextmenu', event => {
    event.preventDefault()
    if (picker.matches(':popover-open')) picker.hidePopover()
    window.dispatchEvent(new CustomEvent('zipply:open-settings', { detail: { panel: 'providers' } }))
  })
  options.addEventListener('click', async event => {
    const target = event.target instanceof Element ? event.target : null
    const btn = target?.closest<HTMLButtonElement>('.model-company button')
    if (!btn || !options.contains(btn)) return
    if (btn.dataset.locked === 'true' || btn.getAttribute('aria-disabled') === 'true') return
    if (!native) {
      applySelectionToDom(btn)
    } else if (!refreshBtn?.disabled && btn.value && btn.value !== selectedModelId) {
      const status = providerStatus
      const model = catalogModels.find(entry => entry.id === btn.value)
      if (!model || !status || changingModel) return
      changingModel = true
      const notify = (): void => { window.dispatchEvent(new CustomEvent('zipply:model-saving')) }
      try {
        const commit = await planHandoff({ id: model.id, name: btn.dataset.displayName || model.id })
        if (!commit || status.model !== providerStatus?.model || status.authMode !== providerStatus.authMode ||
            status.baseUrl !== providerStatus.baseUrl) return
        currentModel.toggleAttribute('data-saving', true)
        modelTrigger.ariaBusy = 'true'
        notify()
        const effort = effortFor(model, status)
        const result = await saveActiveModel(model.id, effort)
        if (result.model !== model.id || effort && result.reasoningEffort !== effort) throw new Error('Unconfirmed selection')
        commit()
        notice.hidden = true
      } catch {
        notice.textContent = 'Не удалось сохранить выбор. Повторите попытку.'
        notice.hidden = false
        return
      } finally {
        changingModel = false
        currentModel.removeAttribute('data-saving')
        modelTrigger.removeAttribute('aria-busy')
        notify()
      }
    }
    showCatalog(false)
    if (activeLevels.length > 1) {
      slider.focus({ preventScroll: true })
    } else {
      select.focus({ preventScroll: true })
    }
  })

  if (!native) {
    const initialModelBtn = getSelectedButton()
    if (initialModelBtn) {
      selectedModelId = initialModelBtn.value || initialModelBtn.textContent?.trim() || ''
      currentModel.dataset.modelId = selectedModelId
      selectedModelName =
        initialModelBtn.querySelector('.model-option-label')?.textContent?.trim() ||
        formatModelDisplayName(selectedModelId, initialModelBtn.textContent?.trim())
      renderActiveCyberBadge(findModelMeta(selectedModelId), initialModelBtn.dataset.cybersecurity === 'true')
    }
    renderedLevel = slider.valueAsNumber
    syncSliderTicks()
    restoreLevel()
  } else {
    modelTrigger.ariaBusy = 'true'
    delete modelTrigger.dataset.modelBrand
    delete currentModel.dataset.modelId
    currentModel.textContent = 'Модель…'
    let request = 0
    const refreshFromBackend = async (authOverride?: ZipplyAuthState): Promise<void> => {
      const revision = ++request
      const [authState, status] = await Promise.all([
        authOverride ? Promise.resolve(authOverride) : loadAuthState(),
        loadRouterStatus()
      ])
      if (revision === request) syncElectronState(authState, status)
    }

    subscribeAuthState(nextAuth => {
      void refreshFromBackend(nextAuth).catch(() => {})
    })

    window.addEventListener(PROVIDER_CHANGED_EVENT, event => {
      const status = (event as CustomEvent<ProviderStatus>).detail
      const authState = getCachedAuthState()
      if (status) {
        request++
        syncElectronState(authState, status)
      } else {
        void refreshFromBackend().catch(() => {})
      }
    })

    registerStartupTask(
      refreshFromBackend().catch(() => {
        if (!providerStatus) {
          modelTrigger.removeAttribute('aria-busy')
          currentModel.textContent = 'Выбрать модель'
          options.replaceChildren()
          inform('Не удалось получить список моделей.')
        }
        restoreLevel()
      })
    )
  }
}
