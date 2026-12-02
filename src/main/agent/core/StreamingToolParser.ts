import { diffLines } from 'diff'

export interface ExtractedJsonField {
  value: string
  complete: boolean
}

export interface StreamingToolPreview {
  targetPath?: string
  previewContent?: string
  additions?: number
  deletions?: number
}

const TARGET_KEY_PRIORITY = ['path', 'filePath', 'file_path', 'filepath', 'filename', 'file', 'target_path', 'command', 'pattern', 'query', 'url']

function readJsonStringAt(src: string, openQuoteIdx: number): { value: string; complete: boolean; endIdx: number } {
  let out = ''
  let i = openQuoteIdx + 1
  while (i < src.length) {
    const ch = src[i]
    if (ch === '"') {
      return { value: out, complete: true, endIdx: i + 1 }
    }
    if (ch === '\\') {
      if (i + 1 >= src.length) break
      const esc = src[i + 1]
      if (esc === 'n') out += '\n'
      else if (esc === 'r') out += '\r'
      else if (esc === 't') out += '\t'
      else if (esc === 'b') out += '\b'
      else if (esc === 'f') out += '\f'
      else if (esc === '"' || esc === '\\' || esc === '/') out += esc
      else if (esc === 'u') {
        if (i + 5 < src.length) {
          const hex = src.slice(i + 2, i + 6)
          const code = Number.parseInt(hex, 16)
          if (Number.isFinite(code)) {
            out += String.fromCharCode(code)
            i += 6
            continue
          }
        }
        break
      } else {
        out += esc
      }
      i += 2
      continue
    }
    out += ch
    i++
  }
  return { value: out, complete: false, endIdx: src.length }
}

/**
 * Parses top-level string fields (and `edits[]` entries) from a partial or complete JSON object string
 * without requiring closing braces or quotes.
 */
export function extractPartialJsonFields(rawJson: string): {
  topStrings: Record<string, ExtractedJsonField>
  pathsFirst?: ExtractedJsonField
  edits: Array<{ oldStr?: ExtractedJsonField; newStr?: ExtractedJsonField }>
  jsonComplete: boolean
} {
  const topStrings: Record<string, ExtractedJsonField> = {}
  let pathsFirst: ExtractedJsonField | undefined
  const edits: Array<{ oldStr?: ExtractedJsonField; newStr?: ExtractedJsonField }> = []

  const trimmed = rawJson.trimStart()
  if (!trimmed.startsWith('{')) {
    return { topStrings, pathsFirst, edits, jsonComplete: false }
  }

  let depth = 0
  let inArrayKey = ''
  let expectKey = false
  let pendingKey: string | null = null
  let currentEditObj: { oldStr?: ExtractedJsonField; newStr?: ExtractedJsonField } | null = null
  let jsonComplete = false

  let i = 0
  while (i < trimmed.length) {
    const ch = trimmed[i]
    if (/\s/u.test(ch)) {
      i++
      continue
    }

    if (ch === '{') {
      depth++
      if (depth === 1) {
        expectKey = true
        pendingKey = null
      } else if (depth === 2 && inArrayKey === 'edits') {
        expectKey = true
        pendingKey = null
        currentEditObj = {}
        edits.push(currentEditObj)
      }
      i++
      continue
    }

    if (ch === '}') {
      if (depth === 2 && inArrayKey === 'edits') {
        currentEditObj = null
      }
      depth = Math.max(0, depth - 1)
      expectKey = false
      pendingKey = null
      if (depth === 0) {
        jsonComplete = true
        break
      }
      i++
      continue
    }

    if (ch === '[') {
      if (depth === 1 && pendingKey) {
        inArrayKey = pendingKey
        pendingKey = null
      }
      depth++
      i++
      continue
    }

    if (ch === ']') {
      depth = Math.max(0, depth - 1)
      if (depth === 1) inArrayKey = ''
      i++
      continue
    }

    if (ch === ',') {
      if (depth === 1 || (depth === 2 && inArrayKey === 'edits')) {
        expectKey = true
        pendingKey = null
      }
      i++
      continue
    }

    if (ch === ':') {
      expectKey = false
      i++
      continue
    }

    if (ch === '"') {
      const parsed = readJsonStringAt(trimmed, i)
      if (depth === 1) {
        if (expectKey && parsed.complete) {
          pendingKey = parsed.value
          expectKey = false
        } else if (pendingKey) {
          topStrings[pendingKey] = { value: parsed.value, complete: parsed.complete }
          pendingKey = null
        }
      } else if (depth === 2 && inArrayKey === 'paths' && !pathsFirst) {
        pathsFirst = { value: parsed.value, complete: parsed.complete }
      } else if (depth === 2 && inArrayKey === 'edits' && currentEditObj) {
        if (expectKey && parsed.complete) {
          pendingKey = parsed.value
          expectKey = false
        } else if (pendingKey === 'old_string' || pendingKey === 'oldText') {
          currentEditObj.oldStr = { value: parsed.value, complete: parsed.complete }
          pendingKey = null
        } else if (pendingKey === 'new_string' || pendingKey === 'newText') {
          currentEditObj.newStr = { value: parsed.value, complete: parsed.complete }
          pendingKey = null
        } else {
          pendingKey = null
        }
      }
      i = parsed.endIdx
      continue
    }

    i++
  }

  return { topStrings, pathsFirst, edits, jsonComplete }
}

function countLines(text: string): number {
  if (!text) return 0
  const normalized = text.replace(/\r\n/g, '\n')
  const trimmed = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized
  return trimmed ? trimmed.split('\n').length : 0
}

function countDiff(before: string, after: string, streamingIncompleteAfter: boolean): { additions: number; deletions: number } {
  const beforeLf = before.replace(/\r\n/g, '\n')
  const afterLf = after.replace(/\r\n/g, '\n')
  const parts = diffLines(beforeLf, afterLf)
  let additions = 0
  let deletions = 0
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    const count = part.count ?? countLines(part.value)
    if (part.added) {
      additions += count
    } else if (part.removed) {
      // While the replacement text is still streaming, ignore an unmatched trailing old tail
      // so lines that simply have not arrived yet are not shown as deletions.
      // Note: diffLines emits the removed chunk immediately before the added chunk at the end.
      const isTrailingUnmatchedTail = streamingIncompleteAfter && (
        i === parts.length - 1
        || (i === parts.length - 2 && Boolean(parts[i + 1]?.added))
      )
      if (!isTrailingUnmatchedTail) {
        deletions += count
      }
    }
  }
  return { additions, deletions }
}

function computeEditDiffAndPreview(
  baseline: string | undefined,
  edits: Array<{ oldStr?: ExtractedJsonField; newStr?: ExtractedJsonField }>,
  jsonComplete: boolean
): { additions: number; deletions: number; previewContent?: string } {
  let totalAdd = 0
  let totalDel = 0
  let preview = baseline

  for (const edit of edits) {
    const oldVal = edit.oldStr?.value ?? ''
    const newVal = edit.newStr?.value ?? ''
    const newIncomplete = !jsonComplete && !(edit.newStr?.complete ?? false)

    if (oldVal || newVal) {
      const stats = countDiff(oldVal, newVal, newIncomplete && Boolean(oldVal))
      totalAdd += stats.additions
      totalDel += stats.deletions
    }

    if (preview !== undefined && edit.oldStr?.complete && oldVal) {
      const idx = preview.indexOf(oldVal)
      if (idx !== -1) {
        preview = preview.slice(0, idx) + newVal + preview.slice(idx + oldVal.length)
      }
    } else if (preview === undefined && newVal) {
      preview = preview === undefined ? newVal : `${preview}\n${newVal}`
    }
  }

  return {
    additions: totalAdd,
    deletions: totalDel,
    ...(preview !== undefined ? { previewContent: preview } : {})
  }
}

export function buildStreamingToolPreview(
  toolName: string,
  fullArgs: string,
  baselineContent?: string
): StreamingToolPreview {
  const { topStrings, pathsFirst, edits, jsonComplete } = extractPartialJsonFields(fullArgs)

  let targetPath: string | undefined
  for (const key of TARGET_KEY_PRIORITY) {
    const candidate = topStrings[key]?.value.trim()
    if (candidate) {
      targetPath = candidate
      break
    }
  }
  if (!targetPath && pathsFirst?.value.trim()) {
    targetPath = pathsFirst.value.trim()
  }

  if (toolName === 'write_file') {
    const contentField = topStrings.content
    if (!contentField) {
      return targetPath ? { targetPath } : {}
    }
    const streamed = contentField.value
    const contentDone = jsonComplete || contentField.complete
    let additions = 0
    let deletions = 0
    if (baselineContent !== undefined && baselineContent.length > 0) {
      if (contentDone) {
        const stats = countDiff(baselineContent, streamed, false)
        additions = stats.additions
        deletions = stats.deletions
      } else {
        const baseLines = baselineContent.replace(/\r\n/g, '\n').split('\n')
        const previewLineCount = Math.max(1, countLines(streamed))
        const comparablePrefix = baseLines.slice(0, Math.min(baseLines.length, previewLineCount)).join('\n')
        const stats = countDiff(comparablePrefix, streamed, true)
        additions = stats.additions
        deletions = stats.deletions
      }
    } else {
      additions = countLines(streamed)
      deletions = 0
    }
    return {
      ...(targetPath ? { targetPath } : {}),
      previewContent: streamed,
      additions,
      deletions
    }
  }

  if (toolName === 'edit_file') {
    const pairList = [...edits]
    if (topStrings.old_string || topStrings.new_string) {
      pairList.unshift({ oldStr: topStrings.old_string, newStr: topStrings.new_string })
    }
    if (pairList.length === 0 && topStrings.content) {
      const streamed = topStrings.content.value
      const stats = baselineContent !== undefined
        ? countDiff(baselineContent, streamed, !jsonComplete && !topStrings.content.complete)
        : { additions: countLines(streamed), deletions: 0 }
      return {
        ...(targetPath ? { targetPath } : {}),
        previewContent: streamed,
        additions: stats.additions,
        deletions: stats.deletions
      }
    }
    if (pairList.length > 0) {
      const computed = computeEditDiffAndPreview(baselineContent, pairList, jsonComplete)
      return {
        ...(targetPath ? { targetPath } : {}),
        ...(computed.previewContent !== undefined ? { previewContent: computed.previewContent } : {}),
        additions: computed.additions,
        deletions: computed.deletions
      }
    }
  }

  return targetPath ? { targetPath } : {}
}
