import { type CodeContextIndexStatus } from '../../../shared/codeContext'
import {
  getActiveWorkspaceContext,
  subscribeWorkspaceContext,
  type ActiveWorkspaceContext
} from './workspaceContext'

type CodeContextStatusListener = (status?: CodeContextIndexStatus) => void

const statusesByFolder = new Map<string, CodeContextIndexStatus>()
const inflightActivations = new Map<string, Promise<CodeContextIndexStatus | undefined>>()
const listeners = new Set<CodeContextStatusListener>()

let initialized = false

function normalizeFolderKey(folderPath?: string): string {
  return (folderPath ?? '').trim().replace(/[\\/]+$/, '').toLowerCase()
}

function notify(status?: CodeContextIndexStatus): void {
  for (const listener of listeners) {
    try {
      listener(status)
    } catch {
      // Ignore UI subscriber errors
    }
  }
}

function storeStatus(status: CodeContextIndexStatus): CodeContextIndexStatus {
  const key = normalizeFolderKey(status.workspacePath)
  if (key) {
    statusesByFolder.set(key, status)
  }
  notify(status)
  return status
}

export function getWorkspaceVectorStatus(folderPath?: string): CodeContextIndexStatus | undefined {
  const key = normalizeFolderKey(folderPath)
  return key ? statusesByFolder.get(key) : undefined
}

export function subscribeCodeContextStatus(listener: CodeContextStatusListener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export async function activateWorkspaceVectorization(folderPath: string): Promise<CodeContextIndexStatus | undefined> {
  const clean = folderPath.trim()
  const key = normalizeFolderKey(clean)
  const api = typeof window !== 'undefined' ? window.api?.codeContext : undefined
  if (!clean || !key || !api) return undefined

  const existing = inflightActivations.get(key)
  if (existing) return existing

  const run = (api.activateWorkspace ? api.activateWorkspace(clean) : api.getStatus(clean))
    .then(status => storeStatus(status))
    .catch(() => undefined)
    .finally(() => {
      if (inflightActivations.get(key) === run) {
        inflightActivations.delete(key)
      }
    })
  inflightActivations.set(key, run)
  return run
}

export async function fetchWorkspaceVectorStatus(folderPath: string): Promise<CodeContextIndexStatus | undefined> {
  const clean = folderPath.trim()
  const key = normalizeFolderKey(clean)
  const api = typeof window !== 'undefined' ? window.api?.codeContext : undefined
  if (!clean || !key || !api?.getStatus) return undefined

  const existing = statusesByFolder.get(key)
  if (existing) return existing

  try {
    const status = await api.getStatus(clean)
    return statusesByFolder.get(key) ?? storeStatus(status)
  } catch {
    return undefined
  }
}

/**
 * Returns true only while entering a project (or manually reindexing) actively generates vectors.
 */
export function shouldShowHeaderVectorization(
  status?: CodeContextIndexStatus | null,
  isProject?: boolean
): boolean {
  if (!status || isProject === false) return false
  return Boolean(status.surfaceInHeader && status.vectorState === 'vectorizing')
}

export function formatHeaderVectorizationText(status: CodeContextIndexStatus): string {
  const total = status.chunkCount
  const done = status.embeddedChunkCount
  if (total > 0 && done > 0 && done < total) {
    const pct = Math.min(99, Math.round((done / total) * 100))
    return `Векторизация… ${pct}%`
  }
  return 'Векторизация…'
}

export function formatVectorStatusSummary(status?: CodeContextIndexStatus | null): string {
  if (!status) return 'Не проиндексирован'
  const total = status.chunkCount
  const done = status.embeddedChunkCount
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0

  if (status.vectorState === 'vectorizing') {
    return `Векторизация ${pct}% · ${done}/${total}`
  }
  if (status.vectorState === 'error') {
    return status.lastError ? `Ошибка · ${status.lastError}` : 'Ошибка индексации'
  }
  if (status.vectorState === 'ready') {
    if (status.embeddingMode === 'disabled') {
      return `Поиск по тексту · ${total} фрагм.`
    }
    return `Готов · ${total} фрагм.`
  }
  return 'Не проиндексирован'
}

export function initCodeContextStore(): void {
  if (initialized) return
  initialized = true

  const api = typeof window !== 'undefined' ? window.api?.codeContext : undefined
  api?.onStatusChanged?.(status => {
    storeStatus(status)
  })

  let lastActivatedKey = ''
  const activateIfNeeded = (ctx: ActiveWorkspaceContext): void => {
    const folderPath = ctx.folderPath
    const nextKey = normalizeFolderKey(folderPath)
    if (!folderPath || !nextKey) {
      lastActivatedKey = ''
      notify(undefined)
      return
    }
    if (ctx.isProject === false) {
      lastActivatedKey = nextKey
      notify(statusesByFolder.get(nextKey))
      return
    }
    if (nextKey === lastActivatedKey && statusesByFolder.has(nextKey)) {
      notify(statusesByFolder.get(nextKey))
      return
    }
    lastActivatedKey = nextKey
    void activateWorkspaceVectorization(folderPath)
  }

  subscribeWorkspaceContext(activateIfNeeded)

  const active = getActiveWorkspaceContext()
  if (active.folderPath) {
    activateIfNeeded(active)
  }
}
