import { appStorage } from '../services/appStorage'
import { bindInterface } from './interface'
import { bindLayoutMarkers } from '../layout-markers'

type Scheme = 'dark' | 'light' | 'system'

const root = document.documentElement
const choices = document.querySelectorAll<HTMLButtonElement>('[data-theme-option]')
const feedback = document.querySelector<HTMLElement>('.desktop-appearance-error')
const platform = window.api?.platform ?? (/Mac/.test(navigator.platform) ? 'darwin' : 'win32')
const system = matchMedia('(prefers-color-scheme: dark)')

function resolveScheme(): void {
  const dark = root.dataset.theme === 'dark' || root.dataset.theme === 'system' && system.matches
  root.dataset.scheme = dark ? 'dark' : 'light'
  window.dispatchEvent(new CustomEvent('zipply:theme-change'))
}

function report(): void {
  if (!feedback) return
  feedback.hidden = false
  feedback.textContent = 'Не удалось сохранить оформление. Проверьте доступ к диску и повторите.'
}

function preference(name: string): string | null {
  try { return appStorage.getItem('zipply_' + name + '_v1') } catch { report(); return null }
}

function save(name: string, value: string): boolean {
  try {
    appStorage.setItem('zipply_' + name + '_v1', value)
    if (feedback) feedback.hidden = true
    return true
  } catch { report(); return false }
}

function applyTheme(next: string | null): void {
  const scheme: Scheme = next === 'light' || next === 'dark' ? next : 'system'
  root.dataset.theme = scheme
  resolveScheme()
  for (const choice of choices) choice.ariaPressed = String(choice.dataset.themeOption === scheme)
}

function syncPixel(): void {
  const ratio = Math.max(1, devicePixelRatio)
  root.style.setProperty('--pixel', 1 / ratio + 'px')
  root.toggleAttribute('data-retina', ratio >= 1.75)
  matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener('change', syncPixel, { once: true })
}

root.dataset.platform = platform
if (platform === 'darwin') {
  for (const key of document.querySelectorAll('.interface-sample kbd')) key.textContent = '⌘ K'
}
bindLayoutMarkers()
applyTheme(preference('theme') ?? 'dark')
syncPixel()
system.addEventListener('change', resolveScheme)
const reset = bindInterface(preference('interface'), value => save('interface', value))
const size = document.querySelector<HTMLSelectElement>('#style-size')
if (size) {
  for (const step of document.querySelectorAll<HTMLButtonElement>('#settings-panel-themes [data-size-step]')) {
    const direction = Number(step.dataset.sizeStep)
    const sync = (): void => {
      const next = size.selectedIndex + direction
      step.disabled = next < 0 || next >= size.length
    }
    step.addEventListener('click', () => {
      size.selectedIndex += direction
      size.dispatchEvent(new Event('change', { bubbles: true }))
    })
    window.addEventListener('zipply:interface-change', sync)
    sync()
  }
}
window.addEventListener('zipply:reset-interface', () => {
  reset()
  if (save('theme', 'dark')) applyTheme('dark')
})
for (const choice of choices) {
  choice.addEventListener('click', () => {
    const next = choice.dataset.themeOption
    if (next && save('theme', next)) applyTheme(next)
  })
}

const syncFocus = (): void => { root.toggleAttribute('data-window-inactive', !document.hasFocus()) }
window.addEventListener('focus', syncFocus)
window.addEventListener('blur', syncFocus)
syncFocus()
