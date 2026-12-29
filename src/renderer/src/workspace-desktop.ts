import { bindDocumentWindows } from './workspace-windows'
import { askDecision } from './decision-dialog'
import { closeContextMenu, type ContextMenuEntry } from './context-menu'
import {
  consumePendingOpenWorkspaceFile, consumePendingOpenWorkspaceTerminal, getActiveWorkspaceContext,
  subscribeWorkspaceContext, workspacePathKey
} from './services/workspaceContext'
import { recentTargets } from './workspace-activity-view'
import { createWorkspaceGeometry } from './workspace-geometry'
import { bindWorkspaceGestures } from './workspace-gestures'
import {
  activeGroup, findGroup, joinGroups, newId, relocateTab, removeTab, selectedTab, selectGroupTab, splitTab, tabLabel, workTools,
  type DocumentTarget, type WorkEdge, type WorkGroup, type WorkLayout, type WorkTab, type WorkTool
} from './workspace-groups'
import { createLayoutStore } from './workspace-layout-store'
import { createResources, documentKey, documentTarget } from './workspace-resources'
import { createTabStrip, tabIcon, tabPath, workIcon } from './workspace-strip'

type View = ReturnType<typeof createTabStrip> & { root: HTMLElement; pane: HTMLElement }
const separator = { kind: 'separator' } as const
const directions: Record<WorkEdge, string> = {
  left: 'Переместить влево', right: 'Переместить вправо',
  top: 'Переместить вверх', bottom: 'Переместить вниз'
}

/** Documents belong to a conversation. A group owns a tab selection, not the
 * editor itself. Moving a tab must never restart an editor, command or PTY. */
export function bindDesktopWorkspace(panel: HTMLElement, onEmpty: (pointer: boolean) => void) {
  panel.replaceChildren()
  panel.ariaLabel = 'Рабочая область'
  const store = createLayoutStore()
  const windows = bindDocumentWindows()
  const views = new Map<string, View>()
  const pendingClose = new Set<string>()
  const parking = document.createDocumentFragment()
  const roots = new Map<string, string>()
  let context = getActiveWorkspaceContext()
  let layout: WorkLayout | undefined
  let closing = new AbortController()

  const save = (): void => store.remember(context.sessionId)
  const geometry = createWorkspaceGeometry(panel, save)
  const registry = createResources({
    tool: (kind, source) => openTool(kind, source),
    document: (target, source) => openDocument(target, source),
    pathChange,
    dirty(id) {
      const group = layout && findGroup(layout, id)
      if (group) views.get(group.id)?.render()
    }
  })
  const { resources } = registry
  const get = (): WorkLayout => layout ??= store.get(context.sessionId)
  const find = (id: string): WorkTab | undefined =>
    layout && findGroup(layout, id)?.tabs.find(tab => tab.id === id)
  const currentTabs = (): WorkTab[] => get().groups.flatMap(group => group.tabs)

  function pathChange(path: string, root: string, next?: string): void {
    const key = documentKey({ filePath: path }, root)
    for (const [owner, model] of store.layouts) {
      let changed = false
      for (const tab of model.groups.flatMap(group => group.tabs)) {
        if (tab.kind !== 'document' || tab.target.externalToken) continue
        const resource = resources.get(tab.id)
        const base = tab.target.root ?? roots.get(owner)
        if (!base || resource?.handle.hasUnsavedChanges?.()) continue
        const target = documentKey(tab.target, base)
        if (target !== key && !target.startsWith(key + '/')) continue
        windows.recall(tab.id)
        registry.release(tab.id)
        if (next) {
          tab.target.filePath = next + tab.target.filePath.slice(path.length)
          delete tab.target.displayName
        } else removeTab(model, tab.id)
        changed = true
      }
      if (!changed) continue
      store.remember(owner)
      if (model === layout && !panel.hidden) render()
    }
  }

  function focusTab(id: string): void {
    const tab = document.getElementById('work-tab-' + id)
    if (tab && !tab.closest('[hidden]')) tab.focus({ preventScroll: true })
  }

  function select(id: string, focus: boolean, terminalId?: string): void {
    const state = get()
    const group = findGroup(state, id)
    if (!group || panel.hidden) return
    const mounted = resources.has(id)
    selectGroupTab(state, group, id)
    render(terminalId)
    save()
    if (focus) focusTab(id)
    if (mounted && terminalId) registry.revealTerminal(id, terminalId)
  }

  function add(tab: WorkTab, group = activeGroup(get()), focus = false, terminalId?: string): void {
    if (!get().groups.includes(group)) return
    group.tabs.push(tab)
    select(tab.id, focus, terminalId)
  }

  function preferred(source?: string): WorkGroup {
    const state = get()
    return source && findGroup(state, source) || activeGroup(state)
  }

  function openDocument(file: DocumentTarget, source?: string, group = preferred(source)): void {
    if (!file.filePath.trim()) return
    const key = documentKey(file, context.folderPath)
    const match = currentTabs().find(tab => tab.kind === 'document' && documentKey(tab.target, context.folderPath) === key)
    if (match) select(match.id, Boolean(source))
    else add({ id: newId(), kind: 'document', target: file }, group, Boolean(source))
  }

  function openTool(kind: WorkTool, source?: string, terminalId?: string, group = preferred(source)): void {
    const existing = group.tabs.find(tab => tab.kind === kind) || currentTabs().find(tab => tab.kind === kind)
    if (existing) select(existing.id, Boolean(source), terminalId)
    else add({ id: newId(), kind }, group, Boolean(source), terminalId)
  }

  async function close(id: string, pointer: boolean): Promise<void> {
    if (!layout || pendingClose.has(id)) return
    const tab = find(id)
    if (!tab) return
    const { handle } = resources.get(id) ?? {}
    if (handle?.isSaving?.()) return
    if (handle?.hasUnsavedChanges?.()) {
      pendingClose.add(id)
      const allowed = await askDecision({
        title: 'Закрыть без сохранения?', subject: tabPath(tab), confirm: 'Закрыть без сохранения',
        detail: 'Правки в этом редакторе будут потеряны. Файл на диске останется без изменений.',
        danger: true, signal: closing.signal
      })
      pendingClose.delete(id)
      if (!allowed || find(id) !== tab || handle.isSaving?.()) return
    }
    const group = findGroup(layout, id)
    if (!group) return
    layout.active = group.id
    windows.recall(id)
    registry.release(id)
    store.restored.delete(id)
    removeTab(layout, id)
    save()
    render()
    const next = activeGroup(layout).selected
    if (!next) onEmpty(pointer)
    else if (!pointer || !document.activeElement || document.activeElement === document.body) focusTab(next)
  }

  function position(id: string, edge: WorkEdge): void {
    if (!layout || !find(id)) return
    splitTab(layout, id, edge)
    select(id, true)
  }

  function move(id: string, shift: number): void {
    if (!layout) return
    const group = findGroup(layout, id)
    if (!group) return
    const at = group.tabs.findIndex(tab => tab.id === id)
    relocateTab(layout, id, group, at + shift + Number(shift > 0))
    select(id, true)
  }

  const cancelDrag = bindWorkspaceGestures(panel, (id, drop) => {
    if (!layout) return
    const target = layout.groups.find(group => group.id === drop.group)
    if (!target || !find(id)) return
    if (drop.side) return position(id, drop.side)
    const index = target.tabs.findIndex(tab => tab.id === drop.reference)
    relocateTab(layout, id, target, index < 0 ? target.tabs.length : index + Number(drop.after))
    select(id, true)
  })

  function addMenu(group: WorkGroup): ContextMenuEntry[] {
    const tools = (Object.keys(workTools) as WorkTool[]).filter(kind =>
      kind !== 'activity' || document.querySelector('.chat-messages .activity-action'))
    const items: ContextMenuEntry[] = tools.map(kind => ({
      ...workTools[kind], action: () => openTool(kind, group.selected || group.id, undefined, group)
    }))
    const recent = recentTargets(5)
    if (recent.length) items.push(separator)
    for (const filePath of recent) {
      items.push({
        label: filePath.split(/[\\/]/).at(-1) || filePath, icon: 'icon-document',
        detail: filePath.includes('/') || filePath.includes('\\') ? filePath : undefined,
        action: () => openDocument(documentTarget({ filePath }, context.folderPath), group.selected || group.id, group)
      })
    }
    return items
  }

  function layoutMenu(id: string): ContextMenuEntry[] {
    const state = get()
    const group = findGroup(state, id)
    if (!group) return []
    const multiple = state.groups.length > 1
    const entries: ContextMenuEntry[] = []
    const index = group.tabs.findIndex(tab => tab.id === id)
    if (group.tabs.length > 1) {
      entries.push(
        { label: 'Сдвинуть влево', icon: 'icon-arrow-left', disabled: !index, shortcut: 'Alt ↑', action: () => move(id, -1) },
        { label: 'Сдвинуть вправо', icon: 'icon-arrow-right', disabled: index === group.tabs.length - 1, shortcut: 'Alt ↓', action: () => move(id, 1) },
        separator
      )
    }
    for (const edge of Object.keys(directions) as WorkEdge[]) {
      entries.push({
        label: directions[edge], icon: 'work-edge work-edge-' + edge,
        checked: !multiple && group.tabs.length === 1 && state.dock === edge,
        action: () => position(id, edge)
      })
    }
    if (multiple) {
      entries.push(separator)
      for (const target of state.groups) {
        if (group === target) continue
        const title = selectedTab(target)
        if (!title) continue
        entries.push({
          label: 'В группу «' + tabLabel(title) + '»', icon: tabIcon(title),
          action: () => {
            relocateTab(state, id, target, target.tabs.length)
            select(id, true)
          }
        })
      }
      entries.push({
        label: 'Объединить вкладки', icon: 'icon-layout',
        action: () => { joinGroups(state, group); select(id, true) }
      })
    }
    if (windows.supported) {
      const transfer = windows.entries.get(id)
      entries.push(separator, {
        label: transfer?.anchor ? 'Вернуть в окно' : transfer ? 'Открываем окно…' : 'В отдельное окно',
        disabled: Boolean(transfer && !transfer.anchor),
        icon: 'icon-panel',
        action: () => {
          select(id, true)
          const resource = resources.get(id)
          if (transfer) windows.recall(id)
          else if (resource) void windows.detach(resource)
        }
      })
    }
    entries.push(separator,
      { label: 'Скрыть рабочую область', icon: 'icon-panel', action: () => onEmpty(false) },
      { label: 'Закрыть вкладку', icon: 'icon-close', shortcut: 'Del', action: () => { void close(id, false) } })
    return entries
  }

  function overflowMenu(group: WorkGroup): ContextMenuEntry[] {
    const entries: ContextMenuEntry[] = []
    for (const section of get().groups) {
      if (entries.length) entries.push(separator)
      for (const tab of section.tabs) entries.push({
        label: tabLabel(tab), icon: tabIcon(tab), checked: tab.id === section.selected,
        detail: tabPath(tab), action: () => select(tab.id, true)
      })
    }
    const toolbar = views.get(group.id)?.toolbar
    if (toolbar?.querySelector<HTMLButtonElement>('.work-layout')?.hidden) {
      entries.push(separator, ...layoutMenu(group.selected))
    }
    return entries
  }

  function createView(group: WorkGroup): View {
    const root = document.createElement('section')
    root.className = 'work-group'
    root.dataset.group = group.id
    root.ariaLabel = 'Рабочая группа'
    const pane = document.createElement('div')
    pane.className = 'work-pane'
    const strip = createTabStrip(group, {
      addMenu: () => addMenu(group), layoutMenu, overflowMenu: () => overflowMenu(group),
      dirty: id => Boolean(resources.get(id)?.dirty), collapsed: geometry.collapsed,
      select, close: (id, pointer) => { void close(id, pointer) }, move
    })
    root.append(strip.toolbar, pane)
    const activate = (): void => {
      if (!layout || layout.active === group.id || !layout.groups.includes(group)) return
      layout.active = group.id
      for (const item of views.values()) item.root.toggleAttribute('data-current', item.root === root)
      save()
    }
    root.addEventListener('focusin', activate)
    root.addEventListener('pointerdown', activate)
    panel.append(root)
    return { ...strip, root, pane }
  }

  function empty(view: View, group: WorkGroup): void {
    const picker = document.createElement('div')
    picker.className = 'work-picker zipply-scroll'
    const caption = document.createElement('h2')
    caption.textContent = 'Что открыть?'
    picker.append(caption)
    for (const entry of addMenu(group)) {
      if (entry.kind === 'separator') {
        const heading = document.createElement('h3')
        heading.textContent = 'Из этого чата'
        picker.append(heading)
        continue
      }
      const choice = document.createElement('button')
      choice.type = 'button'
      choice.append(workIcon(entry.icon ?? 'icon-document'))
      const label = document.createElement('span')
      label.textContent = entry.label
      choice.append(label)
      if (entry.detail) {
        choice.title = entry.detail
        const path = document.createElement('small')
        path.textContent = entry.detail
        choice.append(path)
      }
      choice.addEventListener('click', entry.action)
      picker.append(choice)
    }
    view.pane.replaceChildren(picker)
  }

  function render(terminalId?: string): void {
    const state = get()
    for (const group of state.groups) {
      const view = views.get(group.id) ?? createView(group)
      views.set(group.id, view)
      view.root.toggleAttribute('data-current', state.active === group.id)
      view.render()
      if (!group.tabs.length) {
        empty(view, group)
        continue
      }
      view.pane.querySelector('.work-picker')?.remove()
      for (const tab of group.tabs) {
        const selected = group.selected === tab.id
        const resource = resources.get(tab.id) ?? (selected && registry.mount(context, tab, view.pane,
          store.restored.has(tab.id), state.active === group.id ? terminalId : undefined))
        if (!resource) continue
        const container = windows.entries.get(tab.id)?.anchor ?? resource.container
        if (container.parentNode !== view.pane) view.pane.append(container)
        if (container.hidden === selected) container.hidden = !selected
      }
    }
    for (const [id, view] of views) {
      if (state.groups.some(group => group.id === id)) continue
      view.destroy()
      view.root.remove()
      views.delete(id)
    }
    geometry.apply(state, views)
  }

  function ensureDefaultTab(): void {
    roots.set(context.sessionId, context.folderPath ?? '')
    render()
  }

  function removeOwner(owner: string): void {
    for (const resource of resources.values()) {
      if (resource.owner !== owner || resource.handle.hasUnsavedChanges?.()) continue
      windows.recall(resource.tab.id)
      registry.release(resource.tab.id)
    }
    roots.delete(owner)
    store.forget(owner)
  }

  function park(): void {
    windows.recallAll()
    cancelDrag()
    geometry.stop()
    closing.abort()
    closing = new AbortController()
    closeContextMenu()
    for (const [id, resource] of resources) {
      if (resource.owner !== context.sessionId) continue
      // Only these two tools mirror the currently attached transcript.
      if (resource.tab.kind === 'agents' || resource.tab.kind === 'activity') registry.release(id)
      else parking.append(resource.container)
    }
    for (const view of views.values()) {
      view.destroy()
      view.root.remove()
    }
    views.clear()
    layout = undefined
    // Keep active terminals, unsaved editors and picked capabilities. For ordinary
    // older tabs the saved location is sufficient to remount the view on demand.
    const cold = [...store.layouts.keys()].slice(0, -8)
    for (const [id, resource] of resources) {
      const { tab } = resource
      if (!cold.includes(resource.owner) || tab.kind === 'terminal' || resource.handle.hasUnsavedChanges?.()) continue
      if (tab.kind === 'document' && (tab.target.externalToken || tab.target.root)) continue
      registry.release(id)
    }
  }

  subscribeWorkspaceContext(next => {
    const changed = context.sessionId !== next.sessionId
    const baseChanged = !changed && workspacePathKey(context.folderPath ?? '') !== workspacePathKey(next.folderPath ?? '')
    if (!changed && !baseChanged) { context = next; return }
    park()
    if (baseChanged) {
      for (const [id, resource] of resources) {
        if (resource.owner !== context.sessionId || resource.handle.hasUnsavedChanges?.()) continue
        if (resource.tab.kind !== 'terminal') registry.release(id)
      }
    }
    context = next
    queueMicrotask(() => {
      if (!panel.hidden && context.sessionId === next.sessionId && !layout) ensureDefaultTab()
    })
  })

  window.addEventListener('zipply:chat-deleted', event => removeOwner((event as CustomEvent<string>).detail))
  window.addEventListener('zipply:window-command', event => {
    if ((event as CustomEvent<string>).detail !== 'close-current' || !layout || panel.hidden ||
        !panel.contains(document.activeElement)) return
    const current = activeGroup(layout).selected
    if (!current) return
    event.preventDefault()
    void close(current, false)
  })
  window.addEventListener('keydown', event => {
    if (!layout || panel.hidden || event.defaultPrevented || event.isComposing ||
        document.querySelector('dialog[open], :popover-open, .zipply-context-menu')) return
    if (event.key !== 'Tab' || !event.ctrlKey || event.metaKey || event.altKey) return
    const group = activeGroup(layout)
    if (!group.tabs.length) return
    const index = group.tabs.findIndex(tab => tab.id === group.selected)
    const next = (index + (event.shiftKey ? -1 : 1) + group.tabs.length) % group.tabs.length
    event.preventDefault()
    select(group.tabs[next].id, true)
  })
  return {
    ensureDefaultTab,
    openFilesTab() {
      const request = consumePendingOpenWorkspaceFile()
      if (request) openDocument(documentTarget(request, context.folderPath))
      else openTool('files')
    },
    openAgentsTab(card: HTMLElement) {
      openTool('agents')
      registry.revealAgent(activeGroup(get()).selected, card)
    },
    openActivityTab(row: HTMLElement) {
      openTool('activity')
      registry.revealActivity(activeGroup(get()).selected, row)
    },
    openReplyChanges(row: HTMLElement) {
      openTool('changes')
      registry.revealReply(activeGroup(get()).selected, row)
    },
    openTerminalTab() { openTool('terminal', undefined, consumePendingOpenWorkspaceTerminal() ?? undefined) }
  }
}
