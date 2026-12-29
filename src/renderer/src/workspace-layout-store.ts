import { appStorage } from './services/appStorage'
import { loadWorkspaceTabs } from './workspace-tab-state'
import { createLayout, newId, readLayout, storeLayout, type WorkLayout } from './workspace-groups'

const key = 'zipply_work_groups_v1'
const limit = 150

/** The old four-card order belongs to the first workspace opened after the upgrade.
 * The previous key is left untouched for users who switch back to that layout. */
export function createLayoutStore() {
  const layouts = new Map<string, WorkLayout>()
  const restored = new Set<string>()
  const claimed = new Set<string>()
  let migrated = false
  let pending = 0

  function register(owner: string, layout: WorkLayout): void {
    for (const group of layout.groups) {
      for (const tab of group.tabs) {
        if (claimed.has(tab.id)) {
          const selected = group.selected === tab.id
          tab.id = newId()
          if (selected) group.selected = tab.id
        }
        claimed.add(tab.id)
        restored.add(tab.id)
      }
    }
    layouts.set(owner, layout)
  }

  try {
    const saved: unknown = JSON.parse(appStorage.getItem(key) || 'null')
    if (Array.isArray(saved)) {
      migrated = true
      for (const entry of saved.slice(-limit)) {
        if (!Array.isArray(entry) || !entry[0] || typeof entry[0] !== 'string') continue
        const layout = readLayout(entry[1])
        if (layout) register(entry[0], layout)
      }
    }
  } catch { /* A damaged layout must not prevent opening a chat or editor. */ }

  function flush(): void {
    window.clearTimeout(pending)
    pending = 0
    if (!migrated) return
    const saved = [...layouts].filter(([id]) => id).slice(-limit)
      .map(([id, state]) => [id, storeLayout(state)])
    try { appStorage.setItem(key, JSON.stringify(saved)) } catch {
      console.warn('Не удалось сохранить расположение вкладок.')
    }
  }

  // The Electron store is synchronous. Coalesce keyboard navigation and drag changes.
  function remember(owner: string): void {
    if (!owner) return
    const layout = layouts.get(owner)
    layouts.delete(owner)
    if (layout) layouts.set(owner, layout)
    if (!pending) pending = window.setTimeout(flush, 90)
  }

  function get(owner: string): WorkLayout {
    const current = layouts.get(owner)
    if (current) return current
    const previous = !migrated && owner ? loadWorkspaceTabs() : undefined
    const state = createLayout(previous)
    register(owner, state)
    if (previous) {
      migrated = true
      remember(owner)
    }
    return state
  }

  window.addEventListener('pagehide', () => { if (pending) flush() })

  function forget(owner: string): void {
    if (!layouts.delete(owner)) return
    remember(owner)
  }

  return { layouts, get, remember, restored, forget }
}
