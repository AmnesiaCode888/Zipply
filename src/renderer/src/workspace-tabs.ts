import { bindWorkspaceCardStack, workspaceTransition, type WorkspaceCard } from './workspace-card-stack'
import type { MountedViewHandle } from './workspace-diff-view'
import { mountWorkspaceFilesView } from './workspace-files-view'
import { mountWorkspaceTerminalView } from './workspace-terminal-view'
import { mountWorkspaceAgentsView } from './workspace-agents-view'
import { mountWorkspaceActivity } from './workspace-activity-view'
import { getActiveWorkspaceContext, subscribeWorkspaceContext } from './services/workspaceContext'
import { bindWorkspaceTabOrder } from './workspace-tab-order'
import { isWorkspaceKind, loadWorkspaceTabs, maxOpenTabs, saveWorkspaceTabs, workspaceKinds } from './workspace-tab-state'
import type { WorkspaceKind, WorkspaceTab } from './workspace-tab-state'

interface TabView extends WorkspaceCard {
  item: HTMLElement
  button: HTMLButtonElement
  setKind: (kind: WorkspaceKind) => void
  mounted?: (MountedViewHandle & { revealChatRow?: (row: HTMLElement) => void }) | null
  mountedKind?: WorkspaceKind | null
}

interface ClosingTab {
  view: TabView
  removeItem: boolean
  animations: Animation[]
}

export interface WorkspaceTabsOptions {
  onEmpty?: (fromPointer: boolean) => void
}

// The card belongs to the window. Its transcript and observers follow
// the selected chat, even if the card is currently hidden.
function mountChatCard(body: HTMLElement, kind: 'agents' | 'activity') {
  let owner = getActiveWorkspaceContext().sessionId
  const reports = new Map<string, object>()
  const forget = (event: Event) => reports.delete((event as CustomEvent<string>).detail)
  window.addEventListener('zipply:chat-deleted', forget)
  const mount = () => {
    const report = reports.get(owner)
    body.toggleAttribute('data-agent-report', !!report)
    if (kind === 'activity') return mountWorkspaceActivity(body, owner)
    return mountWorkspaceAgentsView(body, report ? { owner, tab: report } : undefined)
  }
  let view = mount()
  const unsubscribe = subscribeWorkspaceContext(next => {
    if (owner === next.sessionId) return
    owner = next.sessionId
    view.destroy()
    view = mount()
  })
  return {
    revealChatRow(row: HTMLElement) {
      if (kind === 'agents' && !reports.has(owner)) {
        reports.set(owner, {})
        view.destroy()
        view = mount()
      }
      view.reveal(row)
    },
    destroy() {
      window.removeEventListener('zipply:chat-deleted', forget)
      unsubscribe()
      view.destroy()
    }
  }
}

export function bindWorkspaceTabs(panel: HTMLElement, tools: HTMLElement, options?: WorkspaceTabsOptions) {
  const tabList = tools.querySelector<HTMLElement>('.workspace-tabs')
  const add = tools.querySelector<HTMLButtonElement>('.workspace-add-tab')
  const status = tools.querySelector<HTMLElement>('.workspace-tab-status')
  const blank = panel.querySelector<HTMLElement>('.workspace-blank')
  const stack = panel.querySelector<HTMLElement>('.workspace-card-stack')
  const template = panel.querySelector<HTMLTemplateElement>('#workspace-card-template')
  if (!tabList || !add || !status || !blank || !stack || !template) {
    const noop = () => {}
    return {
      ensureDefaultTab: noop, openFilesTab: noop, openTerminalTab: noop,
      openAgentsTab: noop, openActivityTab: noop, openReplyChanges: noop
    }
  }

  const state = loadWorkspaceTabs()
  const views = new Map<string, TabView>()
  const closing = new Map<string, ClosingTab>()
  const save = () => saveWorkspaceTabs(state)
  const cardStack = bindWorkspaceCardStack(stack, save)
  const order = bindWorkspaceTabOrder(tabList, stack, (id, target, after) => moveTab(id, target, after))
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
  const selected = (id: string) => state.selectedIds.includes(id)
  const showCard = (id: string): void => {
    const displaced = state.selectedIds.length >= maxOpenTabs ? state.selectedIds.shift() : undefined
    state.selectedIds.push(id)
    const previous = displaced && views.get(displaced)
    status.textContent = previous ? `Вкладка «${previous.title}» скрыта.` : ''
  }
  let focusedId = state.selectedIds.at(0) ?? state.tabs[0]?.id

  const nextOrdinal = (kind: WorkspaceKind | null): number => {
    const used = new Set(state.tabs.filter(tab => tab.kind === kind).map(tab => tab.ordinal))
    let ordinal = 1
    while (used.has(ordinal)) ordinal++
    return ordinal
  }
  for (const tab of state.tabs) {
    if (!Number.isSafeInteger(tab.ordinal) || (tab.ordinal ?? 0) < 1) tab.ordinal = nextOrdinal(tab.kind)
  }

  const revealFocused = (): void => {
    const view = focusedId && views.get(focusedId)
    if (!view || tabList.clientWidth === 0) return
    const strip = tabList.getBoundingClientRect()
    const item = view.item.getBoundingClientRect()
    if (item.left < strip.left) tabList.scrollLeft += item.left - strip.left
    else if (item.right > strip.right) tabList.scrollLeft += item.right - strip.right
  }

  const updateTabs = (): void => {
    for (const [id, view] of views) {
      const shown = selected(id)
      view.button.tabIndex = id === focusedId ? 0 : -1
      view.button.ariaSelected = String(shown)
      view.item.toggleAttribute('data-selected', shown)
      if (shown) view.button.setAttribute('aria-controls', view.element.id)
      else view.button.removeAttribute('aria-controls')
      view.button.title = view.title
    }
    revealFocused()
  }

  const focusQuietly = (target: HTMLElement, fromPointer: boolean): void => {
    target.focus({ preventScroll: true, ...(fromPointer ? { focusVisible: false } : {}) } as FocusOptions)
  }

  const focusTab = (id: string): void => {
    focusedId = id
    updateTabs()
    views.get(id)?.button.focus({ preventScroll: true })
  }

  const createView = (tab: WorkspaceTab): TabView => {
    const element = template.content.firstElementChild!.cloneNode(true) as HTMLElement
    element.id = `workspace-card-${tab.id}`
    element.dataset.workspaceOrderId = tab.id
    const header = element.querySelector<HTMLElement>('.workspace-card-header')!
    const icon = header.querySelector('.pack-icon')!
    const heading = header.querySelector('h2')!
    const close = header.querySelector<HTMLButtonElement>('.workspace-card-close')!
    const picker = element.querySelector<HTMLElement>('.workspace-card-picker')!
    const body = element.querySelector<HTMLElement>('.workspace-card-body')!

    const item = document.createElement('div')
    item.className = 'workspace-tab-item'
    item.role = 'presentation'
    item.dataset.workspaceOrderId = tab.id
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'workspace-tab'
    button.id = `workspace-tab-${tab.id}`
    button.role = 'tab'
    element.setAttribute('aria-labelledby', button.id)
    const label = document.createElement('span')
    button.append(label)

    const dismiss = document.createElement('button')
    dismiss.type = 'button'
    dismiss.className = 'workspace-tab-dismiss'
    dismiss.tabIndex = -1
    const dismissIcon = document.createElement('span')
    dismissIcon.className = 'ui-icon pack-icon icon-close'
    dismissIcon.ariaHidden = 'true'
    dismiss.append(dismissIcon)
    item.append(button, dismiss)

    const setKind = (nextKind: WorkspaceKind): void => {
      if (tab.kind !== null) return
      tab.ordinal = nextOrdinal(nextKind)
      tab.kind = nextKind
      updateTitle()
      renderCards()
      updateTabs()
      save()
    }
    const view: TabView = { tab, title: '', element, item, button, setKind, mounted: null, mountedKind: null }
    const mountKindBody = (): void => {
      body.hidden = tab.kind === null
      if (view.mountedKind === tab.kind) return
      view.mounted?.destroy()
      view.mounted = null
      view.mountedKind = tab.kind
      body.replaceChildren()
      if (tab.kind === 'files') {
        view.mounted = mountWorkspaceFilesView(body)
      } else if (tab.kind === 'agents' || tab.kind === 'activity') {
        view.mounted = mountChatCard(body, tab.kind)
      } else if (tab.kind === 'terminal') {
        view.mounted = mountWorkspaceTerminalView(body)
      }
    }
    const updateTitle = (): void => {
      const kind = tab.kind === null ? { title: 'Новая вкладка', icon: 'add' } : workspaceKinds[tab.kind]
      view.title = (tab.ordinal ?? 1) > 1 ? `${kind.title} ${tab.ordinal}` : kind.title
      heading.textContent = label.textContent = view.title
      icon.className = `ui-icon pack-icon icon-${kind.icon}`
      close.ariaLabel = close.title = `Закрыть ${view.title}`
      dismiss.ariaLabel = dismiss.title = `Закрыть вкладку «${view.title}»`
      picker.hidden = tab.kind !== null
      mountKindBody()
    }

    button.addEventListener('focus', () => {
      if (focusedId !== tab.id) {
        focusedId = tab.id
        updateTabs()
      }
    })
    button.addEventListener('click', () => toggleTab(view))
    close.addEventListener('click', event => hideTab(view, true, event.detail > 0))
    dismiss.addEventListener('click', event => hideTab(view, true, event.detail > 0))
    order.bindSource(button, tab.id, () => view.title)
    order.bindSource(header, tab.id, () => view.title)
    picker.addEventListener('click', event => {
      const option = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-workspace-kind]')
      const kind = option?.dataset.workspaceKind
      if (tab.kind !== null || !isWorkspaceKind(kind)) return
      tab.ordinal = nextOrdinal(kind)
      tab.kind = kind
      updateTitle()
      renderCards()
      updateTabs()
      save()
      element.focus({ preventScroll: true })
    })
    updateTitle()
    return view
  }

  const renderTabs = (): void => {
    const fragment = document.createDocumentFragment()
    for (const tab of state.tabs) {
      const view = views.get(tab.id) ?? createView(tab)
      views.set(tab.id, view)
      fragment.append(view.item)
    }
    tabList.replaceChildren(fragment)
    updateTabs()
  }

  const renderCards = (entering?: TabView): void => {
    const pending = [...closing.values()]
    closing.clear()
    for (const { view, removeItem, animations } of pending) {
      animations.forEach(animation => animation.cancel())
      view.element.inert = false
      delete view.element.dataset.closing
      if (removeItem) view.item.remove()
    }
    const visible = state.tabs.flatMap(tab => selected(tab.id) ? [views.get(tab.id)!] : [])
    blank.hidden = visible.length > 0 || state.tabs.length === 0
    blank.textContent = 'Нажмите на вкладки сверху, чтобы показать их.'
    cardStack.render(visible)
    if (entering && !reducedMotion.matches) cardStack.expand(entering)
  }

  const animateTab = (item: HTMLElement, opening: boolean): Animation => {
    const width = item.getBoundingClientRect().width
    item.getAnimations().filter(animation => animation.id === 'workspace-tab-presence').forEach(animation => animation.cancel())
    const frames = [{ maxWidth: `${width}px`, minWidth: '0px' }, { maxWidth: '0px', minWidth: '0px' }]
    return item.animate(opening ? frames.reverse() : frames, {
      ...workspaceTransition, id: 'workspace-tab-presence', fill: opening ? 'none' : 'forwards'
    })
  }

  const toggleTab = (view: TabView): void => {
    const { id } = view.tab
    if (selected(id)) {
      hideTab(view, false)
      return
    }
    showCard(id)
    renderCards(view)
    updateTabs()
    save()
  }

  const hideTab = (view: TabView, removeItem: boolean, fromPointer = false): void => {
    if (removeItem && view.mounted?.isSaving?.()) return
    if (removeItem && view.mounted?.hasUnsavedChanges?.() && !window.confirm('Закрыть вкладку без сохранения правок?')) return
    const { id } = view.tab
    const shown = selected(id)
    state.selectedIds = state.selectedIds.filter(selectedId => selectedId !== id)
    if (removeItem) {
      view.mounted?.destroy()
      view.mounted = null
      view.mountedKind = null
      const index = state.tabs.indexOf(view.tab)
      state.tabs.splice(index, 1)
      views.delete(id)
      focusedId = state.tabs[index]?.id ?? state.tabs.at(-1)?.id
      if (state.tabs.length === 0 && options?.onEmpty) {
        for (const pending of closing.values()) {
          pending.animations.forEach(animation => animation.cancel())
          pending.view.element.inert = false
          delete pending.view.element.dataset.closing
          if (pending.removeItem) pending.view.item.remove()
        }
        closing.clear()
        view.item.remove()
        view.element.remove()
        status.textContent = ''
        renderTabs()
        renderCards()
        save()
        options.onEmpty(fromPointer)
        return
      }
      view.item.inert = true
      view.item.dataset.closing = ''
    }
    status.textContent = ''

    const animations: Animation[] = []
    const previous = closing.get(id)
    if (previous) animations.push(...previous.animations)
    if (!reducedMotion.matches) {
      if (shown) {
        view.element.inert = true
        view.element.dataset.closing = ''
        animations.push(...cardStack.collapse(view))
      }
      if (removeItem) animations.push(animateTab(view.item, false))
    }

    if (animations.length) {
      const pending = { view, removeItem, animations }
      closing.set(id, pending)
      void Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
        if (closing.get(id) !== pending) return
        if ([...closing.values()].every(entry => entry.animations.every(animation =>
          animation.playState === 'finished' || animation.playState === 'idle'))) renderCards()
      })
    } else {
      if (removeItem) view.item.remove()
      renderCards()
    }
    updateTabs()
    save()

    if (removeItem) {
      const next = focusedId && views.get(focusedId)?.button
      const focusTarget = next || add
      focusQuietly(focusTarget, fromPointer)
    }
  }

  const moveTab = (id: string, targetId: string, after: boolean): void => {
    const tab = state.tabs.find(item => item.id === id)
    if (!tab || id === targetId) return
    const next = state.tabs.filter(item => item.id !== id)
    const position = next.findIndex(item => item.id === targetId)
    if (position === -1) return
    next.splice(position + Number(after), 0, tab)
    if (next.every((item, index) => item === state.tabs[index])) return

    const positions = new Map<HTMLElement, DOMRect>()
    if (!reducedMotion.matches) {
      for (const { item, element } of views.values()) {
        for (const node of [item, element]) {
          if (!node.isConnected) continue
          positions.set(node, node.getBoundingClientRect())
          node.getAnimations().filter(animation => animation.id === 'workspace-order').forEach(animation => animation.cancel())
        }
      }
    }
    order.reset()
    state.tabs = next
    renderTabs()
    renderCards()
    save()
    for (const [node, previous] of positions) {
      if (!node.isConnected) continue
      const current = node.getBoundingClientRect()
      const x = previous.x - current.x
      const y = previous.y - current.y
      if (x || y) {
        node.animate([{ transform: `translate(${x}px, ${y}px)` }, { transform: 'none' }], {
          ...workspaceTransition, id: 'workspace-order'
        })
      }
    }
  }

  const appendDraftTab = (animate = false): TabView => {
    const tab: WorkspaceTab = { id: crypto.randomUUID(), kind: null, weight: 1, ordinal: nextOrdinal(null) }
    state.tabs.push(tab)
    showCard(tab.id)
    focusedId = tab.id
    renderTabs()
    const view = views.get(tab.id)!
    renderCards(animate ? view : undefined)
    if (animate && !reducedMotion.matches) {
      void animateTab(view.item, true).finished.then(revealFocused, () => undefined)
    }
    save()
    return view
  }

  const ensureDefaultTab = (): void => {
    if (state.tabs.length > 0) return
    appendDraftTab()
  }

  const openKindTab = (kind: WorkspaceKind): TabView | undefined => {
    const existing = state.tabs.find(tab => tab.kind === kind && selected(tab.id)) ??
      state.tabs.find(tab => tab.kind === kind)
    if (existing) {
      const view = views.get(existing.id)
      if (!selected(existing.id) && view) {
        showCard(existing.id)
        focusedId = existing.id
        renderCards(view)
        updateTabs()
        save()
      } else {
        focusedId = existing.id
        updateTabs()
      }
      return view
    }
    const draftTab = state.tabs.find(tab => tab.kind === null && selected(tab.id)) ??
      state.tabs.find(tab => tab.kind === null)
    if (draftTab) {
      const view = views.get(draftTab.id)
      if (!selected(draftTab.id)) showCard(draftTab.id)
      focusedId = draftTab.id
      view?.setKind(kind)
      return view
    }
    const view = appendDraftTab()
    view.setKind(kind)
    return view
  }

  const openFilesTab = (): void => { openKindTab('files') }
  const openTerminalTab = (): void => { openKindTab('terminal') }
  const openAgentsTab = (card: HTMLElement) => openKindTab('agents')?.mounted?.revealChatRow?.(card)
  const openActivityTab = (row: HTMLElement) => openKindTab('activity')?.mounted?.revealChatRow?.(row)
  const openReplyChanges = (row: HTMLElement) => openKindTab('files')?.mounted?.revealChatRow?.(row)

  add.addEventListener('click', event => {
    const view = appendDraftTab(true)
    focusQuietly(view.button, event.detail > 0)
  })

  tabList.addEventListener('keydown', event => {
    const { tabs } = state
    const current = focusedId && views.get(focusedId)
    if (!current) return
    const index = tabs.indexOf(current.tab)
    if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      const down = event.key === 'ArrowDown'
      const adjacent = tabs[index + (down ? 1 : -1)]
      event.preventDefault()
      if (adjacent) {
        moveTab(current.tab.id, adjacent.id, down)
        focusTab(current.tab.id)
      }
      return
    }
    let next: WorkspaceTab | undefined
    switch (event.key) {
      case 'ArrowLeft': next = tabs[(index + tabs.length - 1) % tabs.length]; break
      case 'ArrowRight': next = tabs[(index + 1) % tabs.length]; break
      case 'Home': next = tabs[0]; break
      case 'End': next = tabs.at(-1); break
      case 'Delete': event.preventDefault(); hideTab(current, true); return
      default: return
    }
    if (next) {
      event.preventDefault()
      focusTab(next.id)
    }
  })

  new ResizeObserver(revealFocused).observe(tabList)
  renderTabs()
  renderCards()
  return { ensureDefaultTab, openFilesTab, openTerminalTab, openAgentsTab, openActivityTab, openReplyChanges }
}
