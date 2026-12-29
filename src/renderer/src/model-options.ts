import type { ProviderStatus } from '../../shared/provider'
import {
  type ZipplyCodeModel, formatModelLockMessage, formatModelPerformance, isModelLocked
} from '../../shared/auth'
import {
  formatModelContextCompact, formatModelDisplayName, formatReasoningLabel, resolveModelBrand, REAL_ZIPPLY_FALLBACK_MODELS
} from '../../shared/models'

export function levelsFor(model?: ZipplyCodeModel): string[] {
  return [...new Set((model?.reasoning_levels ?? []).map(value => value.trim()).filter(Boolean))]
}

export function effortFor(model: ZipplyCodeModel, status: ProviderStatus): string | undefined {
  const available = levelsFor(model)
  return [status.model === model.id ? status.reasoningEffort : undefined, status.reasoningByModel?.[model.id],
    model.default_reasoning_effort].find(value => value && available.includes(value)) ?? available[0]
}

export function effortTitle(level: string): string {
  const names: Record<string, string> = {
    default: 'Автоматически', auto: 'Автоматически', none: 'Выкл.', off: 'Выкл.', minimal: 'Минимальная',
    low: 'Низкая', medium: 'Средняя', pro: 'Усиленная', high: 'Высокая', xhigh: 'Очень высокая', max: 'Максимальная'
  }
  return names[level.toLowerCase()] ?? formatReasoningLabel(level)
}

/** Only substitute the label of an exact known id. Availability, locks and
 * supported effort levels always come from the connected provider. */
export function nameOf(model: Pick<ZipplyCodeModel, 'id'> & { display_name?: string | null }): string {
  const name = formatModelDisplayName(model.id, model.display_name)
  if (name !== model.id) return name
  const known = REAL_ZIPPLY_FALLBACK_MODELS.find(item => item.id === model.id)
  return formatModelDisplayName(model.id, known?.display_name)
}

export function modelDescription(model: ZipplyCodeModel): string {
  return [formatModelLockMessage(model), model.description?.trim(), formatModelContextCompact(model.context_length),
    formatModelPerformance(model)].filter(Boolean).join(' · ')
}

function icon(name: string): HTMLSpanElement {
  const glyph = document.createElement('span')
  glyph.className = 'ui-icon ' + name
  glyph.ariaHidden = 'true'
  return glyph
}

export function optionRow(label: string, value: string, selected: boolean, model?: ZipplyCodeModel): HTMLButtonElement {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'model-choice'
  button.setAttribute('role', 'radio')
  button.ariaChecked = String(selected)
  button.value = value
  button.ariaLabel = label
  button.append(icon('pack-icon icon-complete'))
  if (model) {
    button.dataset.modelId = value
    const brand = resolveModelBrand(value, model.icon_key)
    button.dataset.modelBrand = brand
    if (model.icon_url?.startsWith('https://')) {
      const image = document.createElement('img')
      image.alt = ''
      image.width = image.height = 15
      image.referrerPolicy = 'no-referrer'
      image.onerror = () => image.replaceWith(icon('model-brand-icon'))
      image.src = model.icon_url
      button.append(image)
    } else button.append(icon('model-brand-icon'))
    const description = modelDescription(model)
    if (description) button.setAttribute('aria-description', description)
  } else button.dataset.effort = value
  const name = document.createElement('span')
  name.className = 'model-choice-name'
  name.textContent = label
  button.append(name)
  if (isModelLocked(model)) {
    button.ariaDisabled = 'true'
    button.append(icon('pack-icon icon-lock'))
  }
  return button
}

export function modelHelp(menu: HTMLElement): () => void {
  const help = document.createElement('aside')
  help.className = 'model-tip'
  help.popover = 'manual'
  help.role = 'tooltip'
  document.body.append(help)
  let timer: number | undefined
  let anchor: HTMLElement | null = null
  const hide = (): void => {
    window.clearTimeout(timer)
    anchor = null
    if (help.matches(':popover-open')) help.hidePopover()
  }
  const position = (): void => {
    if (!anchor?.isConnected || !menu.matches(':popover-open')) { hide(); return }
    const row = anchor.getBoundingClientRect()
    const frame = menu.getBoundingClientRect()
    help.style.left = help.style.top = '0'
    help.showPopover()
    const width = help.offsetWidth
    const left = frame.left - width - 7
    const right = frame.right + 7
    const side = left >= 8 ? left : right + width <= innerWidth - 8 ? right : null
    const top = side !== null ? row.top : row.top > innerHeight / 2 ? row.top - help.offsetHeight - 4 : row.bottom + 4
    help.style.left = Math.max(8, side ?? frame.left) + 'px'
    help.style.top = Math.max(8, Math.min(top, innerHeight - help.offsetHeight - 8)) + 'px'
  }
  function show(event: Event): void {
    const row = (event.target as Element).closest<HTMLElement>('[data-model-id]')
    if (anchor && anchor === row) return
    hide()
    if (!row) return
    const description = row.getAttribute('aria-description')
    const name = row.querySelector<HTMLElement>('.model-choice-name')
    if (!description && (!name || name.scrollWidth <= name.clientWidth)) return
    anchor = row
    const title = document.createElement('strong')
    title.textContent = row.ariaLabel
    help.replaceChildren(title, description ?? '')
    timer = window.setTimeout(position, event.type === 'focusin' ? 450 : 340)
  }
  menu.addEventListener('focusin', show)
  menu.addEventListener('pointerover', show)
  menu.addEventListener('pointerleave', hide)
  menu.addEventListener('focusout', hide)
  menu.addEventListener('scroll', hide, true)
  menu.addEventListener('beforetoggle', hide)
  window.addEventListener('resize', hide)
  return hide
}
