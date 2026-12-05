import { createHash } from 'crypto'
import * as fs from 'fs/promises'
import * as path from 'path'
import {
  CODE_CONTEXT_SETTINGS_STORAGE_KEY,
  DEFAULT_CODE_CONTEXT_SETTINGS,
  normalizeCodeContextSettings,
  type CodeContextClearResult,
  type CodeContextIndexStatus,
  type CodeContextSettings,
  type CodeContextStorageStats,
  type CompressionLevel,
  type TokenSavingsSummary,
  type VectorizationState,
  type WorkspaceVectorStorageItem
} from '../../../shared/codeContext'
import type { ChatConfig } from '../../agent/services/ChatService'
import type { AppStorage } from '../AppStorage'
import { FolderWatcher } from '../FolderWatcher'
import { chunkSourceFile, type ParsedChunk, type RawCall, type RawImport } from './AstChunker'
import { Bm25Index } from './Bm25Index'
import { countFormattedTokens, formatCompressedChunk, formatExpandedChunk } from './ChunkCompressor'
import { EmbeddingProvider, estimateEmbeddingDimension, type EmbeddingClient } from './EmbeddingProvider'
import { buildCodeEdges, type CodeEdgeRecord } from './GraphExtractor'
import { HybridRetriever, type RankedChunkHit } from './HybridRetriever'
import { ProjectMemoryStore, type MemoryRecallResult } from './ProjectMemoryStore'
import { collectIndexableFiles, isDeniedRelativePath, isPathIndexable } from './SecurityFilter'
import { TokenSavingsTracker } from './TokenSavingsTracker'
import { VectorIndex } from './VectorIndex'
import {
  inspectWorkspaceContextDb,
  WorkspaceContextDb,
  workspaceDbPath,
  type StoredChunkRow,
  type StoredCodeAreaRow,
  type StoredDecisionRow,
  type StoredSessionEventRow
} from './WorkspaceContextDb'

const DEFAULT_AUTO_VECTORIZE_MAX_CHUNKS = 800
const DEFAULT_AUTO_VECTORIZE_MAX_BYTES = 50 * 1024 * 1024
const DEFAULT_EMBEDDING_BATCH_SIZE = 24
const FLUSH_EVERY_BATCHES = 4

export interface CodeContextServiceOptions {
  userDataDir: string
  storage?: Pick<AppStorage, 'get' | 'set'>
  getChatConfig?: () => ChatConfig
  embeddingClient?: EmbeddingClient
  autoVectorizeMaxChunks?: number
  autoVectorizeMaxBytes?: number
  embeddingBatchSize?: number
}

export interface SearchContextParams {
  query: string
  limit?: number
  pathPrefix?: string
  language?: string
  compression?: CompressionLevel
  includeGraph?: boolean
}

export interface SearchContextResult {
  formatted: string
  hits: RankedChunkHit[]
  baselineTokens: number
  returnedTokens: number
  savedTokens: number
  usedVectors: boolean
}

interface WorkspaceRuntime {
  workspacePath: string
  db: WorkspaceContextDb
  bm25: Bm25Index
  vectorIndex: VectorIndex
  chunksById: Map<string, StoredChunkRow>
  edges: CodeEdgeRecord[]
  memory: ProjectMemoryStore
  savings: TokenSavingsTracker
  state: CodeContextIndexStatus['state']
  vectorState: VectorizationState
  phaseLabel?: string
  totalFiles: number
  processedFiles: number
  dbSizeBytes: number
  lastIndexedAt: number | null
  lastError?: string
  indexingPromise: Promise<CodeContextIndexStatus> | null
  activeAbortController: AbortController | null
  stopIntent: 'pause' | 'cancel' | null
  unwatch: (() => void) | null
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function folderBasename(workspacePath: string): string {
  const clean = workspacePath.replace(/[\\/]+$/, '')
  const parts = clean.split(/[\\/]/)
  return parts[parts.length - 1] || clean || 'Проект'
}

/**
 * Native Code Context Engine service managing per-workspace AST indexes,
 * hybrid BM25+Vector retrieval, dependency graphs, compression, incremental API vectorization, and cross-session memory.
 */
export class CodeContextService {
  private readonly userDataDir: string
  private readonly storage?: Pick<AppStorage, 'get' | 'set'>
  private readonly embedder: EmbeddingClient
  private readonly autoVectorizeMaxChunks: number
  private readonly autoVectorizeMaxBytes: number
  private readonly embeddingBatchSize: number
  private readonly watcher = new FolderWatcher({ debounceMs: 500 })
  private readonly runtimes = new Map<string, WorkspaceRuntime>()
  private readonly statusListeners = new Set<(status: CodeContextIndexStatus) => void>()
  private settings: CodeContextSettings

  constructor(options: CodeContextServiceOptions) {
    this.userDataDir = options.userDataDir
    this.storage = options.storage
    this.embedder = options.embeddingClient ?? new EmbeddingProvider(options.getChatConfig)
    this.autoVectorizeMaxChunks = options.autoVectorizeMaxChunks ?? DEFAULT_AUTO_VECTORIZE_MAX_CHUNKS
    this.autoVectorizeMaxBytes = options.autoVectorizeMaxBytes ?? DEFAULT_AUTO_VECTORIZE_MAX_BYTES
    this.embeddingBatchSize = Math.max(1, options.embeddingBatchSize ?? DEFAULT_EMBEDDING_BATCH_SIZE)
    this.settings = this.loadSettings()
  }

  private loadSettings(): CodeContextSettings {
    if (!this.storage) return { ...DEFAULT_CODE_CONTEXT_SETTINGS }
    try {
      const res = this.storage.get(CODE_CONTEXT_SETTINGS_STORAGE_KEY)
      if (!res.exists || !res.value) return { ...DEFAULT_CODE_CONTEXT_SETTINGS }
      return normalizeCodeContextSettings(JSON.parse(res.value))
    } catch {
      return { ...DEFAULT_CODE_CONTEXT_SETTINGS }
    }
  }

  getSettings(): CodeContextSettings {
    return { ...this.settings }
  }

  updateSettings(patch: Partial<CodeContextSettings>): CodeContextSettings {
    this.settings = normalizeCodeContextSettings({ ...this.settings, ...patch })
    if (this.storage) {
      try {
        this.storage.set(CODE_CONTEXT_SETTINGS_STORAGE_KEY, JSON.stringify(this.settings))
      } catch {
        // Ignore storage write errors
      }
    }
    for (const runtime of this.runtimes.values()) {
      this.emitStatus(runtime)
    }
    return this.getSettings()
  }

  onStatusChanged(listener: (status: CodeContextIndexStatus) => void): () => void {
    this.statusListeners.add(listener)
    return () => {
      this.statusListeners.delete(listener)
    }
  }

  private emitStatusPayload(status: CodeContextIndexStatus): void {
    for (const listener of this.statusListeners) {
      try {
        listener(status)
      } catch {
        // Never crash on UI listener errors
      }
    }
  }

  private emitStatus(runtime: WorkspaceRuntime): void {
    this.emitStatusPayload(this.buildStatus(runtime))
  }

  private getActiveModelInfo(): { model: string; estimatedDimension: number } {
    if (this.embedder.getModelInfo) {
      return this.embedder.getModelInfo()
    }
    return { model: 'text-embedding-3-small', estimatedDimension: 1536 }
  }

  private countPendingEmbeddings(runtime: WorkspaceRuntime): number {
    let pending = 0
    for (const chunk of runtime.chunksById.values()) {
      if (!chunk.embedding) pending++
    }
    return pending
  }

  private estimateRuntimeBytes(runtime: WorkspaceRuntime, pendingCount: number): number {
    const modelInfo = this.getActiveModelInfo()
    const dim = runtime.vectorIndex.dimension || modelInfo.estimatedDimension || estimateEmbeddingDimension(modelInfo.model)
    let textBytes = 0
    for (const chunk of runtime.chunksById.values()) {
      textBytes += chunk.content.length + chunk.signature.length + chunk.filePath.length + 128
    }
    const existingVectorsBytes = Math.round(runtime.vectorIndex.size * dim * 4 * 1.25)
    const estimatedCurrent = Math.round(textBytes * 2.2) + 32768 + existingVectorsBytes
    const baseBytes = Math.max(runtime.dbSizeBytes, runtime.chunksById.size > 0 ? estimatedCurrent : 0)
    const pendingVectorBytes = Math.round(pendingCount * dim * 4 * 1.25)
    return baseBytes + pendingVectorBytes
  }

  private buildStatus(runtime: WorkspaceRuntime): CodeContextIndexStatus {
    const pendingCount = this.countPendingEmbeddings(runtime)
    const storedModel = runtime.db.getMeta('embedding_model') || undefined
    const activeModel = this.settings.embeddingMode === 'bm25-only'
      ? storedModel
      : (storedModel || this.getActiveModelInfo().model)
    const storedDimRaw = runtime.db.getMeta('embedding_dim')
    const storedDim = storedDimRaw && Number.isFinite(Number(storedDimRaw)) ? Number(storedDimRaw) : 0
    const embeddingDim = runtime.vectorIndex.dimension || storedDim || undefined

    return {
      workspacePath: runtime.workspacePath,
      state: runtime.state,
      vectorState: runtime.vectorState,
      ...(runtime.phaseLabel ? { phaseLabel: runtime.phaseLabel } : {}),
      fileCount: runtime.db.getFiles().size,
      ...(runtime.totalFiles > 0 ? { totalFiles: runtime.totalFiles, processedFiles: runtime.processedFiles } : {}),
      chunkCount: runtime.chunksById.size,
      edgeCount: runtime.edges.length,
      embeddedChunkCount: runtime.vectorIndex.size,
      pendingEmbeddingCount: pendingCount,
      ...(activeModel ? { embeddingModel: activeModel } : {}),
      ...(embeddingDim ? { embeddingDim } : {}),
      dbSizeBytes: runtime.dbSizeBytes,
      estimatedTotalBytes: this.estimateRuntimeBytes(runtime, pendingCount),
      compression: this.settings.compression,
      embeddingMode: this.settings.embeddingMode,
      lastIndexedAt: runtime.lastIndexedAt,
      ...(runtime.lastError ? { lastError: runtime.lastError } : {}),
      canResume: pendingCount > 0 && (
        runtime.vectorState === 'paused' ||
        runtime.vectorState === 'error' ||
        runtime.vectorState === 'awaiting_confirmation' ||
        runtime.vectorState === 'bm25_only'
      )
    }
  }

  private async getOrOpenRuntime(workspacePath: string): Promise<WorkspaceRuntime> {
    const resolved = path.resolve(workspacePath)
    const existing = this.runtimes.get(resolved)
    if (existing) return existing

    const dbPath = workspaceDbPath(this.userDataDir, resolved)
    const db = new WorkspaceContextDb(dbPath)
    await db.open()

    const bm25 = new Bm25Index()
    const vectorIndex = new VectorIndex()
    const chunksById = new Map<string, StoredChunkRow>()

    const storedChunks = db.getAllChunks()
    let pendingCount = 0
    for (const chunk of storedChunks) {
      chunksById.set(chunk.id, chunk)
      bm25.upsert({
        id: chunk.id,
        filePath: chunk.filePath,
        symbolName: chunk.symbolName,
        signature: chunk.signature,
        content: chunk.content,
        kind: chunk.kind
      })
      if (chunk.embedding) {
        vectorIndex.upsert(chunk.id, chunk.embedding)
      } else {
        pendingCount++
      }
    }

    const edges = db.getAllEdges()
    const lastIndexedRaw = db.getMeta('last_indexed_at')
    const lastIndexedAt = lastIndexedRaw ? Number(lastIndexedRaw) : null
    const dbSizeBytes = await db.getDbFileSizeBytes()

    let initialVectorState: VectorizationState = 'idle'
    let initialPhaseLabel: string | undefined
    if (storedChunks.length > 0) {
      if (pendingCount === 0) {
        initialVectorState = 'ready'
        initialPhaseLabel = 'Готов'
      } else if (db.getMeta('vectorization_skipped') === 'true' || this.settings.embeddingMode === 'bm25-only') {
        initialVectorState = 'bm25_only'
        initialPhaseLabel = 'Только BM25'
      } else if (db.getMeta('vectorization_paused') === 'true') {
        initialVectorState = 'paused'
        initialPhaseLabel = 'На паузе'
      } else if (db.getMeta('vectorization_awaiting') === 'true') {
        initialVectorState = 'awaiting_confirmation'
        initialPhaseLabel = 'Требуется подтверждение'
      } else {
        initialVectorState = 'paused'
        initialPhaseLabel = 'Не завершена'
      }
    } else if (lastIndexedAt !== null) {
      initialVectorState = 'ready'
      initialPhaseLabel = 'Готов'
    }

    const runtime: WorkspaceRuntime = {
      workspacePath: resolved,
      db,
      bm25,
      vectorIndex,
      chunksById,
      edges,
      memory: new ProjectMemoryStore(db),
      savings: new TokenSavingsTracker(db),
      state: storedChunks.length > 0 || lastIndexedAt !== null ? 'ready' : 'idle',
      vectorState: initialVectorState,
      ...(initialPhaseLabel ? { phaseLabel: initialPhaseLabel } : {}),
      totalFiles: db.getFiles().size,
      processedFiles: db.getFiles().size,
      dbSizeBytes,
      lastIndexedAt: Number.isFinite(lastIndexedAt) ? lastIndexedAt : null,
      indexingPromise: null,
      activeAbortController: null,
      stopIntent: null,
      unwatch: null
    }

    runtime.unwatch = this.watcher.watch(
      resolved,
      () => {
        if (this.settings.enabled) {
          void this.reindex(resolved, { respectLargeProjectGuard: true }).catch(() => {})
        }
      },
      filename => Boolean(filename && isDeniedRelativePath(filename))
    )

    this.runtimes.set(resolved, runtime)
    return runtime
  }

  async activateWorkspace(workspacePath: string): Promise<CodeContextIndexStatus> {
    const runtime = await this.getOrOpenRuntime(workspacePath)
    if (!this.settings.enabled) {
      return this.buildStatus(runtime)
    }
    if (runtime.indexingPromise) {
      return runtime.indexingPromise
    }

    const pendingCount = this.countPendingEmbeddings(runtime)
    const modelInfo = this.getActiveModelInfo()
    const storedModel = runtime.db.getMeta('embedding_model')
    const modelChanged =
      this.settings.embeddingMode !== 'bm25-only' &&
      Boolean(storedModel && modelInfo.model && storedModel !== modelInfo.model && runtime.vectorIndex.size > 0)
    const needsScan = runtime.lastIndexedAt === null
    const explicitlyPaused = runtime.db.getMeta('vectorization_paused') === 'true'
    const explicitlySkipped = runtime.db.getMeta('vectorization_skipped') === 'true'
    const needsVectorize =
      pendingCount > 0 &&
      this.settings.embeddingMode !== 'bm25-only' &&
      !explicitlySkipped &&
      !explicitlyPaused

    if (needsScan || modelChanged || needsVectorize) {
      return this.reindex(workspacePath, { respectLargeProjectGuard: true })
    }
    return this.buildStatus(runtime)
  }

  async ensureIndexed(workspacePath: string): Promise<CodeContextIndexStatus> {
    const runtime = await this.getOrOpenRuntime(workspacePath)
    if (runtime.indexingPromise) return runtime.indexingPromise

    const pendingCount = this.countPendingEmbeddings(runtime)
    const canAutoBackfill =
      pendingCount > 0 &&
      this.settings.embeddingMode !== 'bm25-only' &&
      this.embedder.isAvailable(this.settings.embeddingMode) &&
      runtime.db.getMeta('vectorization_skipped') !== 'true' &&
      runtime.db.getMeta('vectorization_paused') !== 'true' &&
      runtime.db.getMeta('vectorization_awaiting') !== 'true'

    if (runtime.state === 'ready' && runtime.chunksById.size > 0 && !canAutoBackfill) {
      return this.buildStatus(runtime)
    }
    return this.reindex(workspacePath, { respectLargeProjectGuard: true })
  }

  async startVectorization(workspacePath: string): Promise<CodeContextIndexStatus> {
    const runtime = await this.getOrOpenRuntime(workspacePath)
    runtime.db.setMeta('vectorization_skipped', 'false')
    runtime.db.setMeta('vectorization_paused', 'false')
    runtime.db.setMeta('vectorization_awaiting', 'false')
    runtime.db.setMeta('vectorization_confirmed', 'true')
    if (runtime.indexingPromise) {
      return runtime.indexingPromise
    }
    return this.reindex(workspacePath, { forceVectorize: true })
  }

  async pauseVectorization(workspacePath: string): Promise<CodeContextIndexStatus> {
    const runtime = await this.getOrOpenRuntime(workspacePath)
    if (runtime.indexingPromise && runtime.activeAbortController) {
      runtime.stopIntent = 'pause'
      runtime.activeAbortController.abort()
      return runtime.indexingPromise
    }
    if (this.countPendingEmbeddings(runtime) > 0) {
      runtime.db.setMeta('vectorization_paused', 'true')
      runtime.vectorState = 'paused'
      runtime.phaseLabel = 'На паузе'
      await runtime.db.flush()
      this.emitStatus(runtime)
    }
    return this.buildStatus(runtime)
  }

  async cancelVectorization(workspacePath: string): Promise<CodeContextIndexStatus> {
    const runtime = await this.getOrOpenRuntime(workspacePath)
    if (runtime.indexingPromise && runtime.activeAbortController) {
      runtime.stopIntent = 'cancel'
      runtime.activeAbortController.abort()
      return runtime.indexingPromise
    }
    return this.skipVectorization(workspacePath)
  }

  async skipVectorization(workspacePath: string): Promise<CodeContextIndexStatus> {
    const runtime = await this.getOrOpenRuntime(workspacePath)
    if (runtime.indexingPromise && runtime.activeAbortController) {
      runtime.stopIntent = 'cancel'
      runtime.activeAbortController.abort()
      return runtime.indexingPromise
    }
    runtime.db.setMeta('vectorization_skipped', 'true')
    runtime.db.setMeta('vectorization_awaiting', 'false')
    runtime.db.setMeta('vectorization_paused', 'false')
    runtime.state = 'ready'
    runtime.vectorState = 'bm25_only'
    runtime.phaseLabel = 'Только BM25'
    runtime.lastError = undefined
    await runtime.db.flush()
    runtime.dbSizeBytes = await runtime.db.getDbFileSizeBytes()
    this.emitStatus(runtime)
    return this.buildStatus(runtime)
  }

  notifyChanged(workspacePath: string): void {
    const resolved = path.resolve(workspacePath)
    if (this.runtimes.has(resolved)) {
      this.watcher.notifyChanged(resolved)
    }
  }

  async reindex(
    workspacePath: string,
    options: { force?: boolean; targetRelPath?: string; respectLargeProjectGuard?: boolean; forceVectorize?: boolean } = {}
  ): Promise<CodeContextIndexStatus> {
    const runtime = await this.getOrOpenRuntime(workspacePath)
    if (runtime.indexingPromise) {
      return runtime.indexingPromise
    }

    const run = this.performReindex(runtime, options).finally(() => {
      runtime.indexingPromise = null
      runtime.activeAbortController = null
      runtime.stopIntent = null
    })
    runtime.indexingPromise = run
    return run
  }

  private async performReindex(
    runtime: WorkspaceRuntime,
    options: { force?: boolean; targetRelPath?: string; respectLargeProjectGuard?: boolean; forceVectorize?: boolean }
  ): Promise<CodeContextIndexStatus> {
    runtime.state = 'indexing'
    runtime.vectorState = 'scanning'
    runtime.phaseLabel = 'Сканирование файлов'
    runtime.lastError = undefined
    runtime.db.setMeta('workspace_path', runtime.workspacePath)
    this.emitStatus(runtime)

    try {
      let targetFiles
      if (options.targetRelPath) {
        const single = await isPathIndexable(runtime.workspacePath, options.targetRelPath)
        targetFiles = single ? [single] : []
      } else {
        targetFiles = await collectIndexableFiles(runtime.workspacePath)
      }

      const existingFiles = runtime.db.getFiles()
      const currentRelSet = new Set(targetFiles.map(f => f.relPath))
      let filesChanged = false

      if (!options.targetRelPath) {
        for (const oldPath of existingFiles.keys()) {
          if (!currentRelSet.has(oldPath)) {
            this.removeFileFromRuntime(runtime, oldPath)
            filesChanged = true
          }
        }
      } else if (targetFiles.length === 0) {
        const normalizedTarget = options.targetRelPath.replace(/\\/g, '/').replace(/^\.\/+/, '')
        this.removeFileFromRuntime(runtime, normalizedTarget)
        filesChanged = true
      }

      runtime.vectorState = 'chunking'
      runtime.phaseLabel = 'Анализ фрагментов'
      runtime.totalFiles = targetFiles.length
      runtime.processedFiles = 0
      this.emitStatus(runtime)

      let lastProgressEmit = Date.now()

      for (const entry of targetFiles) {
        runtime.processedFiles++
        const prevMeta = existingFiles.get(entry.relPath)
        if (!options.force && prevMeta && prevMeta.mtimeMs === entry.mtimeMs && prevMeta.sizeBytes === entry.sizeBytes) {
          if (Date.now() - lastProgressEmit >= 120) {
            lastProgressEmit = Date.now()
            this.emitStatus(runtime)
          }
          continue
        }

        let content: string
        try {
          content = await fs.readFile(entry.absPath, 'utf8')
        } catch {
          continue
        }

        const fileSha = sha256(content)
        if (!options.force && prevMeta && prevMeta.sha256 === fileSha) {
          runtime.db.upsertFileAndChunks(
            { ...prevMeta, mtimeMs: entry.mtimeMs, sizeBytes: entry.sizeBytes, indexedAt: Date.now() },
            runtime.db.getChunksByFile(entry.relPath)
          )
          continue
        }

        filesChanged = true
        const prevChunks = runtime.db.getChunksByFile(entry.relPath)
        const prevByHash = new Map<string, StoredChunkRow>()
        for (const pc of prevChunks) {
          prevByHash.set(pc.contentHash, pc)
        }

        const parsed = chunkSourceFile(entry.relPath, content)
        const chunksToStore: Array<ParsedChunk & { summary: string; embedding: Float32Array | null }> = parsed.chunks.map(c => {
          const cached = prevByHash.get(c.contentHash)
          return {
            ...c,
            summary: cached?.summary ?? '',
            embedding: cached?.embedding ?? null
          }
        })

        this.removeChunksFromMemory(runtime, entry.relPath)

        runtime.db.upsertFileAndChunks(
          {
            path: entry.relPath,
            sha256: fileSha,
            mtimeMs: entry.mtimeMs,
            sizeBytes: entry.sizeBytes,
            language: parsed.language,
            indexedAt: Date.now()
          },
          chunksToStore
        )

        for (const c of chunksToStore) {
          const stored: StoredChunkRow = {
            ...c,
            summary: c.summary,
            embedding: c.embedding
          }
          runtime.chunksById.set(stored.id, stored)
          runtime.bm25.upsert({
            id: stored.id,
            filePath: stored.filePath,
            symbolName: stored.symbolName,
            signature: stored.signature,
            content: stored.content,
            language: parsed.language,
            kind: stored.kind
          })
          if (stored.embedding) {
            runtime.vectorIndex.upsert(stored.id, stored.embedding)
          }
        }

        if (Date.now() - lastProgressEmit >= 120) {
          lastProgressEmit = Date.now()
          this.emitStatus(runtime)
        }
      }

      if (filesChanged || options.force || runtime.lastIndexedAt === null) {
        await this.rebuildGraphEdges(runtime)
      }

      const now = Date.now()
      runtime.lastIndexedAt = now
      runtime.db.setMeta('last_indexed_at', String(now))

      // Detect embedding model switch and invalidate incompatible cached vectors
      const modelInfo = this.getActiveModelInfo()
      const storedModel = runtime.db.getMeta('embedding_model')
      if (
        this.settings.embeddingMode !== 'bm25-only' &&
        storedModel &&
        modelInfo.model &&
        storedModel !== modelInfo.model &&
        runtime.vectorIndex.size > 0
      ) {
        runtime.db.clearAllEmbeddings()
        runtime.vectorIndex.clear()
        for (const chunk of runtime.chunksById.values()) {
          chunk.embedding = null
        }
        runtime.db.setMeta('embedding_model', modelInfo.model)
      }

      await runtime.db.flush()
      runtime.dbSizeBytes = await runtime.db.getDbFileSizeBytes()

      const pendingChunks = Array.from(runtime.chunksById.values()).filter(c => !c.embedding)
      if (pendingChunks.length === 0) {
        if (runtime.vectorIndex.size > 0 && modelInfo.model) {
          runtime.db.setMeta('embedding_model', modelInfo.model)
          if (runtime.vectorIndex.dimension > 0) {
            runtime.db.setMeta('embedding_dim', String(runtime.vectorIndex.dimension))
          }
        }
        runtime.db.setMeta('vectorization_paused', 'false')
        runtime.db.setMeta('vectorization_awaiting', 'false')
        runtime.state = 'ready'
        runtime.vectorState = 'ready'
        runtime.phaseLabel = 'Готов'
        await runtime.db.flush()
        runtime.dbSizeBytes = await runtime.db.getDbFileSizeBytes()
        this.emitStatus(runtime)
        return this.buildStatus(runtime)
      }

      if (this.settings.embeddingMode === 'bm25-only') {
        runtime.state = 'ready'
        runtime.vectorState = 'bm25_only'
        runtime.phaseLabel = 'Только BM25'
        await runtime.db.flush()
        runtime.dbSizeBytes = await runtime.db.getDbFileSizeBytes()
        this.emitStatus(runtime)
        return this.buildStatus(runtime)
      }

      if (runtime.db.getMeta('vectorization_skipped') === 'true' && !options.forceVectorize) {
        runtime.state = 'ready'
        runtime.vectorState = 'bm25_only'
        runtime.phaseLabel = 'Только BM25'
        await runtime.db.flush()
        runtime.dbSizeBytes = await runtime.db.getDbFileSizeBytes()
        this.emitStatus(runtime)
        return this.buildStatus(runtime)
      }

      if (!this.embedder.isAvailable(this.settings.embeddingMode)) {
        const reason =
          this.embedder.getUnavailableReason?.(this.settings.embeddingMode) ??
          'Настройте API-ключ и модель векторизации в настройках роутера.'
        runtime.state = 'ready'
        if (this.settings.embeddingMode === 'api') {
          runtime.vectorState = 'error'
          runtime.lastError = reason
          runtime.phaseLabel = 'Требуется настройка API'
        } else {
          runtime.vectorState = 'bm25_only'
          runtime.phaseLabel = 'Только BM25'
        }
        await runtime.db.flush()
        runtime.dbSizeBytes = await runtime.db.getDbFileSizeBytes()
        this.emitStatus(runtime)
        return this.buildStatus(runtime)
      }

      const estimatedTotalBytes = this.estimateRuntimeBytes(runtime, pendingChunks.length)
      const isLargeProject =
        pendingChunks.length > this.autoVectorizeMaxChunks ||
        estimatedTotalBytes > this.autoVectorizeMaxBytes
      const alreadyConfirmed = runtime.db.getMeta('vectorization_confirmed') === 'true'

      if (options.respectLargeProjectGuard && !options.forceVectorize && isLargeProject && !alreadyConfirmed) {
        runtime.db.setMeta('vectorization_awaiting', 'true')
        runtime.state = 'ready'
        runtime.vectorState = 'awaiting_confirmation'
        runtime.phaseLabel = 'Требуется подтверждение'
        await runtime.db.flush()
        runtime.dbSizeBytes = await runtime.db.getDbFileSizeBytes()
        this.emitStatus(runtime)
        return this.buildStatus(runtime)
      }

      await this.vectorizePendingChunks(runtime, pendingChunks, modelInfo.model)
      return this.buildStatus(runtime)
    } catch (error) {
      runtime.state = 'error'
      runtime.vectorState = 'error'
      runtime.phaseLabel = 'Ошибка индексации'
      runtime.lastError = error instanceof Error ? error.message : String(error)
      this.emitStatus(runtime)
      return this.buildStatus(runtime)
    }
  }

  private async vectorizePendingChunks(
    runtime: WorkspaceRuntime,
    pendingChunks: StoredChunkRow[],
    modelName: string
  ): Promise<void> {
    runtime.db.setMeta('vectorization_awaiting', 'false')
    runtime.db.setMeta('vectorization_skipped', 'false')
    runtime.db.setMeta('vectorization_paused', 'false')
    if (modelName) runtime.db.setMeta('embedding_model', modelName)

    const controller = new AbortController()
    runtime.activeAbortController = controller
    runtime.stopIntent = null
    runtime.state = 'indexing'
    runtime.vectorState = 'vectorizing'
    runtime.phaseLabel = 'Векторизация'
    runtime.lastError = undefined
    this.emitStatus(runtime)

    const inputs = pendingChunks.map(c => `${c.filePath} ${c.symbolName}\n${c.signature}\n${c.content}`)
    let batchCounter = 0
    let detectedDim = runtime.vectorIndex.dimension

    const applyBatch = async (startIndex: number, vectors: Float32Array[]): Promise<void> => {
      const dbBatch: Array<{ id: string; embedding: Float32Array }> = []
      for (let j = 0; j < vectors.length; j++) {
        const chunk = pendingChunks[startIndex + j]
        const vec = vectors[j]
        if (!chunk || !vec) continue
        if (!detectedDim && vec.length > 0) detectedDim = vec.length
        chunk.embedding = vec
        runtime.vectorIndex.upsert(chunk.id, vec)
        dbBatch.push({ id: chunk.id, embedding: vec })
      }
      runtime.db.updateChunkEmbeddingsBatch(dbBatch)
      batchCounter++
      if (batchCounter % FLUSH_EVERY_BATCHES === 0) {
        await runtime.db.flush()
        runtime.dbSizeBytes = await runtime.db.getDbFileSizeBytes()
      }
      this.emitStatus(runtime)
    }

    let embedError: string | undefined
    let aborted = false

    if (this.embedder.embedWithProgress) {
      const res = await this.embedder.embedWithProgress(inputs, this.settings.embeddingMode, {
        signal: controller.signal,
        batchSize: this.embeddingBatchSize,
        onBatch: applyBatch
      })
      if (res.dimension > 0) detectedDim = res.dimension
      embedError = res.error
      aborted = Boolean(res.aborted)
    } else {
      for (let i = 0; i < inputs.length; i += this.embeddingBatchSize) {
        if (controller.signal.aborted) {
          aborted = true
          break
        }
        const slice = inputs.slice(i, i + this.embeddingBatchSize)
        const vectors = await this.embedder.embed(slice, this.settings.embeddingMode, controller.signal)
        if (controller.signal.aborted) {
          aborted = true
          break
        }
        if (!vectors || vectors.length !== slice.length) {
          embedError = 'Сервис векторизации вернул неполный ответ.'
          break
        }
        await applyBatch(i, vectors)
      }
    }

    if (detectedDim > 0) {
      runtime.db.setMeta('embedding_dim', String(detectedDim))
    }

    if (aborted || controller.signal.aborted) {
      if (runtime.stopIntent === 'cancel') {
        runtime.db.setMeta('vectorization_skipped', 'true')
        runtime.db.setMeta('vectorization_paused', 'false')
        runtime.state = 'ready'
        runtime.vectorState = 'bm25_only'
        runtime.phaseLabel = 'Отменено (BM25)'
      } else {
        runtime.db.setMeta('vectorization_paused', 'true')
        runtime.state = 'ready'
        runtime.vectorState = 'paused'
        runtime.phaseLabel = 'На паузе'
      }
      await runtime.db.flush()
      runtime.dbSizeBytes = await runtime.db.getDbFileSizeBytes()
      this.emitStatus(runtime)
      return
    }

    if (embedError) {
      runtime.state = 'ready'
      if (this.settings.embeddingMode === 'api') {
        runtime.vectorState = 'error'
        runtime.lastError = embedError
        runtime.phaseLabel = 'Ошибка векторизации'
      } else {
        runtime.vectorState = 'bm25_only'
        runtime.phaseLabel = 'Только BM25'
      }
      await runtime.db.flush()
      runtime.dbSizeBytes = await runtime.db.getDbFileSizeBytes()
      this.emitStatus(runtime)
      return
    }

    runtime.state = 'ready'
    runtime.vectorState = 'ready'
    runtime.phaseLabel = 'Готов'
    runtime.lastError = undefined
    await runtime.db.flush()
    runtime.dbSizeBytes = await runtime.db.getDbFileSizeBytes()
    this.emitStatus(runtime)
  }

  private async rebuildGraphEdges(runtime: WorkspaceRuntime): Promise<void> {
    const files = runtime.db.getFiles()
    const allChunks = Array.from(runtime.chunksById.values())
    const importsByFile = new Map<string, RawImport[]>()
    const callsByFile = new Map<string, RawCall[]>()

    for (const filePath of files.keys()) {
      const absPath = path.resolve(runtime.workspacePath, filePath)
      try {
        const content = await fs.readFile(absPath, 'utf8')
        const parsed = chunkSourceFile(filePath, content)
        if (parsed.rawImports.length) importsByFile.set(filePath, parsed.rawImports)
        if (parsed.rawCalls.length) callsByFile.set(filePath, parsed.rawCalls)
      } catch {
        // Ignore transient read errors during edge rebuild
      }
    }

    const edges = buildCodeEdges(allChunks, importsByFile, callsByFile)
    runtime.edges = edges
    runtime.db.replaceAllEdges(edges)
  }

  private removeChunksFromMemory(runtime: WorkspaceRuntime, filePath: string): void {
    runtime.bm25.removeByFile(filePath)
    for (const [id, chunk] of runtime.chunksById) {
      if (chunk.filePath === filePath) {
        runtime.chunksById.delete(id)
        runtime.vectorIndex.remove(id)
      }
    }
  }

  private removeFileFromRuntime(runtime: WorkspaceRuntime, filePath: string): void {
    this.removeChunksFromMemory(runtime, filePath)
    runtime.db.removeFile(filePath)
  }

  async search(workspacePath: string, params: SearchContextParams, sessionId = 'default'): Promise<SearchContextResult> {
    const runtime = await this.getOrOpenRuntime(workspacePath)
    if (runtime.chunksById.size === 0 && runtime.state === 'idle') {
      await this.ensureIndexed(workspacePath)
    }

    let queryVector: Float32Array | null = null
    if (runtime.vectorIndex.size > 0 && this.embedder.isAvailable(this.settings.embeddingMode)) {
      const embedded = await this.embedder.embed([params.query], this.settings.embeddingMode)
      if (embedded && embedded[0]) {
        queryVector = embedded[0]
      }
    }

    const retriever = new HybridRetriever(runtime.bm25, runtime.vectorIndex, runtime.chunksById, runtime.edges)
    const limit = Math.max(1, Math.min(20, params.limit ?? 8))
    const hits = retriever.search({
      query: params.query,
      queryVector,
      limit,
      filters: {
        pathPrefix: params.pathPrefix,
        language: params.language
      },
      includeGraph: params.includeGraph !== false
    })

    const compression = params.compression ?? this.settings.compression
    if (hits.length === 0) {
      return {
        formatted: `По запросу "${params.query}" ничего не найдено в индексе (${runtime.chunksById.size} чанков).`,
        hits: [],
        baselineTokens: 0,
        returnedTokens: 0,
        savedTokens: 0,
        usedVectors: Boolean(queryVector)
      }
    }

    const blocks = hits.map((hit, idx) => {
      const note = hit.viaEdge ? `graph: ${hit.viaEdge}` : hit.source
      return formatCompressedChunk(hit.chunk, idx, compression, note)
    })

    const header = `Найдено ${hits.length} фрагмент(ов) [режим: ${queryVector ? 'BM25+Vector RRF' : 'BM25'}, сжатие: ${compression}]:`
    const body = `${header}\n\n${blocks.join('\n\n')}`
    const touchedFiles = hits.map(h => h.chunk.filePath)
    const savings = runtime.savings.recordToolOutput(sessionId, 'context_search', touchedFiles, body)
    const footer = `\n\n[context_savings: ~${savings.returnedTokens} tok вместо ~${savings.baselineTokens} tok (экономия ${savings.savedTokens} tok)]`
    const formatted = `${body}${footer}`

    return {
      formatted,
      hits,
      baselineTokens: savings.baselineTokens,
      returnedTokens: countFormattedTokens(formatted),
      savedTokens: savings.savedTokens,
      usedVectors: Boolean(queryVector)
    }
  }

  async expandChunk(workspacePath: string, chunkIds: string[]): Promise<string> {
    const runtime = await this.getOrOpenRuntime(workspacePath)
    const blocks: string[] = []
    for (const id of chunkIds.slice(0, 6)) {
      const chunk = runtime.chunksById.get(id.trim()) ?? runtime.db.getChunkById(id.trim())
      if (!chunk) {
        blocks.push(`[${id}] Чанк не найден.`)
      } else {
        blocks.push(formatExpandedChunk(chunk))
      }
    }
    return blocks.join('\n\n')
  }

  async relatedContext(
    workspacePath: string,
    params: { target: string; depth?: 1 | 2; direction?: 'both' | 'imports' | 'imported_by' | 'calls' | 'called_by' },
    sessionId = 'default'
  ): Promise<string> {
    const runtime = await this.getOrOpenRuntime(workspacePath)
    if (runtime.chunksById.size === 0 && runtime.state === 'idle') {
      await this.ensureIndexed(workspacePath)
    }
    const retriever = new HybridRetriever(runtime.bm25, runtime.vectorIndex, runtime.chunksById, runtime.edges)
    const hits = retriever.relatedToTarget(params.target, params.depth ?? 1, params.direction ?? 'both')
    if (hits.length === 0) {
      return `Связанные зависимости для "${params.target}" не найдены.`
    }
    const blocks = hits.map((hit, idx) => formatCompressedChunk(hit.chunk, idx, this.settings.compression, hit.viaEdge))
    const body = `Связанный контекст для "${params.target}" (${hits.length}):\n\n${blocks.join('\n\n')}`
    runtime.savings.recordToolOutput(sessionId, 'related_context', hits.map(h => h.chunk.filePath), body)
    return body
  }

  async recordDecision(workspacePath: string, sessionId: string, title: string, rationale: string, tags: string[] = []): Promise<StoredDecisionRow> {
    const runtime = await this.getOrOpenRuntime(workspacePath)
    return runtime.memory.recordDecision(sessionId, title, rationale, tags)
  }

  async recordCodeArea(workspacePath: string, sessionId: string, areaName: string, paths: string[], summary: string): Promise<StoredCodeAreaRow> {
    const runtime = await this.getOrOpenRuntime(workspacePath)
    return runtime.memory.recordCodeArea(sessionId, areaName, paths, summary)
  }

  async recordSessionEvent(workspacePath: string, sessionId: string, turnIndex: number, summary: string, filesTouched: string[] = []): Promise<StoredSessionEventRow> {
    const runtime = await this.getOrOpenRuntime(workspacePath)
    return runtime.memory.recordSessionEvent(sessionId, turnIndex, summary, filesTouched)
  }

  async recallMemory(workspacePath: string, query: string, limit = 6): Promise<MemoryRecallResult> {
    const runtime = await this.getOrOpenRuntime(workspacePath)
    return runtime.memory.recall(query, limit)
  }

  async getTimeline(workspacePath: string, limit = 15, sessionId?: string): Promise<StoredSessionEventRow[]> {
    const runtime = await this.getOrOpenRuntime(workspacePath)
    return runtime.memory.timeline(limit, sessionId)
  }

  async deleteMemoryItem(workspacePath: string, kind: 'decision' | 'code_area', id: string): Promise<boolean> {
    const runtime = await this.getOrOpenRuntime(workspacePath)
    return kind === 'decision' ? runtime.db.deleteDecision(id) : runtime.db.deleteCodeArea(id)
  }

  async getStatus(workspacePath: string): Promise<CodeContextIndexStatus> {
    const runtime = await this.getOrOpenRuntime(workspacePath)
    return this.buildStatus(runtime)
  }

  async getSavings(workspacePath: string, sessionId?: string): Promise<TokenSavingsSummary> {
    const runtime = await this.getOrOpenRuntime(workspacePath)
    return runtime.savings.getSummary(sessionId)
  }

  async getStorageStats(): Promise<CodeContextStorageStats> {
    const indexDir = path.join(this.userDataDir, 'context-index')
    const openByDbPath = new Map<string, WorkspaceRuntime>()
    for (const runtime of this.runtimes.values()) {
      openByDbPath.set(path.resolve(runtime.db.dbFilePath).toLowerCase(), runtime)
    }

    let entries: string[] = []
    try {
      entries = await fs.readdir(indexDir)
    } catch {
      return { totalBytes: 0, workspaceCount: 0, workspaces: [] }
    }

    const workspaces: WorkspaceVectorStorageItem[] = []
    let totalBytes = 0

    for (const entry of entries) {
      if (!entry.endsWith('.db')) continue
      const dbPath = path.join(indexDir, entry)
      const openRuntime = openByDbPath.get(path.resolve(dbPath).toLowerCase())
      if (openRuntime) {
        const sizeBytes = await openRuntime.db.getDbFileSizeBytes()
        openRuntime.dbSizeBytes = sizeBytes
        totalBytes += sizeBytes
        workspaces.push({
          dbFileName: entry,
          workspacePath: openRuntime.workspacePath,
          projectName: folderBasename(openRuntime.workspacePath),
          sizeBytes,
          chunkCount: openRuntime.chunksById.size,
          embeddedChunkCount: openRuntime.vectorIndex.size,
          lastIndexedAt: openRuntime.lastIndexedAt
        })
        continue
      }
      const inspected = await inspectWorkspaceContextDb(dbPath)
      if (inspected) {
        totalBytes += inspected.sizeBytes
        workspaces.push(inspected)
      }
    }

    workspaces.sort((a, b) => b.sizeBytes - a.sizeBytes)
    return {
      totalBytes,
      workspaceCount: workspaces.length,
      workspaces
    }
  }

  private createClearedStatus(workspacePath: string): CodeContextIndexStatus {
    return {
      workspacePath,
      state: 'idle',
      vectorState: 'idle',
      fileCount: 0,
      chunkCount: 0,
      edgeCount: 0,
      embeddedChunkCount: 0,
      pendingEmbeddingCount: 0,
      dbSizeBytes: 0,
      estimatedTotalBytes: 0,
      compression: this.settings.compression,
      embeddingMode: this.settings.embeddingMode,
      lastIndexedAt: null
    }
  }

  async clearCache(workspacePath?: string): Promise<CodeContextClearResult> {
    let removedFiles = 0
    if (workspacePath) {
      const resolved = path.resolve(workspacePath)
      const runtime = this.runtimes.get(resolved)
      if (runtime) {
        runtime.activeAbortController?.abort()
        runtime.unwatch?.()
        await runtime.db.close()
        this.runtimes.delete(resolved)
      }
      const dbPath = workspaceDbPath(this.userDataDir, resolved)
      try {
        await fs.rm(dbPath, { force: true })
        removedFiles = 1
      } catch {
        // Ignore missing file
      }
      this.emitStatusPayload(this.createClearedStatus(resolved))
      return { ok: true, removedFiles }
    }

    const clearedPaths = Array.from(this.runtimes.keys())
    for (const runtime of this.runtimes.values()) {
      runtime.activeAbortController?.abort()
      runtime.unwatch?.()
      await runtime.db.close()
    }
    this.runtimes.clear()

    const indexDir = path.join(this.userDataDir, 'context-index')
    try {
      const entries = await fs.readdir(indexDir)
      for (const entry of entries) {
        if (entry.endsWith('.db')) {
          await fs.rm(path.join(indexDir, entry), { force: true })
          removedFiles++
        }
      }
    } catch {
      // Directory may not exist yet
    }
    for (const cleared of clearedPaths) {
      this.emitStatusPayload(this.createClearedStatus(cleared))
    }
    return { ok: true, removedFiles }
  }

  async dispose(): Promise<void> {
    for (const runtime of this.runtimes.values()) {
      runtime.activeAbortController?.abort()
      runtime.unwatch?.()
      await runtime.db.close()
    }
    this.runtimes.clear()
  }
}
