import { appStorage } from './services/appStorage'

export const workspaceKinds = {
  terminal: { title: 'Терминал', icon: 'terminal' },
  files: { title: 'Файлы', icon: 'folder' },
  agents: { title: 'Субагенты', icon: 'agents' },
  activity: { title: 'Ход работы', icon: 'plan' }
} as const

export type WorkspaceKind = keyof typeof workspaceKinds
export type WorkspaceTab = { id: string; kind: WorkspaceKind | null; weight: number; ordinal?: number }
export type WorkspaceTabState = { tabs: WorkspaceTab[]; selectedIds: string[] }
export const maxOpenTabs = 4
const storageKey = 'zipply_workspace_tabs_v4'

export function isWorkspaceKind(value: unknown): value is WorkspaceKind {
  return typeof value === 'string' && Object.hasOwn(workspaceKinds, value)
}

function normalizeWorkspaceTab(value: unknown): WorkspaceTab | null {
  if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string' ||
    !/^[a-z0-9-]+$/i.test(value.id) || !('kind' in value) || !('weight' in value) ||
    typeof value.weight !== 'number' || !Number.isFinite(value.weight) || value.weight < 0) {
    return null
  }

  const legacyChangesTab = value.kind === 'changes'
  const kind = legacyChangesTab ? 'files' : value.kind
  if (kind !== null && !isWorkspaceKind(kind)) return null

  return {
    id: value.id,
    kind,
    weight: value.weight,
    ...(!legacyChangesTab && 'ordinal' in value ? { ordinal: value.ordinal as number } : {})
  }
}

function readState(data: { tabs?: unknown; selectedIds?: unknown; openIds?: unknown } | null): WorkspaceTabState {
  const storedTabs: unknown[] = Array.isArray(data?.tabs) ? data.tabs : []
  const byId = new Map(storedTabs.flatMap(value => {
    const tab = normalizeWorkspaceTab(value)
    return tab ? [[tab.id, tab] as const] : []
  }))
  const previousOrder: unknown[] = Array.isArray(data?.openIds) ? data.openIds : []
  const order = [...new Set([...previousOrder, ...byId.keys()])]
  const tabs = order.flatMap(id => typeof id === 'string' && byId.has(id) ? [byId.get(id)!] : [])
  const selected: unknown[] = Array.isArray(data?.selectedIds)
    ? data.selectedIds
    : Array.isArray(data?.openIds) ? previousOrder : order
  const selectedIds = [...new Set(selected.filter((id): id is string => typeof id === 'string' && byId.has(id)))]
    .slice(0, maxOpenTabs)
  return { tabs, selectedIds }
}

export function loadWorkspaceTabs(): WorkspaceTabState {
  try {
    const raw = appStorage.getItem(storageKey)
    if (raw) return readState(JSON.parse(raw))
    const legacyTabs = appStorage.getItem('zipply_workspace_tabs_v3') ?? appStorage.getItem('zipply_workspace_tabs_v2')
    if (legacyTabs) return readState(JSON.parse(legacyTabs))

    const previous = appStorage.getItem('zipply_workspace_cards_v1')
    if (previous) {
      const cards: { terminal?: unknown; files?: unknown; topShare?: unknown } | null = JSON.parse(previous)
      const tabs: WorkspaceTab[] = []
      const share = typeof cards?.topShare === 'number' && cards.topShare >= 0 && cards.topShare <= 1 ? cards.topShare : 0.5
      if (cards?.terminal === true) tabs.push({ id: 'legacy-terminal', kind: 'terminal', weight: share })
      if (cards?.files === true) tabs.push({ id: 'legacy-files', kind: 'files', weight: 1 - share })
      return { tabs, selectedIds: tabs.map(tab => tab.id) }
    }
  } catch (error) {
    console.warn('Не удалось прочитать вкладки рабочей панели.', error)
  }
  return { tabs: [], selectedIds: [] }
}

export function saveWorkspaceTabs(state: WorkspaceTabState): void {
  try {
    appStorage.setItem(storageKey, JSON.stringify(state))
  } catch (error) {
    console.warn('Не удалось сохранить вкладки рабочей панели.', error)
  }
}
