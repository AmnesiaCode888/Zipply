import * as fs from 'fs/promises'
import * as path from 'path'
import { inspectSqliteBytes, querySqliteBytes } from './SqliteInspector'
import { inspectSpreadsheetBytes, querySpreadsheetBytes } from './SpreadsheetInspector'
import { inspectOfficeDocumentBytes, inspectPptxBytes } from './OfficeDocumentInspector'
import { inspectZipArchiveBytes, readZipEntryBytes } from './ArchiveInspector'
import type {
  SpreadsheetPageData,
  SpreadsheetQueryRequest,
  SqliteQueryRequest,
  SqliteQueryResult,
  TextChunkQueryRequest,
  TextChunkQueryResult,
  WorkspaceFileEntry,
  WorkspaceFilePreview,
  WorkspaceDiagnostics
} from '../../shared/workspaceFiles'
import { analyze } from '../agent/services/TypeScriptAnalysis'
import { randomUUID } from 'crypto'
import { analyzePython } from '../agent/services/PythonAnalysis'
import { analyzeGeneric, detectLanguageServer, hasLanguageServer, languageServerName } from '../agent/services/GenericLanguageAnalysis'

const MAX_FILE_SIZE = 2_000_000
const CHUNK_PREVIEW_BYTES = 512 * 1024
const MAX_CHUNK_BYTES = 2_000_000
const MAX_SEARCH_SCAN_BYTES = 512 * 1024 * 1024
const MAX_IMAGE_PREVIEW_SIZE = 15_000_000
const MAX_VIDEO_PREVIEW_SIZE = 100_000_000
const MAX_AUDIO_PREVIEW_SIZE = 50_000_000
const MAX_PDF_PREVIEW_SIZE = 50_000_000
const MAX_SPREADSHEET_PREVIEW_SIZE = 30_000_000
const MAX_OFFICE_PREVIEW_SIZE = 30_000_000
const MAX_ARCHIVE_PREVIEW_SIZE = 50_000_000
const MAX_ARCHIVE_ENTRY_BYTES = 15_000_000
const MAX_SQLITE_PREVIEW_SIZE = 50_000_000
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'ascii')
const SQLITE_EXTS = new Set(['.sqlite', '.sqlite3', '.db', '.s3db', '.db3'])

const AUDIO_MIME_BY_EXT: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.weba': 'audio/webm'
}

const SPREADSHEET_FORMAT_BY_EXT: Record<string, 'xlsx' | 'xlsm' | 'ods'> = {
  '.xlsx': 'xlsx',
  '.xlsm': 'xlsm',
  '.ods': 'ods'
}

const OFFICE_FORMAT_BY_EXT: Record<string, 'docx' | 'odt' | 'rtf' | 'doc'> = {
  '.docx': 'docx',
  '.odt': 'odt',
  '.rtf': 'rtf',
  '.doc': 'doc'
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.apng': 'image/apng'
}

const VIDEO_MIME_BY_EXT: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4',
  '.ogv': 'video/ogg',
  '.mkv': 'video/x-matroska'
}

async function resolveInside(root: string, relative: string): Promise<string> {
  if (typeof root !== 'string' || !path.isAbsolute(root) || typeof relative !== 'string' || path.isAbsolute(relative)) throw new Error('Недопустимый путь.')
  const actualRoot = await fs.realpath(root)
  const actual = await fs.realpath(path.resolve(actualRoot, relative || '.'))
  const rel = path.relative(actualRoot, actual)
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error('Путь находится вне рабочей папки.')
  return actual
}

async function resolveTargetInsideRoot(root: string, relative: string): Promise<{ actualRoot: string; target: string; cleanRelative: string }> {
  if (typeof root !== 'string' || !path.isAbsolute(root) || typeof relative !== 'string' || path.isAbsolute(relative)) {
    throw new Error('Недопустимый путь.')
  }
  const cleanRelative = relative.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim()
  if (!cleanRelative || cleanRelative === '.' || cleanRelative.split('/').some(seg => seg === '..' || seg === '.')) {
    throw new Error('Недопустимое имя или путь.')
  }
  const actualRoot = await fs.realpath(root)
  const target = path.resolve(actualRoot, cleanRelative)
  const rel = path.relative(actualRoot, target)
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error('Путь находится вне рабочей папки.')
  }
  // Ensure existing ancestor does not symlink outside workspace root
  const parts = rel.split(path.sep)
  let current = actualRoot
  for (let i = 0; i < parts.length - 1; i++) {
    current = path.join(current, parts[i])
    try {
      const real = await fs.realpath(current)
      const ancestorRel = path.relative(actualRoot, real)
      if (ancestorRel === '..' || ancestorRel.startsWith(`..${path.sep}`) || path.isAbsolute(ancestorRel)) {
        throw new Error('Путь ведёт за пределы рабочей папки.')
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') break
      throw err
    }
  }
  return { actualRoot, target, cleanRelative }
}

export async function createWorkspaceFile(root: string, relative: string, content = ''): Promise<string> {
  const { target, cleanRelative } = await resolveTargetInsideRoot(root, relative)
  await fs.mkdir(path.dirname(target), { recursive: true })
  try {
    await fs.writeFile(target, content, { encoding: 'utf8', flag: 'wx' })
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
      throw new Error(`Файл «${cleanRelative}» уже существует.`)
    }
    throw err
  }
  return cleanRelative
}

export async function createWorkspaceDir(root: string, relative: string): Promise<string> {
  const { target, cleanRelative } = await resolveTargetInsideRoot(root, relative)
  const existing = await fs.lstat(target).catch(() => null)
  if (existing) {
    throw new Error(`«${cleanRelative}» уже существует.`)
  }
  await fs.mkdir(target, { recursive: true })
  return cleanRelative
}

export async function renameWorkspaceEntry(root: string, oldRelative: string, newRelative: string): Promise<string> {
  const src = await resolveTargetInsideRoot(root, oldRelative)
  const dst = await resolveTargetInsideRoot(root, newRelative)
  await fs.lstat(src.target)
  const dstExists = await fs.lstat(dst.target).catch(() => null)
  if (dstExists && src.target.toLowerCase() !== dst.target.toLowerCase()) {
    throw new Error(`«${dst.cleanRelative}» уже существует.`)
  }
  await fs.mkdir(path.dirname(dst.target), { recursive: true })
  await fs.rename(src.target, dst.target)
  return dst.cleanRelative
}

export async function deleteWorkspaceEntry(root: string, relative: string): Promise<void> {
  const { target } = await resolveTargetInsideRoot(root, relative)
  const real = await resolveInside(root, relative)
  await fs.rm(real || target, { recursive: true, force: false })
}

const fileNameOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

export async function listWorkspaceFiles(root: string, relative: string): Promise<WorkspaceFileEntry[]> {
  const directory = await resolveInside(root, relative)
  const entries = await fs.readdir(directory, { withFileTypes: true })
  const result: WorkspaceFileEntry[] = []
  for (const entry of entries) {
    const entryPath = path.join(relative, entry.name)
    let kind: WorkspaceFileEntry['kind']
    if (entry.isSymbolicLink()) {
      try {
        const stat = await fs.stat(await resolveInside(root, entryPath))
        if (!stat.isDirectory() && !stat.isFile()) continue
        kind = stat.isDirectory() ? 'directory' : 'file'
      } catch { continue }
    } else if (entry.isDirectory()) kind = 'directory'
    else if (entry.isFile()) kind = 'file'
    else continue
    result.push({ name: entry.name, path: entryPath, kind })
  }
  return result.sort((a, b) => a.kind === b.kind ? fileNameOrder.compare(a.name, b.name) : a.kind === 'directory' ? -1 : 1)
}

export async function resolveWorkspaceRevealPath(root: string, relative: string): Promise<string> {
  const target = await resolveInside(root, relative)
  await fs.stat(target)
  return target
}

async function readExactBytes(handle: fs.FileHandle, maxSize: number, statSize: number): Promise<Buffer> {
  const buffer = Buffer.alloc(Math.min(maxSize + 1, statSize + 1))
  let totalRead = 0
  while (totalRead < buffer.length) {
    const { bytesRead } = await handle.read(buffer, totalRead, buffer.length - totalRead, totalRead)
    if (bytesRead === 0) break
    totalRead += bytesRead
  }
  if (totalRead > maxSize) throw new Error('Файл превышает допустимый размер.')
  if (totalRead > statSize) throw new Error('Файл изменился во время чтения. Попробуйте ещё раз.')
  return buffer.subarray(0, totalRead)
}

export async function inspectPreviewBuffer(
  extInput: string,
  bytes: Buffer,
  statSize?: number
): Promise<WorkspaceFilePreview> {
  const ext = extInput.startsWith('.') ? extInput.toLowerCase() : (extInput ? `.${extInput.toLowerCase()}` : '')
  const totalSize = statSize ?? bytes.byteLength
  const imageMime = IMAGE_MIME_BY_EXT[ext]
  if (imageMime) {
    return { kind: 'image', mime: imageMime, bytes: new Uint8Array(bytes), size: bytes.byteLength }
  }
  const videoMime = VIDEO_MIME_BY_EXT[ext]
  if (videoMime) {
    return { kind: 'video', mime: videoMime, bytes: new Uint8Array(bytes), size: bytes.byteLength }
  }
  const audioMime = AUDIO_MIME_BY_EXT[ext]
  if (audioMime) {
    return { kind: 'audio', mime: audioMime, bytes: new Uint8Array(bytes), size: bytes.byteLength }
  }
  if (ext === '.pdf') {
    return { kind: 'pdf', bytes: new Uint8Array(bytes), size: bytes.byteLength }
  }

  const hasSqliteHeader = bytes.byteLength >= 16 && bytes.subarray(0, 16).equals(SQLITE_HEADER)
  if (hasSqliteHeader || (SQLITE_EXTS.has(ext) && bytes.byteLength === 0)) {
    const info = await inspectSqliteBytes(new Uint8Array(bytes))
    return { kind: 'sqlite', size: bytes.byteLength, ...info }
  }

  const spreadsheetFormat = SPREADSHEET_FORMAT_BY_EXT[ext]
  if (spreadsheetFormat) {
    const info = await inspectSpreadsheetBytes(new Uint8Array(bytes), spreadsheetFormat)
    return { kind: 'spreadsheet', format: spreadsheetFormat, size: bytes.byteLength, ...info }
  }

  const officeFormat = OFFICE_FORMAT_BY_EXT[ext]
  if (officeFormat) {
    const doc = await inspectOfficeDocumentBytes(new Uint8Array(bytes), officeFormat)
    return { kind: 'docx', size: bytes.byteLength, ...doc }
  }

  if (ext === '.pptx') {
    const pptx = await inspectPptxBytes(new Uint8Array(bytes))
    return { kind: 'pptx', size: bytes.byteLength, ...pptx }
  }

  if (ext === '.zip') {
    const arch = inspectZipArchiveBytes(new Uint8Array(bytes))
    return { kind: 'archive', format: 'zip', size: bytes.byteLength, ...arch }
  }

  if ((ext === '.csv' || ext === '.tsv') && totalSize > bytes.byteLength) {
    if (bytes.includes(0)) return { kind: 'binary', size: totalSize }
    try {
      const text = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(bytes)
      return { kind: 'csv', text, size: totalSize, truncated: true, chunked: true, nextOffsetBytes: bytes.byteLength }
    } catch {
      return { kind: 'binary', size: totalSize }
    }
  }

  if (bytes.includes(0)) return { kind: 'binary', size: totalSize }
  if (totalSize > bytes.byteLength) {
    try {
      const text = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(bytes)
      return { kind: 'text', text, size: totalSize, truncated: true, chunked: true, nextOffsetBytes: bytes.byteLength }
    } catch {
      return { kind: 'binary', size: totalSize }
    }
  }
  try {
    return { kind: 'text', text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), size: bytes.byteLength }
  } catch {
    return { kind: 'binary', size: bytes.byteLength }
  }
}

export async function inspectPreviewForPath(absPath: string): Promise<WorkspaceFilePreview> {
  const ext = path.extname(absPath).toLowerCase()
  const handle = await fs.open(absPath, 'r')
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw new Error('Это не файл.')

    if (IMAGE_MIME_BY_EXT[ext]) {
      if (stat.size > MAX_IMAGE_PREVIEW_SIZE) {
        return { kind: 'too-large', size: stat.size, maxSize: MAX_IMAGE_PREVIEW_SIZE, mediaType: 'image' }
      }
      const bytes = await readExactBytes(handle, MAX_IMAGE_PREVIEW_SIZE, stat.size)
      return inspectPreviewBuffer(ext, bytes, stat.size)
    }

    if (VIDEO_MIME_BY_EXT[ext]) {
      if (stat.size > MAX_VIDEO_PREVIEW_SIZE) {
        return { kind: 'too-large', size: stat.size, maxSize: MAX_VIDEO_PREVIEW_SIZE, mediaType: 'video' }
      }
      const bytes = await readExactBytes(handle, MAX_VIDEO_PREVIEW_SIZE, stat.size)
      return inspectPreviewBuffer(ext, bytes, stat.size)
    }

    if (AUDIO_MIME_BY_EXT[ext]) {
      if (stat.size > MAX_AUDIO_PREVIEW_SIZE) {
        return { kind: 'too-large', size: stat.size, maxSize: MAX_AUDIO_PREVIEW_SIZE, mediaType: 'audio' }
      }
      const bytes = await readExactBytes(handle, MAX_AUDIO_PREVIEW_SIZE, stat.size)
      return inspectPreviewBuffer(ext, bytes, stat.size)
    }

    if (ext === '.pdf') {
      if (stat.size > MAX_PDF_PREVIEW_SIZE) {
        return { kind: 'too-large', size: stat.size, maxSize: MAX_PDF_PREVIEW_SIZE, mediaType: 'pdf' }
      }
      const bytes = await readExactBytes(handle, MAX_PDF_PREVIEW_SIZE, stat.size)
      return inspectPreviewBuffer(ext, bytes, stat.size)
    }

    if (SPREADSHEET_FORMAT_BY_EXT[ext]) {
      if (stat.size > MAX_SPREADSHEET_PREVIEW_SIZE) {
        return { kind: 'too-large', size: stat.size, maxSize: MAX_SPREADSHEET_PREVIEW_SIZE, mediaType: 'spreadsheet' }
      }
      const bytes = await readExactBytes(handle, MAX_SPREADSHEET_PREVIEW_SIZE, stat.size)
      return inspectPreviewBuffer(ext, bytes, stat.size)
    }

    if (OFFICE_FORMAT_BY_EXT[ext] || ext === '.pptx') {
      if (stat.size > MAX_OFFICE_PREVIEW_SIZE) {
        return { kind: 'too-large', size: stat.size, maxSize: MAX_OFFICE_PREVIEW_SIZE, mediaType: 'document' }
      }
      const bytes = await readExactBytes(handle, MAX_OFFICE_PREVIEW_SIZE, stat.size)
      return inspectPreviewBuffer(ext, bytes, stat.size)
    }

    if (ext === '.zip') {
      if (stat.size > MAX_ARCHIVE_PREVIEW_SIZE) {
        return { kind: 'too-large', size: stat.size, maxSize: MAX_ARCHIVE_PREVIEW_SIZE, mediaType: 'archive' }
      }
      const bytes = await readExactBytes(handle, MAX_ARCHIVE_PREVIEW_SIZE, stat.size)
      return inspectPreviewBuffer(ext, bytes, stat.size)
    }

    const head = Buffer.alloc(16)
    const { bytesRead: headRead } = await handle.read(head, 0, 16, 0)
    const hasSqliteHeader = headRead >= 16 && head.subarray(0, 16).equals(SQLITE_HEADER)
    if (hasSqliteHeader || (SQLITE_EXTS.has(ext) && stat.size === 0)) {
      if (stat.size > MAX_SQLITE_PREVIEW_SIZE) {
        return { kind: 'too-large', size: stat.size, maxSize: MAX_SQLITE_PREVIEW_SIZE, mediaType: 'sqlite' }
      }
      const bytes = await readExactBytes(handle, MAX_SQLITE_PREVIEW_SIZE, stat.size)
      return inspectPreviewBuffer(ext, bytes, stat.size)
    }

    if (stat.size > MAX_FILE_SIZE) {
      const probeSize = Math.min(8192, stat.size)
      const probe = Buffer.alloc(probeSize)
      const { bytesRead: probeRead } = await handle.read(probe, 0, probeSize, 0)
      if (probe.subarray(0, probeRead).includes(0)) {
        return { kind: 'binary', size: stat.size }
      }
      const win = await readChunkWindow(handle, 0, CHUNK_PREVIEW_BYTES, stat.size, 'forward')
      const isCsv = ext === '.csv' || ext === '.tsv'
      return {
        kind: isCsv ? 'csv' : 'text',
        text: win.text,
        size: stat.size,
        truncated: true,
        chunked: true,
        nextOffsetBytes: win.nextOffsetBytes
      }
    }
    const bytes = await readExactBytes(handle, MAX_FILE_SIZE, stat.size)
    return inspectPreviewBuffer(ext, bytes, stat.size)
  } finally {
    await handle.close()
  }
}

export async function readWorkspacePreview(root: string, relative: string): Promise<WorkspaceFilePreview> {
  const file = await resolveInside(root, relative)
  return inspectPreviewForPath(file)
}

export async function querySqliteAtPath(
  absPath: string,
  req: SqliteQueryRequest
): Promise<SqliteQueryResult> {
  const handle = await fs.open(absPath, 'r')
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw new Error('Это не файл.')
    if (stat.size > MAX_SQLITE_PREVIEW_SIZE) {
      throw new Error('База SQLite превышает лимит 50 МБ.')
    }
    const bytes = await readExactBytes(handle, MAX_SQLITE_PREVIEW_SIZE, stat.size)
    return await querySqliteBytes(new Uint8Array(bytes), req)
  } finally {
    await handle.close()
  }
}

export async function queryWorkspaceSqlite(
  root: string,
  relative: string,
  req: SqliteQueryRequest
): Promise<SqliteQueryResult> {
  const file = await resolveInside(root, relative)
  return querySqliteAtPath(file, req)
}

export async function querySpreadsheetAtPath(
  absPath: string,
  req: SpreadsheetQueryRequest
): Promise<SpreadsheetPageData> {
  const format = SPREADSHEET_FORMAT_BY_EXT[path.extname(absPath).toLowerCase()]
  if (!format) {
    throw new Error('Формат таблицы не поддерживается.')
  }
  const handle = await fs.open(absPath, 'r')
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw new Error('Это не файл.')
    if (stat.size > MAX_SPREADSHEET_PREVIEW_SIZE) {
      throw new Error('Таблица превышает лимит 30 МБ.')
    }
    const bytes = await readExactBytes(handle, MAX_SPREADSHEET_PREVIEW_SIZE, stat.size)
    return await querySpreadsheetBytes(new Uint8Array(bytes), format, req)
  } finally {
    await handle.close()
  }
}

export async function queryWorkspaceSpreadsheet(
  root: string,
  relative: string,
  req: SpreadsheetQueryRequest
): Promise<SpreadsheetPageData> {
  const file = await resolveInside(root, relative)
  return querySpreadsheetAtPath(file, req)
}

export async function readArchiveEntryAtPath(
  absPath: string,
  entryPath: string
): Promise<WorkspaceFilePreview> {
  if (path.posix.extname(entryPath.replace(/\\/g, '/')).toLowerCase() === '.zip') {
    throw new Error('Просмотр вложенных ZIP-архивов не поддерживается.')
  }
  const handle = await fs.open(absPath, 'r')
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw new Error('Это не файл.')
    if (stat.size > MAX_ARCHIVE_PREVIEW_SIZE) {
      throw new Error('Архив превышает лимит 50 МБ.')
    }
    const bytes = await readExactBytes(handle, MAX_ARCHIVE_PREVIEW_SIZE, stat.size)
    const entry = readZipEntryBytes(new Uint8Array(bytes), entryPath, MAX_ARCHIVE_ENTRY_BYTES)
    const entryExt = path.posix.extname(entry.name).toLowerCase()
    return inspectPreviewBuffer(entryExt, Buffer.from(entry.bytes))
  } finally {
    await handle.close()
  }
}

export async function readWorkspaceArchiveEntry(
  root: string,
  relative: string,
  entryPath: string
): Promise<WorkspaceFilePreview> {
  const file = await resolveInside(root, relative)
  return readArchiveEntryAtPath(file, entryPath)
}

async function readExactRange(handle: fs.FileHandle, start: number, length: number): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0)
  const buf = Buffer.alloc(length)
  let total = 0
  while (total < length) {
    const { bytesRead } = await handle.read(buf, total, length - total, start + total)
    if (bytesRead === 0) break
    total += bytesRead
  }
  return buf.subarray(0, total)
}

function alignUtf8Start(buf: Buffer, idx: number): number {
  let i = Math.max(0, Math.min(idx, buf.length))
  while (i < buf.length && (buf[i] & 0xc0) === 0x80) i++
  return i
}

function alignUtf8End(buf: Buffer, idx: number): number {
  let i = Math.max(0, Math.min(idx, buf.length))
  if (i === buf.length) return i
  // If i lands in the middle of a UTF-8 multi-byte sequence, step back to its leading byte
  let back = i
  while (back > 0 && (buf[back] & 0xc0) === 0x80) back--
  if (back < i) {
    const lead = buf[back]
    const expectedLen =
      (lead & 0xe0) === 0xc0 ? 2 :
      (lead & 0xf0) === 0xe0 ? 3 :
      (lead & 0xf8) === 0xf0 ? 4 : 1
    if (back + expectedLen > i) return back
  }
  return i
}

async function readChunkWindow(
  handle: fs.FileHandle,
  offsetBytes: number,
  maxBytes: number,
  totalBytes: number,
  direction: 'forward' | 'backward',
  alreadyAligned = false
): Promise<TextChunkQueryResult> {
  const chunkLimit = Math.max(4096, Math.min(MAX_CHUNK_BYTES, Math.floor(maxBytes || CHUNK_PREVIEW_BYTES)))
  if (totalBytes <= 0) {
    return { text: '', offsetBytes: 0, nextOffsetBytes: 0, prevOffsetBytes: 0, totalBytes: 0, hasMore: false, hasPrev: false }
  }

  let windowStart: number
  let windowEnd: number
  if (direction === 'backward') {
    windowEnd = Math.max(0, Math.min(totalBytes, Math.floor(offsetBytes)))
    windowStart = Math.max(0, windowEnd - chunkLimit)
  } else {
    windowStart = Math.max(0, Math.min(totalBytes - 1, Math.floor(offsetBytes)))
    windowEnd = Math.min(totalBytes, windowStart + chunkLimit)
  }

  const raw = await readExactRange(handle, windowStart, windowEnd - windowStart)
  let sliceStart = 0
  let sliceEnd = raw.length

  if (windowStart > 0 && !alreadyAligned) {
    const firstNl = raw.indexOf(0x0a)
    if (firstNl !== -1 && firstNl + 1 < raw.length && (direction === 'backward' || firstNl < 16384)) {
      sliceStart = firstNl + 1
    } else {
      sliceStart = alignUtf8Start(raw, 0)
    }
  }

  if (direction === 'forward' && windowEnd < totalBytes) {
    const lastNl = raw.lastIndexOf(0x0a)
    if (lastNl > sliceStart) {
      sliceEnd = lastNl + 1
    } else {
      sliceEnd = alignUtf8End(raw, raw.length)
    }
  }

  const actualStart = windowStart + sliceStart
  const actualEnd = windowStart + sliceEnd
  const text = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(raw.subarray(sliceStart, sliceEnd))

  return {
    text,
    offsetBytes: actualStart,
    nextOffsetBytes: actualEnd,
    prevOffsetBytes: actualStart,
    totalBytes,
    hasMore: actualEnd < totalBytes,
    hasPrev: actualStart > 0
  }
}

export async function readTextChunkForPath(
  absPath: string,
  req: TextChunkQueryRequest,
  scanLimit = MAX_SEARCH_SCAN_BYTES
): Promise<TextChunkQueryResult> {
  const handle = await fs.open(absPath, 'r')
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw new Error('Это не файл.')
    const totalBytes = stat.size
    const maxBytes = Math.max(4096, Math.min(MAX_CHUNK_BYTES, Math.floor(req.maxBytes ?? CHUNK_PREVIEW_BYTES)))
    const search = req.search?.trim()

    if (search) {
      const needleLower = search.toLowerCase()
      const scanBlockSize = 1024 * 1024
      const overlap = Math.min(4096, Buffer.byteLength(search, 'utf8') * 4)
      let pos = Math.max(0, Math.min(totalBytes, Math.floor(req.offsetBytes || 0)))
      let scanned = 0
      let complete = pos >= totalBytes

      while (pos < totalBytes && scanned < scanLimit) {
        const readLen = Math.min(scanBlockSize, totalBytes - pos)
        const buf = await readExactRange(handle, pos, readLen)
        if (buf.length === 0) break
        const decoded = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(buf)
        const matchIdx = decoded.toLowerCase().indexOf(needleLower)
        if (matchIdx !== -1) {
          const byteOffsetInBuf = Buffer.byteLength(decoded.slice(0, matchIdx), 'utf8')
          const matchByte = pos + byteOffsetInBuf
          // Snap chunk start back to line boundary up to 8 KB before match
          const probeStart = Math.max(0, matchByte - 8192)
          const probe = await readExactRange(handle, probeStart, matchByte - probeStart)
          const lastNl = probe.lastIndexOf(0x0a)
          const chunkStart = lastNl !== -1 ? probeStart + lastNl + 1 : probeStart
          const win = await readChunkWindow(handle, chunkStart, maxBytes, totalBytes, 'forward', lastNl !== -1 || probeStart === 0)
          return { ...win, matchOffsetBytes: matchByte }
        }
        scanned += buf.length
        if (pos + buf.length >= totalBytes) { complete = true; break }
        pos += Math.max(1, buf.length - overlap)
      }

      const fallback = await readChunkWindow(handle, req.offsetBytes || 0, maxBytes, totalBytes, 'forward')
      return { ...fallback, matchOffsetBytes: null, ...(!complete && scanned > 0 ? { searchNextOffsetBytes: pos } : {}) }
    }

    return await readChunkWindow(
      handle,
      req.offsetBytes || 0,
      maxBytes,
      totalBytes,
      req.direction === 'backward' ? 'backward' : 'forward'
    )
  } finally {
    await handle.close()
  }
}

export async function readWorkspaceTextChunk(
  root: string,
  relative: string,
  req: TextChunkQueryRequest
): Promise<TextChunkQueryResult> {
  const file = await resolveInside(root, relative)
  return readTextChunkForPath(file, req)
}

export async function readWorkspaceText(root: string, relative: string): Promise<string> {
  const file = await resolveInside(root, relative)
  const handle = await fs.open(file, 'r')
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw new Error('Это не файл.')
    if (stat.size > MAX_FILE_SIZE) throw new Error('Файл больше 2 МБ.')
    const buffer = Buffer.alloc(Math.min(MAX_FILE_SIZE + 1, stat.size + 1))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    if (bytesRead > MAX_FILE_SIZE) throw new Error('Файл больше 2 МБ.')
    if (bytesRead > stat.size) throw new Error('Файл изменился во время чтения. Попробуйте ещё раз.')
    const bytes = buffer.subarray(0, bytesRead)
    if (bytes.includes(0)) throw new Error('Бинарный файл нельзя показать как текст.')
    try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }
    catch { throw new Error('Бинарный файл или неподдерживаемая кодировка.') }
  } finally { await handle.close() }
}

export class WorkspaceTextConflict extends Error {
  constructor(readonly diskText: string) {
    super('Файл изменился на диске.')
  }
}

const pendingWrites = new Map<string, Promise<void>>()
export async function writeWorkspaceText(root: string, relative: string, expected: string, content: string): Promise<void> {
  if (typeof expected !== 'string' || typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > MAX_FILE_SIZE) throw new Error('Недопустимое содержимое или размер файла больше 2 МБ.')
  const file = await resolveInside(root, relative)
  const previous = pendingWrites.get(file) || Promise.resolve()
  const operation = previous.catch(() => {}).then(async () => {
    const original = await readWorkspaceText(root, relative)
    if (original !== expected) throw new WorkspaceTextConflict(original)
    const stat = await fs.stat(file)
    const temporary = path.join(path.dirname(file), `.zipply-${randomUUID()}.tmp`)
    let created = false
    try {
      await fs.writeFile(temporary, content, { encoding: 'utf8', flag: 'wx', mode: stat.mode }); created = true
      if (await resolveInside(root, relative) !== file) throw new Error('Путь файла изменился. Сохранение отменено.')
      const current = await readWorkspaceText(root, relative)
      if (current !== expected) throw new WorkspaceTextConflict(current)
      await fs.rename(temporary, file); created = false
    } finally { if (created) await fs.unlink(temporary).catch(() => {}) }
  })
  pendingWrites.set(file, operation)
  try { await operation } finally { if (pendingWrites.get(file) === operation) pendingWrites.delete(file) }
}

export async function diagnoseWorkspaceFile(root: string, relative: string, signal?: AbortSignal, runServer = false, sourceText?: string): Promise<WorkspaceDiagnostics> {
  const diskText = await readWorkspaceText(root, relative)
  if (sourceText !== undefined && (typeof sourceText !== 'string' || Buffer.byteLength(sourceText, 'utf8') > 2_000_000)) throw new Error('Текст для проверки превышает лимит 2 МБ.')
  const text = sourceText ?? diskText
  const ext = path.extname(relative).toLowerCase()
  if (ext === '.css') {
    const { default: postcss } = await import('postcss')
    try { postcss.parse(text, { from: undefined }); return { supported: true, items: [], scope: 'syntax' } }
    catch (error) {
      if (!(error instanceof postcss.CssSyntaxError)) throw error
      const line = error.line || 1, column = error.column || 1
      return { supported: true, scope: 'syntax', items: [{ line, column, endLine: error.endLine || line, endColumn: error.endColumn || column + 1, category: 'Error', message: error.reason }] }
    }
  }
  if (ext === '.jsonc') {
    const ts = await import('typescript')
    const result = ts.parseConfigFileTextToJson(relative, text)
    if (!result.error) return { supported: true, items: [], scope: 'syntax' }
    const before = text.slice(0, result.error.start ?? text.length).split('\n')
    const line = before.length, column = before[before.length - 1].length + 1
    return { supported: true, scope: 'syntax', items: [{ line, column, endLine: line, endColumn: column + Math.max(1, result.error.length || 1), category: 'Error', code: result.error.code, message: ts.flattenDiagnosticMessageText(result.error.messageText, '\n') }] }
  }
  if (ext === '.json') {
    try { JSON.parse(text); return { supported: true, items: [], scope: 'syntax' } }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const match = /position (\d+)/i.exec(message)
      const before = text.slice(0, match ? Number(match[1]) : text.length)
      const lines = before.split('\n')
      return { supported: true, scope: 'syntax', items: [{ line: lines.length, column: lines[lines.length - 1].length + 1, endLine: lines.length, endColumn: lines[lines.length - 1].length + 2, category: 'Error', message }] }
    }
  }
  const typescript = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts'].includes(ext)
  const python = ['.py', '.pyi'].includes(ext)
  if (!typescript && !python && !hasLanguageServer(relative)) return { supported: false, items: [], reason: 'Диагностика для этого языка пока недоступна.' }
  if (!typescript && !runServer) return { supported: false, items: [], needsServer: true, reason: 'Языковой сервер может запускать программы проекта.' }
  const target = await resolveInside(root, relative)
  let result
  if (typescript) result = await analyze({ operation: 'diagnostics', path: target, sourceText: text }, root, signal)
  else if (python) result = await analyzePython({ operation: 'diagnostics', path: target, sourceText: text }, root, signal)
  else {
    const server = await detectLanguageServer(relative)
    if (!server) return { supported: false, items: [], needsServer: true, reason: `Языковой сервер ${languageServerName(relative)} не найден в PATH.` }
    result = await analyzeGeneric({ operation: 'diagnostics', path: target, sourceText: text }, root, server, signal)
  }
  if (result.error) throw new Error(result.error)
  return { supported: true, truncated: result.truncated, items: (result.items || []).filter(item => typeof item.line === 'number' && typeof item.column === 'number' && typeof item.message === 'string').map(item => ({ line: item.line as number, column: item.column as number, endLine: typeof item.endLine === 'number' ? item.endLine : undefined, endColumn: typeof item.endColumn === 'number' ? item.endColumn : undefined, message: item.message as string, category: String(item.category || 'Error'), code: typeof item.code === 'number' || typeof item.code === 'string' ? item.code : undefined })) }
}
