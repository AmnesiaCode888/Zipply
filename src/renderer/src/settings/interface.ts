const defaults = { messages: 'blue', size: '15.5', list: 'projects', density: 'normal', motion: false, contrast: false }
type Preferences = typeof defaults
type Field = keyof Preferences

/** Controls, sample and live surfaces use one set of semantic root roles. */
export function bindInterface(raw: string | null, store: (value: string) => boolean): () => void {
  const root = document.documentElement
  const motion = matchMedia('(prefers-reduced-motion: reduce)')
  const contrast = matchMedia('(prefers-contrast: more)')
  const controls = [...document.querySelectorAll<HTMLSelectElement | HTMLButtonElement>('#settings-panel-themes [data-style]')]
  let preferences = { ...defaults }
  let parsed: Partial<Preferences> = {}
  try { parsed = JSON.parse(raw ?? '{}') ?? {} } catch { /* Leave a damaged preference intact until a deliberate edit. */ }
  // Ignore only superseded preview defaults. Keep explicit choices and accessibility preferences.
  if (parsed && typeof parsed === 'object' && 'design' in parsed) {
    if (parsed.messages === 'neutral') delete parsed.messages
    if (parsed.size === '15') delete parsed.size
  }
  for (const control of controls) {
    const key = control.dataset.style as Field
    const saved = parsed[key]
    if (control instanceof HTMLSelectElement) {
      if (typeof saved === 'string' && [...control.options].some(option => option.value === saved)) {
        preferences = { ...preferences, [key]: saved }
      }
      control.addEventListener('change', () => apply({ ...preferences, [key]: control.value }))
    } else {
      preferences = { ...preferences, [key]: saved === true }
      control.addEventListener('click', () => apply({ ...preferences, [key]: !preferences[key] }))
    }
  }

  function apply(next: Preferences): void {
    if (store(JSON.stringify(next))) preferences = next
    sync()
  }
  function sync(): void {
    const { density, size, messages, list } = preferences
    // CSS and WAAPI also read the media query directly. Only the user's
    // extra restriction belongs here, so a system change has no stale frame.
    root.toggleAttribute('data-reduce-motion', preferences.motion)
    root.toggleAttribute('data-contrast', contrast.matches || preferences.contrast)
    root.dataset.messageFill = messages
    root.dataset.listStyle = list
    root.dataset.density = density
    root.style.setProperty('--reading-size', size + 'px')
    root.style.setProperty('--reading-line', (Number(size) + 7) + 'px')
    for (const control of controls) {
      const field = control.dataset.style as Field
      if (control instanceof HTMLSelectElement) control.value = String(preferences[field])
      else {
        const system = field === 'motion' ? motion.matches : contrast.matches
        control.disabled = system
        control.ariaChecked = String(system || preferences[field])
        const info = document.getElementById('style-' + field + '-system')
        if (info) info.hidden = !system
      }
    }
    window.dispatchEvent(new CustomEvent('zipply:interface-change'))
  }
  motion.addEventListener('change', sync)
  contrast.addEventListener('change', sync)
  sync()
  return () => apply({ ...defaults })
}
