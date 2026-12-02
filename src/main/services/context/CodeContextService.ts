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
  type CompressionLevel,
  type TokenSavingsSummary
} from '../../../shared/codeContext'
import type { ChatConfig } from '../../agent/services/ChatService'
import type { AppStorage } from '../AppStorage'
import { FolderWatcher } from '../FolderWatcher'
import { chunkSourceFile, type ParsedChunk, type RawCall, type RawImport } from './AstChunker'
import { Bm25Index } from './Bm25Index'
import { countFormattedTokens, formatCompressedChunk, formatExpandedChunk } from './ChunkCompressor'
import { EmbeddingProvider, type EmbeddingClient } from './EmbeddingProvider'
import { buildCodeEdges, type CodeEdgeRecord } from './GraphExtractor'
import { HybridRetriever, type RankedChunkHit } from './HybridRetriever'
import { ProjectMemoryStore, type MemoryRecallResult } from './ProjectMemoryStore'
import { collectIndexableFiles, isDeniedRelativePath, isPathIndexable } from './SecurityFilter'
import { TokenSavingsTracker } from './TokenSavingsTracker'
import { VectorIndex } from './VectorIndex'
import {
  WorkspaceContextDb,
  workspaceDbPath,
  type StoredChunkRow,
  type StoredCodeAreaRow,
  type StoredDecisionRow,
  type StoredSessionEventRow
} from './WorkspaceContextDb'

export interface CodeContextServiceOptions {
  userDataDir: string
  storage?: Pick<AppStorage, 'get' | 'set'>
  getChatConfig?: () => ChatConfig
  embeddingClient?: EmbeddingClient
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
  lastIndexedAt: number | null
  lastError?: string
  indexingPromise: Promise<CodeContextIndexStatus> | null
  unwatch: (() => void) | null
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * Native Code Context Engine service managing per-workspace AST indexes,
 * hybrid BM25+Vector retrieval, dependency graphs, compression, and cross-session memory.
 */
export class CodeContextService {
  private readonly userDataDir: string
  private readonly storage?: Pick<AppStorage, 'get' | 'set'>
  private readonly embedder: EmbeddingClient
  private readonly watcher = new FolderWatcher({ debounceMs: 500 })
  private readonly runtimes = new Map<string, WorkspaceRuntime>()
  private readonly statusListeners = new Set<(status: CodeContextIndexStatus) => void>()
  private settings: CodeContextSettings

  constructor(options: CodeContextServiceOptions) {
    this.userDataDir = options.userDataDir
    this.storage = options.storage
    this.embedder = options.embeddingClient ?? new EmbeddingProvider(options.getChatConfig)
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

  private emitStatus(runtime: WorkspaceRuntime): void {
    const status = this.buildStatus(runtime)
    for (const listener of this.statusListeners) {
      try {
        listener(status)
      } catch {
        // Never crash on UI listener errors
      }
    }
  }

  private buildStatus(runtime: WorkspaceRuntime): CodeContextIndexStatus {
    return {
      workspacePath: runtime.workspacePath,
      state: runtime.state,
      fileCount: runtime.db.getFiles().size,
      chunkCount: runtime.chunksById.size,
      edgeCount: runtime.edges.length,
      embeddedChunkCount: runtime.vectorIndex.size,
      compression: this.settings.compression,
      embeddingMode: this.settings.embeddingMode,
      lastIndexedAt: runtime.lastIndexedAt,
      ...(runtime.lastError ? { lastError: runtime.lastError } : {})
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
      }
    }

    const edges = db.getAllEdges()
    const lastIndexedRaw = db.getMeta('last_indexed_at')
    const lastIndexedAt = lastIndexedRaw ? Number(lastIndexedRaw) : null

    const runtime: WorkspaceRuntime = {
      workspacePath: resolved,
      db,
      bm25,
      vectorIndex,
      chunksById,
      edges,
      memory: new ProjectMemoryStore(db),
      savings: new TokenSavingsTracker(db),
      state: storedChunks.length > 0 ? 'ready' : 'idle',
      lastIndexedAt: Number.isFinite(lastIndexedAt) ? lastIndexedAt : null,
      indexingPromise: null,
      unwatch: null
    }

    runtime.unwatch = this.watcher.watch(
      resolved,
      () => {
        if (this.settings.enabled) {
          void this.reindex(resolved).catch(() => {})
        }
      },
      filename => Boolean(filename && isDeniedRelativePath(filename))
    )

    this.runtimes.set(resolved, runtime)
    return runtime
  }

  async ensureIndexed(workspacePath: string): Promise<CodeContextIndexStatus> {
    const runtime = await this.getOrOpenRuntime(workspacePath)
    if (runtime.indexingPromise) return runtime.indexingPromise
    if (runtime.state === 'ready' && runtime.chunksById.size > 0) {
      return this.buildStatus(runtime)
    }
    return this.reindex(workspacePath)
  }

  notifyChanged(workspacePath: string): void {
    const resolved = path.resolve(workspacePath)
    if (this.runtimes.has(resolved)) {
      this.watcher.notifyChanged(resolved)
    }
  }

  async reindex(workspacePath: string, options: { force?: boolean; targetRelPath?: string } = {}): Promise<CodeContextIndexStatus> {
    const runtime = await this.getOrOpenRuntime(workspacePath)
    if (runtime.indexingPromise) {
      return runtime.indexingPromise
    }

    const run = this.performReindex(runtime, options).finally(() => {
      runtime.indexingPromise = null
    })
    runtime.indexingPromise = run
    return run
  }

  private async performReindex(
    runtime: WorkspaceRuntime,
    options: { force?: boolean; targetRelPath?: string }
  ): Promise<CodeContextIndexStatus> {
    runtime.state = 'indexing'
    runtime.lastError = undefined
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

      if (!options.targetRelPath) {
        for (const oldPath of existingFiles.keys()) {
          if (!currentRelSet.has(oldPath)) {
            this.removeFileFromRuntime(runtime, oldPath)
          }
        }
      } else if (targetFiles.length === 0) {
        const normalizedTarget = options.targetRelPath.replace(/\\/g, '/').replace(/^\.\/+/, '')
        this.removeFileFromRuntime(runtime, normalizedTarget)
      }

      const chunksNeedingEmbedding: StoredChunkRow[] = []

      for (const entry of targetFiles) {
        const prevMeta = existingFiles.get(entry.relPath)
        if (!options.force && prevMeta && prevMeta.mtimeMs === entry.mtimeMs && prevMeta.sizeBytes === entry.sizeBytes) {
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
          // Only mtime changed; update file meta without re-chunking
          runtime.db.upsertFileAndChunks(
            { ...prevMeta, mtimeMs: entry.mtimeMs, sizeBytes: entry.sizeBytes, indexedAt: Date.now() },
            runtime.db.getChunksByFile(entry.relPath)
          )
          continue
        }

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

        // Remove old file chunks from in-memory indexes before adding new ones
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
          } else {
            chunksNeedingEmbedding.push(stored)
          }
        }
      }

      // Generate embeddings in batches for new/changed chunks if available
      if (chunksNeedingEmbedding.length > 0 && this.embedder.isAvailable(this.settings.embeddingMode)) {
        const inputs = chunksNeedingEmbedding.map(c => `${c.filePath} ${c.symbolName}\n${c.signature}\n${c.content}`)
        const vectors = await this.embedder.embed(inputs, this.settings.embeddingMode)
        if (vectors && vectors.length === chunksNeedingEmbedding.length) {
          for (let i = 0; i < chunksNeedingEmbedding.length; i++) {
            const chunk = chunksNeedingEmbedding[i]
            const vec = vectors[i]
            chunk.embedding = vec
            runtime.vectorIndex.upsert(chunk.id, vec)
            runtime.db.updateChunkEmbedding(chunk.id, vec)
          }
        }
      }

      // Rebuild dependency graph edges across current workspace files
      await this.rebuildGraphEdges(runtime)

      const now = Date.now()
      runtime.lastIndexedAt = now
      runtime.db.setMeta('last_indexed_at', String(now))
      runtime.state = 'ready'
      await runtime.db.flush()
      this.emitStatus(runtime)
      return this.buildStatus(runtime)
    } catch (error) {
      runtime.state = 'error'
      runtime.lastError = error instanceof Error ? error.message : String(error)
      this.emitStatus(runtime)
      return this.buildStatus(runtime)
    }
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

  async clearCache(workspacePath?: string): Promise<CodeContextClearResult> {
    let removedFiles = 0
    if (workspacePath) {
      const resolved = path.resolve(workspacePath)
      const runtime = this.runtimes.get(resolved)
      if (runtime) {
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
      return { ok: true, removedFiles }
    }

    for (const runtime of this.runtimes.values()) {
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
    return { ok: true, removedFiles }
  }

  async dispose(): Promise<void> {
    for (const runtime of this.runtimes.values()) {
      runtime.unwatch?.()
      await runtime.db.close()
    }
    this.runtimes.clear()
  }
}
