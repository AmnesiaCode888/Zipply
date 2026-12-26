import { createHash } from 'crypto'
import * as fs from 'fs/promises'
import * as path from 'path'

export interface FileVersionStamp { path: string; size: number; sha256: string }
export interface CachedToolResult {
  resultStr: string
  isError: boolean
  data?: unknown
  images?: string[]
  fileVersions?: FileVersionStamp[]
}

export async function areFileVersionsFresh(stamps?: readonly FileVersionStamp[]): Promise<boolean> {
  if (!stamps?.length) return true
  for (const stamp of stamps) {
    try {
      const current = await fs.stat(stamp.path)
      if (!current.isFile() || current.size !== stamp.size) return false
      const bytes = await fs.readFile(stamp.path)
      if (bytes.length !== stamp.size || createHash('sha256').update(bytes).digest('hex') !== stamp.sha256) return false
    } catch { return false }
  }
  return true
}

export function invalidateToolCache(cache: Map<string, CachedToolResult>, targets: string[], all: boolean): void {
  if (all || targets.length === 0) { cache.clear(); return }
  const touched = new Set(targets.map(p => process.platform === 'win32' ? path.normalize(p).toLowerCase() : path.normalize(p)))
  for (const [key, entry] of cache) {
    if (!entry.fileVersions?.length || entry.fileVersions.some(v => touched.has(process.platform === 'win32' ? path.normalize(v.path).toLowerCase() : path.normalize(v.path)))) cache.delete(key)
  }
}
