/** Only observe the few elements that influence the whole window. A broad
 * body:has(...) selector makes toggling aria-expanded or hidden inside a
 * single action invalidate the styles of every turn in a long conversation. */
export function bindLayoutMarkers(): void {
  // Chromium matches :focus-visible on editable text even after a mouse
  // click. Keep the extra field ring for keyboard navigation.
  const root = document.documentElement
  document.addEventListener('keydown', event => {
    if (event.key === 'Tab' || event.key === 'F6') root.toggleAttribute('data-keyboard', true)
  }, true)
  document.addEventListener('pointerdown', () => root.removeAttribute('data-keyboard'), {capture: true, passive: true})

  const feed = document.getElementById('chat-feed')
  const history = feed?.querySelector('.chat-messages')
  if (feed && history) {
    const sync = (): void => { feed.toggleAttribute('data-empty', !history.childElementCount) }
    new MutationObserver(sync).observe(history, { childList: true })
    sync()
  }
  for (const id of ['app-status-bar', 'update-banner']) {
    const bar = document.getElementById(id)
    if (!bar) continue
    const sync = (): void => { document.body.toggleAttribute('data-' + id, !bar.hidden) }
    new MutationObserver(sync).observe(bar, { attributeFilter: ['hidden'] })
    sync()
  }

  const greeting = feed?.querySelector<HTMLElement>('.chat-welcome')
  if (!greeting) return
  const access = document.getElementById('composer-access-trigger')
  const context = document.getElementById('composer-context-trigger')
  const catalog = document.getElementById('model-catalog')
  const actions = document.getElementById('composer-actions')
  const models = document.getElementById('model-picker')
  const syncSpace = (): void => {
    const menu = models?.matches(':popover-open') ? (catalog && !catalog.inert ? 'catalog' : 'models')
      : actions?.matches(':popover-open') ? 'actions'
      : context?.ariaExpanded === 'true' ? 'context'
      : access?.ariaExpanded === 'true' ? 'access' : ''
    if (menu) greeting.dataset.menu = menu
    else delete greeting.dataset.menu
  }
  const expanded = new MutationObserver(syncSpace)
  for (const trigger of [access, context]) {
    if (trigger) expanded.observe(trigger, { attributeFilter: ['aria-expanded'] })
  }
  if (catalog) expanded.observe(catalog, { attributeFilter: ['inert'] })
  for (const popup of [actions, models]) popup?.addEventListener('toggle', syncSpace)
  syncSpace()
}
