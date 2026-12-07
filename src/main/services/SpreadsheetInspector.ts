import ExcelJS from 'exceljs'
import { unzipSync } from 'fflate'
import type {
  SpreadsheetCellValue,
  SpreadsheetMergeRange,
  SpreadsheetPageData,
  SpreadsheetQueryRequest,
  SpreadsheetSheetMeta
} from '../../shared/workspaceFiles'
import { assertSafeZipArchive, OFFICE_ZIP_LIMITS } from './ArchiveInspector'
import { isXmlNode, parseXml, findAllXmlNodes, type XmlNode } from './XmlTree'

const DEFAULT_PAGE_LIMIT = 200
const MAX_PAGE_LIMIT = 500
const MAX_DISPLAY_COLS = 512
const MAX_ODS_COL_REPEAT = 256
const MAX_ODS_ROW_REPEAT = 100

interface ParsedSheet {
  name: string
  rowCount: number
  colCount: number
  merges: SpreadsheetMergeRange[]
  getRow: (oneBasedRow: number, totalCols: number) => SpreadsheetCellValue[]
  rowMatchesSearch: (oneBasedRow: number, needle: string) => boolean
}

function colIndexToLetters(index: number): string {
  let n = index + 1
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

function lettersToColIndex(letters: string): number {
  let col = 0
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64)
  }
  return col - 1
}

function parseCellRef(ref: string): { row: number; col: number } | null {
  const m = /^\$?([A-Z]+)\$?(\d+)$/i.exec(ref.trim())
  if (!m) return null
  return {
    row: Number.parseInt(m[2], 10) - 1,
    col: lettersToColIndex(m[1].toUpperCase())
  }
}

function parseMergeRange(ref: string): SpreadsheetMergeRange | null {
  const parts = ref.split(':')
  if (parts.length !== 2) return null
  const start = parseCellRef(parts[0])
  const end = parseCellRef(parts[1])
  if (!start || !end) return null
  const top = Math.min(start.row, end.row)
  const left = Math.min(start.col, end.col)
  const bottom = Math.max(start.row, end.row)
  const right = Math.max(start.col, end.col)
  return {
    row: top,
    col: left,
    rowSpan: bottom - top + 1,
    colSpan: right - left + 1
  }
}

function formatDateValue(d: Date): string {
  if (!Number.isFinite(d.getTime())) return ''
  const iso = d.toISOString()
  return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso.slice(0, 19).replace('T', ' ')
}

function extractPrimitiveValue(
  raw: unknown,
  fallbackText?: string
): { text: string; kind: SpreadsheetCellValue['kind'] } {
  if (raw === null || raw === undefined) {
    return { text: '', kind: 'empty' }
  }
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? { text: fallbackText ?? String(raw), kind: 'number' } : { text: '', kind: 'empty' }
  }
  if (typeof raw === 'boolean') {
    return { text: String(raw), kind: 'boolean' }
  }
  if (raw instanceof Date) {
    return { text: formatDateValue(raw), kind: 'date' }
  }
  if (typeof raw === 'string') {
    return raw ? { text: raw, kind: 'string' } : { text: '', kind: 'empty' }
  }
  if (typeof raw === 'object' && 'error' in raw) {
    return { text: String((raw as { error?: unknown }).error ?? '#ERROR!'), kind: 'error' }
  }
  const text = fallbackText ?? String(raw)
  return text ? { text, kind: 'string' } : { text: '', kind: 'empty' }
}

function extractExcelCell(cell: ExcelJS.Cell): SpreadsheetCellValue {
  if (cell.type === ExcelJS.ValueType.Null || cell.type === ExcelJS.ValueType.Merge) {
    return { text: '', kind: 'empty' }
  }
  const val = cell.value
  if (val === null || val === undefined) {
    return { text: '', kind: 'empty' }
  }
  if (
    cell.type === ExcelJS.ValueType.Formula ||
    (typeof val === 'object' && ('formula' in val || 'sharedFormula' in val))
  ) {
    const formulaObj = val as ExcelJS.CellFormulaValue | ExcelJS.CellSharedFormulaValue
    const formula = cell.formula || formulaObj.formula || ('sharedFormula' in formulaObj ? formulaObj.sharedFormula : undefined)
    const result = formulaObj.result ?? cell.result
    const parsed = extractPrimitiveValue(result)
    return formula ? { ...parsed, formula } : parsed
  }
  if (cell.type === ExcelJS.ValueType.Error || (typeof val === 'object' && 'error' in val)) {
    return { text: String((val as ExcelJS.CellErrorValue).error ?? '#ERROR!'), kind: 'error' }
  }
  if (typeof val === 'object' && 'richText' in val && Array.isArray(val.richText)) {
    const text = val.richText.map(part => part.text ?? '').join('')
    return text ? { text, kind: 'string' } : { text: '', kind: 'empty' }
  }
  if (typeof val === 'object' && 'hyperlink' in val) {
    const text = String(val.text ?? val.hyperlink ?? '')
    return text ? { text, kind: 'string' } : { text: '', kind: 'empty' }
  }
  const fallback = typeof val === 'number' && cell.text && cell.text !== '[object Object]' ? cell.text : undefined
  return extractPrimitiveValue(val, fallback)
}

async function parseXlsxWorkbook(bytes: Uint8Array): Promise<ParsedSheet[]> {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(Buffer.from(bytes) as unknown as ArrayBuffer)

  return wb.worksheets.map(sheet => {
    const rowsByNumber = new Map<number, Map<number, SpreadsheetCellValue>>()
    let maxRow = 0
    let maxCol = 0

    sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      const rowCells = new Map<number, SpreadsheetCellValue>()
      row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
        if (colNumber > MAX_DISPLAY_COLS) return
        const extracted = extractExcelCell(cell)
        if (extracted.kind === 'empty' && !extracted.formula) return
        rowCells.set(colNumber, extracted)
        if (rowNumber > maxRow) maxRow = rowNumber
        if (colNumber > maxCol) maxCol = colNumber
      })
      if (rowCells.size > 0) {
        rowsByNumber.set(rowNumber, rowCells)
      }
    })

    const merges: SpreadsheetMergeRange[] = []
    for (const rawRef of sheet.model?.merges ?? []) {
      const m = parseMergeRange(rawRef)
      if (!m || m.col >= MAX_DISPLAY_COLS) continue
      const clippedColSpan = Math.min(m.colSpan, MAX_DISPLAY_COLS - m.col)
      const clipped = { ...m, colSpan: clippedColSpan }
      merges.push(clipped)
      if (clipped.row + clipped.rowSpan > maxRow) maxRow = clipped.row + clipped.rowSpan
      if (clipped.col + clipped.colSpan > maxCol) maxCol = clipped.col + clipped.colSpan
    }

    return {
      name: sheet.name,
      rowCount: maxRow,
      colCount: maxCol,
      merges,
      getRow: (oneBasedRow, totalCols) => {
        const rowMap = rowsByNumber.get(oneBasedRow)
        const out: SpreadsheetCellValue[] = new Array(totalCols)
        for (let c = 0; c < totalCols; c++) {
          out[c] = rowMap?.get(c + 1) ?? { text: '', kind: 'empty' }
        }
        return out
      },
      rowMatchesSearch: (oneBasedRow, needle) => {
        const rowMap = rowsByNumber.get(oneBasedRow)
        if (!rowMap) return false
        for (const cell of rowMap.values()) {
          if (cell.text.toLowerCase().includes(needle)) return true
        }
        return false
      }
    }
  })
}

function extractOdsCellText(cellNode: XmlNode): string {
  const paragraphs: string[] = []
  const extractInline = (node: XmlNode): string => {
    const out: string[] = []
    for (const child of node.children) {
      if (typeof child === 'string') {
        out.push(child)
      } else if (child.tag === 'text:s') {
        const count = Math.min(64, Math.max(1, Number.parseInt(child.attrs['text:c'] ?? '1', 10) || 1))
        out.push(' '.repeat(count))
      } else if (child.tag === 'text:tab') {
        out.push('\t')
      } else if (child.tag === 'text:line-break') {
        out.push('\n')
      } else {
        out.push(extractInline(child))
      }
    }
    return out.join('')
  }

  for (const child of cellNode.children) {
    if (!isXmlNode(child)) continue
    if (child.tag === 'text:p' || child.tag === 'text:h') {
      paragraphs.push(extractInline(child))
    }
  }
  return paragraphs.join('\n')
}

function extractOdsCellValue(cellNode: XmlNode): SpreadsheetCellValue {
  if (cellNode.tag === 'table:covered-table-cell') {
    return { text: '', kind: 'empty' }
  }
  const valueType = cellNode.attrs['office:value-type'] ?? ''
  const rawFormula = cellNode.attrs['table:formula']
  const formula = rawFormula ? rawFormula.replace(/^of:=/i, '').replace(/^=/, '') : undefined
  const displayText = extractOdsCellText(cellNode)

  let cell: SpreadsheetCellValue
  if (valueType === 'float' || valueType === 'percentage' || valueType === 'currency') {
    const text = displayText || cellNode.attrs['office:value'] || ''
    cell = text ? { text, kind: 'number' } : { text: '', kind: 'empty' }
  } else if (valueType === 'boolean') {
    const text = displayText || cellNode.attrs['office:boolean-value'] || ''
    cell = text ? { text, kind: 'boolean' } : { text: '', kind: 'empty' }
  } else if (valueType === 'date' || valueType === 'time') {
    const text = displayText || cellNode.attrs['office:date-value'] || cellNode.attrs['office:time-value'] || ''
    cell = text ? { text, kind: 'date' } : { text: '', kind: 'empty' }
  } else {
    const text = displayText || cellNode.attrs['office:string-value'] || ''
    cell = text ? { text, kind: 'string' } : { text: '', kind: 'empty' }
  }
  return formula ? { ...cell, formula } : cell
}

function parsePositiveIntAttr(raw: string | undefined, fallback: number, max: number): number {
  if (!raw) return fallback
  const n = Number.parseInt(raw, 10)
  if (!Number.isFinite(n) || n < 1) return fallback
  return Math.min(n, max)
}

function parseOdsWorkbook(bytes: Uint8Array): ParsedSheet[] {
  const files = unzipSync(bytes, {
    filter: entry => entry.name === 'content.xml'
  })
  const contentXmlBytes = files['content.xml']
  if (!contentXmlBytes) {
    throw new Error('Файл ODS не содержит content.xml.')
  }
  const tree = parseXml(new TextDecoder('utf-8').decode(contentXmlBytes))
  const tables = findAllXmlNodes(tree, 'table:table')

  return tables.map((tableNode, idx) => {
    const name = tableNode.attrs['table:name'] || `Лист ${idx + 1}`
    const rows: SpreadsheetCellValue[][] = []
    const merges: SpreadsheetMergeRange[] = []
    let maxCol = 0
    let pendingEmptyRows = 0

    const rowNodes = tableNode.children.filter(
      (c): c is XmlNode => isXmlNode(c) && c.tag === 'table:table-row'
    )

    for (const rowNode of rowNodes) {
      const rowRepeat = parsePositiveIntAttr(rowNode.attrs['table:number-rows-repeated'], 1, MAX_ODS_ROW_REPEAT)
      const parsedCells: SpreadsheetCellValue[] = []
      const rowSpans: Array<{ col: number; colSpan: number; rowSpan: number }> = []
      let pendingEmptyCols = 0

      for (const child of rowNode.children) {
        if (!isXmlNode(child)) continue
        if (child.tag !== 'table:table-cell' && child.tag !== 'table:covered-table-cell') continue

        const colRepeat = parsePositiveIntAttr(child.attrs['table:number-columns-repeated'], 1, MAX_ODS_COL_REPEAT)
        const colSpan = parsePositiveIntAttr(child.attrs['table:number-columns-spanned'], 1, MAX_DISPLAY_COLS)
        const rowSpan = parsePositiveIntAttr(child.attrs['table:number-rows-spanned'], 1, 10_000)
        const cellVal = extractOdsCellValue(child)
        const isEmptyCell = cellVal.kind === 'empty' && !cellVal.formula && colSpan === 1 && rowSpan === 1

        if (isEmptyCell) {
          pendingEmptyCols += colRepeat
          continue
        }

        while (pendingEmptyCols > 0 && parsedCells.length < MAX_DISPLAY_COLS) {
          parsedCells.push({ text: '', kind: 'empty' })
          pendingEmptyCols--
        }
        pendingEmptyCols = 0

        for (let r = 0; r < colRepeat && parsedCells.length < MAX_DISPLAY_COLS; r++) {
          const colIdx = parsedCells.length
          if (colSpan > 1 || rowSpan > 1) {
            rowSpans.push({
              col: colIdx,
              colSpan: Math.min(colSpan, MAX_DISPLAY_COLS - colIdx),
              rowSpan
            })
          }
          parsedCells.push({ ...cellVal })
        }
      }

      if (parsedCells.length === 0 && rowSpans.length === 0) {
        pendingEmptyRows = Math.min(pendingEmptyRows + rowRepeat, MAX_ODS_ROW_REPEAT)
        continue
      }

      while (pendingEmptyRows > 0) {
        rows.push([])
        pendingEmptyRows--
      }

      for (const span of rowSpans) {
        if (span.col + span.colSpan > maxCol) maxCol = span.col + span.colSpan
      }
      if (parsedCells.length > maxCol) maxCol = parsedCells.length

      for (let r = 0; r < rowRepeat; r++) {
        const rowIdx = rows.length
        for (const span of rowSpans) {
          merges.push({ row: rowIdx, col: span.col, rowSpan: span.rowSpan, colSpan: span.colSpan })
        }
        rows.push(r === 0 ? parsedCells : parsedCells.map(c => ({ ...c })))
      }
    }

    return {
      name,
      rowCount: rows.length,
      colCount: maxCol,
      merges,
      getRow: (oneBasedRow, totalCols) => {
        const row = rows[oneBasedRow - 1] ?? []
        const out: SpreadsheetCellValue[] = new Array(totalCols)
        for (let c = 0; c < totalCols; c++) {
          out[c] = row[c] ?? { text: '', kind: 'empty' }
        }
        return out
      },
      rowMatchesSearch: (oneBasedRow, needle) => {
        const row = rows[oneBasedRow - 1]
        if (!row) return false
        return row.some(cell => cell.text.toLowerCase().includes(needle))
      }
    }
  })
}

async function loadSpreadsheetSheets(
  bytes: Uint8Array,
  format: 'xlsx' | 'xlsm' | 'ods'
): Promise<ParsedSheet[]> {
  assertSafeZipArchive(bytes, OFFICE_ZIP_LIMITS)
  return format === 'ods' ? parseOdsWorkbook(bytes) : parseXlsxWorkbook(bytes)
}

function buildPageData(sheet: ParsedSheet, req: SpreadsheetQueryRequest, startMs: number): SpreadsheetPageData {
  const rawLimit = typeof req.limit === 'number' && Number.isFinite(req.limit) ? req.limit : DEFAULT_PAGE_LIMIT
  const rawOffset = typeof req.offset === 'number' && Number.isFinite(req.offset) ? req.offset : 0
  const limit = Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.floor(rawLimit)))
  const offset = Math.max(0, Math.floor(rawOffset))
  const needle = typeof req.search === 'string' ? req.search.trim().toLowerCase() : ''
  const columns = Array.from({ length: sheet.colCount }, (_, i) => colIndexToLetters(i))

  if (needle) {
    const matchedIndices: number[] = []
    for (let r = 1; r <= sheet.rowCount; r++) {
      if (sheet.rowMatchesSearch(r, needle)) matchedIndices.push(r)
    }
    const pageIndices = matchedIndices.slice(offset, offset + limit)
    const rows = pageIndices.map(r => sheet.getRow(r, sheet.colCount))
    return {
      sheet: sheet.name,
      columns,
      rows,
      merges: [],
      totalRows: matchedIndices.length,
      totalCols: sheet.colCount,
      offset,
      limit,
      truncated: offset + rows.length < matchedIndices.length,
      elapsedMs: Math.max(0, Math.round(performance.now() - startMs))
    }
  }

  const endRow = Math.min(sheet.rowCount, offset + limit)
  const rows: SpreadsheetCellValue[][] = []
  for (let r = offset + 1; r <= endRow; r++) {
    rows.push(sheet.getRow(r, sheet.colCount))
  }

  const pageEnd = offset + rows.length
  const visibleMerges: SpreadsheetMergeRange[] = []
  for (const m of sheet.merges) {
    if (m.row + m.rowSpan <= offset || m.row >= pageEnd) continue
    const startRow = Math.max(m.row, offset)
    const stopRow = Math.min(m.row + m.rowSpan, pageEnd)
    visibleMerges.push({
      row: startRow - offset,
      col: m.col,
      rowSpan: stopRow - startRow,
      colSpan: m.colSpan
    })
  }

  return {
    sheet: sheet.name,
    columns,
    rows,
    merges: visibleMerges,
    totalRows: sheet.rowCount,
    totalCols: sheet.colCount,
    offset,
    limit,
    truncated: offset + rows.length < sheet.rowCount,
    elapsedMs: Math.max(0, Math.round(performance.now() - startMs))
  }
}

export async function inspectSpreadsheetBytes(
  bytes: Uint8Array,
  format: 'xlsx' | 'xlsm' | 'ods'
): Promise<{ sheets: SpreadsheetSheetMeta[]; activeSheet: string; data: SpreadsheetPageData }> {
  const t0 = performance.now()
  const parsed = await loadSpreadsheetSheets(bytes, format)
  const sheets: SpreadsheetSheetMeta[] = parsed.map(s => ({
    name: s.name,
    rowCount: s.rowCount,
    colCount: s.colCount
  }))
  const first = parsed[0]
  if (!first) {
    return {
      sheets: [],
      activeSheet: '',
      data: {
        sheet: '',
        columns: [],
        rows: [],
        merges: [],
        totalRows: 0,
        totalCols: 0,
        offset: 0,
        limit: DEFAULT_PAGE_LIMIT,
        truncated: false,
        elapsedMs: Math.max(0, Math.round(performance.now() - t0))
      }
    }
  }
  return {
    sheets,
    activeSheet: first.name,
    data: buildPageData(first, {}, t0)
  }
}

export async function querySpreadsheetBytes(
  bytes: Uint8Array,
  format: 'xlsx' | 'xlsm' | 'ods',
  req: SpreadsheetQueryRequest
): Promise<SpreadsheetPageData> {
  const t0 = performance.now()
  const parsed = await loadSpreadsheetSheets(bytes, format)
  const target = req.sheet ? parsed.find(s => s.name === req.sheet) : parsed[0]
  if (!target) {
    throw new Error(`Лист «${req.sheet ?? ''}» не найден.`)
  }
  return buildPageData(target, req, t0)
}
