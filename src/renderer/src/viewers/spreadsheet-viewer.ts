import { controlIcon } from '../control-icon'
import type {
  SpreadsheetCellValue,
  SpreadsheetMergeRange,
  SpreadsheetPageData,
  SpreadsheetQueryRequest,
  WorkspaceFilePreview,
  WorkspaceFilesResult
} from '../../../shared/workspaceFiles'
import { renderDataTable, type DataTableCell, type DataTableColumn } from './data-table-widget'

type SpreadsheetPreviewData = Extract<WorkspaceFilePreview, { kind: 'spreadsheet' }>

const PAGE_LIMIT = 200
const SEARCH_DEBOUNCE_MS = 220

function colIndexToLetters(index: number): string {
  let n = index
  let label = ''
  while (n >= 0) {
    label = String.fromCharCode(65 + (n % 26)) + label
    n = Math.floor(n / 26) - 1
  }
  return label
}

function toDataTableCell(
  cell: SpreadsheetCellValue | undefined,
  colSpan?: number,
  rowSpan?: number
): DataTableCell {
  if (!cell || cell.kind === 'empty') {
    return {
      text: '',
      colSpan,
      rowSpan,
      formula: cell?.formula
    }
  }
  return {
    text: cell.text,
    title: cell.formula
      ? (cell.formula.startsWith('=') ? cell.formula : `=${cell.formula}`)
      : cell.text,
    isNum: cell.kind === 'number',
    colSpan,
    rowSpan,
    formula: cell.formula
  }
}

export function renderWorkspaceSpreadsheetViewer(
  body: HTMLElement,
  opts: {
    data: SpreadsheetPreviewData
    queryPage: (req: SpreadsheetQueryRequest) => Promise<WorkspaceFilesResult<SpreadsheetPageData>>
    isDestroyed: () => boolean
  }
): { destroy: () => void } {
  const sheets = opts.data.sheets
  let activeSheet = opts.data.activeSheet || sheets[0]?.name || ''
  let pageData: SpreadsheetPageData = opts.data.data
  let offset = pageData.offset ?? 0
  let searchQuery = ''
  let loading = false
  let errorText = ''
  let searchTimer: number | null = null
  let requestSeq = 0
  let destroyed = false

  const root = document.createElement('div')
  root.className = 'ws-sql-viewer ws-sheet-viewer'

  if (sheets.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'ws-empty-state'
    empty.textContent = 'Таблица не содержит листов.'
    root.append(empty)
    body.replaceChildren(root)
    return { destroy: () => { destroyed = true } }
  }

  const topBar = document.createElement('div')
  topBar.className = 'ws-sql-bar'

  const sheetsStrip = document.createElement('div')
  sheetsStrip.className = 'ws-sql-tables zipply-scroll'
  sheetsStrip.role = 'tablist'
  sheetsStrip.ariaLabel = 'Листы таблицы'
  sheetsStrip.addEventListener('wheel', event => {
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      event.preventDefault()
      sheetsStrip.scrollLeft += event.deltaY
    }
  }, { passive: false })

  const rightControls = document.createElement('div')
  rightControls.className = 'ws-sql-controls'

  const searchInput = document.createElement('input')
  searchInput.type = 'search'
  searchInput.className = 'ws-sql-input ws-sheet-search'
  searchInput.placeholder = 'Поиск по листу…'
  searchInput.ariaLabel = 'Поиск по листу'
  searchInput.spellcheck = false

  const pagerGroup = document.createElement('div')
  pagerGroup.className = 'ws-sql-pager'
  const rangeLabel = document.createElement('span')
  rangeLabel.className = 'ws-sql-meta'
  const prevBtn = document.createElement('button')
  prevBtn.type = 'button'
  prevBtn.className = 'ws-icon-btn ws-sql-page-btn'
  prevBtn.title = 'Предыдущая страница'
  prevBtn.ariaLabel = 'Предыдущая страница'
  prevBtn.append(controlIcon('chevron-left'))
  const nextBtn = document.createElement('button')
  nextBtn.type = 'button'
  nextBtn.className = 'ws-icon-btn ws-sql-page-btn'
  nextBtn.title = 'Следующая страница'
  nextBtn.ariaLabel = 'Следующая страница'
  nextBtn.append(controlIcon('chevron-right'))
  pagerGroup.append(rangeLabel, prevBtn, nextBtn)

  rightControls.append(searchInput, pagerGroup)
  topBar.append(sheetsStrip, rightControls)

  const errorBanner = document.createElement('div')
  errorBanner.className = 'ws-viewer-notice'
  errorBanner.dataset.kind = 'error'
  errorBanner.hidden = true

  const contentHost = document.createElement('div')
  contentHost.className = 'ws-sql-grid-wrap zipply-scroll'

  root.append(topBar, errorBanner, contentHost)
  body.replaceChildren(root)

  const renderSheets = (): void => {
    const frag = document.createDocumentFragment()
    for (const sheet of sheets) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.role = 'tab'
      btn.className = 'ws-sql-table-chip'
      btn.ariaSelected = String(sheet.name === activeSheet)
      btn.title = `${sheet.name} (${sheet.rowCount})`

      const nameSpan = document.createElement('span')
      nameSpan.className = 'ws-sql-table-name'
      nameSpan.textContent = sheet.name

      const countSpan = document.createElement('span')
      countSpan.className = 'ws-sql-table-count'
      countSpan.textContent = String(sheet.rowCount)

      btn.append(nameSpan, countSpan)
      btn.addEventListener('click', () => {
        if (sheet.name === activeSheet && offset === 0 && !searchQuery) return
        activeSheet = sheet.name
        offset = 0
        void fetchPage()
      })
      frag.append(btn)
    }
    sheetsStrip.replaceChildren(frag)
  }

  const buildRowsWithMerges = (data: SpreadsheetPageData, colCount: number): DataTableCell[][] => {
    const rowCount = data.rows.length
    if (searchQuery.trim().length > 0 || data.merges.length === 0) {
      return data.rows.map(row =>
        Array.from({ length: colCount }, (_, c) => toDataTableCell(row[c]))
      )
    }

    const mergeStarts = new Map<string, SpreadsheetMergeRange>()
    const shadowed = new Set<string>()
    for (const m of data.merges) {
      const relRow = m.row - data.offset
      if (relRow < 0 || relRow >= rowCount || m.col < 0 || m.col >= colCount) continue
      const clampedRowSpan = Math.max(1, Math.min(m.rowSpan, rowCount - relRow))
      const clampedColSpan = Math.max(1, Math.min(m.colSpan, colCount - m.col))
      mergeStarts.set(`${relRow}:${m.col}`, {
        row: relRow,
        col: m.col,
        rowSpan: clampedRowSpan,
        colSpan: clampedColSpan
      })
      for (let r = relRow; r < relRow + clampedRowSpan; r++) {
        for (let c = m.col; c < m.col + clampedColSpan; c++) {
          if (r === relRow && c === m.col) continue
          shadowed.add(`${r}:${c}`)
        }
      }
    }

    return data.rows.map((row, rIdx) => {
      const out: DataTableCell[] = []
      for (let cIdx = 0; cIdx < colCount; cIdx++) {
        const key = `${rIdx}:${cIdx}`
        if (shadowed.has(key)) continue
        const m = mergeStarts.get(key)
        out.push(toDataTableCell(row[cIdx], m?.colSpan, m?.rowSpan))
      }
      return out
    })
  }

  const renderGrid = (): void => {
    errorBanner.hidden = !errorText
    errorBanner.textContent = errorText

    if (loading) {
      const waitEl = document.createElement('div')
      waitEl.className = 'ws-empty-state'
      waitEl.textContent = 'Загрузка листа…'
      contentHost.replaceChildren(waitEl)
      return
    }

    const total = pageData.totalRows
    const rowCount = pageData.rows.length
    const startRow = rowCount === 0 ? 0 : pageData.offset + 1
    const endRow = pageData.offset + rowCount
    const timeSuffix = pageData.elapsedMs > 0 ? ` · ${pageData.elapsedMs} мс` : ''
    rangeLabel.textContent = rowCount === 0
      ? `0 строк${timeSuffix}`
      : `${startRow.toLocaleString('ru-RU')}–${endRow.toLocaleString('ru-RU')} из ${total.toLocaleString('ru-RU')}${timeSuffix}`

    const showPager = total > PAGE_LIMIT
    prevBtn.hidden = !showPager
    nextBtn.hidden = !showPager
    prevBtn.disabled = pageData.offset <= 0
    nextBtn.disabled = pageData.offset + rowCount >= total

    const colCount = Math.max(
      pageData.columns.length,
      pageData.rows.reduce((max, r) => Math.max(max, r.length), 0)
    )
    const columns: DataTableColumn[] = Array.from({ length: colCount }, (_, i) => {
      const label = pageData.columns[i] || colIndexToLetters(i)
      return { key: String(i), label, title: label }
    })

    const rows = buildRowsWithMerges(pageData, colCount)
    renderDataTable(contentHost, {
      columns,
      rows,
      showRowNumbers: true,
      rowNumberOffset: pageData.offset,
      emptyText: searchQuery.trim() ? 'Совпадений не найдено.' : 'Лист пуст.'
    })
  }

  const fetchPage = async (): Promise<void> => {
    if (destroyed || opts.isDestroyed()) return
    if (searchTimer !== null) {
      window.clearTimeout(searchTimer)
      searchTimer = null
    }
    const seq = ++requestSeq
    loading = true
    errorText = ''
    renderSheets()
    renderGrid()

    try {
      const res = await opts.queryPage({
        sheet: activeSheet,
        offset,
        limit: PAGE_LIMIT,
        search: searchQuery.trim() || undefined
      })
      if (destroyed || opts.isDestroyed() || seq !== requestSeq) return
      loading = false
      if (res.error || !res.data) {
        errorText = res.error || 'Не удалось загрузить страницу таблицы.'
      } else {
        pageData = res.data
        activeSheet = res.data.sheet || activeSheet
        offset = res.data.offset
      }
    } catch (err) {
      if (destroyed || opts.isDestroyed() || seq !== requestSeq) return
      loading = false
      errorText = err instanceof Error ? err.message : 'Ошибка чтения таблицы.'
    }

    renderSheets()
    renderGrid()
  }

  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value
    if (searchTimer !== null) window.clearTimeout(searchTimer)
    searchTimer = window.setTimeout(() => {
      searchTimer = null
      offset = 0
      void fetchPage()
    }, SEARCH_DEBOUNCE_MS)
  })

  prevBtn.addEventListener('click', () => {
    if (offset <= 0 || loading) return
    offset = Math.max(0, offset - PAGE_LIMIT)
    void fetchPage()
  })

  nextBtn.addEventListener('click', () => {
    if (offset + PAGE_LIMIT >= pageData.totalRows || loading) return
    offset += PAGE_LIMIT
    void fetchPage()
  })

  renderSheets()
  renderGrid()

  return {
    destroy: () => {
      destroyed = true
      if (searchTimer !== null) {
        window.clearTimeout(searchTimer)
        searchTimer = null
      }
    }
  }
}
