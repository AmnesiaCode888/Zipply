import { rollText } from './text-reel'

const levels = ['Low', 'Pro', 'Max'] as const
const picker = document.querySelector<HTMLElement>('#model-picker')
const reasoning = picker?.querySelector<HTMLElement>('.model-reasoning')
const catalog = picker?.querySelector<HTMLElement>('#model-catalog')
const options = catalog?.querySelector<HTMLElement>('.model-options')
const track = picker?.querySelector<HTMLElement>('.model-slider')
const thumb = track?.querySelector<HTMLElement>('.model-slider-thumb')
const slider = track?.querySelector<HTMLInputElement>('#model-effort')
const select = picker?.querySelector<HTMLButtonElement>('.model-picker-select')
const back = catalog?.querySelector<HTMLButtonElement>('.model-picker-back')
const currentModel = document.querySelector<HTMLElement>('#composer-model')
const modelTrigger = currentModel?.closest<HTMLButtonElement>('.composer-model-trigger')
const initialModel = catalog?.querySelector<HTMLButtonElement>('.model-options button[aria-pressed="true"]')
const modelLabel = reasoning?.querySelector<HTMLElement>('#model-name-label')
const levelLabel = reasoning?.querySelector<HTMLElement>('#model-level-label')

if (picker && reasoning && catalog && options && track && thumb && slider && select && back && currentModel &&
    modelTrigger && initialModel && modelLabel && levelLabel) {
  const models = Array.from(catalog.querySelectorAll<HTMLButtonElement>('.model-options button'))
  const defaultLevel = slider.valueAsNumber
  const maxLevel = levels.length - 1
  const levelsByModel = new Map<string, number>()
  let selectedModel = initialModel
  let renderedLevel = defaultLevel
  let drag: { pointerId: number; startX: number; thumbOffset: number | undefined } | undefined

  const renderLevel = (position = slider.valueAsNumber): void => {
    track.style.setProperty('--model-level-progress', String(position / maxLevel))
    const level = slider.valueAsNumber
    if (level === renderedLevel) return

    const label = levels[level]
    slider.ariaValueText = label
    rollText(levelLabel, label)
    renderedLevel = level
  }

  const chooseLevel = (level: number): void => {
    slider.valueAsNumber = level
    levelsByModel.set(selectedModel.value, level)
    renderLevel()
  }

  const restoreLevel = (): void => {
    slider.valueAsNumber = levelsByModel.get(selectedModel.value) ?? defaultLevel
    renderLevel()
  }

  const positionAt = (clientX: number): number => {
    const { left, width } = track.getBoundingClientRect()
    const diameter = thumb.offsetWidth
    const position = (clientX - left - diameter / 2) / (width - diameter)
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

  slider.addEventListener('input', () => chooseLevel(slider.valueAsNumber))
  slider.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary || drag) return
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
      chooseLevel(level)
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

    // Use the expanded viewport so its growing scroll range cannot move the selection.
    const style = getComputedStyle(picker)
    const availableHeight = window.innerHeight - parseFloat(style.insetBlockStart) - parseFloat(style.insetBlockEnd)
    const expandedHeight = Math.min(availableHeight, parseFloat(style.getPropertyValue('--model-catalog-height')))
    const listHeight = Math.max(0, expandedHeight - (picker.clientHeight - options.clientHeight))
    const model = selectedModel.getBoundingClientRect()
    const modelTop = model.top - options.getBoundingClientRect().top + options.scrollTop
    const centeredTop = modelTop + (model.height - listHeight) / 2
    options.scrollTop = Math.max(0, Math.min(centeredTop, options.scrollHeight - listHeight))
    selectedModel.focus({ preventScroll: true })
  })
  back.addEventListener('click', goBack)
  for (const model of models) {
    model.addEventListener('click', () => {
      selectedModel.ariaPressed = 'false'
      selectedModel = model
      model.ariaPressed = 'true'
      const name = model.textContent?.trim() ?? ''
      modelTrigger.dataset.modelBrand = model.dataset.modelBrand ?? ''
      select.ariaLabel = `Выбрать модель (${name})`
      rollText(currentModel, name)
      rollText(modelLabel, name)
      restoreLevel()
      showCatalog(false)
      slider.focus({ preventScroll: true })
    })
  }
}
