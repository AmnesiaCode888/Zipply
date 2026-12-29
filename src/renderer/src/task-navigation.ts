import type { bindDemoChatSessions } from './chat-sessions'
import type { createProjectsController } from './projects'
import { showContextMenu, type ContextMenuEntry } from './context-menu'
import { normalizeProjectFolderKey } from '../../shared/chatProject'
import { updateFolderSignal } from './task-signals'
import { activityMenuEntry } from './reply-menu'

function openMenu(button: HTMLButtonElement, entries: ContextMenuEntry[]): void {
  const box = button.getBoundingClientRect()
  showContextMenu({ x: Math.max(8, box.right - 220), y: box.bottom + 5 }, entries, button)
}

export function bindTaskNavigation(
  chats: ReturnType<typeof bindDemoChatSessions>, projects: ReturnType<typeof createProjectsController>
): () => void {
  const list = document.querySelector<HTMLElement>('#sidebar-chats')!
  const sidebar = document.querySelector<HTMLElement>('.sidebar')!
  const nav = document.querySelector<HTMLButtonElement>('#sidebar-workspace')!
  const filter = document.querySelector<HTMLElement>('#task-filter')!
  const query = document.querySelector<HTMLInputElement>('#task-query')!
  const empty = document.querySelector<HTMLElement>('#task-empty')!
  const add = document.querySelector<HTMLButtonElement>('.sidebar-new-chat')!
  const standalone = document.querySelector<HTMLElement>('#standalone-chats')!
  const folderList = document.querySelector<HTMLElement>('.sidebar-project-list')!
  const mac = document.documentElement.dataset.platform === 'darwin'
  const modifier = mac ? '⌘' : 'Ctrl+'
  let scrollBeforeSearch = 0
  let focusBeforeSearch: HTMLElement | null = null
  let filtering = false
  function applyFilter(): void {
    const term = query.value.trim().toLocaleLowerCase()
    const matches = (value: string | null): boolean => !term || Boolean(value?.toLocaleLowerCase().includes(term))
    const taskMap = new Map(chats.getChats().map(chat => [chat.id, chat.title]))
    const applyGroup = (group: HTMLElement, includeAll: boolean): boolean => {
      let found = false
      for (const row of group.querySelectorAll<HTMLElement>('.sidebar-chat-item')) {
        const match = includeAll || matches(taskMap.get(row.dataset.chatId ?? '') ?? '')
        if (row.hidden === match) row.hidden = !match
        if (match) found = true
      }
      return found
    }
    let projectHits = 0
    for (const folder of folderList.querySelectorAll<HTMLElement>('.sidebar-project-item')) {
      const button = folder.querySelector<HTMLButtonElement>('.sidebar-project-button')
      const area = folder.querySelector<HTMLElement>('.sidebar-project-collapse')
      if (!button || !area) continue
      const groupMatch = matches(button.querySelector('.sidebar-chat-title')?.textContent ?? '')
      const found = applyGroup(folder, groupMatch)
      folder.hidden = !(groupMatch || found)
      if (!folder.hidden) projectHits++
      const reveal = !!term && !folder.hidden
      folder.toggleAttribute('data-search-hit', reveal)
      const expanded = reveal || folder.hasAttribute('data-expanded')
      button.ariaExpanded = String(expanded)
      area.inert = !expanded
      updateFolderSignal(folder)
    }
    const show = applyGroup(standalone, matches('Без проекта'))
    empty.hidden = !term || show || projectHits > 0
    empty.textContent = empty.hidden ? '' : 'Нет совпадений для «' + query.value.trim() + '»'
    list.toggleAttribute('data-searching', !!term)
    filtering = !!term
  }

  function sync(): void {
    if (filtering) applyFilter()
  }

  function toggleSearch(open: boolean, restore = true): void {
    if (open && nav.ariaExpanded !== 'true') nav.click()
    if (open && filter.hidden) {
      scrollBeforeSearch = list.scrollTop
      focusBeforeSearch = document.activeElement as HTMLElement | null
    }
    filter.hidden = !open
    if (open) {
      list.scrollTop = 0
      query.focus()
      query.select()
    } else {
      query.value = ''
      if (filtering) applyFilter()
      list.scrollTop = scrollBeforeSearch
      if (restore) {
        const target = focusBeforeSearch?.isConnected && !focusBeforeSearch.closest('[inert],[hidden]') ? focusBeforeSearch : nav
        target.focus({ preventScroll: true })
      }
    }
  }

  function begin(folderPath?: string): void {
    if (!filter.hidden) toggleSearch(false, false)
    chats.createChatInFolder(folderPath)
  }

  function showProjects(trigger: HTMLButtonElement): void {
    const active = chats.getActiveChat()
    const current = projects.getProjectName(active.folderPath)
    const entries: ContextMenuEntry[] = []
    const create: ContextMenuEntry = {
      label: 'Новый проект…', icon: 'icon-new-folder',
      action: () => { if (!filter.hidden) toggleSearch(false, false); projects.openCreator(trigger) }
    }
    for (const item of projects.listProjects()) {
      entries.push({
        label: item.name, detail: item.folderPath, icon: 'icon-folder',
        checked: normalizeProjectFolderKey(active.folderPath) === normalizeProjectFolderKey(item.folderPath),
        action: () => begin(item.folderPath)
      })
    }
    entries.push({ label: 'Без проекта', icon: 'icon-captions', checked: !current, action: () => begin() })
    entries.push({ kind: 'separator' }, create)
    openMenu(trigger, entries)
  }

  add.addEventListener('contextmenu', event => {
    event.preventDefault()
    showProjects(add)
  })
  nav.addEventListener('contextmenu', event => {
    event.preventDefault()
    const active = chats.getActiveChat()
    const latest = document.querySelectorAll<HTMLElement>('.chat-messages .activity-action')
    openMenu(nav, [
      { label: 'Новый чат', shortcut: modifier + 'N', icon: 'icon-new-chat', action: () => begin(projects.getProjectName(active.folderPath) ? active.folderPath : undefined) },
      { label: 'Поиск чатов', shortcut: modifier + 'K', icon: 'icon-search', action: () => toggleSearch(true) },
      { label: 'Переименовать', icon: 'icon-edit', disabled: !active.row, action: () => {
        if (nav.ariaExpanded !== 'true') nav.click()
        if (active.folderPath) projects.expandFolder(active.folderPath)
        chats.rename(active)
      } },
      ...(latest.length ? [activityMenuEntry(latest[latest.length - 1])] : []),
      { kind: 'separator' },
      { label: 'Плагины', icon: 'icon-plugins', action: () => document.getElementById('sidebar-plugins')?.click() },
      { label: 'Настройки…', shortcut: modifier + ',', icon: 'icon-settings', action: () => window.dispatchEvent(new CustomEvent('zipply:open-settings')) },
      { kind: 'separator' },
      { label: 'Удалить чат…', icon: 'icon-delete', disabled: !active.row, danger: true, action: () => { void chats.remove(active) } }
    ])
  })
  document.querySelector('#task-clear')?.addEventListener('click', () => toggleSearch(false))
  query.addEventListener('input', () => { list.scrollTop = 0; applyFilter() })
  list.addEventListener('click', event => {
    const button = (event.target as Element).closest('.sidebar-chat-button')
    if (!button || filter.hidden) return
    const id = button.closest<HTMLElement>('[data-chat-id]')?.dataset.chatId
    const chosen = chats.getChats().find(item => item.id === id)
    if (chosen?.folderPath && projects.hasFolder(chosen.folderPath)) projects.expandFolder(chosen.folderPath)
    toggleSearch(false, false)
  }, true)
  sidebar.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.metaKey || event.ctrlKey) return
    if (!filter.hidden && event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      toggleSearch(false)
      return
    }
    const target = event.target as HTMLElement
    if (target !== query && !target.matches('.sidebar-chat-button, .sidebar-project-button')) return
    if (target === query && event.key === 'Enter') {
      event.preventDefault()
      list.querySelector<HTMLButtonElement>('.sidebar-chat-item:not([hidden]) .sidebar-chat-button')?.click()
      return
    }
    if (target !== query && event.key === 'ArrowLeft' && target.classList.contains('sidebar-chat-button')) {
      event.preventDefault()
      const parent = target.closest('.sidebar-project-item')?.querySelector<HTMLButtonElement>('.sidebar-project-button') ?? nav
      parent.focus()
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || target === query && event.key.length < 6) return
    const rows = [...list.querySelectorAll<HTMLButtonElement>(filtering ? '.sidebar-chat-button' : '.sidebar-chat-button, .sidebar-project-button')]
      .filter(el => !el.closest('[hidden], [inert]') && el.getClientRects().length > 0)
    if (!rows.length) return
    event.preventDefault()
    const index = rows.indexOf(target as HTMLButtonElement)
    if (event.key === 'ArrowUp' && index === 0 && !filter.hidden) { query.focus(); return }
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1
      : event.key === 'ArrowDown' ? Math.min(rows.length - 1, index + 1) : index < 0 ? rows.length - 1 : Math.max(0, index - 1)
    rows[next].focus()
  }, true)
  function beginHere(): void {
    const current = chats.getActiveChat()
    begin(projects.getProjectName(current.folderPath) ? current.folderPath : undefined)
  }
  window.addEventListener('zipply:window-command', event => {
    const command = (event as CustomEvent<string>).detail
    if (command === 'find-chat') toggleSearch(true)
    else if (command === 'new-chat') beginHere()
    else if (command === 'new-project' || command === 'open-project') {
      projects.openCreator(add)
      if (command === 'open-project') document.getElementById('project-create-pick')?.click()
    } else return
    event.preventDefault()
  })
  window.addEventListener('keydown', event => {
    if (mac && window.api?.onWindowCommand) return
    if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.shiftKey ||
        !(mac ? event.metaKey : event.ctrlKey) || document.querySelector('dialog[open], :popover-open, .zipply-context-menu') ||
        document.body.dataset.authGate === 'true' || (event.target as Element)?.closest?.('.workspace-panel, .xterm')) return
    if (event.code === 'Comma') {
      event.preventDefault()
      window.dispatchEvent(new CustomEvent('zipply:open-settings'))
    } else if (event.code === 'KeyK' || event.code === 'KeyN') {
      if (document.body.dataset.section === 'settings') {
        window.dispatchEvent(new CustomEvent('zipply:suspend-settings'))
      }
      if (document.body.dataset.section !== 'workspace') return
      if (event.code === 'KeyK') { event.preventDefault(); toggleSearch(true) }
      if (event.code === 'KeyN') {
        event.preventDefault()
        beginHere()
      }
    }
  })
  // Project collapse and name changes are local to the project controller.
  new MutationObserver(() => {
    if (!filter.hidden) applyFilter()
  }).observe(folderList, { subtree: true, attributes: true, attributeFilter: ['data-expanded'] })
  sync()
  return sync
}
