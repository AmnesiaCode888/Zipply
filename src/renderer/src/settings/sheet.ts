import type { PanelHandle } from '../section-switcher'
import { mountSettingsIcons } from './section-icons'

/** Settings share the window and sidebar with chats. Keep editors and terminals mounted. */
export function bindSettingsNavigation(settings: HTMLElement, sidebar?: PanelHandle) {
  const tabs = document.querySelector<HTMLElement>('#sidebar-settings-nav .settings-tablist')
  const search = document.querySelector<HTMLInputElement>('#settings-search')
  const mobile = settings.querySelector<HTMLElement>('#settings-mobile-nav')
  let previous: HTMLElement | null = null
  if (tabs) mountSettingsIcons(tabs)
  const active = () => tabs?.querySelector<HTMLElement>('[aria-selected="true"]')
  const narrow = matchMedia('(max-width: 629px)')

  window.addEventListener('keydown', event => {
    if (settings.hidden || event.defaultPrevented || event.isComposing || document.querySelector('dialog[open], :popover-open')) return
    const showResults = event.key === 'Enter' && event.target === search && search?.value.trim()
    const dismissDrawer = event.key === 'Escape' && !search?.value
    if ((showResults || dismissDrawer) && narrow.matches && sidebar?.isOpen()) {
      event.preventDefault()
      sidebar.setOpen(false)
      mobile?.focus()
    } else if ((event.metaKey || event.ctrlKey) && !event.altKey && event.code === 'KeyF') {
      event.preventDefault()
      sidebar?.setOpen(true)
      search?.focus()
      search?.select()
    }
  }, true)

  return {
    show(): void {
      settings.hidden = settings.inert = false
    },
    hide(): void {
      settings.hidden = settings.inert = true
    },
    rememberFocus(): void {
      previous = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null
    },
    focus(): void {
      const target = narrow.matches ? mobile : active()
      target?.focus({ preventScroll: true })
      active()?.scrollIntoView({ block: 'nearest' })
    },
    restoreFocus(): void {
      const target = previous?.isConnected && previous.getClientRects().length && !previous.closest('[hidden], [inert]')
        ? previous : document.getElementById('sidebar-workspace')
      target?.focus({ preventScroll: true })
      previous = null
    }
  }
}
