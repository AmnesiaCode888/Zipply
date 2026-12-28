export interface WorkspaceFileEntry { name: string; path: string; kind: 'file' | 'directory' }
export type WorkspaceTextWriteResult = { data: true; error?: never; conflict?: never } | { error: string; conflict?: { diskText: string } }

export type WorkspaceFilesResult<T> = { data: T; error?: never } | { data?: never; error: string }
export interface WorkspaceDiagnostic { line: number; column: number; endLine?: number; endColumn?: number; message: string; category: string; code?: string | number }
export interface WorkspaceDiagnostics { supported: boolean; items: WorkspaceDiagnostic[]; truncated?: boolean; reason?: string; needsServer?: boolean; scope?: 'syntax' | 'semantic' }
export type SqliteCellValue = string | number | boolean | null
export interface SqliteColumnInfo { name: string; type: string; pk: boolean; notnull: boolean }
export interface SqliteTableInfo { name: string; type: 'table' | 'view'; rowCount: number; columns: SqliteColumnInfo[] }
export interface SqliteQueryResult { columns: string[]; rows: SqliteCellValue[][]; totalRows?: number; truncated?: boolean; elapsedMs: number }
export interface SqliteQueryRequest { table?: string; sql?: string; limit?: number; offset?: number }

export interface EmbeddedMediaAsset {
  id: string
  mime: string
  bytes: Uint8Array
}

export interface SpreadsheetMergeRange {
  row: number
  col: number
  rowSpan: number
  colSpan: number
}

export interface SpreadsheetCellValue {
  text: string
  formula?: string
  kind: 'empty' | 'string' | 'number' | 'boolean' | 'date' | 'error'
}

export interface SpreadsheetSheetMeta {
  name: string
  rowCount: number
  colCount: number
}

export interface SpreadsheetPageData {
  sheet: string
  columns: string[]
  rows: SpreadsheetCellValue[][]
  merges: SpreadsheetMergeRange[]
  totalRows: number
  totalCols: number
  offset: number
  limit: number
  truncated: boolean
  elapsedMs: number
}

export interface SpreadsheetQueryRequest {
  sheet?: string
  offset?: number
  limit?: number
  search?: string
}

export interface DocumentHeading {
  level: number
  text: string
  id: string
}

export interface DocumentStats {
  words: number
  chars: number
  paragraphs: number
}

export interface PptxSlideData {
  index: number
  title: string
  texts: string[]
  tables: string[][][]
  notes: string
  imageIds: string[]
}

export interface ArchiveEntryInfo {
  path: string
  name: string
  dir: boolean
  size: number
  compressedSize: number
  ext: string
}

export interface TextChunkQueryRequest {
  offsetBytes: number
  maxBytes?: number
  direction?: 'forward' | 'backward'
  search?: string
}

export interface TextChunkQueryResult {
  text: string
  offsetBytes: number
  nextOffsetBytes: number
  prevOffsetBytes: number
  totalBytes: number
  hasMore: boolean
  hasPrev: boolean
  matchOffsetBytes?: number | null
  searchNextOffsetBytes?: number
}

export interface ExternalFileTarget {
  token: string
  name: string
  size: number
}

export type PreviewMediaType =
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'spreadsheet'
  | 'document'
  | 'archive'
  | 'text'
  | 'sqlite'

export type WorkspaceFilePreview =
  | { kind: 'text'; text: string; size: number; truncated?: boolean; chunked?: boolean; nextOffsetBytes?: number }
  | { kind: 'csv'; text: string; size: number; truncated: boolean; chunked?: boolean; nextOffsetBytes?: number }
  | { kind: 'image'; mime: string; bytes: Uint8Array; size: number }
  | { kind: 'video'; mime: string; bytes: Uint8Array; size: number }
  | { kind: 'audio'; mime: string; bytes: Uint8Array; size: number }
  | { kind: 'pdf'; bytes: Uint8Array; size: number; fallbackText?: string }
  | { kind: 'sqlite'; size: number; tables: SqliteTableInfo[]; initialTable?: string; initialData?: SqliteQueryResult }
  | { kind: 'spreadsheet'; format: 'xlsx' | 'xlsm' | 'ods'; size: number; sheets: SpreadsheetSheetMeta[]; activeSheet: string; data: SpreadsheetPageData }
  | { kind: 'docx'; format: 'docx' | 'odt' | 'rtf' | 'doc'; size: number; html: string; plainText: string; images: EmbeddedMediaAsset[]; headings: DocumentHeading[]; stats: DocumentStats; warning?: string }
  | { kind: 'pptx'; size: number; slides: PptxSlideData[]; images: EmbeddedMediaAsset[] }
  | { kind: 'archive'; format: 'zip'; size: number; totalEntries: number; totalUncompressed: number; truncated: boolean; entries: ArchiveEntryInfo[] }
  | { kind: 'too-large'; size: number; maxSize: number; mediaType: PreviewMediaType }
  | { kind: 'binary'; size: number }
