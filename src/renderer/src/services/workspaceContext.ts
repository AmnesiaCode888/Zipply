export interface ActiveWorkspaceContext {
  sessionId: string
  folderPath?: string
  title?: string
}

type WorkspaceContextListener = (context: ActiveWorkspaceContext) => void
type OpenFileListener = (filePath: string) => void
type OpenTerminalListener = (terminalId?: string) => void
type OpenSmartSearchListener = () => void

let currentContext: ActiveWorkspaceContext = { sessionId: '' }
const listeners = new Set<WorkspaceContextListener>()
const openFileListeners = new Set<OpenFileListener>()
const openTerminalListeners = new Set<OpenTerminalListener>()
const openSmartSearchListeners = new Set<OpenSmartSearchListener>()
let pendingOpenFilePath: string | null = null
let pendingOpenTerminalId: string | null = null
let pendingOpenSmartSearch = false

export function getActiveWorkspaceContext(): ActiveWorkspaceContext {
  return currentContext
}

export function setActiveWorkspaceContext(next: ActiveWorkspaceContext): void {
  const normalizedFolder = next.folderPath?.trim() || undefined
  const normalizedTitle = next.title?.trim() || undefined
  if (
    currentContext.sessionId === next.sessionId &&
    currentContext.folderPath === normalizedFolder &&
    currentContext.title === normalizedTitle
  ) {
    return
  }
  currentContext = {
    sessionId: next.sessionId,
    ...(normalizedFolder ? { folderPath: normalizedFolder } : {}),
    ...(normalizedTitle ? { title: normalizedTitle } : {})
  }
  for (const listener of listeners) {
    try {
      listener(currentContext)
    } catch {
      // ignore subscriber failures
    }
  }
}

export function subscribeWorkspaceContext(listener: WorkspaceContextListener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function normalizeToWorkspaceRelative(rawPath: string, folderPath?: string): string {
  const clean = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!folderPath) return clean
  const root = folderPath.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (clean.toLowerCase().startsWith(`${root.toLowerCase()}/`)) {
    return clean.slice(root.length + 1)
  }
  return clean
}

export function requestOpenWorkspaceFile(filePath: string): void {
  const clean = filePath.trim()
  if (!clean) return
  pendingOpenFilePath = clean
  for (const listener of openFileListeners) {
    try {
      listener(clean)
    } catch {
      // ignore listener errors
    }
  }
}

export function consumePendingOpenWorkspaceFile(): string | null {
  const next = pendingOpenFilePath
  pendingOpenFilePath = null
  return next
}

export function subscribeOpenWorkspaceFile(listener: OpenFileListener): () => void {
  openFileListeners.add(listener)
  return () => openFileListeners.delete(listener)
}

export function requestOpenWorkspaceTerminal(terminalId?: string): void {
  const clean = terminalId?.trim() || ''
  pendingOpenTerminalId = clean || null
  for (const listener of openTerminalListeners) {
    try {
      listener(clean || undefined)
    } catch {
      // ignore listener errors
    }
  }
}

export function consumePendingOpenWorkspaceTerminal(): string | null {
  const next = pendingOpenTerminalId
  pendingOpenTerminalId = null
  return next
}

export function subscribeOpenWorkspaceTerminal(listener: OpenTerminalListener): () => void {
  openTerminalListeners.add(listener)
  return () => openTerminalListeners.delete(listener)
}

export function requestOpenWorkspaceSmartSearch(): void {
  pendingOpenSmartSearch = true
  for (const listener of openSmartSearchListeners) {
    try {
      listener()
    } catch {
      // ignore listener errors
    }
  }
}

export function consumePendingOpenWorkspaceSmartSearch(): boolean {
  const next = pendingOpenSmartSearch
  pendingOpenSmartSearch = false
  return next
}

export function subscribeOpenWorkspaceSmartSearch(listener: OpenSmartSearchListener): () => void {
  openSmartSearchListeners.add(listener)
  return () => openSmartSearchListeners.delete(listener)
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 Б'
  if (bytes < 1024) return `${bytes} Б`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} КБ`
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} МБ`
}
