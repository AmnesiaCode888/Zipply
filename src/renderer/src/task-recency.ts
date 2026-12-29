import { appStorage } from './services/appStorage'

interface TimedTask { id: string; updatedAt?: number }
const key = 'zipply_task_recency_v1'

/** The session store updates its timestamps for background results too.
 * Keep the order of the user's requests separately, without duplicating text. */
export function bindTaskRecency<T extends TimedTask>(tasks: T[], render: () => void) {
  const submitted = new Map<string, number>()
  const pending = new Set<T>()
  const sidebar = document.getElementById('sidebar-chats')
  let scheduled = false
  let listening = false
  try {
    const saved: unknown = JSON.parse(appStorage.getItem(key) ?? '[]')
    if (Array.isArray(saved)) for (const pair of saved.slice(-500)) {
      if (Array.isArray(pair) && typeof pair[0] === 'string' && Number.isSafeInteger(pair[1])) {
        submitted.set(pair[0], pair[1])
      }
    }
  } catch { /* Older profiles use the existing session order. */ }

  function store(): void {
    while (submitted.size > 500) submitted.delete(submitted.keys().next().value!)
    try { appStorage.setItem(key, JSON.stringify([...submitted])) } catch { /* Keep the order in memory. */ }
  }

  const blocked = (): boolean => Boolean(
    sidebar?.querySelector('.sidebar-chat-item:is(:hover, :focus-within), .sidebar-project-row:hover') ||
    document.querySelector('.zipply-context-menu')
  )
  const changed = new MutationObserver(schedule)
  function schedule(): void {
    if (scheduled || !pending.size) return
    scheduled = true
    requestAnimationFrame(() => {
      scheduled = false
      if (blocked()) return
      changed.disconnect()
      sidebar?.removeEventListener('pointerout', schedule)
      sidebar?.removeEventListener('focusout', schedule)
      listening = false
      let moved = false
      for (const task of pending) {
        const index = tasks.indexOf(task)
        if (index <= 0) continue
        tasks.splice(index, 1)
        tasks.unshift(task)
        moved = true
      }
      pending.clear()
      if (moved) render()
    })
  }

  return {
    restore(entries: TimedTask[]): void {
      if (!submitted.size) return
      const time = (item: TimedTask): number => submitted.get(item.id) ?? item.updatedAt ?? 0
      entries.sort((a, b) => time(b) - time(a))
    },
    deferPromotion(task: T): boolean {
      submitted.delete(task.id)
      submitted.set(task.id, task.updatedAt ?? Date.now())
      store()
      if (!pending.size && !blocked()) return false
      pending.delete(task)
      pending.add(task)
      if (!listening) {
        listening = true
        // Listen only while a move is pending. Menus are direct children of the document.
        changed.observe(document.body, { childList: true })
        sidebar?.addEventListener('pointerout', schedule)
        sidebar?.addEventListener('focusout', schedule)
      }
      schedule()
      return true
    },
    forget(task: T): void {
      if (submitted.delete(task.id)) store()
      // The flush skips removed tasks and owns listener cleanup.
      schedule()
    }
  }
}
