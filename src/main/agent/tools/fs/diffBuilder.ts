import { structuredPatch } from 'diff'

export interface DiffUiLine {
  type: 'ctx' | 'add' | 'del'
  oldLine?: number
  newLine?: number
  text: string
}

export interface DiffUiHunk {
  header: string
  lines: DiffUiLine[]
}

export interface DiffUiPayload {
  additions: number
  deletions: number
  hunks: DiffUiHunk[]
  truncated?: boolean
}

const MAX_UI_DIFF_LINES = 160
const MAX_UNIFIED_DIFF_CHARS = 12_000

function normalizeLf(value: string): string {
  return value.replace(/\r\n/g, '\n')
}

export function buildFileDiff(
  displayPath: string,
  before: string,
  after: string,
  contextLines = 3
): { unifiedDiff: string; summary: DiffUiPayload } | undefined {
  // Tokenizing a huge input is outside jsdiff's timeout.
  if (before.length + after.length > 2_000_000) return undefined
  try {
    return calculateDiff(displayPath, before, after, contextLines)
  } catch {
    // Producing a preview is optional. The edit may already be on disk.
    return undefined
  }
}

function calculateDiff(displayPath: string, before: string, after: string, contextLines: number) {
  const beforeLf = normalizeLf(before)
  const afterLf = normalizeLf(after)
  const patch = structuredPatch(displayPath, displayPath, beforeLf, afterLf, '', '', {
    context: contextLines, timeout: 35, maxEditLength: 1500
  })
  if (!patch) return undefined

  let additions = 0
  let deletions = 0
  let uiLinesCount = 0
  let truncated = false
  const uiHunks: DiffUiHunk[] = []
  const unifiedLines: string[] = [`--- a/${displayPath}`, `+++ b/${displayPath}`]

  for (const hunk of patch.hunks) {
    const header = `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`
    unifiedLines.push(header)

    let oldLine = hunk.oldStart
    let newLine = hunk.newStart
    const uiHunkLines: DiffUiLine[] = []

    for (const rawLine of hunk.lines) {
      unifiedLines.push(rawLine)
      const prefix = rawLine[0]
      const text = rawLine.slice(1)

      if (prefix === '+') {
        additions++
        if (uiLinesCount < MAX_UI_DIFF_LINES) {
          uiHunkLines.push({ type: 'add', newLine, text })
          uiLinesCount++
        } else {
          truncated = true
        }
        newLine++
      } else if (prefix === '-') {
        deletions++
        if (uiLinesCount < MAX_UI_DIFF_LINES) {
          uiHunkLines.push({ type: 'del', oldLine, text })
          uiLinesCount++
        } else {
          truncated = true
        }
        oldLine++
      } else if (prefix === ' ') {
        if (uiLinesCount < MAX_UI_DIFF_LINES) {
          uiHunkLines.push({ type: 'ctx', oldLine, newLine, text })
          uiLinesCount++
        } else {
          truncated = true
        }
        oldLine++
        newLine++
      }
    }

    if (uiHunkLines.length > 0) {
      uiHunks.push({ header, lines: uiHunkLines })
    }
  }

  let unifiedDiff = unifiedLines.join('\n')
  if (unifiedDiff.length > MAX_UNIFIED_DIFF_CHARS) {
    unifiedDiff = `${unifiedDiff.slice(0, MAX_UNIFIED_DIFF_CHARS - 60)}\n... [diff усечён до ${MAX_UNIFIED_DIFF_CHARS} символов]`
  }

  return {
    unifiedDiff,
    summary: {
      additions,
      deletions,
      hunks: uiHunks,
      ...(truncated ? { truncated: true } : {})
    }
  }
}
