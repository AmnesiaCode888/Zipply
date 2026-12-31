import { closeAllSettingsDropdowns, hideSecrets } from './settings-controls'

/** Preference refreshes also arrive when voice or usage changes. Keep unfinished
 * edits local and serialize mutations that replace a provider profile. */
export function bindProviderEdits(root: HTMLElement, save: HTMLButtonElement | null) {
  const panel = root.querySelector<HTMLElement>('#settings-panel-providers')
  const controls = panel?.querySelectorAll<HTMLElement>('.settings-card')
  let pending = false
  let dirty = false
  let generation = 0
  let origin: HTMLElement | null = null

  const setDirty = (value: boolean): void => {
    dirty = value
    if (save) save.dataset.dirty = String(value)
  }
  panel?.addEventListener('input', () => setDirty(true))
  panel?.addEventListener('click', event => {
    const option = (event.target as Element)?.closest('[role="radio"],[role="option"]')
    if (option && !['aria-disabled', 'aria-checked', 'aria-selected'].some(attr => option.getAttribute(attr) === 'true')) {
      setDirty(true)
    }
  }, true)
  const lock = (busy: boolean): void => {
    pending = busy
    if (save) save.disabled = busy
    if (panel) panel.ariaBusy = String(busy)
    controls?.forEach(field => { field.inert = busy })
  }

  return {
    get pending() { return pending },
    get dirty() { return dirty },
    get generation() { return generation },
    reset() { setDirty(false) },
    discard() {
      generation++
      setDirty(false)
      origin = null
      hideSecrets(root)
      root.querySelectorAll<HTMLInputElement>('.settings-secret-wrap input').forEach(input => { input.value = '' })
    },
    begin(): void {
      closeAllSettingsDropdowns()
      hideSecrets(root)
      origin = document.activeElement as HTMLElement | null
      lock(true)
    },
    finish(): void {
      lock(false)
      if (document.activeElement === document.body && origin?.getClientRects().length) {
        origin.focus({ preventScroll: true })
      }
      origin = null
    }
  }
}
