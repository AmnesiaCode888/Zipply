import { formatByteSize, type CodeContextIndexStatus } from '../../../shared/codeContext'
import { getActiveWorkspaceContext, subscribeWorkspaceContext } from './workspaceContext'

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

async function runVectorControl(
  folderPath: string,
  fn?: (workspacePath: string) => Promise<CodeContextIndexStatus>
): Promise<CodeContextIndexStatus | undefined> {
  const clean = folderPath.trim()
  if (!clean || !fn) return undefined
  try {
    const status = await fn(clean)
    return storeStatus(status)
  } catch {
    return undefined
  }
}

export function startWorkspaceVectorization(folderPath: string): Promise<CodeContextIndexStatus | undefined> {
  const api = typeof window !== 'undefined' ? window.api?.codeContext : undefined
  return runVectorControl(folderPath, api?.startVectorization ?? (p => api!.reindex(p, true)))
}

export function pauseWorkspaceVectorization(folderPath: string): Promise<CodeContextIndexStatus | undefined> {
  return runVectorControl(folderPath, typeof window !== 'undefined' ? window.api?.codeContext?.pauseVectorization : undefined)
}

export function cancelWorkspaceVectorization(folderPath: string): Promise<CodeContextIndexStatus | undefined> {
  return runVectorControl(folderPath, typeof window !== 'undefined' ? window.api?.codeContext?.cancelVectorization : undefined)
}

export function skipWorkspaceVectorization(folderPath: string): Promise<CodeContextIndexStatus | undefined> {
  return runVectorControl(folderPath, typeof window !== 'undefined' ? window.api?.codeContext?.skipVectorization : undefined)
}

export function shouldSurfaceVectorStatus(status?: CodeContextIndexStatus | null): boolean {
  if (!status) return false
  switch (status.vectorState) {
    case 'awaiting_confirmation':
    case 'paused':
    case 'error':
      return true
    case 'vectorizing': {
      const remaining = Math.max(status.pendingEmbeddingCount, status.chunkCount - status.embeddedChunkCount)
      return remaining > 10
    }
    case 'scanning':
    case 'chunking':
      return !status.lastIndexedAt && (status.totalFiles ?? 0) > 10
    default:
      return false
  }
}

export function formatVectorStatusSummary(status?: CodeContextIndexStatus | null): string {
  if (!status) return 'Не проиндексирован'
  const total = status.chunkCount
  const done = status.embeddedChunkCount
  const pct = total > 0 ? Math.round((done / total) * 100) : 0
  const sizeText = formatByteSize(status.estimatedTotalBytes || status.dbSizeBytes)

  switch (status.vectorState) {
    case 'scanning':
    case 'chunking': {
      const files = status.totalFiles ? ` (${status.processedFiles ?? 0}/${status.totalFiles} файлов)` : ''
      return `${status.phaseLabel || 'Индексация'}…${files}`
    }
    case 'vectorizing':
      return `Векторизация ${pct}% · ${done}/${total} · ~${sizeText}`
    case 'awaiting_confirmation':
      return `Ожидает подтверждения · ${status.pendingEmbeddingCount} фрагм. · ~${sizeText}`
    case 'paused':
      return `На паузе ${pct}% · ${done}/${total} · ${formatByteSize(status.dbSizeBytes)}`
    case 'error':
      return `Ошибка · ${done}/${total} векторов`
    case 'bm25_only':
      return `Поиск по словам · ${total} фрагм.`
    case 'ready':
      return `Включён · ${done}/${total} фрагм.`
    default:
      return 'Не включён'
  }
}

export function initCodeContextStore(): void {
  if (initialized) return
  initialized = true

  const api = typeof window !== 'undefined' ? window.api?.codeContext : undefined
  api?.onStatusChanged?.(status => {
    storeStatus(status)
  })

  subscribeWorkspaceContext(ctx => {
    if (ctx.folderPath) {
      void activateWorkspaceVectorization(ctx.folderPath)
    } else {
      notify(undefined)
    }
  })

  const active = getActiveWorkspaceContext()
  if (active.folderPath) {
    void activateWorkspaceVectorization(active.folderPath)
  }
}
