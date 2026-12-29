import type { DiffHunk, DiffHunkLine } from '../../../shared/workspaceChanges'

export type ReplyChange = {
  status: 'added' | 'deleted' | 'modified' | 'renamed'
  path: string
  oldPath?: string
}
export type ReplyPatch = { hunks: DiffHunk[]; truncated?: boolean }

// File text belongs to the live view only. Persist paths, status and counts, never
// a second copy of possibly sensitive source text in chat metadata.
const previews = new WeakMap<HTMLElement, ReplyPatch>()
export const replyPatch = (row: HTMLElement): ReplyPatch | undefined => previews.get(row)

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object'
const path = (v: unknown): v is string => typeof v === 'string' && v.length <= 32768 && Boolean(v.trim()) &&
  !/[\u0000\r\n*?]/.test(v) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(v)

export function replyChange(value: unknown): ReplyChange | undefined {
  if (!object(value) || !path(value.path)) return
  const { status, oldPath } = value
  if (status !== 'added' && status !== 'modified' && status !== 'deleted' && status !== 'renamed') return
  return { path: value.path, status, ...(path(oldPath) ? { oldPath } : {}) }
}

export function changeForResult(toolName: string, value: unknown): ReplyChange | undefined {
  if (!object(value) || value.changed === false || !path(value.filePath) ||
      !['edit_file', 'write_file', 'delete_file', 'move_file'].includes(toolName)) return
  const status = toolName === 'delete_file' ? 'deleted' : toolName === 'move_file' ? 'renamed'
    : value.isNewFile === true ? 'added' : 'modified'
  return replyChange({ path: value.filePath, oldPath: value.sourcePath, status })
}

const lineNumber = (n: unknown): number | undefined =>
  typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : undefined

/** The UI payload has a different line schema from Git. Read only the bounded
 * preview sent by the tool. A later Git snapshot is not this particular edit. */
export function capturePatch(row: HTMLElement, value: unknown): void {
  if (!object(value) || !Array.isArray(value.hunks)) return
  let truncated = Boolean(value.truncated)
  let remaining = 65536
  let count = 0
  const hunks: DiffHunk[] = []
  for (const raw of value.hunks.slice(0, 160)) {
    if (!object(raw) || !Array.isArray(raw.lines)) continue
    const lines: DiffHunkLine[] = []
    for (const line of raw.lines.slice(0, 160)) {
      if (!object(line) || typeof line.text !== 'string') continue
      const type = line.type === 'ctx' ? 'context' : line.type
      if (type !== 'add' && type !== 'del' && type !== 'context') continue
      if (++count > 160 || remaining <= 0) { truncated = true; break }
      const text = line.text.slice(0, Math.min(remaining, 4096))
      truncated ||= text.length < line.text.length
      remaining -= text.length
      lines.push({ type, text, oldLine: lineNumber(line.oldLine), newLine: lineNumber(line.newLine) })
    }
    if (!lines.length) continue
    const index = hunks.length
    hunks.push({
      id: String(index), index, lines, header: typeof raw.header === 'string' ? raw.header.slice(0, 160) : '',
      oldStart: lines.find(line => line.oldLine)?.oldLine ?? 0,
      newStart: lines.find(line => line.newLine)?.newLine ?? 0,
      oldLines: lines.filter(line => line.type !== 'add').length,
      newLines: lines.filter(line => line.type !== 'del').length
    })
    if (count > 160 || remaining <= 0) break
  }
  if (hunks.length) previews.set(row, { hunks, truncated })
}

export function requestReplyComparison(row: HTMLElement): void {
  if (!row.isConnected || !row.closest('.chat-messages') || !row.hasAttribute('data-reply-edit')) return
  window.dispatchEvent(new CustomEvent('zipply:reply-changes', { detail: row }))
}
