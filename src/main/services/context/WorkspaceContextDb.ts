import { createHash } from 'crypto'
import * as fs from 'fs/promises'
import { createRequire } from 'module'
import * as path from 'path'
import type { CodeChunkKind, CodeEdgeType, TokenSavingsSummary, WorkspaceVectorStorageItem } from '../../../shared/codeContext'
import type { ParsedChunk } from './AstChunker'
import type { CodeEdgeRecord } from './GraphExtractor'
import { deserializeVector, serializeVector } from './VectorIndex'

const require = createRequire(__filename)

type SqlJsModule = { Database: new (data?: ArrayLike<number>) => SqlJsDatabase }
type SqlJsStatement = {
  bind: (params?: unknown[]) => boolean
  step: () => boolean
  getAsObject: () => Record<string, unknown>
  free: () => void
}
type SqlJsDatabase = {
  exec: (sql: string) => Array<{ columns: string[]; values: unknown[][] }>
  run: (sql: string, params?: unknown[]) => void
  prepare: (sql: string) => SqlJsStatement
  export: () => Uint8Array
  close: () => void
}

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
        const asmMod = require('sql.js/dist/sql-asm.js') as ((opts?: Record<string, unknown>) => Promise<SqlJsModule>) & {
          default?: (opts?: Record<string, unknown>) => Promise<SqlJsModule>
        }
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

export interface StoredFileMeta {
  path: string
  sha256: string
  mtimeMs: number
  sizeBytes: number
  language: string
  indexedAt: number
}

export interface StoredChunkRow {
  id: string
  filePath: string
  symbolName: string
  parentSymbol: string | null
  kind: CodeChunkKind
  startLine: number
  endLine: number
  content: string
  signature: string
  docstring: string
  summary: string
  contentHash: string
  tokenCount: number
  embedding: Float32Array | null
}

export interface StoredDecisionRow {
  id: string
  sessionId: string
  title: string
  rationale: string
  tags: string[]
  createdAt: number
}

export interface StoredCodeAreaRow {
  id: string
  sessionId: string
  areaName: string
  paths: string[]
  summary: string
  updatedAt: number
}

export interface StoredSessionEventRow {
  id: string
  sessionId: string
  turnIndex: number
  summary: string
  filesTouched: string[]
  createdAt: number
}

export function workspaceDbPath(userDataDir: string, workspacePath: string): string {
  const normalized = path.resolve(workspacePath).toLowerCase()
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 16)
  return path.join(userDataDir, 'context-index', `${hash}.db`)
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  mtime_ms REAL NOT NULL,
  size_bytes INTEGER NOT NULL,
  language TEXT NOT NULL,
  indexed_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY,
  file_path TEXT NOT NULL,
  symbol_name TEXT NOT NULL,
  parent_symbol TEXT,
  kind TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  content TEXT NOT NULL,
  signature TEXT NOT NULL,
  docstring TEXT NOT NULL,
  summary TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  token_count INTEGER NOT NULL,
  embedding BLOB
);
CREATE TABLE IF NOT EXISTS edges (
  source_chunk_id TEXT NOT NULL,
  target_chunk_id TEXT,
  target_path TEXT NOT NULL,
  target_symbol TEXT,
  edge_type TEXT NOT NULL,
  weight REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  title TEXT NOT NULL,
  rationale TEXT NOT NULL,
  tags_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  embedding BLOB
);
CREATE TABLE IF NOT EXISTS code_areas (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  area_name TEXT NOT NULL,
  paths_json TEXT NOT NULL,
  summary TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS session_events (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn_index INTEGER NOT NULL,
  summary TEXT NOT NULL,
  files_touched_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS savings_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  baseline_tokens INTEGER NOT NULL,
  returned_tokens INTEGER NOT NULL,
  saved_tokens INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunks_file ON chunks(file_path);
CREATE INDEX IF NOT EXISTS idx_chunks_symbol ON chunks(symbol_name);
CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source_chunk_id);
CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_chunk_id);
CREATE INDEX IF NOT EXISTS idx_decisions_session ON decisions(session_id);
CREATE INDEX IF NOT EXISTS idx_events_session ON session_events(session_id);
`

/**
 * Per-workspace SQLite database (via sql.js) with atomic disk persistence.
 */
export class WorkspaceContextDb {
  private db: SqlJsDatabase | null = null
  private saveTimer: NodeJS.Timeout | null = null
  private writing: Promise<void> = Promise.resolve()
  private dirty = false

  constructor(public readonly dbFilePath: string) {}

  async open(): Promise<void> {
    if (this.db) return
    const SQL = await getSqlJs()
    let bytes: Uint8Array | undefined
    try {
      const buf = await fs.readFile(this.dbFilePath)
      if (buf.byteLength > 0) bytes = new Uint8Array(buf)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    this.db = new SQL.Database(bytes)
    this.db.exec(SCHEMA_SQL)
  }

  private requireDb(): SqlJsDatabase {
    if (!this.db) throw new Error('WorkspaceContextDb is not opened.')
    return this.db
  }

  private queryAll<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T[] {
    const db = this.requireDb()
    const stmt = db.prepare(sql)
    try {
      if (params.length) stmt.bind(params)
      const rows: T[] = []
      while (stmt.step()) {
        rows.push(stmt.getAsObject() as T)
      }
      return rows
    } finally {
      stmt.free()
    }
  }

  getMeta(key: string): string | null {
    const rows = this.queryAll<{ value: string }>('SELECT value FROM meta WHERE key = ?', [key])
    return rows.length ? String(rows[0].value) : null
  }

  setMeta(key: string, value: string): void {
    this.requireDb().run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [key, value])
    this.scheduleSave()
  }

  getFiles(): Map<string, StoredFileMeta> {
    const rows = this.queryAll<{
      path: string; sha256: string; mtime_ms: number; size_bytes: number; language: string; indexed_at: number
    }>('SELECT path, sha256, mtime_ms, size_bytes, language, indexed_at FROM files')
    const map = new Map<string, StoredFileMeta>()
    for (const r of rows) {
      map.set(r.path, {
        path: r.path,
        sha256: r.sha256,
        mtimeMs: Number(r.mtime_ms),
        sizeBytes: Number(r.size_bytes),
        language: r.language,
        indexedAt: Number(r.indexed_at)
      })
    }
    return map
  }

  getChunksByFile(filePath: string): StoredChunkRow[] {
    const rows = this.queryAll<Record<string, unknown>>('SELECT * FROM chunks WHERE file_path = ?', [filePath])
    return rows.map(row => this.mapChunkRow(row))
  }

  getAllChunks(): StoredChunkRow[] {
    const rows = this.queryAll<Record<string, unknown>>('SELECT * FROM chunks')
    return rows.map(row => this.mapChunkRow(row))
  }

  getChunkById(id: string): StoredChunkRow | null {
    const rows = this.queryAll<Record<string, unknown>>('SELECT * FROM chunks WHERE id = ?', [id])
    return rows.length ? this.mapChunkRow(rows[0]) : null
  }

  getFileTotalTokens(filePath: string): number {
    const rows = this.queryAll<{ total: number | null }>('SELECT SUM(token_count) AS total FROM chunks WHERE file_path = ?', [filePath])
    return Number(rows[0]?.total ?? 0)
  }

  private mapChunkRow(row: Record<string, unknown>): StoredChunkRow {
    const rawBlob = row.embedding
    const embedding = rawBlob instanceof Uint8Array && rawBlob.byteLength > 0
      ? deserializeVector(rawBlob)
      : null
    return {
      id: String(row.id),
      filePath: String(row.file_path),
      symbolName: String(row.symbol_name),
      parentSymbol: row.parent_symbol ? String(row.parent_symbol) : null,
      kind: String(row.kind) as CodeChunkKind,
      startLine: Number(row.start_line),
      endLine: Number(row.end_line),
      content: String(row.content),
      signature: String(row.signature),
      docstring: String(row.docstring),
      summary: String(row.summary),
      contentHash: String(row.content_hash),
      tokenCount: Number(row.token_count),
      embedding
    }
  }

  upsertFileAndChunks(
    file: StoredFileMeta,
    chunks: readonly (Omit<ParsedChunk, 'calls'> & { calls?: string[]; summary?: string; embedding?: Float32Array | null })[]
  ): void {
    const db = this.requireDb()
    db.run('BEGIN TRANSACTION')
    try {
      db.run(
        'INSERT OR REPLACE INTO files (path, sha256, mtime_ms, size_bytes, language, indexed_at) VALUES (?, ?, ?, ?, ?, ?)',
        [file.path, file.sha256, file.mtimeMs, file.sizeBytes, file.language, file.indexedAt]
      )
      db.run('DELETE FROM chunks WHERE file_path = ?', [file.path])
      for (const chunk of chunks) {
        const blob = chunk.embedding ? serializeVector(chunk.embedding) : null
        db.run(
          `INSERT INTO chunks (
            id, file_path, symbol_name, parent_symbol, kind, start_line, end_line,
            content, signature, docstring, summary, content_hash, token_count, embedding
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            chunk.id,
            chunk.filePath,
            chunk.symbolName,
            chunk.parentSymbol,
            chunk.kind,
            chunk.startLine,
            chunk.endLine,
            chunk.content,
            chunk.signature,
            chunk.docstring,
            chunk.summary ?? '',
            chunk.contentHash,
            chunk.tokenCount,
            blob
          ]
        )
      }
      db.run('COMMIT')
      this.scheduleSave()
    } catch (error) {
      db.run('ROLLBACK')
      throw error
    }
  }

  updateChunkEmbedding(chunkId: string, embedding: Float32Array): void {
    this.requireDb().run('UPDATE chunks SET embedding = ? WHERE id = ?', [serializeVector(embedding), chunkId])
    this.scheduleSave()
  }

  updateChunkEmbeddingsBatch(items: ReadonlyArray<{ id: string; embedding: Float32Array }>): void {
    if (items.length === 0) return
    const db = this.requireDb()
    db.run('BEGIN TRANSACTION')
    try {
      for (const item of items) {
        db.run('UPDATE chunks SET embedding = ? WHERE id = ?', [serializeVector(item.embedding), item.id])
      }
      db.run('COMMIT')
      this.scheduleSave()
    } catch (error) {
      db.run('ROLLBACK')
      throw error
    }
  }

  getPendingEmbeddingChunks(limit?: number): StoredChunkRow[] {
    const sql = typeof limit === 'number' && limit > 0
      ? 'SELECT * FROM chunks WHERE embedding IS NULL ORDER BY file_path ASC, start_line ASC LIMIT ?'
      : 'SELECT * FROM chunks WHERE embedding IS NULL ORDER BY file_path ASC, start_line ASC'
    const rows = typeof limit === 'number' && limit > 0
      ? this.queryAll<Record<string, unknown>>(sql, [Math.floor(limit)])
      : this.queryAll<Record<string, unknown>>(sql)
    return rows.map(row => this.mapChunkRow(row))
  }

  getEmbeddingCounts(): { totalChunks: number; embeddedChunks: number } {
    const rows = this.queryAll<{ total: number; embedded: number }>(
      'SELECT COUNT(*) AS total, COUNT(embedding) AS embedded FROM chunks'
    )
    return {
      totalChunks: Number(rows[0]?.total ?? 0),
      embeddedChunks: Number(rows[0]?.embedded ?? 0)
    }
  }

  clearAllEmbeddings(): void {
    this.requireDb().run('UPDATE chunks SET embedding = NULL')
    this.scheduleSave()
  }

  async getDbFileSizeBytes(): Promise<number> {
    try {
      const stat = await fs.stat(this.dbFilePath)
      if (!this.dirty) return stat.size
      return Math.max(stat.size, this.db ? this.db.export().byteLength : 0)
    } catch {
      return this.db ? this.db.export().byteLength : 0
    }
  }

  removeFile(filePath: string): void {
    const db = this.requireDb()
    db.run('DELETE FROM chunks WHERE file_path = ?', [filePath])
    db.run('DELETE FROM files WHERE path = ?', [filePath])
    this.scheduleSave()
  }

  replaceAllEdges(edges: readonly CodeEdgeRecord[]): void {
    const db = this.requireDb()
    db.run('BEGIN TRANSACTION')
    try {
      db.run('DELETE FROM edges')
      for (const edge of edges) {
        db.run(
          'INSERT INTO edges (source_chunk_id, target_chunk_id, target_path, target_symbol, edge_type, weight) VALUES (?, ?, ?, ?, ?, ?)',
          [edge.sourceChunkId, edge.targetChunkId, edge.targetPath, edge.targetSymbol, edge.edgeType, edge.weight]
        )
      }
      db.run('COMMIT')
      this.scheduleSave()
    } catch (error) {
      db.run('ROLLBACK')
      throw error
    }
  }

  getAllEdges(): CodeEdgeRecord[] {
    const rows = this.queryAll<Record<string, unknown>>('SELECT * FROM edges')
    return rows.map(r => ({
      sourceChunkId: String(r.source_chunk_id),
      targetChunkId: r.target_chunk_id ? String(r.target_chunk_id) : null,
      targetPath: String(r.target_path),
      targetSymbol: r.target_symbol ? String(r.target_symbol) : null,
      edgeType: String(r.edge_type) as CodeEdgeType,
      weight: Number(r.weight)
    }))
  }

  getEdgeCount(): number {
    const rows = this.queryAll<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM edges')
    return Number(rows[0]?.cnt ?? 0)
  }

  insertDecision(row: StoredDecisionRow): void {
    this.requireDb().run(
      'INSERT OR REPLACE INTO decisions (id, session_id, title, rationale, tags_json, created_at, embedding) VALUES (?, ?, ?, ?, ?, ?, NULL)',
      [row.id, row.sessionId, row.title, row.rationale, JSON.stringify(row.tags), row.createdAt]
    )
    this.scheduleSave()
  }

  getDecisions(): StoredDecisionRow[] {
    const rows = this.queryAll<Record<string, unknown>>('SELECT id, session_id, title, rationale, tags_json, created_at FROM decisions ORDER BY created_at DESC')
    return rows.map(r => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      title: String(r.title),
      rationale: String(r.rationale),
      tags: safeParseStringArray(r.tags_json),
      createdAt: Number(r.created_at)
    }))
  }

  deleteDecision(id: string): boolean {
    const existed = this.queryAll<{ id: string }>('SELECT id FROM decisions WHERE id = ?', [id]).length > 0
    if (!existed) return false
    this.requireDb().run('DELETE FROM decisions WHERE id = ?', [id])
    this.scheduleSave()
    return true
  }

  upsertCodeArea(row: StoredCodeAreaRow): void {
    this.requireDb().run(
      'INSERT OR REPLACE INTO code_areas (id, session_id, area_name, paths_json, summary, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      [row.id, row.sessionId, row.areaName, JSON.stringify(row.paths), row.summary, row.updatedAt]
    )
    this.scheduleSave()
  }

  getCodeAreas(): StoredCodeAreaRow[] {
    const rows = this.queryAll<Record<string, unknown>>('SELECT * FROM code_areas ORDER BY updated_at DESC')
    return rows.map(r => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      areaName: String(r.area_name),
      paths: safeParseStringArray(r.paths_json),
      summary: String(r.summary),
      updatedAt: Number(r.updated_at)
    }))
  }

  deleteCodeArea(id: string): boolean {
    const existed = this.queryAll<{ id: string }>('SELECT id FROM code_areas WHERE id = ?', [id]).length > 0
    if (!existed) return false
    this.requireDb().run('DELETE FROM code_areas WHERE id = ?', [id])
    this.scheduleSave()
    return true
  }

  insertSessionEvent(row: StoredSessionEventRow): void {
    this.requireDb().run(
      'INSERT OR REPLACE INTO session_events (id, session_id, turn_index, summary, files_touched_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [row.id, row.sessionId, row.turnIndex, row.summary, JSON.stringify(row.filesTouched), row.createdAt]
    )
    this.scheduleSave()
  }

  getSessionEvents(limit = 30, sessionId?: string): StoredSessionEventRow[] {
    const rows = sessionId
      ? this.queryAll<Record<string, unknown>>(
          'SELECT * FROM session_events WHERE session_id = ? ORDER BY created_at DESC LIMIT ?',
          [sessionId, limit]
        )
      : this.queryAll<Record<string, unknown>>(
          'SELECT * FROM session_events ORDER BY created_at DESC LIMIT ?',
          [limit]
        )
    return rows.map(r => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      turnIndex: Number(r.turn_index),
      summary: String(r.summary),
      filesTouched: safeParseStringArray(r.files_touched_json),
      createdAt: Number(r.created_at)
    }))
  }

  recordSavings(sessionId: string, toolName: string, baselineTokens: number, returnedTokens: number, createdAt = Date.now()): void {
    const saved = Math.max(0, baselineTokens - returnedTokens)
    this.requireDb().run(
      'INSERT INTO savings_log (session_id, tool_name, baseline_tokens, returned_tokens, saved_tokens, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [sessionId || 'default', toolName, baselineTokens, returnedTokens, saved, createdAt]
    )
    this.scheduleSave()
  }

  getSavingsSummary(sessionId?: string): TokenSavingsSummary {
    const rows = sessionId
      ? this.queryAll<{ cnt: number; base: number | null; ret: number | null; saved: number | null }>(
          'SELECT COUNT(*) AS cnt, SUM(baseline_tokens) AS base, SUM(returned_tokens) AS ret, SUM(saved_tokens) AS saved FROM savings_log WHERE session_id = ?',
          [sessionId]
        )
      : this.queryAll<{ cnt: number; base: number | null; ret: number | null; saved: number | null }>(
          'SELECT COUNT(*) AS cnt, SUM(baseline_tokens) AS base, SUM(returned_tokens) AS ret, SUM(saved_tokens) AS saved FROM savings_log'
        )
    const r = rows[0]
    const totalCalls = Number(r?.cnt ?? 0)
    const baselineTokens = Number(r?.base ?? 0)
    const returnedTokens = Number(r?.ret ?? 0)
    const savedTokens = Number(r?.saved ?? 0)
    const savingsPercent = baselineTokens > 0 ? Math.round((savedTokens / baselineTokens) * 1000) / 10 : 0
    return { totalCalls, baselineTokens, returnedTokens, savedTokens, savingsPercent }
  }

  private scheduleSave(): void {
    this.dirty = true
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      void this.flush()
    }, 350)
  }

  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    if (!this.db || !this.dirty) return
    this.dirty = false
    const bytes = this.db.export()
    const target = this.dbFilePath
    const tmp = `${target}.${process.pid}.tmp`
    this.writing = this.writing.then(async () => {
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(tmp, bytes)
      await fs.rename(tmp, target)
    }).catch(() => {
      this.dirty = true
      void fs.rm(tmp, { force: true }).catch(() => {})
    })
    await this.writing
  }

  async close(): Promise<void> {
    await this.flush()
    if (this.db) {
      this.db.close()
      this.db = null
    }
  }
}

function extractProjectName(workspacePath: string | null, fallbackName: string): string {
  if (!workspacePath) return fallbackName
  const trimmed = workspacePath.replace(/[\\/]+$/, '')
  const parts = trimmed.split(/[\\/]/)
  return parts[parts.length - 1] || trimmed || fallbackName
}

export async function inspectWorkspaceContextDb(dbFilePath: string): Promise<WorkspaceVectorStorageItem | null> {
  try {
    const stat = await fs.stat(dbFilePath)
    if (!stat.isFile()) return null
    const dbFileName = path.basename(dbFilePath)
    const db = new WorkspaceContextDb(dbFilePath)
    await db.open()
    try {
      const workspacePath = db.getMeta('workspace_path')
      const lastIndexedRaw = db.getMeta('last_indexed_at')
      const lastIndexedAt = lastIndexedRaw && Number.isFinite(Number(lastIndexedRaw)) ? Number(lastIndexedRaw) : null
      const counts = db.getEmbeddingCounts()
      return {
        dbFileName,
        workspacePath,
        projectName: extractProjectName(workspacePath, dbFileName.replace(/\.db$/i, '')),
        sizeBytes: stat.size,
        chunkCount: counts.totalChunks,
        embeddedChunkCount: counts.embeddedChunks,
        lastIndexedAt
      }
    } finally {
      await db.close()
    }
  } catch {
    return null
  }
}

function safeParseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string') return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}
