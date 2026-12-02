export interface Bm25Document {
  id: string
  filePath: string
  symbolName: string
  signature: string
  content: string
  language?: string
  kind?: string
}

export interface Bm25SearchFilters {
  pathPrefix?: string
  language?: string
  kind?: string
}

export interface Bm25Hit {
  id: string
  score: number
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'are', 'was', 'were',
  'const', 'let', 'var', 'return', 'true', 'false', 'null', 'undefined', 'void', 'import', 'export'
])

/**
 * Code-aware tokenizer splitting identifiers on camelCase, snake_case, and path separators.
 */
export function tokenizeCodeText(text: string): string[] {
  if (!text) return []
  const tokens: string[] = []
  const rawParts = text.split(/[^A-Za-z0-9_\u0400-\u04FF]+/)
  for (const part of rawParts) {
    if (!part) continue
    const lowerFull = part.toLowerCase()
    if (lowerFull.length >= 2 && !STOP_WORDS.has(lowerFull)) {
      tokens.push(lowerFull)
    }

    // Split camelCase / PascalCase / snake_case into sub-tokens
    const subParts = part
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .split(/[_\s]+/)

    if (subParts.length > 1) {
      for (const sub of subParts) {
        const lowerSub = sub.toLowerCase()
        if (lowerSub.length >= 2 && lowerSub !== lowerFull && !STOP_WORDS.has(lowerSub)) {
          tokens.push(lowerSub)
        }
      }
    }
  }
  return tokens
}

interface StoredDoc {
  doc: Bm25Document
  termFreqs: Map<string, number>
  length: number
}

/**
 * Fast in-memory BM25 index with code-aware tokenization and symbol/path boosting.
 */
export class Bm25Index {
  private readonly k1 = 1.5
  private readonly b = 0.75
  private docs = new Map<string, StoredDoc>()
  private docFreq = new Map<string, number>()
  private totalLength = 0

  get size(): number {
    return this.docs.size
  }

  clear(): void {
    this.docs.clear()
    this.docFreq.clear()
    this.totalLength = 0
  }

  remove(id: string): void {
    const existing = this.docs.get(id)
    if (!existing) return
    for (const term of existing.termFreqs.keys()) {
      const next = (this.docFreq.get(term) ?? 1) - 1
      if (next <= 0) this.docFreq.delete(term)
      else this.docFreq.set(term, next)
    }
    this.totalLength -= existing.length
    this.docs.delete(id)
  }

  removeByFile(filePath: string): void {
    for (const [id, stored] of this.docs) {
      if (stored.doc.filePath === filePath) {
        this.remove(id)
      }
    }
  }

  upsert(doc: Bm25Document): void {
    if (this.docs.has(doc.id)) {
      this.remove(doc.id)
    }

    const termFreqs = new Map<string, number>()
    let length = 0
    const addTokens = (tokens: string[], weight: number): void => {
      for (const t of tokens) {
        termFreqs.set(t, (termFreqs.get(t) ?? 0) + weight)
        length += weight
      }
    }

    addTokens(tokenizeCodeText(doc.symbolName), 3)
    addTokens(tokenizeCodeText(doc.filePath), 2)
    addTokens(tokenizeCodeText(doc.signature), 1.5)
    addTokens(tokenizeCodeText(doc.content), 1)

    for (const term of termFreqs.keys()) {
      this.docFreq.set(term, (this.docFreq.get(term) ?? 0) + 1)
    }
    this.totalLength += length
    this.docs.set(doc.id, { doc, termFreqs, length })
  }

  search(query: string, topK: number, filters?: Bm25SearchFilters): Bm25Hit[] {
    const queryTokens = Array.from(new Set(tokenizeCodeText(query)))
    if (queryTokens.length === 0 || this.docs.size === 0) return []

    const n = this.docs.size
    const avgDl = this.totalLength / Math.max(1, n)
    const normalizedPrefix = filters?.pathPrefix?.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '')

    const hits: Bm25Hit[] = []
    for (const [id, stored] of this.docs) {
      if (normalizedPrefix && stored.doc.filePath !== normalizedPrefix && !stored.doc.filePath.startsWith(`${normalizedPrefix}/`)) {
        continue
      }
      if (filters?.language && stored.doc.language !== filters.language) continue
      if (filters?.kind && stored.doc.kind !== filters.kind) continue

      let score = 0
      for (const term of queryTokens) {
        const tf = stored.termFreqs.get(term)
        if (!tf) continue
        const df = this.docFreq.get(term) ?? 0
        const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5))
        const denom = tf + this.k1 * (1 - this.b + this.b * (stored.length / avgDl))
        score += idf * ((tf * (this.k1 + 1)) / denom)
      }
      if (score > 0) {
        hits.push({ id, score })
      }
    }

    hits.sort((a, b) => b.score - a.score)
    return hits.slice(0, topK)
  }
}
