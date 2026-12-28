export type CsvDelimiter = 'auto' | ',' | ';' | '\t' | '|'
export type ResolvedCsvDelimiter = ',' | ';' | '\t' | '|'

export interface ParsedCsvTable {
  delimiter: ResolvedCsvDelimiter
  rows: string[][]
  maxCols: number
}

const CANDIDATE_DELIMITERS: readonly ResolvedCsvDelimiter[] = [',', ';', '\t', '|']

export function detectCsvDelimiter(sample: string): ResolvedCsvDelimiter {
  const clean = sample.charCodeAt(0) === 0xfeff ? sample.slice(1) : sample
  const lines: string[] = []
  let inQuotes = false
  let start = 0
  for (let i = 0; i < clean.length && lines.length < 15; i++) {
    const ch = clean[i]
    if (ch === '"') {
      inQuotes = !inQuotes
    } else if (!inQuotes && (ch === '\n' || ch === '\r')) {
      const line = clean.slice(start, i)
      if (line.trim().length > 0) lines.push(line)
      if (ch === '\r' && clean[i + 1] === '\n') i++
      start = i + 1
    }
  }
  if (lines.length < 15 && start < clean.length) {
    const tail = clean.slice(start)
    if (tail.trim().length > 0) lines.push(tail)
  }

  if (lines.length === 0) return ','

  let bestDelim: ResolvedCsvDelimiter = ','
  let bestScore = -1

  for (const delim of CANDIDATE_DELIMITERS) {
    const counts: number[] = []
    let total = 0
    for (const line of lines) {
      let count = 0
      let q = false
      for (let i = 0; i < line.length; i++) {
        const ch = line[i]
        if (ch === '"') {
          if (q && line[i + 1] === '"') {
            i++
          } else {
            q = !q
          }
        } else if (!q && ch === delim) {
          count++
        }
      }
      counts.push(count)
      total += count
    }

    if (total === 0) continue

    const first = counts[0]
    const allPositiveAndConsistent = first > 0 && counts.every(c => c === first)
    const score = (allPositiveAndConsistent ? 1000 : 0) + total
    if (score > bestScore) {
      bestScore = score
      bestDelim = delim
    }
  }

  return bestDelim
}

export function parseCsvText(
  text: string,
  delimiter: CsvDelimiter = 'auto',
  maxRows?: number
): ParsedCsvTable {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const resolved: ResolvedCsvDelimiter = delimiter === 'auto'
    ? detectCsvDelimiter(clean.slice(0, 8192))
    : delimiter

  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  let startedField = false
  let maxCols = 0

  const pushRow = (): boolean => {
    row.push(field)
    field = ''
    startedField = false
    if (row.length > maxCols) maxCols = row.length
    rows.push(row)
    row = []
    return maxRows !== undefined && maxRows > 0 && rows.length >= maxRows
  }

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
    } else if (ch === '"' && field.length === 0) {
      startedField = true
      inQuotes = true
    } else if (ch === resolved) {
      row.push(field)
      field = ''
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && clean[i + 1] === '\n') i++
      if (pushRow()) break
    } else {
      field += ch
    }
  }

  const hasRemaining = startedField || field.length > 0 || row.length > 0
  if (hasRemaining && (maxRows === undefined || maxRows <= 0 || rows.length < maxRows)) {
    pushRow()
  }

  for (const r of rows) {
    while (r.length < maxCols) r.push('')
  }

  return { delimiter: resolved, rows, maxCols }
}

const NUMERIC_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

export function sortCsvRows(
  rows: readonly string[][],
  colIndex: number,
  direction: 'asc' | 'desc'
): string[][] {
  const dir = direction === 'asc' ? 1 : -1
  return [...rows].sort((a, b) => {
    const rawA = (a[colIndex] ?? '').trim()
    const rawB = (b[colIndex] ?? '').trim()
    const emptyA = rawA.length === 0
    const emptyB = rawB.length === 0
    if (emptyA && emptyB) return 0
    if (emptyA) return 1
    if (emptyB) return -1

    if (NUMERIC_RE.test(rawA) && NUMERIC_RE.test(rawB)) {
      const numA = Number(rawA)
      const numB = Number(rawB)
      if (Number.isFinite(numA) && Number.isFinite(numB)) {
        return (numA - numB) * dir
      }
    }

    return rawA.localeCompare(rawB, undefined, { numeric: true, sensitivity: 'base' }) * dir
  })
}

/**
 * Serializes a 2D table back into RFC 4180 CSV/TSV text using the given delimiter.
 */
export function serializeCsvRows(
  rows: readonly (readonly string[])[],
  delimiter: ResolvedCsvDelimiter,
  lineEnding: '\n' | '\r\n' = '\n'
): string {
  const quoteCell = (value: string): string => {
    if (
      value.includes(delimiter) ||
      value.includes('"') ||
      value.includes('\n') ||
      value.includes('\r')
    ) {
      return `"${value.replace(/"/g, '""')}"`
    }
    return value
  }
  return rows.map(row => row.length === 1 && row[0] === ''
    ? '""'
    : row.map(cell => quoteCell(cell ?? '')).join(delimiter)).join(lineEnding)
}

export function serializeCsvFile(table: ParsedCsvTable, original: string): string {
  const ending = original.includes('\r\n') ? '\r\n' : '\n'
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : ''
  const trailing = table.rows.length && /[\r\n]$/.test(original) ? ending : ''
  return bom + serializeCsvRows(table.rows, table.delimiter, ending) + trailing
}
