export interface ActiveWorkspaceContext {
  sessionId: string
  folderPath?: string
  title?: string
  isProject?: boolean
}

export interface WorkspaceOpenFileRequest {
  attachment?: boolean
  filePath: string
  displayName?: string
  externalToken?: string
}

type WorkspaceContextListener = (context: ActiveWorkspaceContext) => void
type OpenFileListener = (req: WorkspaceOpenFileRequest) => void
type OpenTerminalListener = (terminalId?: string) => void

let currentContext: ActiveWorkspaceContext = { sessionId: '' }
const listeners = new Set<WorkspaceContextListener>()
const openFileListeners = new Set<OpenFileListener>()
const openTerminalListeners = new Set<OpenTerminalListener>()
let pendingOpenFileRequest: WorkspaceOpenFileRequest | null = null
let pendingOpenTerminalId: string | null = null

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

/** Fold case only for paths in a Windows drive or UNC workspace. */
export function workspacePathKey(folder: string, value = folder): string {
  const normalized = value.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  return /^(?:[a-z]:|[\\/]{2})/i.test(folder.trim()) ? normalized.toLowerCase() : normalized
}

export function normalizeToWorkspaceRelative(rawPath: string, folderPath?: string): string {
  const clean = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!folderPath) return clean
  const root = folderPath.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (workspacePathKey(root, clean).startsWith(workspacePathKey(root) + '/')) {
    return clean.slice(root.length + 1)
  }
  return clean
}

// Keep the viewer's file argument relative, including for files directly on a drive.
export function splitAbsoluteFile(raw: string): { folderPath: string; filePath: string } | undefined {
  const clean = raw.replace(/\\/g, '/')
  if (!/^(?:[a-z]:\/|\/)/i.test(clean)) return
  const index = clean.lastIndexOf('/')
  const filePath = clean.slice(index + 1)
  if (!filePath || filePath === '.' || filePath === '..') return
  const root = index === 0 || (index === 2 && clean[1] === ':')
  return { folderPath: clean.slice(0, index + Number(root)), filePath }
}

export function requestOpenWorkspaceFile(target: string | WorkspaceOpenFileRequest): void {
  const raw = typeof target === 'string' ? { filePath: target } : target
  const clean = raw.filePath.trim()
  if (!clean) return
  const req: WorkspaceOpenFileRequest = {
    filePath: clean,
    ...(raw.attachment ? { attachment: true } : {}),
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

export { formatByteSize } from '../../../shared/formatBytes'
