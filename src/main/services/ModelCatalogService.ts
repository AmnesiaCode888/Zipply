import { EventEmitter } from 'events'
import type { AuthState, AuthStatus } from '../../shared/auth'
import {
  createFallbackModelCatalogSnapshot,
  normalizeOAuthModelsCatalog,
  resolveCatalogModel,
  resolveSupportedReasoningEffort,
  type ModelCatalogSnapshot
} from '../../shared/models'

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000

export interface ModelCatalogServiceDeps {
  getAuthStatus: () => AuthStatus
  authorizedFetch: (pathOrUrl: string, init?: RequestInit) => Promise<Response>
  onAuthStateChanged?: (listener: (state: AuthState) => void) => () => void
  now?: () => number
  cacheTtlMs?: number
}

/**
 * Fetches, caches (5-minute TTL), and validates the OAuth `/api/code/models` catalog.
 */
export class ModelCatalogService extends EventEmitter {
  private readonly now: () => number
  private readonly cacheTtlMs: number
  private cachedSnapshot: ModelCatalogSnapshot | null = null
  private inFlightRefresh: Promise<ModelCatalogSnapshot> | null = null
  private lastAuthStatus: AuthStatus
  private unsubscribeAuth: (() => void) | null = null
  private disposed = false

  constructor(private readonly deps: ModelCatalogServiceDeps) {
    super()
    this.now = deps.now ?? Date.now
    this.cacheTtlMs = deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
    this.lastAuthStatus = deps.getAuthStatus()

    if (deps.onAuthStateChanged) {
      this.unsubscribeAuth = deps.onAuthStateChanged(state => {
        if (this.disposed) return
        const nextStatus = state.status
        if (nextStatus === 'anonymous' && this.lastAuthStatus !== 'anonymous') {
          this.lastAuthStatus = nextStatus
          this.cachedSnapshot = null
          this.emit('updated', this.getCachedSnapshot())
          return
        }
        if (nextStatus === 'authenticated' && this.lastAuthStatus !== 'authenticated') {
          this.lastAuthStatus = nextStatus
          void this.refresh()
          return
        }
        this.lastAuthStatus = nextStatus
      })
    }
  }

  getCachedSnapshot(): ModelCatalogSnapshot {
    if (this.deps.getAuthStatus() !== 'authenticated') {
      return createFallbackModelCatalogSnapshot('anonymous', null)
    }
    if (this.cachedSnapshot) {
      return {
        ...this.cachedSnapshot,
        models: this.cachedSnapshot.models.map(m => ({ ...m, reasoningLevels: [...m.reasoningLevels] }))
      }
    }
    return createFallbackModelCatalogSnapshot('anonymous', null)
  }

  async getSnapshot(forceRefresh = false): Promise<ModelCatalogSnapshot> {
    if (this.deps.getAuthStatus() !== 'authenticated') {
      this.cachedSnapshot = null
      return createFallbackModelCatalogSnapshot('anonymous', null)
    }

    if (
      !forceRefresh &&
      this.cachedSnapshot &&
      !this.cachedSnapshot.stale &&
      this.cachedSnapshot.fetchedAt !== null &&
      this.now() - this.cachedSnapshot.fetchedAt < this.cacheTtlMs
    ) {
      return this.getCachedSnapshot()
    }

    return this.refresh()
  }

  async refresh(): Promise<ModelCatalogSnapshot> {
    if (this.deps.getAuthStatus() !== 'authenticated') {
      this.cachedSnapshot = null
      const fallback = createFallbackModelCatalogSnapshot('anonymous', null)
      this.emit('updated', fallback)
      return fallback
    }

    if (this.inFlightRefresh) {
      return this.inFlightRefresh
    }

    this.inFlightRefresh = (async () => {
      try {
        const response = await this.deps.authorizedFetch('/api/code/models', { method: 'GET' })
        const body = (await response.json().catch(() => null)) as Record<string, unknown> | null
        if (!response.ok) {
          const message = typeof body?.message === 'string' && body.message.trim()
            ? body.message.trim()
            : `Не удалось загрузить каталог моделей (HTTP ${response.status}).`
          return this.handleFetchFailure(message)
        }

        if (!body || !Array.isArray(body.data)) {
          return this.handleFetchFailure('Сервер вернул некорректный формат каталога моделей.')
        }

        const models = normalizeOAuthModelsCatalog(body.data)
        const snapshot: ModelCatalogSnapshot = {
          models,
          status: 'ready',
          fetchedAt: this.now(),
          stale: false,
          error: null
        }
        this.cachedSnapshot = snapshot
        this.emit('updated', this.getCachedSnapshot())
        return this.getCachedSnapshot()
      } catch (error) {
        const message = error instanceof Error && error.message.trim()
          ? error.message.trim()
          : 'Не удалось загрузить каталог моделей.'
        return this.handleFetchFailure(message)
      } finally {
        this.inFlightRefresh = null
      }
    })()

    return this.inFlightRefresh
  }

  private handleFetchFailure(message: string): ModelCatalogSnapshot {
    if (this.cachedSnapshot) {
      this.cachedSnapshot = {
        ...this.cachedSnapshot,
        status: 'stale',
        stale: true,
        error: message
      }
      const snapshot = this.getCachedSnapshot()
      this.emit('updated', snapshot)
      return snapshot
    }

    const fallback = createFallbackModelCatalogSnapshot('error', message)
    this.emit('updated', fallback)
    return fallback
  }

  resolveReasoningEffort(modelId?: string, requestedEffort?: string | null): string | undefined {
    const snapshot = this.getCachedSnapshot()
    const resolvedModel = resolveCatalogModel(snapshot.models, modelId)
    const effort = resolveSupportedReasoningEffort(resolvedModel, requestedEffort)
    return effort ?? undefined
  }

  async resolveReasoningEffortForRun(modelId?: string, requestedEffort?: string | null): Promise<string | undefined> {
    if (this.deps.getAuthStatus() === 'authenticated' && (!this.cachedSnapshot || this.cachedSnapshot.fetchedAt === null)) {
      await this.getSnapshot().catch(() => null)
    }
    return this.resolveReasoningEffort(modelId, requestedEffort)
  }

  dispose(): void {
    this.disposed = true
    this.unsubscribeAuth?.()
    this.unsubscribeAuth = null
  }
}
