import type { CodeEdgeRecord } from './GraphExtractor'
import { Bm25Index, type Bm25SearchFilters } from './Bm25Index'
import { VectorIndex } from './VectorIndex'
import type { StoredChunkRow } from './WorkspaceContextDb'

export interface RankedChunkHit {
  chunk: StoredChunkRow
  score: number
  source: 'hybrid' | 'bm25' | 'vector' | 'graph'
  viaEdge?: string
}

export interface HybridSearchOptions {
  query: string
  queryVector?: Float32Array | null
  limit: number
  filters?: Bm25SearchFilters
  includeGraph?: boolean
  graphDepth?: 1 | 2
}

const RRF_K = 60

/**
 * Combines BM25 keyword retrieval and Vector similarity via Reciprocal Rank Fusion (RRF),
 * then expands top hits through the import/call dependency graph.
 */
export class HybridRetriever {
  constructor(
    private readonly bm25: Bm25Index,
    private readonly vectorIndex: VectorIndex,
    private readonly chunksById: ReadonlyMap<string, StoredChunkRow>,
    private readonly edges: readonly CodeEdgeRecord[]
  ) {}

  search(options: HybridSearchOptions): RankedChunkHit[] {
    const candidateLimit = Math.max(options.limit * 3, 24)
    const bm25Hits = this.bm25.search(options.query, candidateLimit, options.filters)

    let allowedIds: Set<string> | undefined
    if (options.filters?.pathPrefix || options.filters?.language || options.filters?.kind) {
      allowedIds = new Set<string>()
      const prefix = options.filters.pathPrefix?.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '')
      for (const [id, chunk] of this.chunksById) {
        if (prefix && chunk.filePath !== prefix && !chunk.filePath.startsWith(`${prefix}/`)) continue
        if (options.filters.language && !chunk.filePath.endsWith(`.${options.filters.language}`)) {
          // Allow language name or extension match
          if (!this.matchesLanguage(chunk.filePath, options.filters.language)) continue
        }
        if (options.filters.kind && chunk.kind !== options.filters.kind) continue
        allowedIds.add(id)
      }
    }

    const vectorHits = options.queryVector && this.vectorIndex.size > 0
      ? this.vectorIndex.search(options.queryVector, candidateLimit, allowedIds)
      : []

    const scores = new Map<string, { score: number; hasBm25: boolean; hasVec: boolean }>()

    bm25Hits.forEach((hit, idx) => {
      const rrf = 1 / (RRF_K + idx + 1)
      const prev = scores.get(hit.id) ?? { score: 0, hasBm25: false, hasVec: false }
      prev.score += rrf
      prev.hasBm25 = true
      scores.set(hit.id, prev)
    })

    vectorHits.forEach((hit, idx) => {
      const rrf = 1 / (RRF_K + idx + 1)
      const prev = scores.get(hit.id) ?? { score: 0, hasBm25: false, hasVec: false }
      prev.score += rrf
      prev.hasVec = true
      scores.set(hit.id, prev)
    })

    const primary: RankedChunkHit[] = []
    for (const [id, info] of scores) {
      const chunk = this.chunksById.get(id)
      if (!chunk) continue
      const source = info.hasBm25 && info.hasVec ? 'hybrid' : info.hasVec ? 'vector' : 'bm25'
      primary.push({ chunk, score: info.score, source })
    }
    primary.sort((a, b) => b.score - a.score)

    const topPrimary = primary.slice(0, options.limit)
    if (options.includeGraph === false || topPrimary.length === 0 || this.edges.length === 0) {
      return topPrimary
    }

    const seen = new Set(topPrimary.map(h => h.chunk.id))
    const expanded: RankedChunkHit[] = [...topPrimary]
    const maxGraphAdditions = Math.max(2, Math.floor(options.limit / 2))
    const depth = options.graphDepth ?? 1

    let frontier = topPrimary.map(h => ({ id: h.chunk.id, baseScore: h.score }))
    let added = 0

    for (let hop = 0; hop < depth && added < maxGraphAdditions; hop++) {
      const nextFrontier: Array<{ id: string; baseScore: number }> = []
      for (const node of frontier) {
        if (added >= maxGraphAdditions) break
        for (const edge of this.edges) {
          if (added >= maxGraphAdditions) break
          let neighborId: string | null = null
          let via = ''
          if (edge.sourceChunkId === node.id && edge.targetChunkId) {
            neighborId = edge.targetChunkId
            via = `${edge.edgeType} -> ${edge.targetSymbol || edge.targetPath}`
          } else if (edge.targetChunkId === node.id) {
            neighborId = edge.sourceChunkId
            via = `${edge.edgeType} <- ${edge.targetSymbol || edge.targetPath}`
          }
          if (!neighborId || seen.has(neighborId)) continue
          const neighborChunk = this.chunksById.get(neighborId)
          if (!neighborChunk) continue
          seen.add(neighborId)
          const graphScore = node.baseScore * 0.45 * edge.weight
          expanded.push({ chunk: neighborChunk, score: graphScore, source: 'graph', viaEdge: via })
          nextFrontier.push({ id: neighborId, baseScore: graphScore })
          added++
        }
      }
      frontier = nextFrontier
    }

    return expanded
  }

  relatedToTarget(
    target: string,
    depth: 1 | 2 = 1,
    direction: 'both' | 'imports' | 'imported_by' | 'calls' | 'called_by' = 'both',
    limit = 12
  ): RankedChunkHit[] {
    const trimmed = target.trim()
    if (!trimmed) return []

    const seedIds: string[] = []
    const direct = this.chunksById.get(trimmed)
    if (direct) {
      seedIds.push(direct.id)
    } else {
      const normalizedPath = trimmed.replace(/\\/g, '/').replace(/^\.\/+/, '')
      for (const [id, chunk] of this.chunksById) {
        if (chunk.filePath === normalizedPath || chunk.symbolName === trimmed) {
          seedIds.push(id)
        }
      }
    }

    if (seedIds.length === 0) return []
    const seen = new Set<string>(seedIds)
    const results: RankedChunkHit[] = []
    let frontier = [...seedIds]

    for (let hop = 0; hop < depth && results.length < limit; hop++) {
      const nextFrontier: string[] = []
      for (const curId of frontier) {
        for (const edge of this.edges) {
          if (results.length >= limit) break
          const matchOut =
            (direction === 'both' || direction === 'imports' || direction === 'calls') &&
            edge.sourceChunkId === curId &&
            edge.targetChunkId &&
            (direction === 'both' || (direction === 'imports' && edge.edgeType === 'import') || (direction === 'calls' && edge.edgeType === 'call'))

          const matchIn =
            (direction === 'both' || direction === 'imported_by' || direction === 'called_by') &&
            edge.targetChunkId === curId &&
            (direction === 'both' || (direction === 'imported_by' && edge.edgeType === 'import') || (direction === 'called_by' && edge.edgeType === 'call'))

          const neighborId = matchOut ? edge.targetChunkId : matchIn ? edge.sourceChunkId : null
          if (!neighborId || seen.has(neighborId)) continue
          const neighborChunk = this.chunksById.get(neighborId)
          if (!neighborChunk) continue

          seen.add(neighborId)
          results.push({
            chunk: neighborChunk,
            score: edge.weight / (hop + 1),
            source: 'graph',
            viaEdge: matchOut
              ? `${edge.edgeType} -> ${edge.targetSymbol || edge.targetPath}`
              : `${edge.edgeType} <- ${edge.targetSymbol || edge.targetPath}`
          })
          nextFrontier.push(neighborId)
        }
      }
      frontier = nextFrontier
    }

    return results
  }

  private matchesLanguage(filePath: string, language: string): boolean {
    const lang = language.toLowerCase()
    const ext = filePath.split('.').pop()?.toLowerCase() ?? ''
    if (lang === ext) return true
    if (lang === 'typescript') return ext === 'ts' || ext === 'tsx' || ext === 'mts' || ext === 'cts'
    if (lang === 'javascript') return ext === 'js' || ext === 'jsx' || ext === 'mjs' || ext === 'cjs'
    if (lang === 'python') return ext === 'py'
    return false
  }
}
