import { controlIcon } from './control-icon'
import type {
  SqliteCellValue,
  SqliteQueryRequest,
  SqliteQueryResult,
  SqliteTableInfo,
  WorkspaceFilePreview,
  WorkspaceFilesResult
} from '../../shared/workspaceFiles'
import { formatByteSize } from './services/workspaceContext'
import { renderDataTable } from './viewers/data-table-widget'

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
  opts: {
    folderPath: string
    filePath: string
    data: SqlitePreviewData
    isDestroyed: () => boolean
    querySqlite?: (req: SqliteQueryRequest) => Promise<WorkspaceFilesResult<SqliteQueryResult>>
  }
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
  prevBtn.append(controlIcon('chevron-left'))
  const nextBtn = document.createElement('button')
  nextBtn.type = 'button'
  nextBtn.className = 'ws-icon-btn ws-sql-page-btn'
  nextBtn.title = 'Следующая страница'
  nextBtn.ariaLabel = 'Следующая страница'
  nextBtn.append(controlIcon('chevron-right'))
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
        renderDataTable(contentHost, {
          columns: [],
          rows: [],
          emptyText: 'Нет описания столбцов.'
        })
        return
      }
      renderDataTable(contentHost, {
        columns: ['Столбец', 'Тип', 'Ключ', 'NULL'].map((label, i) => ({
          key: String(i),
          label
        })),
        rows: info.columns.map(col => [
          { text: col.name },
          { text: col.type || 'ANY' },
          { text: col.pk ? 'PK' : '—' },
          { text: col.notnull ? 'NOT NULL' : 'NULL' }
        ])
      })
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
      renderDataTable(contentHost, {
        columns: [],
        rows: [],
        emptyText: 'Запрос выполнен, строк нет.'
      })
      return
    }

    renderDataTable(contentHost, {
      columns: result.columns.map((colName, i) => ({
        key: `${i}:${colName}`,
        label: colName,
        title: colName
      })),
      rows: result.rows.map(row => row.map(cell => formatCellDisplay(cell)))
    })
  }

  const runSqliteQuery = async (payload: SqliteQueryRequest): Promise<void> => {
    const queryFn = opts.querySqlite
      ? (req: SqliteQueryRequest) => opts.querySqlite!(req)
      : window.api?.workspace?.querySqlite
        ? (req: SqliteQueryRequest) => window.api!.workspace!.querySqlite!(opts.folderPath, opts.filePath, req)
        : null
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
      const res = await queryFn(payload)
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
