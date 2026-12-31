import {
  APPEARANCE_STORAGE_KEY,
  DEFAULT_ACCENT,
  MAX_INTERFACE_SCALE,
  MIN_INTERFACE_SCALE,
  isAccentColor,
  isInterfaceScale,
  parseAppearanceSettings,
  type AppearanceSettings,
  type InterfaceScale
} from '../../shared/appearanceSettings'
import { appStorage } from './services/appStorage'

function loadAppearance(): AppearanceSettings {
  try {
    return parseAppearanceSettings(appStorage.getItem(APPEARANCE_STORAGE_KEY))
  } catch {
    return parseAppearanceSettings(null)
  }
}

function accentText(color: string): string {
  if (color === DEFAULT_ACCENT) return '#fff'
  const [red, green, blue] = [1, 3, 5].map(offset => {
    const channel = parseInt(color.slice(offset, offset + 2), 16) / 255
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue
  // Near the crossover between white and dark ink, pure black keeps
  // normal-size labels legible against user-picked accent colours.
  if (luminance <= 0.18) return '#fff'
  return luminance < 0.20 ? '#000' : '#101010'
}

// Previously saved colours remain valid verbatim. Values outside this palette
// use the custom colour well, including choices made in the classic layout.
function settingsSwatches(group: HTMLElement, custom: HTMLElement): void {
  const palette = [
    [DEFAULT_ACCENT, 'Синий'], ['#9e3da5', 'Фиолетовый'], ['#f64e9d', 'Розовый'],
    ['#b61915', 'Красный'], ['#ff8200', 'Оранжевый'], ['#ffd60a', 'Жёлтый'],
    ['#5bb841', 'Зелёный'], ['#98989b', 'Графитовый']
  ]
  const buttons = palette.map(([value, name]) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'appearance-swatch'
    button.dataset.accent = value
    button.ariaLabel = button.title = name
    return button
  })
  group.replaceChildren(...buttons, custom)
}

const picker = document.querySelector<HTMLElement>('#appearance-picker')
const range = picker?.querySelector<HTMLInputElement>('#appearance-scale')
const value = picker?.querySelector<HTMLOutputElement>('#appearance-scale-value')
const auto = picker?.querySelector<HTMLButtonElement>('.appearance-auto')
const custom = picker?.querySelector<HTMLInputElement>('#appearance-custom-color')
const customLabel = custom?.closest<HTMLElement>('.appearance-custom-color')
const status = picker?.querySelector<HTMLElement>('.appearance-save-status')

if (picker && range && value && auto && custom && customLabel && status) {
  const root = document.documentElement
  const setNativeScale = window.api?.setInterfaceScale
  const group = picker.querySelector<HTMLElement>('.appearance-swatches')
  if (group) settingsSwatches(group, customLabel)
  const swatches = [...picker.querySelectorAll<HTMLButtonElement>('button[data-accent]')]
  let settings = loadAppearance()

  range.min = String(MIN_INTERFACE_SCALE)
  range.max = String(MAX_INTERFACE_SCALE)
  range.disabled = !setNativeScale
  auto.disabled = !setNativeScale

  const save = (): void => {
    try {
      appStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(settings))
      status.textContent = ''
    } catch {
      status.textContent = 'Не удалось сохранить оформление.'
    }
  }

  const renderAccent = (): void => {
    root.toggleAttribute('data-custom-accent', settings.accent !== DEFAULT_ACCENT)
    root.style.setProperty('--accent', settings.accent)
    root.style.setProperty('--accent-text', accentText(settings.accent))
    const selected = swatches.find(button => button.dataset.accent === settings.accent)
    for (const button of swatches) button.ariaPressed = String(button === selected)
    customLabel.toggleAttribute('data-custom', !selected)
    custom.value = settings.accent
  }

  const chooseAccent = (accent: unknown): void => {
    if (!isAccentColor(accent)) return
    settings = { ...settings, accent: accent.toLowerCase() }
    renderAccent()
    save()
  }

  const renderScaleValue = (): void => {
    const percent = Number(range.value)
    const progress = (percent - MIN_INTERFACE_SCALE) / (MAX_INTERFACE_SCALE - MIN_INTERFACE_SCALE)
    value.value = `${percent}%`
    range.setAttribute('aria-valuetext', value.value)
    range.style.setProperty('--scale-fill', `${progress * 100}%`)
  }

  const syncScale = (): void => {
    const actual = Math.round((window.api?.getZoom?.() ?? 1) * 100)
    range.value = String(settings.scale ?? actual)
    auto.ariaPressed = String(settings.scale === null)
    renderScaleValue()
  }

  const chooseScale = (scale: InterfaceScale): void => {
    if (!setNativeScale) return
    settings = { ...settings, scale }
    setNativeScale(scale)
    syncScale()
    save()
  }

  const workspaceSection = picker.closest<HTMLElement>('.settings-workspace')
  const dialog = picker.closest<HTMLDialogElement>('dialog')
  const isOpen = (): boolean => {
    if (workspaceSection) return !workspaceSection.hidden
    return dialog ? dialog.open : picker.matches(':popover-open')
  }

  for (const button of swatches) {
    const color = button.dataset.accent
    if (!isAccentColor(color)) continue
    button.style.setProperty('--swatch-color', color)
    button.addEventListener('click', () => chooseAccent(color))
  }
  custom.addEventListener('change', () => chooseAccent(custom.value))
  range.addEventListener('input', renderScaleValue)
  // Commit on release so the slider stays put while it is being dragged.
  range.addEventListener('change', () => {
    const percent = Number(range.value)
    if (isInterfaceScale(percent)) chooseScale(percent)
  })
  auto.addEventListener('click', () => chooseScale(null))
  window.addEventListener('zipply:window-command', event => {
    const command = (event as CustomEvent<string>).detail
    if (!command.startsWith('zoom-')) return
    const base = settings.scale ?? Math.round((window.api?.getZoom?.() ?? 1) * 100)
    const percent = command === 'zoom-reset' ? 100 : base + (command === 'zoom-in' ? 10 : -10)
    chooseScale(Math.min(MAX_INTERFACE_SCALE, Math.max(MIN_INTERFACE_SCALE, percent)))
  })
  if (workspaceSection) {
    new MutationObserver(() => {
      if (!workspaceSection.hidden) syncScale()
    }).observe(workspaceSection, { attributes: true, attributeFilter: ['hidden'] })
  } else if (dialog) {
    new MutationObserver(() => {
      if (dialog.open) syncScale()
    }).observe(dialog, { attributes: true, attributeFilter: ['open'] })
  } else {
    picker.addEventListener('toggle', () => {
      if (picker.matches(':popover-open')) syncScale()
    })
  }
  window.addEventListener('resize', () => {
    if (settings.scale === null && isOpen()) syncScale()
  })
  window.addEventListener('zipply:settings-tab-selected', () => {
    if (isOpen()) syncScale()
  })

  renderAccent()
  syncScale()
}
