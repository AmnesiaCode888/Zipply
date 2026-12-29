import * as fs from 'node:fs/promises'
import type { Blackboard } from '../core/Blackboard'
import { ToolBase, type ToolExecutionPolicy, type ToolResult } from '../core/ToolBase'
import { parseToolArgs, resolveAndInspectPath } from './fs/fsShared'

const MAX_FILES = 64
const MAX_TERMS = 16
const MAX_BYTES = 8 * 1024 * 1024
const MAX_FILE = 1024 * 1024

function strings(value: unknown, limit: number, length: number): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= limit &&
    value.every(s => typeof s === 'string' && s.trim() && s.length <= length && !/[\n\r\0]/.test(s)) &&
    new Set(value).size === value.length
}

/** One bounded read per file. No evaluation, regex, code, snippets or write preconditions. */
export class AggregateMatchesTool extends ToolBase {
  get name() { return 'aggregate_matches' }
  get description() {
    return 'Count lines and files containing each literal (case sensitive) across workspace UTF-8 files. Up to 1 MiB per file, 8 MiB total. Inspect skipped files separately.'
  }
  get parameters() {
    return {
      paths: { type: 'array', required: true, minItems: 1, maxItems: MAX_FILES, items: { type: 'string' } },
      terms: { type: 'array', required: true, minItems: 1, maxItems: MAX_TERMS, items: { type: 'string' } }
    }
  }
  getExecutionPolicy(): ToolExecutionPolicy {
    return { domain: 'read', mutates: false, parallelSafe: true, cacheable: false }
  }
  getTargetPaths(args: Record<string, unknown>) {
    return strings(args.paths, MAX_FILES, 512)
      ? args.paths.map(path => ({ path, isFile: true, isMutation: false })) : []
  }
  validate(json: string): string | null {
    const args = parseToolArgs(json)
    return strings(args?.paths, MAX_FILES, 512) && strings(args?.terms, MAX_TERMS, 128)
      ? null : 'Specify 1–64 unique workspace paths and 1–16 distinct nonempty single-line literals.'
  }
  async execute(json: string, board: Blackboard, signal?: AbortSignal): Promise<ToolResult> {
    const invalid = this.validate(json)
    if (invalid) return { error: true, formattedContent: invalid }
    const { paths, terms } = JSON.parse(json) as { paths: string[]; terms: string[] }
    const counts = terms.map(term => ({ term, lines: 0, files: 0 }))
    const skipped: Array<{ index: number; reason: string }> = []
    const seen = new Set<string>()
    let bytes = 0
    let scanned = 0
    for (const [index, raw] of paths.entries()) {
      signal?.throwIfAborted()
      const skip = (reason: string) => skipped.push({ index, reason })
      try {
        const file = await resolveAndInspectPath(board, raw)
        if (file.external) { skip('external'); continue }
        // Adjacent NTFS file IDs can round to the same JS number.
        const stat = await fs.stat(file.actualPath, { bigint: true })
        const id = stat.ino ? stat.dev + ':' + stat.ino : file.actualPath
        if (!stat.isFile() || seen.has(id)) { skip('duplicate_or_not_file'); continue }
        if (stat.size > MAX_FILE || stat.size > MAX_BYTES - bytes) { skip('size_limit'); continue }
        const size = Number(stat.size)
        const handle = await fs.open(file.actualPath, 'r')
        let text: string
        try {
          const current = await handle.stat({ bigint: true })
          if (current.dev !== stat.dev || current.ino !== stat.ino || current.size !== stat.size) {
            skip('changed'); continue
          }
          bytes += size
          const buffer = Buffer.alloc(size)
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
          if (bytesRead !== size || (await handle.stat({ bigint: true })).mtimeNs !== stat.mtimeNs) { skip('changed'); continue }
          if (buffer.includes(0)) { skip('binary'); continue }
          text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
        } finally { await handle.close() }
        seen.add(id)
        scanned++
        const lines = text.split('\n')
        for (const item of counts) {
          const before = item.lines
          for (const line of lines) if (line.includes(item.term)) item.lines++
          if (item.lines !== before) item.files++
        }
      } catch {
        signal?.throwIfAborted()
        skip('unreadable_or_non_utf8')
      }
    }
    const data = { scanned, bytes, counts, partial: skipped.length > 0, skipped, indexBase: 0 }
    return { success: scanned > 0, error: !scanned, formattedContent: JSON.stringify(data), data }
  }
}
