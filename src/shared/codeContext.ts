export type CompressionLevel = 'off' | 'lite' | 'standard' | 'max'
export type EmbeddingMode = 'auto' | 'api' | 'bm25-only'
export type VectorizationState =
  | 'idle'
  | 'scanning'
  | 'chunking'
  | 'vectorizing'
  | 'awaiting_confirmation'
  | 'paused'
  | 'ready'
  | 'bm25_only'
  | 'error'

export type CodeChunkKind =
  | 'function'
  | 'method'
  | 'class'
  | 'interface'
  | 'type'
  | 'enum'
  | 'module'
  | 'section'
  | 'block'

export type CodeEdgeType = 'import' | 'call'

export interface CodeContextSettings {
  enabled: boolean
  compression: CompressionLevel
  embeddingMode: EmbeddingMode
}

export const DEFAULT_CODE_CONTEXT_SETTINGS: CodeContextSettings = {
  enabled: true,
  compression: 'standard',
  embeddingMode: 'api'
}

export interface CodeContextIndexStatus {
  workspacePath: string
  state: 'idle' | 'indexing' | 'ready' | 'error'
  vectorState: VectorizationState
  phaseLabel?: string
  fileCount: number
  totalFiles?: number
  processedFiles?: number
  chunkCount: number
  edgeCount: number
  embeddedChunkCount: number
  pendingEmbeddingCount: number
  embeddingModel?: string
  embeddingDim?: number
  dbSizeBytes: number
  estimatedTotalBytes: number
  compression: CompressionLevel
  embeddingMode: EmbeddingMode
  lastIndexedAt: number | null
  lastError?: string
  canResume?: boolean
}

export interface WorkspaceVectorStorageItem {
  dbFileName: string
  workspacePath: string | null
  projectName: string
  sizeBytes: number
  chunkCount: number
  embeddedChunkCount: number
  lastIndexedAt: number | null
}

export interface CodeContextStorageStats {
  totalBytes: number
  workspaceCount: number
  workspaces: WorkspaceVectorStorageItem[]
}

export interface TokenSavingsSummary {
  totalCalls: number
  baselineTokens: number
  returnedTokens: number
  savedTokens: number
  savingsPercent: number
}

export interface CodeContextClearResult {
  ok: boolean
  removedFiles: number
}

export interface CodeContextSearchHitDto {
  id: string
  filePath: string
  symbolName: string
  parentSymbol: string | null
  kind: CodeChunkKind
  startLine: number
  endLine: number
  signature: string
  docstring: string
  preview: string
  source: 'hybrid' | 'bm25' | 'vector' | 'graph'
  viaEdge?: string
}

export interface CodeContextSearchResponse {
  hits: CodeContextSearchHitDto[]
  usedVectors: boolean
  savedTokens: number
  baselineTokens: number
  returnedTokens: number
}

export interface CodeContextMemorySnapshot {
  decisions: Array<{
    id: string
    sessionId: string
    title: string
    rationale: string
    tags: string[]
    createdAt: number
  }>
  codeAreas: Array<{
    id: string
    sessionId: string
    areaName: string
    paths: string[]
    summary: string
    updatedAt: number
  }>
  events: Array<{
    id: string
    sessionId: string
    turnIndex: number
    summary: string
    filesTouched: string[]
    createdAt: number
  }>
}

export const CODE_CONTEXT_SETTINGS_STORAGE_KEY = 'zipply_code_context_settings_v1'

export function normalizeCompressionLevel(value: unknown, fallback: CompressionLevel = 'standard'): CompressionLevel {
  if (value === 'off' || value === 'lite' || value === 'standard' || value === 'max') {
    return value
  }
  return fallback
}

export function normalizeEmbeddingMode(value: unknown, fallback: EmbeddingMode = 'api'): EmbeddingMode {
  if (value === 'auto' || value === 'api' || value === 'bm25-only') {
    return value
  }
  return fallback
}

export function normalizeCodeContextSettings(raw: unknown): CodeContextSettings {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : DEFAULT_CODE_CONTEXT_SETTINGS.enabled,
    compression: normalizeCompressionLevel(input.compression, DEFAULT_CODE_CONTEXT_SETTINGS.compression),
    embeddingMode: normalizeEmbeddingMode(input.embeddingMode, DEFAULT_CODE_CONTEXT_SETTINGS.embeddingMode)
  }
}

/**
 * Formats byte count into compact Russian storage units (Б, КБ, МБ, ГБ).
 */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 Б'
  if (bytes < 1024) return `${Math.round(bytes)} Б`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} КБ`
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} МБ`
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2).replace(/\.?0+$/, '')} ГБ`
}
