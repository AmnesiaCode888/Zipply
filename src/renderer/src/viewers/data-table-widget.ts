import { controlIcon } from '../control-icon'
export interface DataTableColumn {
  key: string
  label: string
  title?: string
  sortable?: boolean
}

export interface DataTableCell {
  text: string
  title?: string
  isNull?: boolean
  isNum?: boolean
  colSpan?: number
  rowSpan?: number
  formula?: string
}

export interface RenderDataTableOptions {
  columns: DataTableColumn[]
  rows: DataTableCell[][]
  showRowNumbers?: boolean
  rowNumberOffset?: number
  sort?: { col: number; dir: 'asc' | 'desc' } | null
  onSort?: (colIndex: number) => void
  onCellEdit?: (rowIndex: number, colIndex: number, newValue: string) => void
  selectedRowIndex?: number | null
  onRowSelect?: (rowIndex: number) => void
  emptyText?: string
}

export function renderDataTable(host: HTMLElement, opts: RenderDataTableOptions): void {
  const {
    columns,
    rows,
    showRowNumbers = false,
    rowNumberOffset = 0,
    sort = null,
    onSort,
    onCellEdit,
    selectedRowIndex = null,
    onRowSelect,
    emptyText
  } = opts

  if (columns.length === 0 || (rows.length === 0 && emptyText)) {
    const empty = document.createElement('div')
    empty.className = 'ws-empty-state'
    empty.textContent = emptyText ?? 'Нет данных.'
    host.replaceChildren(empty)
    return
  }

  const tableEl = document.createElement('table')
  tableEl.className = 'ws-sql-table'

  const thead = document.createElement('thead')
  const headRow = document.createElement('tr')

  if (showRowNumbers) {
    const numTh = document.createElement('th')
    numTh.className = 'ws-dt-row-num'
    numTh.textContent = '#'
    headRow.append(numTh)
  }

  columns.forEach((col, colIndex) => {
    const th = document.createElement('th')
    if (col.sortable && onSort) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'ws-dt-sort-btn'
      const isSorted = sort?.col === colIndex
      if (isSorted) {
        th.ariaSort = sort.dir === 'asc' ? 'ascending' : 'descending'
      }

      const labelSpan = document.createElement('span')
      labelSpan.className = 'ws-dt-sort-label'
      labelSpan.textContent = col.label
      btn.append(labelSpan)

      if (isSorted) {
        const indicator = controlIcon(sort.dir === 'asc' ? 'chevron-up' : 'chevron')
        indicator.classList.add('ws-dt-sort-dir')
        btn.append(indicator)
      }

      btn.title = col.title ?? col.label
      btn.addEventListener('click', () => onSort(colIndex))
      th.append(btn)
    } else {
      th.textContent = col.label
      if (col.title) th.title = col.title
    }
    headRow.append(th)
  })
  thead.append(headRow)

  const tbody = document.createElement('tbody')
  rows.forEach((row, rowIndex) => {
    const tr = document.createElement('tr')
    if (selectedRowIndex === rowIndex) {
      tr.classList.add('is-selected')
    }
    if (onRowSelect) {
      tr.addEventListener('click', () => {
        const wasSelected = tr.classList.contains('is-selected')
        for (const sibling of Array.from(tbody.children)) {
          sibling.classList.remove('is-selected')
        }
        if (!wasSelected) tr.classList.add('is-selected')
        onRowSelect(rowIndex)
      })
    }
    if (showRowNumbers) {
      const numTd = document.createElement('td')
      numTd.className = 'ws-dt-row-num'
      numTd.textContent = String(rowNumberOffset + rowIndex + 1)
      tr.append(numTd)
    }

    row.forEach((cell, colIndex) => {
      const td = document.createElement('td')
      if (cell.colSpan && cell.colSpan > 1) td.colSpan = cell.colSpan
      if (cell.rowSpan && cell.rowSpan > 1) td.rowSpan = cell.rowSpan
      if (cell.isNull) td.classList.add('ws-sql-null')
      else if (cell.isNum) td.classList.add('ws-sql-num')

      if (cell.formula) {
        td.classList.add('ws-dt-has-formula')
        const fx = document.createElement('span')
        fx.className = 'ws-dt-fx'
        fx.textContent = 'fx'
        const valSpan = document.createElement('span')
        valSpan.textContent = cell.text
        td.append(fx, valSpan)
        const normalizedFormula = cell.formula.startsWith('=') ? cell.formula : `=${cell.formula}`
        td.title = cell.title ?? normalizedFormula
      } else {
        td.textContent = cell.text
        td.title = onCellEdit ? `${cell.title ?? cell.text} (двойной клик для правки)` : (cell.title ?? cell.text)
      }

      if (onCellEdit && !cell.formula) {
        td.classList.add('ws-dt-editable')
        td.addEventListener('dblclick', event => {
          event.stopPropagation()
          if (td.querySelector('input.ws-dt-cell-input')) return
          const input = document.createElement('input')
          input.type = 'text'
          input.className = 'ws-dt-cell-input'
          input.value = cell.text
          input.ariaLabel = `${columns[colIndex]?.label ?? ''}, строка ${rowNumberOffset + rowIndex + 1}`
          // Keep the original value in the table's intrinsic sizing while the editor floats over it.
          const size = document.createElement('span')
          size.className = 'ws-dt-cell-size'
          size.textContent = cell.text
          td.replaceChildren(size, input)
          input.focus()
          input.select()

          let finished = false
          const commit = (): void => {
            if (finished) return
            finished = true
            const nextVal = input.value
            if (nextVal !== cell.text) {
              onCellEdit(rowIndex, colIndex, nextVal)
            } else {
              td.textContent = cell.text
            }
          }
          const cancel = (): void => {
            if (finished) return
            finished = true
            td.textContent = cell.text
          }
          input.addEventListener('keydown', e => {
            if (e.key === 'Enter') {
              e.preventDefault()
              commit()
            } else if (e.key === 'Escape') {
              e.preventDefault()
              cancel()
            }
          })
          input.addEventListener('blur', commit)
        })
      }
      tr.append(td)
    })
    tbody.append(tr)
  })

  tableEl.append(thead, tbody)
  host.replaceChildren(tableEl)
}
