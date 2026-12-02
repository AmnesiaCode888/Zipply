export interface WorkspaceFileEntry { name: string; path: string; kind: 'file' | 'directory' }
export type WorkspaceFilesResult<T> = { data: T; error?: never } | { data?: never; error: string }
export interface WorkspaceDiagnostic { line: number; column: number; endLine?: number; endColumn?: number; message: string; category: string; code?: string | number }
export interface WorkspaceDiagnostics { supported: boolean; items: WorkspaceDiagnostic[]; truncated?: boolean; reason?: string; needsServer?: boolean; scope?: 'syntax' | 'semantic' }
export type SqliteCellValue = string | number | boolean | null
export interface SqliteColumnInfo { name: string; type: string; pk: boolean; notnull: boolean }
export interface SqliteTableInfo { name: string; type: 'table' | 'view'; rowCount: number; columns: SqliteColumnInfo[] }
export interface SqliteQueryResult { columns: string[]; rows: SqliteCellValue[][]; totalRows?: number; truncated?: boolean; elapsedMs: number }
export interface SqliteQueryRequest { table?: string; sql?: string; limit?: number; offset?: number }

export type WorkspaceFilePreview =
  | { kind: 'text'; text: string; size: number }
  | { kind: 'image'; mime: string; bytes: Uint8Array; size: number }
  | { kind: 'video'; mime: string; bytes: Uint8Array; size: number }
  | { kind: 'sqlite'; size: number; tables: SqliteTableInfo[]; initialTable?: string; initialData?: SqliteQueryResult }
  | { kind: 'too-large'; size: number; maxSize: number; mediaType: 'image' | 'video' | 'text' | 'sqlite' }
  | { kind: 'binary'; size: number }
