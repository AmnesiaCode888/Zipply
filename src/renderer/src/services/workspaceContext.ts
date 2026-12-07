export interface ActiveWorkspaceContext {
  sessionId: string
  folderPath?: string
  title?: string
  isProject?: boolean
}

export interface WorkspaceOpenFileRequest {
  filePath: string
  displayName?: string
  externalToken?: string
}

type WorkspaceContextListener = (context: ActiveWorkspaceContext) => void
type OpenFileListener = (req: WorkspaceOpenFileRequest) => void
type OpenTerminalListener = (terminalId?: string) => void
type OpenSmartSearchListener = () => void

let currentContext: ActiveWorkspaceContext = { sessionId: '' }
const listeners = new Set<WorkspaceContextListener>()
const openFileListeners = new Set<OpenFileListener>()
const openTerminalListeners = new Set<OpenTerminalListener>()
const openSmartSearchListeners = new Set<OpenSmartSearchListener>()
let pendingOpenFileRequest: WorkspaceOpenFileRequest | null = null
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
    currentContext.title === normalizedTitle &&
    currentContext.isProject === next.isProject
  ) {
    return
  }
  currentContext = {
    sessionId: next.sessionId,
    ...(normalizedFolder ? { folderPath: normalizedFolder } : {}),
    ...(normalizedTitle ? { title: normalizedTitle } : {}),
    ...(next.isProject !== undefined ? { isProject: next.isProject } : {})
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

export function requestOpenWorkspaceFile(target: string | WorkspaceOpenFileRequest): void {
  const raw = typeof target === 'string' ? { filePath: target } : target
  const clean = raw.filePath.trim()
  if (!clean) return
  const req: WorkspaceOpenFileRequest = {
    filePath: clean,
    ...(raw.displayName?.trim() ? { displayName: raw.displayName.trim() } : {}),
    ...(raw.externalToken?.trim() ? { externalToken: raw.externalToken.trim() } : {})
  }
  pendingOpenFileRequest = req
  for (const listener of openFileListeners) {
    try {
      listener(req)
    } catch {
      // ignore listener errors
    }
  }
}

export function consumePendingOpenWorkspaceFile(): WorkspaceOpenFileRequest | null {
  const next = pendingOpenFileRequest
  pendingOpenFileRequest = null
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

export { formatByteSize } from '../../../shared/codeContext'
