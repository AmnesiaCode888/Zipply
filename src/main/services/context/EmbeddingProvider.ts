import type { EmbeddingMode } from '../../../shared/codeContext'
import { ChatService, type ChatConfig } from '../../agent/services/ChatService'
import { debugLogger } from '../DebugLogger'
import { normalizeVector } from './VectorIndex'

const MAX_EMBED_CHARS = 2000
const DEFAULT_BATCH_SIZE = 24

export interface EmbeddingClient {
  embed(texts: string[], mode: EmbeddingMode, signal?: AbortSignal): Promise<Float32Array[] | null>
  isAvailable(mode: EmbeddingMode): boolean
}

/**
 * Embedding provider wrapping Zipply's ChatService.embed() with batching,
 * L2 normalization, and graceful fallback to BM25-only when offline/unconfigured.
 */
export class EmbeddingProvider implements EmbeddingClient {
  constructor(private readonly getChatConfig?: () => ChatConfig) {}

  isAvailable(mode: EmbeddingMode): boolean {
    if (mode === 'bm25-only') return false
    const config = this.safeGetConfig()
    if (!config) return false
    const hasModel = Boolean(config.embeddingModel?.trim() || config.model?.trim())
    const hasKey = Boolean(config.apiKey?.trim())
    const isCustom = config.router === 'custom' && Boolean(config.baseUrl?.trim())
    return hasModel && (hasKey || isCustom)
  }

  private safeGetConfig(): ChatConfig | null {
    try {
      return this.getChatConfig ? this.getChatConfig() : null
    } catch {
      return null
    }
  }

  async embed(texts: string[], mode: EmbeddingMode, signal?: AbortSignal): Promise<Float32Array[] | null> {
    if (texts.length === 0 || !this.isAvailable(mode)) return null
    const config = this.safeGetConfig()
    if (!config) return null

    try {
      const results: Float32Array[] = []
      for (let i = 0; i < texts.length; i += DEFAULT_BATCH_SIZE) {
        if (signal?.aborted) return null
        const batch = texts.slice(i, i + DEFAULT_BATCH_SIZE).map(t => t.slice(0, MAX_EMBED_CHARS))
        const vectors = await ChatService.embed(config, batch, signal)
        if (!Array.isArray(vectors) || vectors.length !== batch.length) {
          return null
        }
        for (const vec of vectors) {
          if (!Array.isArray(vec) || vec.length === 0) return null
          results.push(normalizeVector(vec))
        }
      }
      return results
    } catch (error) {
      debugLogger.log('agent', 'code_context_embed_fallback', {
        reason: error instanceof Error ? error.message : String(error)
      })
      return null
    }
  }
}
