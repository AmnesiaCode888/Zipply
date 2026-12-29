import { showContextMenu, type ContextMenuEntry } from './context-menu'
import { tabLabel, workTools, type WorkTab, type WorkGroup } from './workspace-groups'

export function workIcon(name: string): HTMLElement {
  const icon = document.createElement('span')
  icon.className = 'ui-icon pack-icon ' + name
  icon.ariaHidden = 'true'
  return icon
}

export function workButton(className: string, label: string, icon: string): HTMLButtonElement {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = className
  button.ariaLabel = button.title = label
  button.append(workIcon(icon))
  return button
}

export const tabIcon = (tab: WorkTab): string =>
  tab.kind === 'document' ? 'icon-document' : workTools[tab.kind].icon

export const tabPath = (tab: WorkTab): string | undefined =>
  tab.kind === 'document' ? (tab.target.root ? tab.target.root + '/' : '') + tab.target.filePath : undefined

export function workMenu(source: HTMLElement, entries: ContextMenuEntry[]): void {
  if (!entries.length) return
  const bounds = source.getBoundingClientRect()
  showContextMenu({ x: Math.max(6, bounds.left - 4), y: bounds.bottom + 5 }, entries, source)
}

interface StripActions {
  select: (id: string, focus: boolean) => void
  close: (id: string, pointer: boolean) => void
  move: (id: string, shift: number) => void
  addMenu: () => ContextMenuEntry[]
  layoutMenu: (id: string) => ContextMenuEntry[]
  overflowMenu: () => ContextMenuEntry[]
  dirty: (id: string) => boolean
  collapsed: () => boolean
}

const extensionOf = (name: string): string => name.match(/\.[a-z0-9]{1,8}$/i)?.[0] ?? ''

function tabText(name: string, available: number, measure: (text: string) => number): string {
  if (measure(name) <= available) return name
  const chars = Array.from(name)
  const extension = extensionOf(name)
  const suffix = measure('…' + extension) <= available ? extension : ''
  let label = ''
  for (const char of chars) {
    if (measure(label + char + '…' + suffix) > available) break
    label += char
  }
  return label + '…' + suffix
}

/** A roving tab stop with a contiguous visible range containing the selected tab.
 * Keep controls mounted when resizing so a keyboard user never loses their place. */
export function createTabStrip(group: WorkGroup, actions: StripActions) {
  const toolbar = document.createElement('header')
  toolbar.className = 'work-toolbar'
  const list = document.createElement('div')
  list.className = 'work-tabs'
  list.role = 'tablist'
  list.ariaLabel = 'Рабочие вкладки'
  const plus = workButton('work-add', 'Открыть вкладку', 'icon-add')
  const overflow = workButton('work-overflow', 'Все вкладки', 'icon-more')
  const layout = workButton('work-layout', 'Расположение вкладок', 'icon-layout')
  const nodes = new Map<string, { item: HTMLElement; button: HTMLButtonElement; name: HTMLElement }>()
  const ctx = document.createElement('canvas').getContext('2d')!
  const measure = (value: string): number => ctx.measureText(value).width
  toolbar.append(list, plus, overflow, layout)
  for (const btn of [plus, overflow, layout]) {
    btn.setAttribute('aria-haspopup', 'menu')
    btn.ariaExpanded = 'false'
  }
  plus.addEventListener('click', () => workMenu(plus, actions.addMenu()))
  overflow.addEventListener('click', () => workMenu(overflow, actions.overflowMenu()))
  layout.addEventListener('click', () => workMenu(layout, actions.layoutMenu(group.selected)))

  function make(tab: WorkTab) {
    const item = document.createElement('div')
    item.className = 'work-tab-item'
    item.role = 'presentation'
    item.dataset.tabId = tab.id

    const button = workButton('work-tab', tabLabel(tab), tabIcon(tab))
    button.role = 'tab'
    button.id = 'work-tab-' + tab.id
    button.dataset.tabId = tab.id
    button.dataset.kind = tab.kind
    button.setAttribute('aria-controls', 'work-view-' + tab.id)
    const name = document.createElement('span')
    name.className = 'work-tab-name'
    button.append(name)

    const close = workButton('work-tab-close', 'Закрыть «' + tabLabel(tab) + '»', 'icon-close')
    close.tabIndex = -1
    close.addEventListener('click', event => actions.close(tab.id, event.detail > 0))
    button.addEventListener('click', event => actions.select(tab.id, !event.detail))
    button.addEventListener('contextmenu', event => {
      event.preventDefault()
      showContextMenu(event, actions.layoutMenu(tab.id), button)
    })
    item.addEventListener('auxclick', event => {
      if (event.button === 1) actions.close(tab.id, true)
    })
    button.addEventListener('keydown', event => {
      if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey) return
      const { key } = event
      const count = group.tabs.length
      const index = group.tabs.indexOf(tab)
      if (event.altKey && ['ArrowUp', 'ArrowDown'].includes(key)) {
        actions.move(tab.id, key === 'ArrowUp' ? -1 : 1)
      } else if (key === 'Delete') {
        if (!event.repeat) actions.close(tab.id, false)
      } else if (key === 'F10' && event.shiftKey || key === 'ContextMenu') {
        workMenu(button, actions.layoutMenu(tab.id))
      } else if (key === 'ArrowDown') {
        actions.select(tab.id, true)
        document.getElementById('work-view-' + tab.id)?.focus()
      } else {
        const to = key === 'ArrowLeft' ? (index - 1 + count) % count
          : key === 'ArrowRight' ? (index + 1) % count : key === 'Home' ? 0 : key === 'End' ? count - 1 : -1
        if (to < 0 || !group.tabs[to]) return
        actions.select(group.tabs[to].id, true)
      }
      event.preventDefault()
    })
    item.append(button, close)
    return { item, button, name }
  }

  function fit(): void {
    const { tabs, selected } = group
    const style = getComputedStyle(toolbar)
    const area = toolbar.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
    if (!area || area < 0 || !tabs.length) return
    const computed = getComputedStyle(list)
    ctx.font = '500 ' + computed.fontSize + ' ' + computed.fontFamily
    const index = Math.max(0, tabs.findIndex(tab => tab.id === selected))
    const names = tabs.map(tabLabel)
    const preferred = names.map(name => Math.min(178, Math.ceil(measure(name)) + 39))
    const minimum = preferred.map((width, i) => {
      const ext = extensionOf(names[i])
      const end = ext ? Math.ceil(measure('…' + ext)) + 38 : 0
      return Math.min(width, Math.max(i === index ? 86 : 74, end))
    })
    // The tightest strip combines the group commands and list in one menu.
    const tight = area < 175
    const sum = (values: number[]): number => values.reduce((a, b) => a + b, 0)
    const more = tight || actions.collapsed() || sum(minimum) + 3 * (tabs.length - 1) > area - 64
    overflow.hidden = !more
    layout.hidden = tight
    const room = Math.max(25, area - 32 * (1 + Number(more) + Number(!tight)))
    // Pick a contiguous range first. Budget the remaining space among visible
    // neighbours only, so a hidden long path cannot push out a short tab.
    let left = index
    let right = index
    let remaining = room - minimum[index]
    while (remaining > 0) {
      const l = left > 0 && minimum[left - 1] + 3 <= remaining
      const r = right + 1 < tabs.length && minimum[right + 1] + 3 <= remaining
      if (!l && !r) break
      remaining -= minimum[l && (!r || index - left < right - index) ? --left : ++right] + 3
    }
    const extra = sum(preferred.slice(left, right + 1)) - sum(minimum.slice(left, right + 1))
    const fraction = extra > 0 ? Math.min(1, Math.max(0, remaining) / extra) : 1
    tabs.forEach((tab, i) => {
      const node = nodes.get(tab.id)
      if (!node) return
      node.item.hidden = i < left || i > right
      if (node.item.hidden) return
      const width = Math.min(minimum[i] + Math.floor((preferred[i] - minimum[i]) * fraction), room)
      const compact = width < preferred[i] && width < 100
      node.item.toggleAttribute('data-small', compact)
      const title = tabText(names[i], Math.max(0, width - (compact ? 30 : 37)), measure)
      node.item.style.width = width + 'px'
      if (node.name.textContent !== title) node.name.textContent = title
    })
  }

  function render(): void {
    const ids = new Set(group.tabs.map(tab => tab.id))
    for (const [id, node] of nodes) {
      if (ids.has(id)) continue
      node.item.remove()
      nodes.delete(id)
    }
    group.tabs.forEach((tab, i) => {
      const active = tab.id === group.selected
      const dirty = actions.dirty(tab.id)
      const node = nodes.get(tab.id) ?? make(tab)
      nodes.set(tab.id, node)
      const { item, button } = node
      const state = dirty ? ' · Есть несохранённые изменения' : ''
      button.ariaLabel = tabLabel(tab) + state
      button.title = (tabPath(tab) ?? tabLabel(tab)) + state
      button.tabIndex = active ? 0 : -1
      button.ariaSelected = String(active)
      button.toggleAttribute('data-dirty', dirty)
      if (item !== list.children[i]) list.insertBefore(item, list.children[i] ?? null)
    })
    list.hidden = layout.hidden = overflow.hidden = !group.tabs.length
    fit()
  }

  const observer = new ResizeObserver(fit)
  observer.observe(toolbar)
  void document.fonts.ready.then(() => { if (toolbar.isConnected) fit() })
  return { toolbar, render, fit, destroy: () => observer.disconnect() }
}
