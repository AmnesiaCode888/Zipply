import { createRequire } from 'module'
import type { SqliteCellValue, SqliteColumnInfo, SqliteQueryRequest, SqliteQueryResult, SqliteTableInfo } from '../../shared/workspaceFiles'

type SqlJsModule = { Database: new (data?: ArrayLike<number>) => SqlJsDatabase }
type SqlJsStatement = {
  getAsObject: () => Record<string, unknown>
  getColumnNames: () => string[]
  step: () => boolean
  get: () => unknown[]
  free: () => void
}
type SqlJsDatabase = {
  exec: (sql: string) => Array<{ columns: string[]; values: unknown[][] }>
  prepare: (sql: string) => SqlJsStatement
  close: () => void
}

const require = createRequire(__filename)
const MAX_DISPLAY_ROWS = 500
const DEFAULT_PAGE_LIMIT = 100
let sqlJsPromise: Promise<SqlJsModule> | null = null

async function getSqlJs(): Promise<SqlJsModule> {
  if (!sqlJsPromise) {
    sqlJsPromise = (async () => {
      try {
        const mod = require('sql.js') as ((opts?: { locateFile?: (file: string) => string }) => Promise<SqlJsModule>) & {
          default?: (opts?: { locateFile?: (file: string) => string }) => Promise<SqlJsModule>
        }
        const initSqlJs = mod.default ?? mod
        return await initSqlJs({
          locateFile: (file: string) => require.resolve(`sql.js/dist/${file}`)
        })
      } catch {
        // Pure-JS asm.js fallback if wasm file cannot be resolved
        const asmMod = require('sql.js/dist/sql-asm.js') as ((opts?: Record<string, unknown>) => Promise<SqlJsModule>) & { default?: (opts?: Record<string, unknown>) => Promise<SqlJsModule> }
        const initAsm = asmMod.default ?? asmMod
        return await initAsm()
      }
    })().catch(err => {
      sqlJsPromise = null
      throw err
    })
  }
  return sqlJsPromise
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

function formatCellValue(value: unknown): SqliteCellValue {
  if (value === null || value === undefined) return null
  if (typeof value === 'boolean' || typeof value === 'number') return value
  if (value instanceof Uint8Array) {
    return `<BLOB ${value.byteLength} Б>`
  }
  if (typeof value === 'string') {
    return value.length > 2000 ? `${value.slice(0, 2000)}…` : value
  }
  return String(value)
}

function stripLeadingSqlComments(sql: string): string {
  let rest = sql.trimStart()
  while (rest) {
    if (rest.startsWith('--')) {
      const nl = rest.indexOf('\n')
      rest = nl === -1 ? '' : rest.slice(nl + 1).trimStart()
    } else if (rest.startsWith('/*')) {
      const end = rest.indexOf('*/')
      rest = end === -1 ? '' : rest.slice(end + 2).trimStart()
    } else {
      break
    }
  }
  return rest
}

function assertReadOnlySql(sql: string): void {
  const clean = stripLeadingSqlComments(sql)
  if (!clean) throw new Error('Введите SQL-запрос.')
  if (!/^(?:SELECT|WITH|PRAGMA|EXPLAIN)\b/i.test(clean)) {
    throw new Error('Разрешены только SELECT, WITH, PRAGMA и EXPLAIN запросы.')
  }
}

function readTableColumns(db: SqlJsDatabase, tableName: string): SqliteColumnInfo[] {
  const res = db.exec(`PRAGMA table_info(${quoteIdent(tableName)})`)
  if (!res.length) return []
  const cols: SqliteColumnInfo[] = []
  for (const row of res[0].values) {
    cols.push({
      name: String(row[1] ?? ''),
      type: String(row[2] ?? ''),
      notnull: Number(row[3] ?? 0) !== 0,
      pk: Number(row[5] ?? 0) !== 0
    })
  }
  return cols
}

function countTableRows(db: SqlJsDatabase, tableName: string): number {
  try {
    const res = db.exec(`SELECT COUNT(*) FROM ${quoteIdent(tableName)}`)
    const val = res[0]?.values?.[0]?.[0]
    return typeof val === 'number' && Number.isFinite(val) ? val : 0
  } catch {
    return 0
  }
}

function runBrowseTable(db: SqlJsDatabase, tableName: string, limit: number, offset: number): SqliteQueryResult {
  const t0 = performance.now()
  const safeLimit = Math.max(1, Math.min(MAX_DISPLAY_ROWS, Math.floor(limit)))
  const safeOffset = Math.max(0, Math.floor(offset))
  const totalRows = countTableRows(db, tableName)

  const stmt = db.prepare(`SELECT * FROM ${quoteIdent(tableName)} LIMIT ${safeLimit} OFFSET ${safeOffset}`)
  try {
    const columns = stmt.getColumnNames()
    const rows: SqliteCellValue[][] = []
    while (stmt.step()) {
      rows.push(stmt.get().map(formatCellValue))
    }
    return {
      columns,
      rows,
      totalRows,
      truncated: safeOffset + rows.length < totalRows,
      elapsedMs: Math.max(0, Math.round(performance.now() - t0))
    }
  } finally {
    stmt.free()
  }
}

function runCustomSql(db: SqlJsDatabase, rawSql: string): SqliteQueryResult {
  assertReadOnlySql(rawSql)
  const t0 = performance.now()
  const results = db.exec(rawSql)
  const elapsedMs = Math.max(0, Math.round(performance.now() - t0))
  const last = results.at(-1)
  if (!last) {
    return { columns: [], rows: [], totalRows: 0, truncated: false, elapsedMs }
  }
  const truncated = last.values.length > MAX_DISPLAY_ROWS
  const sliced = truncated ? last.values.slice(0, MAX_DISPLAY_ROWS) : last.values
  return {
    columns: last.columns,
    rows: sliced.map(row => row.map(formatCellValue)),
    totalRows: last.values.length,
    truncated,
    elapsedMs
  }
}

export async function inspectSqliteBytes(bytes: Uint8Array): Promise<{
  tables: SqliteTableInfo[]
  initialTable?: string
  initialData?: SqliteQueryResult
}> {
  const SQL = await getSqlJs()
  const db = new SQL.Database(bytes)
  try {
    const meta = db.exec(
      "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name"
    )
    const tables: SqliteTableInfo[] = []
    for (const row of meta[0]?.values ?? []) {
      const name = String(row[0] ?? '')
      const type = String(row[1]) === 'view' ? 'view' : 'table'
      if (!name) continue
      tables.push({
        name,
        type,
        rowCount: countTableRows(db, name),
        columns: readTableColumns(db, name)
      })
    }
    const preferred = tables.find(t => t.type === 'table' && t.rowCount > 0) ?? tables[0]
    const initialTable = preferred?.name
    const initialData = initialTable ? runBrowseTable(db, initialTable, DEFAULT_PAGE_LIMIT, 0) : undefined
    return { tables, initialTable, initialData }
  } finally {
    db.close()
  }
}

export async function querySqliteBytes(bytes: Uint8Array, req: SqliteQueryRequest): Promise<SqliteQueryResult> {
  const SQL = await getSqlJs()
  const db = new SQL.Database(bytes)
  try {
    if (typeof req.sql === 'string' && req.sql.trim()) {
      return runCustomSql(db, req.sql)
    }
    if (typeof req.table === 'string' && req.table) {
      return runBrowseTable(db, req.table, req.limit ?? DEFAULT_PAGE_LIMIT, req.offset ?? 0)
    }
    throw new Error('Укажите таблицу или SQL-запрос.')
  } finally {
    db.close()
  }
}
