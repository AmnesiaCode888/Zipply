import { bindWorkspaceDivider } from './workspace-gestures'
import { type WorkLayout, type WorkGroup } from './workspace-groups'

interface Slot {
  root: HTMLElement
  fit: () => void
}

export function createWorkspaceGeometry(panel: HTMLElement, save: () => void) {
  const body = document.body
  const splits = Array.from({ length: 3 }, (_, i) => divider(i))
  let state: WorkLayout | undefined
  let slots: Map<string, Slot> | undefined
  let horizontal = false
  let collapsed = false
  let tray = false
  let docked = false
  let edge = false
  let sizes: number[] = []

  function heightLimits() {
    const max = Math.max(130, Math.min(innerHeight * .74, innerHeight - 240))
    const initial = Math.min(max, 258)
    return { min: 130, max, initial, value: Math.max(130, Math.min(max, state?.height ?? initial)) }
  }

  function bounds(index: number) {
    if (tray || docked) return heightLimits()
    const pair = (sizes[index] || 0) + (sizes[index+1] || 0)
    const min = Math.min(horizontal ? 260 : 148, pair / 2)
    return { min, max: pair - min, initial: pair / 2, value: sizes[index] ?? min }
  }

  function resize(index: number, next: number, commit: boolean): void {
    if (!state) return
    if (tray || docked) {
      state.height = next
    } else {
      const first = state.groups[index]
      const second = state.groups[index+1]
      const total = sizes[index] + sizes[index+1]
      if (!first || !second || !total) return
      const weight = first.weight + second.weight
      first.weight = weight * next / total
      second.weight = weight - first.weight
    }
    arrange()
    if (commit) save()
  }

  function divider(index: number) {
    const node = document.createElement('div')
    node.className = 'work-divider'
    node.hidden = true
    node.ariaLabel = 'Изменить размер рабочей области'
    panel.append(node)
    const handle = bindWorkspaceDivider(node, () => horizontal ? 'x' : 'y',
      () => tray || (docked && state?.dock === 'bottom') ? -1 : 1,
      () => bounds(index), (next, commit) => resize(index, next, commit))
    return { node, ...handle }
  }

  function distribute(groups: WorkGroup[], extent: number): number[] {
    const min = Math.min(horizontal ? 260 : 148, extent / groups.length)
    let weight = groups.reduce((sum, group) => sum + group.weight, 0)
    let rest = extent
    const values: number[] = []
    const order = groups.map((group, i) => ({ i, weight: group.weight })).sort((a, b) => a.weight - b.weight)
    for (const part of order) {
      const size = Math.max(min, Math.round(rest * part.weight / weight))
      values[part.i] = size
      weight -= part.weight
      rest -= size
    }
    values[order.at(-1)!.i] += rest
    return values
  }

  function arrange(): void {
    if (!state || !slots || panel.hidden) return
    const { groups, active, axis, dock } = state
    const oldCollapsed = collapsed
    const sheet = innerWidth < 824
    const width = panel.clientWidth
    const height = panel.clientHeight
    const multiple = groups.length > 1
    docked = !sheet && !multiple && (dock === 'top' || dock === 'bottom') && innerHeight >= 410
    edge = !sheet && !docked && dock === 'left'
    tray = !sheet && state.tray === true && groups.length === 2 && axis === 'vertical' && innerHeight >= 438
    horizontal = multiple && axis === 'horizontal'
    const extent = horizontal ? width : height
    collapsed = multiple && !tray && (sheet || extent < groups.length * (horizontal ? 260 : 148))
    const level = heightLimits().value
    body.dataset.workDock = docked ? dock : edge ? 'left' : 'right'
    body.toggleAttribute('data-work-tray', tray)
    body.toggleAttribute('data-work-wide', horizontal && !sheet)
    body.style.setProperty('--work-extent', level + 'px')
    panel.toggleAttribute('data-compact', collapsed)
    panel.dataset.direction = horizontal ? 'row' : 'column'
    const visible = collapsed ? groups.filter(group => group.id === active) : groups
    sizes = tray ? [height - level, level] : docked ? [level] : distribute(visible, extent)
    let offset = 0
    for (const split of splits) split.node.hidden = true
    for (const group of groups) {
      const slot = slots.get(group.id)
      if (!slot) continue
      const { root } = slot
      const index = visible.indexOf(group)
      root.hidden = index === -1
      if (root.hidden) continue
      const lower = tray && index === 1
      root.toggleAttribute('data-lower', lower)
      root.toggleAttribute('data-caption', !docked && !edge && index === (horizontal ? visible.length - 1 : 0))
      root.toggleAttribute('data-heading', !docked && (horizontal || index === 0))
      root.toggleAttribute('data-leading', index === 0)
      root.style.setProperty('--pane-extent', Math.max(0, sizes[index]) + 'px')
      root.style.setProperty('--pane-origin', offset + 'px')
      offset += sizes[index]
      if (index < visible.length - 1 || docked) {
        const split = splits[index]
        split.node.hidden = false
        split.node.style.setProperty('--pane-origin', offset + 'px')
        split.sync()
      }
      if (oldCollapsed !== collapsed) slot.fit()
    }
  }

  function stop(): void {
    for (const handle of splits) handle.cancel()
  }
  window.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !splits.some(split => split.node.hasAttribute('data-sizing'))) return
    stop()
    event.preventDefault()
    event.stopImmediatePropagation()
  }, true)
  window.addEventListener('blur', stop)
  window.addEventListener('resize', () => { stop(); arrange() })
  new ResizeObserver(arrange).observe(panel)

  return {
    apply(layout: WorkLayout, views: Map<string, Slot>) {
      state = layout
      slots = views
      arrange()
    },
    collapsed: () => collapsed,
    stop
  }
}
