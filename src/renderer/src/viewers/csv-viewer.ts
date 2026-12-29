import { controlIcon, selectWithIcon } from '../control-icon'
import { workspacePopoverButton } from '../workspace-popover'
import type {
  TextChunkQueryRequest,
  TextChunkQueryResult,
  WorkspaceFilesResult
} from '../../../shared/workspaceFiles'
import { formatByteSize } from '../services/workspaceContext'
import {
  parseCsvText,
  serializeCsvFile,
  serializeCsvRows,
  sortCsvRows,
  type CsvDelimiter,
  type ParsedCsvTable
} from './csv-parser'
import { renderDataTable, type DataTableCell, type DataTableColumn } from './data-table-widget'

const PAGE_LIMIT = 200
const CHUNK_STEP_BYTES = 512 * 1024
const NUMERIC_CELL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

export function renderWorkspaceCsvViewer(
  body: HTMLElement,
  opts: {
    text: string
    defaultDelimiter?: CsvDelimiter
    truncated?: boolean
    size?: number
    nextOffsetBytes?: number
    readTextChunk?: (req: TextChunkQueryRequest) => Promise<WorkspaceFilesResult<TextChunkQueryResult>>
    onSaveText?: (nextText: string) => Promise<void>
    onDirtyChange?: (dirty: boolean, revision?: number) => void
  }
): void {
  let delimiter: CsvDelimiter = opts.defaultDelimiter ?? 'auto'
  let hasHeaders = true
  let searchQuery = ''
  let page = 0
  let sort: { col: number; dir: 'asc' | 'desc' } | null = null

  let currentText = opts.text
  let chunkOffsetBytes = 0
  let chunkNextOffsetBytes = opts.nextOffsetBytes ?? opts.text.length
  let totalFileBytes = opts.size ?? opts.text.length
  let chunkHasPrev = false
  let chunkHasMore = Boolean(opts.truncated)
  let chunkLoading = false
  let chunkStatusNote = ''

  let parsed: ParsedCsvTable = parseCsvText(currentText, delimiter)
  let dirty = false
  let revision = 0
  let saving = false
  let selectedSourceRowIdx: number | null = null

  const root = document.createElement('div')
  root.className = 'ws-sql-viewer ws-csv-viewer'

  const topBar = document.createElement('div')
  topBar.className = 'ws-sql-bar'

  const options = document.createElement('div')
  options.className = 'ws-csv-options'
  options.popover = 'auto'
  const more = workspacePopoverButton(options, 'Действия с таблицей', 'more')

  const delimSelect = document.createElement('select')
  delimSelect.className = 'ws-csv-select'
  delimSelect.ariaLabel = 'Разделитель'
  delimSelect.title = 'Разделитель столбцов'
  const delimOptions: Array<{ value: CsvDelimiter; label: string }> = [
    { value: 'auto', label: 'Авто' },
    { value: ',', label: ',' },
    { value: ';', label: ';' },
    { value: '\t', label: 'Tab' },
    { value: '|', label: '|' }
  ]
  for (const item of delimOptions) {
    const opt = document.createElement('option')
    opt.value = item.value
    opt.textContent = item.label
    if (item.value === delimiter) opt.selected = true
    delimSelect.append(opt)
  }

  const headersBtn = document.createElement('button')
  headersBtn.type = 'button'
  headersBtn.className = 'ws-segmented-btn ws-csv-headers-btn'
  headersBtn.textContent = 'Первая строка — заголовки'
  headersBtn.ariaPressed = 'true'

  const searchInput = document.createElement('input')
  searchInput.type = 'search'
  searchInput.className = 'ws-sql-input ws-csv-search'
  searchInput.placeholder = opts.truncated ? 'Фильтр фрагмента…' : 'Поиск'
  searchInput.ariaLabel = 'Поиск по таблице'
  searchInput.spellcheck = false

  const delimiterRow = document.createElement('label')
  delimiterRow.append('Разделитель', selectWithIcon(delimSelect))
  options.append(delimiterRow, headersBtn)
  topBar.append(searchInput)

  const copyCsvBtn = document.createElement('button')
  copyCsvBtn.type = 'button'
  copyCsvBtn.className = 'ws-btn ws-btn-ghost'
  copyCsvBtn.textContent = 'Копировать CSV'
  copyCsvBtn.title = 'Скопировать текущую таблицу'
  options.append(copyCsvBtn)

  const isEditable = Boolean(opts.onSaveText && !opts.truncated)
  const addRowBtn = document.createElement('button')
  const delRowBtn = document.createElement('button')
  const saveBtn = document.createElement('button')

  if (isEditable) {
    addRowBtn.type = 'button'
    addRowBtn.className = 'ws-btn ws-btn-ghost'
    addRowBtn.append(controlIcon('add'), 'Строка')
    addRowBtn.title = 'Добавить новую строку'
    addRowBtn.ariaLabel = 'Добавить строку'

    delRowBtn.type = 'button'
    delRowBtn.className = 'ws-btn ws-btn-ghost'
    delRowBtn.textContent = 'Удалить строку'
    delRowBtn.disabled = true

    saveBtn.type = 'button'
    saveBtn.className = 'ws-btn ws-btn-primary'
    saveBtn.textContent = 'Сохранить'
    saveBtn.title = document.documentElement.dataset.platform === 'darwin' ? 'Сохранить изменения (⌘S)' : 'Сохранить изменения (Ctrl+S)'
    saveBtn.disabled = true

    options.append(delRowBtn)
    topBar.append(addRowBtn, saveBtn)
  }

  const pagerGroup = document.createElement('div')
  pagerGroup.className = 'ws-sql-pager'
  const statsLabel = document.createElement('span')
  statsLabel.className = 'ws-sql-meta'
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
  pagerGroup.append(statsLabel, prevBtn, nextBtn)
  topBar.append(more, options)

  const contentHost = document.createElement('div')
  contentHost.className = 'ws-sql-grid-wrap zipply-scroll'

  let chunkInfoEl: HTMLSpanElement | null = null
  let chunkStartBtn: HTMLButtonElement | null = null
  let chunkPrevBtn: HTMLButtonElement | null = null
  let chunkNextBtn: HTMLButtonElement | null = null
  let chunkEndBtn: HTMLButtonElement | null = null
  let diskSearchInput: HTMLInputElement | null = null
  let diskSearchBtn: HTMLButtonElement | null = null

  if (opts.truncated) {
    const chunkBar = document.createElement('div')
    chunkBar.className = 'ws-chunk-bar'

    chunkInfoEl = document.createElement('span')
    chunkInfoEl.className = 'ws-chunk-info'
    chunkBar.append(chunkInfoEl)

    if (opts.readTextChunk) {
      const nav = document.createElement('div')
      nav.className = 'ws-chunk-nav'

      chunkStartBtn = document.createElement('button')
      chunkStartBtn.type = 'button'
      chunkStartBtn.className = 'ws-btn ws-btn-ghost'
      chunkStartBtn.textContent = 'В начало'

      chunkPrevBtn = document.createElement('button')
      chunkPrevBtn.type = 'button'
      chunkPrevBtn.className = 'ws-btn ws-btn-ghost'
      chunkPrevBtn.append(controlIcon('chevron-left'), 'Пред. фрагмент')

      chunkNextBtn = document.createElement('button')
      chunkNextBtn.type = 'button'
      chunkNextBtn.className = 'ws-btn ws-btn-ghost'
      chunkNextBtn.append('След. фрагмент', controlIcon('chevron-right'))

      chunkEndBtn = document.createElement('button')
      chunkEndBtn.type = 'button'
      chunkEndBtn.className = 'ws-btn ws-btn-ghost'
      chunkEndBtn.textContent = 'В конец'

      diskSearchInput = document.createElement('input')
      diskSearchInput.type = 'search'
      diskSearchInput.className = 'ws-sql-input ws-chunk-search'
      diskSearchInput.placeholder = 'Найти во всём файле…'
      diskSearchInput.ariaLabel = 'Найти во всём файле'
      diskSearchInput.spellcheck = false

      diskSearchBtn = document.createElement('button')
      diskSearchBtn.type = 'button'
      diskSearchBtn.className = 'ws-btn ws-btn-ghost'
      diskSearchBtn.textContent = 'Найти'

      nav.append(chunkStartBtn, chunkPrevBtn, chunkNextBtn, chunkEndBtn, diskSearchInput, diskSearchBtn)
      chunkBar.append(nav)
    }

    root.append(topBar, chunkBar)
  } else {
    root.append(topBar)
  }
  root.append(contentHost, pagerGroup)

  body.replaceChildren(root)

  const syncEditButtons = (): void => {
    if (!isEditable) return
    opts.onDirtyChange?.(dirty, revision)
    delimSelect.disabled = dirty
    delimSelect.title = dirty ? 'Сначала сохраните изменения в таблице' : 'Разделитель столбцов'
    saveBtn.disabled = !dirty || saving
    saveBtn.textContent = saving ? 'Сохранение…' : 'Сохранить'
    delRowBtn.disabled = selectedSourceRowIdx === null
  }

  const syncChunkBar = (): void => {
    if (!chunkInfoEl) return
    const totalLabel = formatByteSize(totalFileBytes)
    const rangeLabel = `${formatByteSize(chunkOffsetBytes)} – ${formatByteSize(chunkNextOffsetBytes)}`
    chunkInfoEl.textContent = chunkStatusNote
      ? `Фрагмент ${rangeLabel} из ${totalLabel} · ${chunkStatusNote}`
      : `Фрагмент ${rangeLabel} из ${totalLabel} (потоковый режим)`
    if (chunkStartBtn) chunkStartBtn.disabled = chunkLoading || !chunkHasPrev
    if (chunkPrevBtn) chunkPrevBtn.disabled = chunkLoading || !chunkHasPrev
    if (chunkNextBtn) chunkNextBtn.disabled = chunkLoading || !chunkHasMore
    if (chunkEndBtn) chunkEndBtn.disabled = chunkLoading || !chunkHasMore
    if (diskSearchBtn) diskSearchBtn.disabled = chunkLoading
  }

  let searchContinuation: { term: string; offset: number } | null = null

  const loadChunk = async (req: TextChunkQueryRequest): Promise<void> => {
    if (!opts.readTextChunk || chunkLoading) return
    chunkLoading = true
    chunkStatusNote = req.search ? 'поиск…' : 'загрузка…'
    syncChunkBar()
    try {
      const res = await opts.readTextChunk(req)
      if (!res.data) {
        chunkStatusNote = res.error || 'ошибка чтения'
        return
      }
      const d = res.data
      searchContinuation = req.search && d.searchNextOffsetBytes !== undefined
        ? { term: req.search, offset: d.searchNextOffsetBytes } : null
      if (diskSearchBtn) diskSearchBtn.textContent = searchContinuation ? 'Продолжить поиск' : 'Найти'
      if (req.search && d.matchOffsetBytes === null) {
        chunkStatusNote = searchContinuation
          ? `Проверено до ${formatByteSize(searchContinuation.offset)}. Можно продолжить поиск.`
          : `«${req.search}» не найдено до конца файла`
        return
      }
      currentText = d.text
      chunkOffsetBytes = d.offsetBytes
      chunkNextOffsetBytes = d.nextOffsetBytes
      totalFileBytes = d.totalBytes
      chunkHasPrev = d.hasPrev
      chunkHasMore = d.hasMore
      chunkStatusNote = req.search ? `найдено на ${formatByteSize(d.matchOffsetBytes ?? d.offsetBytes)}` : ''
      parsed = parseCsvText(currentText, delimiter)
      page = 0
      sort = null
      if (req.search) {
        searchQuery = req.search
        searchInput.value = req.search
      }
    } finally {
      chunkLoading = false
      syncChunkBar()
      render()
    }
  }

  const performSave = async (): Promise<void> => {
    if (!isEditable || !opts.onSaveText || !dirty || saving) return
    saving = true
    syncEditButtons()
    try {
      const submitted = revision
      const nextText = serializeCsvFile(parsed, currentText)
      await opts.onSaveText(nextText)
      currentText = nextText
      dirty = revision !== submitted
    } catch {
      // The parent viewer reports the write error and handles merge conflicts.
      dirty = true
    } finally {
      saving = false
      syncEditButtons()
    }
  }

  const render = (): void => {
    headersBtn.ariaPressed = String(hasHeaders)
    syncChunkBar()
    syncEditButtons()

    const colCount = parsed.maxCols
    if (parsed.rows.length === 0 || colCount === 0) {
      statsLabel.textContent = '0 строк'
      prevBtn.hidden = true
      nextBtn.hidden = true
      renderDataTable(contentHost, {
        columns: [],
        rows: [],
        emptyText: 'Пустой CSV-файл.'
      })
      return
    }

    const headerOffset = hasHeaders ? 1 : 0
    const headerRow = hasHeaders ? parsed.rows[0] : null
    const indexedBody = parsed.rows.slice(headerOffset).map((row, idx) => ({
      sourceIdx: headerOffset + idx,
      row
    }))

    const needle = searchQuery.trim().toLowerCase()
    const filtered = needle
      ? indexedBody.filter(item => item.row.some(cell => cell.toLowerCase().includes(needle)))
      : indexedBody

    let sorted = filtered
    if (sort) {
      const sortedRows = sortCsvRows(filtered.map(item => item.row), sort.col, sort.dir)
      const byRow = new Map(filtered.map(item => [item.row, item]))
      sorted = sortedRows.map(row => byRow.get(row)!)
    }

    const totalRows = sorted.length
    const totalPages = Math.max(1, Math.ceil(totalRows / PAGE_LIMIT))
    if (page >= totalPages) page = totalPages - 1

    const startIdx = page * PAGE_LIMIT
    const pageEntries = sorted.slice(startIdx, startIdx + PAGE_LIMIT)

    const showPager = totalRows > PAGE_LIMIT
    prevBtn.hidden = !showPager
    nextBtn.hidden = !showPager
    prevBtn.disabled = page <= 0
    nextBtn.disabled = page >= totalPages - 1

    const formattedTotal = totalRows.toLocaleString('ru-RU')
    if (totalRows === 0) {
      statsLabel.textContent = `0 из ${indexedBody.length.toLocaleString('ru-RU')} · ${colCount} кол.`
    } else {
      const from = (startIdx + 1).toLocaleString('ru-RU')
      const to = (startIdx + pageEntries.length).toLocaleString('ru-RU')
      statsLabel.textContent = `${from}–${to} из ${formattedTotal} · ${colCount} кол.`
    }

    const columns: DataTableColumn[] = Array.from({ length: colCount }, (_, idx) => {
      const label = headerRow ? (headerRow[idx]?.trim() || `Col ${idx + 1}`) : `Col ${idx + 1}`
      return {
        key: String(idx),
        label,
        title: label,
        sortable: true
      }
    })

    const tableRows: DataTableCell[][] = pageEntries.map(entry =>
      Array.from({ length: colCount }, (_, idx) => {
        const text = entry.row[idx] ?? ''
        const trimmed = text.trim()
        const isNum = trimmed.length > 0 && NUMERIC_CELL_RE.test(trimmed) && Number.isFinite(Number(trimmed))
        return { text, isNum }
      })
    )

    const selectedDisplayIdx = selectedSourceRowIdx !== null
      ? pageEntries.findIndex(entry => entry.sourceIdx === selectedSourceRowIdx)
      : -1
    if (selectedDisplayIdx < 0 && selectedSourceRowIdx !== null) {
      selectedSourceRowIdx = null
      syncEditButtons()
    }

    renderDataTable(contentHost, {
      columns,
      rows: tableRows,
      showRowNumbers: true,
      rowNumberOffset: startIdx,
      sort,
      selectedRowIndex: selectedDisplayIdx >= 0 ? selectedDisplayIdx : null,
      onRowSelect: isEditable ? displayRowIdx => {
        const entry = pageEntries[displayRowIdx]
        if (!entry || entry.sourceIdx < 0) return
        selectedSourceRowIdx = selectedSourceRowIdx === entry.sourceIdx ? null : entry.sourceIdx
        syncEditButtons()
      } : undefined,
      onCellEdit: isEditable ? (displayRowIdx, colIndex, nextValue) => {
        const entry = pageEntries[displayRowIdx]
        if (!entry || entry.sourceIdx < 0) return
        const targetRow = parsed.rows[entry.sourceIdx]
        if (!targetRow) return
        while (targetRow.length <= colIndex) targetRow.push('')
        targetRow[colIndex] = nextValue
        revision++
        dirty = true
        render()
      } : undefined,
      onSort: colIndex => {
        if (!sort || sort.col !== colIndex) {
          sort = { col: colIndex, dir: 'asc' }
        } else if (sort.dir === 'asc') {
          sort = { col: colIndex, dir: 'desc' }
        } else {
          sort = null
        }
        page = 0
        render()
      },
      emptyText: needle ? 'Совпадений не найдено.' : 'Нет строк для отображения.'
    })
  }

  delimSelect.addEventListener('change', () => {
    delimiter = delimSelect.value as CsvDelimiter
    parsed = parseCsvText(currentText, delimiter)
    page = 0
    sort = null
    selectedSourceRowIdx = null
    render()
  })

  headersBtn.addEventListener('click', () => {
    hasHeaders = !hasHeaders
    page = 0
    sort = null
    selectedSourceRowIdx = null
    render()
  })

  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value
    page = 0
    render()
  })

  prevBtn.addEventListener('click', () => {
    if (page <= 0) return
    page--
    render()
  })

  nextBtn.addEventListener('click', () => {
    page++
    render()
  })

  copyCsvBtn.addEventListener('click', async () => {
    const text = serializeCsvRows(parsed.rows, parsed.delimiter)
    try {
      await navigator.clipboard.writeText(text)
      copyCsvBtn.textContent = 'Скопировано'
    } catch { copyCsvBtn.textContent = 'Не удалось скопировать' }
    window.setTimeout(() => { copyCsvBtn.textContent = 'Копировать CSV' }, 1500)
  })

  if (isEditable) {
    addRowBtn.addEventListener('click', () => {
      const colCount = Math.max(1, parsed.maxCols)
      const newRow = Array.from({ length: colCount }, () => '')
      parsed.rows.push(newRow)
      parsed.maxCols = colCount
      revision++
      selectedSourceRowIdx = parsed.rows.length - 1
      dirty = true
      searchInput.value = searchQuery = ''
      sort = null
      const bodyLen = hasHeaders ? parsed.rows.length - 1 : parsed.rows.length
      page = Math.max(0, Math.ceil(bodyLen / PAGE_LIMIT) - 1)
      render()
    })

    delRowBtn.addEventListener('click', () => {
      if (selectedSourceRowIdx === null || selectedSourceRowIdx < 0 || selectedSourceRowIdx >= parsed.rows.length) return
      parsed.rows.splice(selectedSourceRowIdx, 1)
      options.hidePopover()
      revision++
      selectedSourceRowIdx = null
      dirty = true
      render()
    })

    saveBtn.addEventListener('click', () => {
      void performSave()
    })

    root.addEventListener('keydown', event => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void performSave()
      }
    })
  }

  chunkStartBtn?.addEventListener('click', () => {
    void loadChunk({ offsetBytes: 0, maxBytes: CHUNK_STEP_BYTES, direction: 'forward' })
  })
  chunkPrevBtn?.addEventListener('click', () => {
    void loadChunk({ offsetBytes: chunkOffsetBytes, maxBytes: CHUNK_STEP_BYTES, direction: 'backward' })
  })
  chunkNextBtn?.addEventListener('click', () => {
    void loadChunk({ offsetBytes: chunkNextOffsetBytes, maxBytes: CHUNK_STEP_BYTES, direction: 'forward' })
  })
  chunkEndBtn?.addEventListener('click', () => {
    void loadChunk({ offsetBytes: totalFileBytes, maxBytes: CHUNK_STEP_BYTES, direction: 'backward' })
  })

  const runDiskSearch = (): void => {
    const term = diskSearchInput?.value.trim()
    if (!term) return
    const startFrom = searchContinuation?.term === term ? searchContinuation.offset : 0
    void loadChunk({ offsetBytes: startFrom, maxBytes: CHUNK_STEP_BYTES, search: term })
  }
  diskSearchBtn?.addEventListener('click', runDiskSearch)
  diskSearchInput?.addEventListener('input', () => {
    searchContinuation = null
    if (diskSearchBtn) diskSearchBtn.textContent = 'Найти'
  })
  diskSearchInput?.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault()
      runDiskSearch()
    }
  })

  render()
}
