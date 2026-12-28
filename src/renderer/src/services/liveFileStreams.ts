import { normalizeToWorkspaceRelative, workspacePathKey } from './workspaceContext'

export interface LiveFileStreamEntry {
  requestId?: string
  folderPath: string
  relPath: string
  toolName: string
  content: string
  additions: number
  deletions: number
  status: 'streaming' | 'applying' | 'done' | 'error'
  updatedAt: number
}

// Map key: `${normalizedFolder}\0${normalizedRelPath}`
const streams = new Map<string, LiveFileStreamEntry>()
const listeners = new Set<(folderPath: string, relPath: string) => void>()

function normFolder(folderPath: string): string {
  return folderPath.trim().replace(/\\/g, '/').replace(/\/+$/, '')
}

function makeKey(folderPath: string, rawPath: string): { folder: string; relPath: string; key: string } | null {
  const folder = normFolder(folderPath)
  const relPath = normalizeToWorkspaceRelative(rawPath, folderPath)
  if (!folder || !relPath || relPath.startsWith('..') || /^[a-zA-Z]:/.test(relPath)) return null
  return { folder, relPath, key: workspacePathKey(folder) + '\0' + workspacePathKey(folder, relPath) }
}

function notify(folderPath: string, relPath: string): void {
  for (const listener of listeners) {
    try {
      listener(folderPath, relPath)
    } catch { /* ignore */ }
  }
}

export function upsertLiveFileStream(
  folderPath: string | undefined,
  rawPath: string | undefined,
  patch: {
    requestId?: string
    toolName: string
    content?: string
    additions?: number
    deletions?: number
    status?: LiveFileStreamEntry['status']
  }
): LiveFileStreamEntry | null {
  if (!folderPath || !rawPath) return null
  const parts = makeKey(folderPath, rawPath)
  if (!parts) return null
  const previous = streams.get(parts.key)
  const existing = previous?.requestId === patch.requestId ? previous : undefined
  const next: LiveFileStreamEntry = {
    requestId: patch.requestId,
    folderPath: parts.folder,
    relPath: parts.relPath,
    toolName: patch.toolName || existing?.toolName || 'write_file',
    content: patch.content !== undefined ? patch.content : (existing?.content ?? ''),
    additions: patch.additions !== undefined ? patch.additions : (existing?.additions ?? 0),
    deletions: patch.deletions !== undefined ? patch.deletions : (existing?.deletions ?? 0),
    status: patch.status ?? existing?.status ?? 'streaming',
    updatedAt: Date.now()
  }
  streams.set(parts.key, next)
  notify(parts.folder, parts.relPath)
  return next
}

export function finishLiveFileStream(
  folderPath: string | undefined,
  rawPath: string | undefined,
  status: 'done' | 'error' = 'done',
  requestId?: string
): void {
  if (!folderPath || !rawPath) return
  const parts = makeKey(folderPath, rawPath)
  if (!parts) return
  const existing = streams.get(parts.key)
  if (!existing || (requestId && requestId !== existing.requestId)) return
  const finished = { ...existing, status, updatedAt: Date.now() }
  streams.set(parts.key, finished)
  notify(parts.folder, parts.relPath)
  // Remove short-lived live overlay once disk preview/watcher takes over cleanly.
  window.setTimeout(() => {
    if (streams.get(parts.key) === finished) {
      streams.delete(parts.key)
      notify(parts.folder, parts.relPath)
    }
  }, 450)
}

export function clearWorkspaceLiveFileStreams(folderPath: string | undefined, requestId?: string): void {
  if (!folderPath) return
  const folderKey = workspacePathKey(folderPath)
  const removed: Array<{ folder: string; relPath: string }> = []
  for (const [key, entry] of streams) {
    if (workspacePathKey(entry.folderPath) === folderKey && (!requestId || requestId === entry.requestId)) {
      streams.delete(key)
      removed.push({ folder: entry.folderPath, relPath: entry.relPath })
    }
  }
  for (const item of removed) notify(item.folder, item.relPath)
}

export function getLiveFileStream(folderPath: string | undefined, rawPath: string | undefined): LiveFileStreamEntry | undefined {
  if (!folderPath || !rawPath) return undefined
  const parts = makeKey(folderPath, rawPath)
  if (!parts) return undefined
  return streams.get(parts.key)
}

export function listLiveFileStreams(folderPath: string | undefined): LiveFileStreamEntry[] {
  if (!folderPath) return []
  const folderKey = workspacePathKey(folderPath)
  const out: LiveFileStreamEntry[] = []
  for (const entry of streams.values()) {
    if (workspacePathKey(entry.folderPath) === folderKey) out.push(entry)
  }
  return out
}

export function subscribeLiveFileStreams(listener: (folderPath: string, relPath: string) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
