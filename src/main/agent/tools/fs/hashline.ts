const HASH_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

export type AnchorEditMode = 'replace' | 'insert_before' | 'insert_after' | 'delete'

export interface AnchorEditInput {
  start_anchor: string
  end_anchor?: string
  new_content?: string
  mode?: AnchorEditMode
}

export interface ParsedAnchor {
  line: number
  tag: string
}

/**
 * Computes a deterministic 2-character content tag for a single source line.
 */
export function computeLineHashTag(line: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < line.length; i++) {
    hash ^= line.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  const mixed = (hash ^ (hash >>> 16)) >>> 0
  const first = HASH_ALPHABET[mixed & 31]
  const second = HASH_ALPHABET[(mixed >>> 5) & 31]
  return `${first}${second}`
}

export function formatHashlinedLines(lines: readonly string[], startLine = 1, display = (line: string) => line): string[] {
  return lines.map((line, idx) => {
    const lineNum = startLine + idx
    return `${lineNum}#${computeLineHashTag(line)}|${display(line)}`
  })
}

export function parseLineAnchor(anchor: string): ParsedAnchor | null {
  if (typeof anchor !== 'string') return null
  const match = /^\s*(\d+)#([0-9A-Za-z]{2})(?:\|.*)?\s*$/u.exec(anchor)
  if (!match) return null
  const line = Number(match[1])
  if (!Number.isInteger(line) || line < 1) return null
  return { line, tag: match[2].toUpperCase() }
}

interface ResolvedAnchorEdit {
  index: number
  mode: AnchorEditMode
  startLine: number
  endLine: number
  sortPos: number
  spanStart: number
  spanEnd: number
  newLines: string[]
}

function formatLineContext(lines: readonly string[], centerLine: number): string {
  const from = Math.max(1, centerLine - 2)
  const to = Math.min(lines.length, centerLine + 2)
  const out: string[] = []
  for (let line = from; line <= to; line++) {
    out.push(`${line}#${computeLineHashTag(lines[line - 1])}|${lines[line - 1]}`)
  }
  return out.join('\n')
}

function validateAnchor(
  lines: readonly string[],
  rawAnchor: string,
  label: string
): { ok: true; line: number } | { ok: false; error: string } {
  const parsed = parseLineAnchor(rawAnchor)
  if (!parsed) {
    return {
      ok: false,
      error: `Ошибка: некорректный якорь ${label} '${rawAnchor}'. Ожидается формат 'НОМЕР#ТЕГ' (например, '12#K9').`
    }
  }
  if (lines.length === 0) {
    return {
      ok: false,
      error: `Ошибка: файл пуст (0 строк), якорь ${label} '${parsed.line}#${parsed.tag}' неприменим. Используйте write_file.`
    }
  }
  if (parsed.line > lines.length) {
    const tail = formatLineContext(lines, lines.length)
    return {
      ok: false,
      error: `Ошибка: якорь ${label} '${parsed.line}#${parsed.tag}' выходит за пределы файла (всего строк: ${lines.length}). Конец файла:\n${tail}`
    }
  }
  const actualLine = lines[parsed.line - 1]
  const actualTag = computeLineHashTag(actualLine)
  if (actualTag !== parsed.tag) {
    return {
      ok: false,
      error: `Ошибка: якорь ${label} '${parsed.line}#${parsed.tag}' устарел (ожидался '${parsed.line}#${actualTag}'). Актуальный фрагмент:\n${formatLineContext(lines, parsed.line)}`
    }
  }
  return { ok: true, line: parsed.line }
}

function normalizeReplacementLines(content: string | undefined): string[] {
  if (content === undefined) return []
  return content.replace(/\r\n/g, '\n').split('\n')
}

export function applyAnchorEdits(
  lines: string[],
  edits: readonly AnchorEditInput[]
): { ok: true; lines: string[]; applied: number } | { ok: false; error: string } {
  if (!Array.isArray(edits) || edits.length === 0) {
    return { ok: false, error: 'Ошибка: список anchor_edits не должен быть пустым.' }
  }

  const resolved: ResolvedAnchorEdit[] = []
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i]
    const mode: AnchorEditMode = edit.mode ?? 'replace'
    if (!['replace', 'insert_before', 'insert_after', 'delete'].includes(mode)) {
      return { ok: false, error: `Ошибка: неподдерживаемый режим правки '${String(edit.mode)}'.` }
    }

    const startRes = validateAnchor(lines, edit.start_anchor, 'start_anchor')
    if (!startRes.ok) return startRes

    let endLine = startRes.line
    if (edit.end_anchor !== undefined && edit.end_anchor.trim() !== '') {
      if (mode === 'insert_before' || mode === 'insert_after') {
        return { ok: false, error: `Ошибка: end_anchor недопустим для режима '${mode}'.` }
      }
      const endRes = validateAnchor(lines, edit.end_anchor, 'end_anchor')
      if (!endRes.ok) return endRes
      endLine = endRes.line
      if (endLine < startRes.line) {
        return { ok: false, error: `Ошибка: end_anchor (${endLine}) меньше start_anchor (${startRes.line}).` }
      }
    }

    if (mode !== 'delete' && typeof edit.new_content !== 'string') {
      return { ok: false, error: `Ошибка: для режима '${mode}' требуется строковое поле new_content.` }
    }

    const newLines = mode === 'delete' ? [] : normalizeReplacementLines(edit.new_content)
    const spanStart = mode === 'insert_before' ? startRes.line - 0.5
      : mode === 'insert_after' ? startRes.line + 0.5
      : startRes.line
    const spanEnd = mode === 'insert_before' || mode === 'insert_after' ? spanStart : endLine
    const sortPos = mode === 'insert_before' ? startRes.line - 0.5
      : mode === 'insert_after' ? startRes.line + 0.5
      : startRes.line

    resolved.push({
      index: i,
      mode,
      startLine: startRes.line,
      endLine,
      sortPos,
      spanStart,
      spanEnd,
      newLines
    })
  }

  // Detect overlapping anchor ranges before applying edits
  const asc = [...resolved].sort((a, b) => a.spanStart - b.spanStart || a.spanEnd - b.spanEnd)
  for (let i = 1; i < asc.length; i++) {
    const prev = asc[i - 1]
    const curr = asc[i]
    if (curr.spanStart <= prev.spanEnd) {
      return {
        ok: false,
        error: `Ошибка: диапазоны anchor_edits #${prev.index + 1} и #${curr.index + 1} пересекаются.`
      }
    }
  }

  // Apply from bottom to top so line indices never shift for earlier edits
  const desc = [...resolved].sort((a, b) => b.sortPos - a.sortPos)
  const nextLines = [...lines]
  for (const op of desc) {
    if (op.mode === 'insert_before') {
      nextLines.splice(op.startLine - 1, 0, ...op.newLines)
    } else if (op.mode === 'insert_after') {
      nextLines.splice(op.startLine, 0, ...op.newLines)
    } else if (op.mode === 'delete') {
      nextLines.splice(op.startLine - 1, op.endLine - op.startLine + 1)
    } else {
      nextLines.splice(op.startLine - 1, op.endLine - op.startLine + 1, ...op.newLines)
    }
  }

  return { ok: true, lines: nextLines, applied: desc.length }
}
