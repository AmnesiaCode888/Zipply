export interface VectorHit {
  id: string
  score: number
}

/**
 * L2-normalizes a vector in place and returns a Float32Array.
 */
export function normalizeVector(values: readonly number[]): Float32Array {
  const out = new Float32Array(values.length)
  let sumSq = 0
  for (let i = 0; i < values.length; i++) {
    const v = Number.isFinite(values[i]) ? values[i] : 0
    out[i] = v
    sumSq += v * v
  }
  const norm = Math.sqrt(sumSq)
  if (norm > 0) {
    for (let i = 0; i < out.length; i++) {
      out[i] /= norm
    }
  }
  return out
}

export function serializeVector(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength)
}

export function deserializeVector(blob: Uint8Array): Float32Array {
  const copy = new Uint8Array(blob.byteLength)
  copy.set(blob)
  return new Float32Array(copy.buffer)
}

/**
 * In-memory cosine-similarity index over L2-normalized Float32Array embeddings.
 */
export class VectorIndex {
  private vectors = new Map<string, Float32Array>()
  private _dimension = 0

  get size(): number {
    return this.vectors.size
  }

  get dimension(): number {
    return this._dimension
  }

  clear(): void {
    this.vectors.clear()
    this._dimension = 0
  }

  remove(id: string): void {
    this.vectors.delete(id)
    if (this.vectors.size === 0) this._dimension = 0
  }

  upsert(id: string, vector: Float32Array): void {
    if (vector.length === 0) return
    if (this._dimension !== 0 && this._dimension !== vector.length) {
      // Embedding model dimension changed; clear incompatible vectors.
      this.vectors.clear()
    }
    this._dimension = vector.length
    this.vectors.set(id, vector)
  }

  has(id: string): boolean {
    return this.vectors.has(id)
  }

  search(queryVec: Float32Array, topK: number, allowedIds?: ReadonlySet<string>): VectorHit[] {
    if (this.vectors.size === 0 || queryVec.length === 0 || (this._dimension && queryVec.length !== this._dimension)) {
      return []
    }

    const hits: VectorHit[] = []
    for (const [id, vec] of this.vectors) {
      if (allowedIds && !allowedIds.has(id)) continue
      let dot = 0
      for (let i = 0; i < vec.length; i++) {
        dot += vec[i] * queryVec[i]
      }
      if (dot > 0) {
        hits.push({ id, score: dot })
      }
    }

    hits.sort((a, b) => b.score - a.score)
    return hits.slice(0, topK)
  }
}
