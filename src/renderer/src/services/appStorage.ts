export const appStorage = {
  getItem(key: string): string | null {
    const bridge = typeof window !== 'undefined' ? window.api?.storage : undefined
    if (!bridge) return localStorage.getItem(key)
    const result = bridge.get(key)
    if (result.error) throw new Error('Unable to read application storage')
    if (result.exists) return result.value ?? null
    const legacy = localStorage.getItem(key)
    let value = legacy
    if (key === 'zipply_app_settings_v1' && value) {
      const settings = JSON.parse(value)
      for (const secret of ['apiKey', 'tavilyApiKey']) {
        if (settings[secret]) {
          const vault = window.api?.secrets
          const existing = vault?.get(secret)
          if (!vault || existing?.error || (!existing?.value && !vault.set(secret, settings[secret]).ok)) throw new Error('Unable to migrate secret')
        }
        delete settings[secret]
      }
      value = JSON.stringify(settings)
    }
    if (value !== null && !bridge.set(key, value).ok) throw new Error('Unable to migrate application storage')
    return value
  },
  setItem(key: string, value: string): void {
    const bridge = typeof window !== 'undefined' ? window.api?.storage : undefined
    if (!bridge) { localStorage.setItem(key, value); return }
    if (!bridge.set(key, value).ok) throw new Error('Unable to save application storage')
  },
  removeItem(key: string): void {
    const bridge = typeof window !== 'undefined' ? window.api?.storage : undefined
    if (!bridge) { localStorage.removeItem(key); return }
    if (!bridge.set(key, null).ok) throw new Error('Unable to remove application storage')
  },
  keys(): string[] {
    const bridge = typeof window !== 'undefined' ? window.api?.storage : undefined
    if (!bridge) return Object.keys(localStorage)
    const result = bridge.keys()
    if (result.error) throw new Error('Unable to read application storage')
    return result.keys || []
  }
}
