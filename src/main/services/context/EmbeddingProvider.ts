import type { EmbeddingMode } from '../../../shared/codeContext'
import { getApiPreset, matchApiPresetByBaseUrl } from '../../../shared/apiPresets'
import { DEFAULT_ROUTER_MODELS } from '../../../shared/models'
import { ChatService, type ChatConfig } from '../../agent/services/ChatService'
import { debugLogger } from '../DebugLogger'
import { normalizeVector } from './VectorIndex'

const MAX_EMBED_CHARS = 2000
const DEFAULT_BATCH_SIZE = 24
const DEFAULT_EMBEDDING_DIM = 1536

export interface EmbeddingProgressResult {
  completedCount: number
  dimension: number
  error?: string
  aborted?: boolean
}

export interface EmbeddingBatchOptions {
  signal?: AbortSignal
  batchSize?: number
  onBatch?: (startIndex: number, vectors: Float32Array[]) => void | Promise<void>
}

export interface EmbeddingModelInfo {
  model: string
  estimatedDimension: number
}

export interface EmbeddingClient {
  embed(texts: string[], mode: EmbeddingMode, signal?: AbortSignal): Promise<Float32Array[] | null>
  isAvailable(mode: EmbeddingMode): boolean
  getUnavailableReason?(mode: EmbeddingMode): string | null
  getModelInfo?(): EmbeddingModelInfo
  embedWithProgress?(texts: string[], mode: EmbeddingMode, options?: EmbeddingBatchOptions): Promise<EmbeddingProgressResult>
}

export function estimateEmbeddingDimension(model: string): number {
  const lower = model.trim().toLowerCase()
  if (lower.includes('3-large') || lower.includes('large')) return 3072
  if (lower.includes('qwen3-embedding-8b') || lower.includes('8b')) return 4096
  if (lower.includes('bge-m3') || lower.includes('e5-large')) return 1024
  return DEFAULT_EMBEDDING_DIM
}

/**
 * Embedding provider wrapping Zipply's ChatService.embed() with batching,
 * L2 normalization, diagnostic unavailability reasons, and batch progress callbacks.
 */
export class EmbeddingProvider implements EmbeddingClient {
  constructor(private readonly getChatConfig?: () => ChatConfig) {}

  getModelInfo(): EmbeddingModelInfo {
    const config = this.safeGetConfig()
    const model = config?.embeddingModel?.trim() || DEFAULT_ROUTER_MODELS.embeddingModel
    return {
      model,
      estimatedDimension: estimateEmbeddingDimension(model)
    }
  }

  getUnavailableReason(mode: EmbeddingMode): string | null {
    if (mode === 'disabled') return null
    const config = this.safeGetConfig()
    if (!config) return 'Подключите аккаунт Zipply или настройте свой API.'
    if (config.authMode === 'zipply') {
      if (!config.embeddingModel?.trim()) {
        return 'Укажите модель векторизации в настройках.'
      }
      return null
    }
    if (config.apiMode === 'anthropic_messages') {
      return 'Формат Anthropic Messages не поддерживает API эмбеддингов — используется текстовый поиск по коду.'
    }
    const effectivePresetId = config.presetId ?? matchApiPresetByBaseUrl(config.baseUrl)
    const preset = getApiPreset(effectivePresetId)
    if (!preset.supportsEmbeddings) {
      return `Провайдер ${preset.label} не поддерживает API эмбеддингов — используется текстовый поиск по коду.`
    }
    if (!config.embeddingModel?.trim()) {
      return 'Укажите модель векторизации в настройках.'
    }
    if (!config.baseUrl?.trim()) {
      return 'Укажите Base URL сервера в настройках для API-векторизации.'
    }
    return null
  }

  isAvailable(mode: EmbeddingMode): boolean {
    if (mode === 'disabled') return false
    return this.getUnavailableReason(mode) === null
  }

  private safeGetConfig(): ChatConfig | null {
    try {
      return this.getChatConfig ? this.getChatConfig() : null
    } catch {
      return null
    }
  }

  async embedWithProgress(
    texts: string[],
    mode: EmbeddingMode,
    options: EmbeddingBatchOptions = {}
  ): Promise<EmbeddingProgressResult> {
    if (texts.length === 0) return { completedCount: 0, dimension: 0 }
    const unavailable = this.getUnavailableReason(mode)
    if (mode === 'disabled' || unavailable) {
      return { completedCount: 0, dimension: 0, error: unavailable ?? undefined }
    }
    const config = this.safeGetConfig()
    if (!config) {
      return { completedCount: 0, dimension: 0, error: 'Настройки роутера недоступны.' }
    }

    const batchSize = Math.max(1, Math.floor(options.batchSize ?? DEFAULT_BATCH_SIZE))
    let completedCount = 0
    let dimension = 0

    try {
      for (let i = 0; i < texts.length; i += batchSize) {
        if (options.signal?.aborted) {
          return { completedCount, dimension, aborted: true }
        }
        const batch = texts.slice(i, i + batchSize).map(t => t.slice(0, MAX_EMBED_CHARS))
        const vectors = await ChatService.embed(config, batch, options.signal)
        if (!Array.isArray(vectors) || vectors.length !== batch.length) {
          return { completedCount, dimension, error: 'Сервис векторизации вернул неполный ответ.' }
        }
        const normalized: Float32Array[] = []
        for (const vec of vectors) {
          if (!Array.isArray(vec) || vec.length === 0) {
            return { completedCount, dimension, error: 'Сервис векторизации вернул пустой вектор.' }
          }
          const normVec = normalizeVector(vec)
          if (!dimension) dimension = normVec.length
          normalized.push(normVec)
        }
        await options.onBatch?.(i, normalized)
        completedCount += normalized.length
      }
      return { completedCount, dimension }
    } catch (error) {
      if (options.signal?.aborted) {
        return { completedCount, dimension, aborted: true }
      }
      const message = error instanceof Error ? error.message : String(error)
      debugLogger.log('agent', 'code_context_embed_fallback', { reason: message })
      return { completedCount, dimension, error: message }
    }
  }

  async embed(texts: string[], mode: EmbeddingMode, signal?: AbortSignal): Promise<Float32Array[] | null> {
    if (texts.length === 0 || !this.isAvailable(mode)) return null
    const results: Float32Array[] = []
    const res = await this.embedWithProgress(texts, mode, {
      signal,
      onBatch: (_start, batch) => {
        results.push(...batch)
      }
    })
    if (res.error || res.aborted || results.length !== texts.length) {
      return null
    }
    return results
  }
}
