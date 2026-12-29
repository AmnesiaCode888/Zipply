import type { WorkspaceOpenFileRequest } from './services/workspaceContext'
import type { WorkspaceTabState } from './workspace-tab-state'

export const workTools = {
  changes: { label: 'Изменения', icon: 'icon-branch' },
  files: { label: 'Файлы', icon: 'icon-folder' },
  terminal: { label: 'Терминал', icon: 'icon-terminal' },
  agents: { label: 'Субагенты', icon: 'icon-agents' },
  activity: { label: 'Ход работы', icon: 'icon-plan' }
} as const

export type WorkTool = keyof typeof workTools
export type WorkEdge = 'left' | 'right' | 'top' | 'bottom'
export type DocumentTarget = WorkspaceOpenFileRequest & { root?: string; startEditing?: boolean }
export type WorkTab = { id: string; kind: WorkTool; ordinal?: number } |
  { id: string; kind: 'document'; target: DocumentTarget }
export interface WorkGroup {
  id: string
  tabs: WorkTab[]
  selected: string
  weight: number
}
export interface WorkLayout {
  groups: WorkGroup[]
  active: string
  dock: WorkEdge
  axis: 'horizontal' | 'vertical'
  height: number
  tray?: boolean
}

const isId = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9-]{1,80}$/i.test(value)
export const isTool = (value: unknown): value is WorkTool => typeof value === 'string' && Object.hasOwn(workTools, value)
export const newId = (): string => crypto.randomUUID()
export const makeGroup = (tabs: WorkTab[] = []): WorkGroup =>
  ({ id: newId(), tabs, selected: tabs[0]?.id ?? '', weight: 1 })
export const activeGroup = (state: WorkLayout): WorkGroup =>
  state.groups.find(group => group.id === state.active) ?? state.groups[0]
export const findGroup = (state: WorkLayout, id: string): WorkGroup | undefined =>
  state.groups.find(group => group.tabs.some(tab => tab.id === id))
export const selectedTab = (group: WorkGroup): WorkTab | undefined =>
  group.tabs.find(tab => tab.id === group.selected)
export const tabLabel = (tab: WorkTab): string => tab.kind === 'document'
  ? tab.target.displayName || tab.target.filePath.split(/[\\/]/).at(-1) || tab.target.filePath
  : workTools[tab.kind].label + (tab.ordinal && tab.ordinal > 1 ? ' ' + tab.ordinal : '')

export function createLayout(previous?: WorkspaceTabState): WorkLayout {
  const groups: WorkGroup[] = []
  const hidden: WorkTab[] = []
  for (const tab of previous?.tabs ?? []) {
    if (!tab.kind) continue
    const saved: WorkTab = { id: tab.id, kind: tab.kind, ordinal: tab.ordinal }
    if (previous?.selectedIds.includes(tab.id)) {
      const group = makeGroup([saved])
      group.weight = tab.weight || 1
      groups.push(group)
    } else hidden.push(saved)
  }
  if (!groups.length) groups.push(makeGroup())
  groups[0].tabs.push(...hidden)
  if (!groups[0].selected && hidden.length) groups[0].selected = hidden[0].id
  return { groups, active: groups[0].id, axis: 'vertical', dock: 'right', height: 258 }
}

// Only layout and workspace-relative targets survive a restart. Never serialize
// capability tokens, picked folders, editor contents or runnable commands here.
function restorable(tab: WorkTab): boolean {
  if (tab.kind !== 'document') return true
  const path = tab.target.filePath
  return !tab.target.externalToken && !tab.target.root && !!path &&
    path.length <= 4096 && !/^(?:[a-z]:|[\\/])|[\x00-\x1f]/i.test(path) && !path.split(/[\\/]/).includes('..')
}

export function storeLayout(value: WorkLayout): WorkLayout {
  return {
    ...value,
    groups: value.groups.map(group => ({
      ...group,
      tabs: group.tabs.filter(restorable).map(tab => tab.kind !== 'document' ? { ...tab } : {
        id: tab.id, kind: 'document', target: {
          filePath: tab.target.filePath, displayName: tab.target.displayName, attachment: tab.target.attachment
        }
      })
    }))
  }
}

export function readLayout(value: unknown): WorkLayout | undefined {
  if (!value || typeof value !== 'object') return
  const saved = value as WorkLayout
  if (!Array.isArray(saved.groups) || !saved.groups.length) return
  const ids = new Set<string>()
  const groups: WorkGroup[] = []
  for (const item of saved.groups.slice(0, 4)) {
    if (!item || !isId(item.id) || ids.has(item.id) || !Array.isArray(item.tabs)) continue
    ids.add(item.id)
    const tabs: WorkTab[] = []
    for (const tab of item.tabs.slice(0, 200)) {
      if (!tab || !isId(tab.id) || ids.has(tab.id)) continue
      if (tab.kind !== 'document' && isTool(tab.kind)) {
        tabs.push({ id: tab.id, kind: tab.kind, ordinal: Number.isSafeInteger(tab.ordinal) ? tab.ordinal : undefined })
      } else if (tab.kind === 'document' && typeof tab.target?.filePath === 'string' && restorable(tab)) {
        const { filePath, displayName, attachment } = tab.target
        tabs.push({ id: tab.id, kind: 'document', target: { filePath,
          displayName: typeof displayName === 'string' ? displayName.slice(0, 512) : undefined, attachment: attachment === true } })
      } else continue
      ids.add(tab.id)
    }
    const selected = tabs.find(tab => tab.id === item.selected)?.id ?? tabs[0]?.id ?? ''
    const weight = Number.isFinite(item.weight) ? Math.min(20, Math.max(.01, item.weight)) : 1
    if (tabs.length || saved.groups.length === 1) groups.push({ id: item.id, tabs, selected, weight })
  }
  if (!groups.length) return
  return {
    groups,
    active: groups.find(g => g.id === saved.active)?.id ?? groups[0].id,
    dock: ['left','right','top','bottom'].includes(saved.dock) ? saved.dock : 'right',
    axis: saved.axis === 'horizontal' ? 'horizontal' : 'vertical',
    height: Number.isFinite(saved.height) ? Math.max(130, Math.min(1700, saved.height)) : 258,
    tray: saved.tray === true && groups.length === 2
  }
}

// Opening a utility and splitting it off should uncover the document that
// was being read. This transient return target doesn't belong on disk.
const previousSelection = new WeakMap<WorkGroup, string>()

export function selectGroupTab(state: WorkLayout, group: WorkGroup, id: string): void {
  if (group.selected && group.selected !== id) previousSelection.set(group, group.selected)
  group.selected = id
  state.active = group.id
}

/** Move a reference; the mounted editor, terminal or subagent view is never reconstructed here. */
export function relocateTab(state: WorkLayout, id: string, target: WorkGroup, index: number): void {
  const source = findGroup(state, id)
  if (!source || !state.groups.includes(target)) return
  const before = source.tabs.findIndex(tab => tab.id === id)
  const [tab] = source.tabs.splice(before, 1)
  if (source !== target && source.selected === id) {
    const previous = previousSelection.get(source)
    source.selected = source.tabs.find(item => item.id === previous)?.id ?? source.tabs[before]?.id ?? source.tabs.at(-1)?.id ?? ''
    previousSelection.delete(source)
  }
  const at = index - Number(source === target && before < index)
  target.tabs.splice(Math.max(0, at), 0, tab)
  selectGroupTab(state, target, id)
  if (source !== target && source.tabs.length === 0) state.groups.splice(state.groups.indexOf(source), 1)
}

export function splitTab(state: WorkLayout, id: string, edge: WorkEdge): void {
  const source = findGroup(state, id)
  if (!source) return
  const horizontal = edge === 'left' || edge === 'right'
  const first = edge === 'left' || edge === 'top'
  if (state.groups.length === 1 && source.tabs.length === 1) {
    state.dock = edge
    return
  }
  state.axis = horizontal ? 'horizontal' : 'vertical'
  state.tray = !horizontal && state.groups.length <= 2
  if (state.dock === 'top' || state.dock === 'bottom') state.dock = 'right'
  if (state.groups.length === 1) {
    const group = makeGroup()
    group.weight = source.weight
    state.groups.splice(first ? 0 : 1, 0, group)
    relocateTab(state, id, group, 0)
  } else {
    const group = first ? state.groups[0] : state.groups[state.groups.length - 1]
    if (source !== group) relocateTab(state, id, group, group.tabs.length)
    else selectGroupTab(state, source, id)
  }
}

export function joinGroups(state: WorkLayout, group: WorkGroup): void {
  if (!state.groups.includes(group)) return
  group.tabs = state.groups.flatMap(current => current.tabs)
  state.groups = [group]
  state.active = group.id
  state.tray = false
  group.weight = 1
}

export function removeTab(state: WorkLayout, id: string): void {
  const group = findGroup(state, id)
  if (!group) return
  const index = group.tabs.findIndex(tab => tab.id === id)
  group.tabs.splice(index, 1)
  if (group.selected === id) group.selected = group.tabs[index]?.id ?? group.tabs.at(-1)?.id ?? ''
  if (state.groups.length > 1 && !group.tabs.length) {
    const i = state.groups.indexOf(group)
    state.groups.splice(i, 1)
    if (group.id === state.active) state.active = (state.groups[i] ?? state.groups[i-1]).id
  }
}
