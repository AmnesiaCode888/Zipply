import type {
  SqliteCellValue,
  SqliteQueryResult,
  SqliteTableInfo,
  WorkspaceFilePreview
} from '../../shared/workspaceFiles'
import { formatByteSize } from './services/workspaceContext'

type SqlitePreviewData = Extract<WorkspaceFilePreview, { kind: 'sqlite' }>

const PAGE_LIMIT = 100

function quoteSqlIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

function formatCellDisplay(value: SqliteCellValue): { text: string; isNull: boolean; isNum: boolean } {
  if (value === null || value === undefined) return { text: 'NULL', isNull: true, isNum: false }
  if (typeof value === 'boolean') return { text: value ? 'true' : 'false', isNull: false, isNum: false }
  if (typeof value === 'number') return { text: String(value), isNull: false, isNum: true }
  return { text: String(value), isNull: false, isNum: false }
}

export function renderWorkspaceSqliteViewer(
  body: HTMLElement,
  opts: { folderPath: string; filePath: string; data: SqlitePreviewData; isDestroyed: () => boolean }
): void {
  const { tables, size } = opts.data
  let selectedTable = opts.data.initialTable ?? tables[0]?.name ?? ''
  let viewMode: 'data' | 'schema' = 'data'
  let offset = 0
  let currentData: SqliteQueryResult | null = opts.data.initialData ?? null
  let queryError = ''
  let loading = false
  let customSqlActive = false

  const root = document.createElement('div')
  root.className = 'ws-sql-viewer'

  if (tables.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'ws-empty-state'
    empty.textContent = `Пустая база данных SQLite (${formatByteSize(size)}).`
    root.append(empty)
    body.replaceChildren(root)
    return
  }

  // Table switcher + Data/Schema segmented switch + pagination
  const topBar = document.createElement('div')
  topBar.className = 'ws-sql-bar'

  const tablesStrip = document.createElement('div')
  tablesStrip.className = 'ws-sql-tables zipply-scroll'
  tablesStrip.role = 'tablist'
  tablesStrip.ariaLabel = 'Таблицы базы данных'
  tablesStrip.addEventListener('wheel', event => {
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      event.preventDefault()
      tablesStrip.scrollLeft += event.deltaY
    }
  }, { passive: false })

  const rightControls = document.createElement('div')
  rightControls.className = 'ws-sql-controls'

  const modeGroup = document.createElement('div')
  modeGroup.className = 'ws-segmented'
  const dataBtn = document.createElement('button')
  dataBtn.type = 'button'
  dataBtn.className = 'ws-segmented-btn'
  dataBtn.textContent = 'Данные'
  const schemaBtn = document.createElement('button')
  schemaBtn.type = 'button'
  schemaBtn.className = 'ws-segmented-btn'
  schemaBtn.textContent = 'Схема'
  modeGroup.append(dataBtn, schemaBtn)

  const pagerGroup = document.createElement('div')
  pagerGroup.className = 'ws-sql-pager'
  const rangeLabel = document.createElement('span')
  rangeLabel.className = 'ws-sql-meta'
  const prevBtn = document.createElement('button')
  prevBtn.type = 'button'
  prevBtn.className = 'ws-icon-btn ws-sql-page-btn'
  prevBtn.title = 'Предыдущая страница'
  prevBtn.ariaLabel = 'Предыдущая страница'
  prevBtn.textContent = '‹'
  const nextBtn = document.createElement('button')
  nextBtn.type = 'button'
  nextBtn.className = 'ws-icon-btn ws-sql-page-btn'
  nextBtn.title = 'Следующая страница'
  nextBtn.ariaLabel = 'Следующая страница'
  nextBtn.textContent = '›'
  pagerGroup.append(rangeLabel, prevBtn, nextBtn)

  rightControls.append(modeGroup, pagerGroup)
  topBar.append(tablesStrip, rightControls)

  // Compact SQL query bar
  const queryBar = document.createElement('div')
  queryBar.className = 'ws-sql-query-bar'
  const sqlInput = document.createElement('input')
  sqlInput.type = 'text'
  sqlInput.className = 'ws-sql-input'
  sqlInput.ariaLabel = 'SQL-запрос'
  sqlInput.spellcheck = false
  sqlInput.placeholder = 'SQL (SELECT, PRAGMA, EXPLAIN)…'
  sqlInput.value = selectedTable ? `SELECT * FROM ${quoteSqlIdent(selectedTable)} LIMIT 100` : ''

  const runBtn = document.createElement('button')
  runBtn.type = 'button'
  runBtn.className = 'ws-btn ws-btn-subtle ws-sql-run-btn'
  runBtn.textContent = 'Запрос'
  runBtn.title = 'Выполнить SQL (Enter)'
  queryBar.append(sqlInput, runBtn)

  const errorBanner = document.createElement('div')
  errorBanner.className = 'ws-viewer-notice'
  errorBanner.dataset.kind = 'error'
  errorBanner.hidden = true

  const contentHost = document.createElement('div')
  contentHost.className = 'ws-sql-grid-wrap zipply-scroll'

  root.append(topBar, queryBar, errorBanner, contentHost)
  body.replaceChildren(root)

  const getTableInfo = (name: string): SqliteTableInfo | undefined =>
    tables.find(t => t.name === name)

  const renderTables = (): void => {
    const frag = document.createDocumentFragment()
    for (const tbl of tables) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.role = 'tab'
      btn.className = 'ws-sql-table-chip'
      const active = tbl.name === selectedTable && !customSqlActive
      btn.ariaSelected = String(active)
      btn.title = `${tbl.type === 'view' ? 'Представление' : 'Таблица'} ${tbl.name} (${tbl.rowCount})`

      const nameSpan = document.createElement('span')
      nameSpan.className = 'ws-sql-table-name'
      nameSpan.textContent = tbl.name

      const countSpan = document.createElement('span')
      countSpan.className = 'ws-sql-table-count'
      countSpan.textContent = String(tbl.rowCount)

      btn.append(nameSpan, countSpan)
      btn.addEventListener('click', () => {
        selectedTable = tbl.name
        customSqlActive = false
        offset = 0
        viewMode = 'data'
        sqlInput.value = `SELECT * FROM ${quoteSqlIdent(tbl.name)} LIMIT 100`
        void loadTablePage()
      })
      frag.append(btn)
    }
    tablesStrip.replaceChildren(frag)
  }

  const renderGrid = (): void => {
    dataBtn.ariaPressed = String(viewMode === 'data')
    schemaBtn.ariaPressed = String(viewMode === 'schema')
    schemaBtn.hidden = tables.length === 0
    errorBanner.hidden = !queryError
    errorBanner.textContent = queryError

    if (loading) {
      const waitEl = document.createElement('div')
      waitEl.className = 'ws-empty-state'
      waitEl.textContent = 'Выполняется запрос…'
      contentHost.replaceChildren(waitEl)
      return
    }

    if (viewMode === 'schema') {
      pagerGroup.hidden = true
      const info = getTableInfo(selectedTable)
      if (!info || info.columns.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'ws-empty-state'
        empty.textContent = 'Нет описания столбцов.'
        contentHost.replaceChildren(empty)
        return
      }
      const tableEl = document.createElement('table')
      tableEl.className = 'ws-sql-table'
      const thead = document.createElement('thead')
      const headRow = document.createElement('tr')
      for (const label of ['Столбец', 'Тип', 'Ключ', 'NULL']) {
        const th = document.createElement('th')
        th.textContent = label
        headRow.append(th)
      }
      thead.append(headRow)
      const tbody = document.createElement('tbody')
      for (const col of info.columns) {
        const tr = document.createElement('tr')
        const cells = [
          col.name,
          col.type || 'ANY',
          col.pk ? 'PK' : '—',
          col.notnull ? 'NOT NULL' : 'NULL'
        ]
        for (const text of cells) {
          const td = document.createElement('td')
          td.textContent = text
          tr.append(td)
        }
        tbody.append(tr)
      }
      tableEl.append(thead, tbody)
      contentHost.replaceChildren(tableEl)
      return
    }

    pagerGroup.hidden = false
    const result = currentData
    if (!result) {
      rangeLabel.textContent = formatByteSize(size)
      prevBtn.hidden = true
      nextBtn.hidden = true
      const empty = document.createElement('div')
      empty.className = 'ws-empty-state'
      empty.textContent = 'Выберите таблицу или выполните SQL-запрос.'
      contentHost.replaceChildren(empty)
      return
    }

    const total = result.totalRows ?? result.rows.length
    const startRow = result.rows.length === 0 ? 0 : (customSqlActive ? 1 : offset + 1)
    const endRow = customSqlActive ? result.rows.length : offset + result.rows.length
    const timeSuffix = result.elapsedMs > 0 ? ` · ${result.elapsedMs} мс` : ''
    rangeLabel.textContent = result.rows.length === 0
      ? `0 строк${timeSuffix}`
      : `${startRow}–${endRow} из ${total}${timeSuffix}`

    const showPager = !customSqlActive && total > PAGE_LIMIT
    prevBtn.hidden = !showPager
    nextBtn.hidden = !showPager
    prevBtn.disabled = offset <= 0
    nextBtn.disabled = offset + result.rows.length >= total

    if (result.columns.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'ws-empty-state'
      empty.textContent = 'Запрос выполнен, строк нет.'
      contentHost.replaceChildren(empty)
      return
    }

    const tableEl = document.createElement('table')
    tableEl.className = 'ws-sql-table'
    const thead = document.createElement('thead')
    const headRow = document.createElement('tr')
    for (const colName of result.columns) {
      const th = document.createElement('th')
      th.textContent = colName
      th.title = colName
      headRow.append(th)
    }
    thead.append(headRow)

    const tbody = document.createElement('tbody')
    for (const row of result.rows) {
      const tr = document.createElement('tr')
      for (const cell of row) {
        const td = document.createElement('td')
        const fmt = formatCellDisplay(cell)
        td.textContent = fmt.text
        td.title = fmt.text
        if (fmt.isNull) td.classList.add('ws-sql-null')
        else if (fmt.isNum) td.classList.add('ws-sql-num')
        tr.append(td)
      }
      tbody.append(tr)
    }
    tableEl.append(thead, tbody)
    contentHost.replaceChildren(tableEl)
  }

  const runSqliteQuery = async (payload: { table?: string; sql?: string; limit?: number; offset?: number }): Promise<void> => {
    const queryFn = window.api?.workspace?.querySqlite
    if (!queryFn) {
      queryError = 'SQL-запросы недоступны в этом режиме.'
      renderGrid()
      return
    }
    loading = true
    queryError = ''
    renderTables()
    renderGrid()
    try {
      const res = await queryFn(opts.folderPath, opts.filePath, payload)
      if (opts.isDestroyed()) return
      loading = false
      if (res.error || !res.data) {
        queryError = res.error || 'Не удалось выполнить запрос.'
      } else {
        currentData = res.data
      }
    } catch (err) {
      if (opts.isDestroyed()) return
      loading = false
      queryError = err instanceof Error ? err.message : 'Ошибка выполнения SQL-запроса.'
    }
    renderTables()
    renderGrid()
  }

  const loadTablePage = async (): Promise<void> => {
    if (!selectedTable) return
    await runSqliteQuery({ table: selectedTable, limit: PAGE_LIMIT, offset })
  }

  const submitCustomSql = (): void => {
    const sql = sqlInput.value.trim()
    if (!sql) return
    customSqlActive = true
    viewMode = 'data'
    offset = 0
    void runSqliteQuery({ sql })
  }

  dataBtn.addEventListener('click', () => {
    if (viewMode === 'data') return
    viewMode = 'data'
    renderGrid()
  })

  schemaBtn.addEventListener('click', () => {
    if (viewMode === 'schema') return
    viewMode = 'schema'
    renderGrid()
  })

  prevBtn.addEventListener('click', () => {
    if (offset <= 0 || loading) return
    offset = Math.max(0, offset - PAGE_LIMIT)
    void loadTablePage()
  })

  nextBtn.addEventListener('click', () => {
    const total = currentData?.totalRows ?? 0
    if (offset + PAGE_LIMIT >= total || loading) return
    offset += PAGE_LIMIT
    void loadTablePage()
  })

  runBtn.addEventListener('click', submitCustomSql)
  sqlInput.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault()
      submitCustomSql()
    }
  })

  renderTables()
  renderGrid()
}
