import * as fs from 'fs/promises'
import * as path from 'path'
import { randomUUID } from 'crypto'
import { unzipSync } from 'fflate'
import { formatByteSize } from '../../shared/codeContext'
import { isSafeUploadRelativePath, type AttachmentKind, type ChatAttachment } from '../../shared/attachments'
import { detectImageMime, inspectImageDimensions, normalizeImageForModel } from './ImageUploads'
import { inspectSqliteBytes } from './SqliteInspector'

export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024
const MAX_EXTRACTED = 120_000
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'ascii')
const SQLITE_EXTENSIONS = new Set(['sqlite', 'sqlite3', 'db', 's3db', 'db3'])
const OFFICE_DOC_EXTENSIONS = new Set(['pdf', 'docx', 'xlsx', 'ipynb'])
const STRICT_DOC_EXTENSIONS = new Set(['txt', 'md', 'log', 'csv', 'tsv', 'json', 'pdf', 'docx', 'xlsx'])

const MIME_BY_EXTENSION: Record<string, string> = {
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  log: 'text/plain; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  tsv: 'text/tab-separated-values; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  ts: 'text/typescript; charset=utf-8',
  py: 'text/x-python; charset=utf-8',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ipynb: 'application/x-ipynb+json',
  zip: 'application/zip',
  sqlite: 'application/vnd.sqlite3',
  sqlite3: 'application/vnd.sqlite3',
  db: 'application/vnd.sqlite3'
}

async function directory(workspace: string, create: boolean): Promise<string> {
  if (!path.isAbsolute(workspace || '')) throw new Error('Рабочая папка не указана.')
  const root = await fs.realpath(workspace)
  const parent = path.join(root, '.zipply')
  if (create) await fs.mkdir(parent, { recursive: true })
  const realParent = await fs.realpath(parent)
  if (path.dirname(realParent) !== root) throw new Error('Папка загрузок находится вне рабочей папки.')
  const dir = path.join(realParent, 'uploads')
  if (create) await fs.mkdir(dir, { recursive: true })
  const realDir = await fs.realpath(dir)
  if (path.dirname(realDir) !== realParent) throw new Error('Папка загрузок находится вне рабочей папки.')
  return realDir
}

function sanitizeFileName(name: unknown): string {
  if (typeof name !== 'string') return 'file'
  const base = name.split(/[\\/]/).pop()?.trim().slice(0, 255)
  return base || 'file'
}

function safeExtension(cleanName: string): string {
  const raw = path.extname(cleanName).slice(1).toLowerCase()
  return /^[a-z0-9]{1,16}$/.test(raw) ? raw : ''
}

function isUtf8TextBuffer(bytes: Buffer): string | null {
  if (bytes.length === 0) return ''
  const probeLen = Math.min(bytes.length, 8192)
  for (let i = 0; i < probeLen; i++) {
    if (bytes[i] === 0) return null
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

export function isSqliteBuffer(bytes: Buffer, ext: string): boolean {
  if (bytes.length >= 16 && bytes.subarray(0, 16).equals(SQLITE_HEADER)) return true
  return SQLITE_EXTENSIONS.has(ext) && bytes.length === 0
}

function joinNotebookField(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string').join('')
  return ''
}

export function extractIpynbText(bytes: Buffer): string {
  const parsed = JSON.parse(bytes.toString('utf8')) as {
    cells?: Array<{
      cell_type?: string
      execution_count?: number | null
      source?: unknown
      outputs?: Array<{
        output_type?: string
        text?: unknown
        ename?: string
        evalue?: string
        data?: Record<string, unknown>
      }>
    }>
  }

  if (!parsed || !Array.isArray(parsed.cells)) {
    throw new Error('Некорректный формат Jupyter Notebook (.ipynb).')
  }

  const parts: string[] = []
  parsed.cells.forEach((cell, idx) => {
    const kind = cell.cell_type || 'unknown'
    const exec = kind === 'code' && typeof cell.execution_count === 'number' ? ` #${cell.execution_count}` : ''
    const source = joinNotebookField(cell.source).trimEnd()
    parts.push(`--- Ячейка ${idx + 1} [${kind}${exec}] ---`)
    if (source) parts.push(source)

    if (Array.isArray(cell.outputs) && cell.outputs.length > 0) {
      const outLines: string[] = []
      for (const out of cell.outputs.slice(0, 5)) {
        if (out.output_type === 'error') {
          outLines.push(`${out.ename || 'Error'}: ${out.evalue || ''}`.trim())
        } else {
          const streamText = joinNotebookField(out.text).trimEnd()
          const plainData = out.data ? joinNotebookField(out.data['text/plain']).trimEnd() : ''
          const snippet = streamText || plainData
          if (snippet) {
            outLines.push(snippet.length > 600 ? `${snippet.slice(0, 600)}…` : snippet)
          }
        }
      }
      if (outLines.length > 0) {
        parts.push(`[Вывод]:\n${outLines.join('\n')}`)
      }
    }
  })

  return parts.join('\n\n')
}

export async function formatSqliteSummary(bytes: Buffer, label = 'SQLite'): Promise<string> {
  const info = await inspectSqliteBytes(new Uint8Array(bytes))
  const lines: string[] = [`База данных SQLite: ${label} (${formatByteSize(bytes.length)})`]
  if (!info.tables.length) {
    lines.push('Таблицы не найдены.')
    return lines.join('\n')
  }
  lines.push(`Таблиц и представлений: ${info.tables.length}`)
  for (const table of info.tables.slice(0, 40)) {
    const cols = table.columns.map(c => `${c.name}${c.type ? ` ${c.type}` : ''}${c.pk ? ' PK' : ''}`).join(', ')
    lines.push(`- ${table.type === 'view' ? '[view] ' : ''}${table.name} (${table.rowCount} строк): ${cols || 'без колонок'}`)
  }
  if (info.tables.length > 40) {
    lines.push(`… и ещё ${info.tables.length - 40} объектов.`)
  }
  if (info.initialTable && info.initialData && info.initialData.rows.length > 0) {
    const sampleRows = info.initialData.rows.slice(0, 10)
    lines.push('')
    lines.push(`Пример строк из ${info.initialTable}:`)
    lines.push(info.initialData.columns.join('\t'))
    for (const row of sampleRows) {
      lines.push(row.map(v => (v === null ? 'NULL' : String(v))).join('\t'))
    }
  }
  return lines.join('\n')
}

export function formatZipSummary(bytes: Buffer, label = 'archive.zip'): string {
  const entries: Array<{ name: string; size: number; dir: boolean }> = []
  let totalUncompressed = 0
  let totalEntries = 0
  unzipSync(bytes, {
    filter: entry => {
      totalEntries++
      totalUncompressed += entry.originalSize
      if (totalEntries > 10_000 || totalUncompressed > 512 * 1024 * 1024) {
        throw new Error('Архив слишком велик для просмотра оглавления.')
      }
      if (entries.length < 300) {
        entries.push({
          name: entry.name,
          size: entry.originalSize,
          dir: entry.name.endsWith('/')
        })
      }
      return false
    }
  })
  const lines = [`ZIP-архив: ${label} (${formatByteSize(bytes.length)}, записей: ${totalEntries}, распакованный объём: ${formatByteSize(totalUncompressed)})`]
  for (const item of entries) {
    lines.push(`- ${item.name}${item.dir ? '' : ` (${formatByteSize(item.size)})`}`)
  }
  if (totalEntries > entries.length) {
    lines.push(`… и ещё ${totalEntries - entries.length} записей.`)
  }
  return lines.join('\n')
}

export function formatBinaryMetadata(name: string, bytes: Buffer, mime?: string, relativePath?: string): string {
  const parts = [
    `Бинарный файл: ${name || 'file'}`,
    `Размер: ${formatByteSize(bytes.length)} (${bytes.length} байт)`
  ]
  if (mime) parts.push(`MIME: ${mime}`)
  if (relativePath) parts.push(`Путь в рабочей папке: ${relativePath}`)
  parts.push('Содержимое не является простым текстом; при необходимости используйте инструменты (например, terminal или read_file) для анализа.')
  return parts.join('\n')
}

function classifyUploadBytes(ext: string, bytes: Buffer): { kind: AttachmentKind; mime: string } {
  const detectedImg = detectImageMime(bytes)
  if (detectedImg) {
    return { kind: 'image', mime: detectedImg.mime }
  }
  if (OFFICE_DOC_EXTENSIONS.has(ext)) {
    return { kind: 'document', mime: MIME_BY_EXTENSION[ext] ?? 'application/octet-stream' }
  }
  if (isSqliteBuffer(bytes, ext)) {
    return { kind: 'sqlite', mime: 'application/vnd.sqlite3' }
  }
  if (ext === 'zip' && bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
    return { kind: 'archive', mime: 'application/zip' }
  }
  if (isUtf8TextBuffer(bytes) !== null) {
    return { kind: 'text', mime: MIME_BY_EXTENSION[ext] ?? 'text/plain; charset=utf-8' }
  }
  return { kind: 'binary', mime: MIME_BY_EXTENSION[ext] ?? 'application/octet-stream' }
}

export async function saveAttachment(workspace: string, name: string, input: Uint8Array): Promise<ChatAttachment> {
  const cleanName = sanitizeFileName(name)
  if (!(input instanceof Uint8Array) || input.byteLength > MAX_ATTACHMENT_BYTES) {
    throw new Error('Размер файла не должен превышать 50 МБ.')
  }
  let bytes: Buffer = Buffer.from(input)
  let ext = safeExtension(cleanName)
  let classified = classifyUploadBytes(ext, bytes)
  let width: number | undefined
  let height: number | undefined

  if (classified.kind === 'image') {
    try {
      const normalized = normalizeImageForModel(bytes, ext || cleanName)
      bytes = normalized.bytes
      width = normalized.width
      height = normalized.height
      classified = { kind: 'image', mime: normalized.mime }
      if (normalized.mime === 'image/png') ext = 'png'
      else if (normalized.mime === 'image/jpeg') ext = 'jpg'
      else if (normalized.mime === 'image/gif') ext = 'gif'
      else if (normalized.mime === 'image/webp') ext = 'webp'
    } catch {
      const dims = inspectImageDimensions(bytes)
      width = dims.width
      height = dims.height
    }
  }

  const dir = await directory(workspace, true)
  const filename = `${randomUUID()}${ext ? `.${ext}` : ''}`
  await fs.writeFile(path.join(dir, filename), bytes, { flag: 'wx' })
  return {
    id: randomUUID(),
    name: cleanName,
    path: `.zipply/uploads/${filename}`,
    kind: classified.kind,
    mime: classified.mime,
    size: bytes.length,
    ...(width ? { width } : {}),
    ...(height ? { height } : {})
  }
}

export async function deleteUploadedFile(workspace: string, relativePath: string): Promise<boolean> {
  if (!isSafeUploadRelativePath(relativePath)) throw new Error('Недопустимый путь к файлу.')
  const dir = await directory(workspace, false)
  const target = path.join(dir, path.basename(relativePath))
  try {
    const realTarget = await fs.realpath(target)
    if (path.dirname(realTarget) !== dir) throw new Error('Файл находится вне папки загрузок.')
    await fs.unlink(realTarget)
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw err
  }
}

export async function readUploadedFileBytes(
  workspace: string,
  relativePath: string
): Promise<{ bytes: Buffer; mime: string; kind: AttachmentKind }> {
  if (!isSafeUploadRelativePath(relativePath)) throw new Error('Недопустимый путь к файлу.')
  const dir = await directory(workspace, false)
  const target = await fs.realpath(path.join(dir, path.basename(relativePath)))
  if (path.dirname(target) !== dir) throw new Error('Файл находится вне папки загрузок.')
  const stat = await fs.stat(target)
  if (!stat.isFile() || stat.size > MAX_ATTACHMENT_BYTES) throw new Error('Файл слишком велик.')
  const bytes = await fs.readFile(target)
  const ext = path.extname(relativePath).slice(1).toLowerCase()
  const classified = classifyUploadBytes(ext, bytes)
  return { bytes, mime: classified.mime, kind: classified.kind }
}

export async function saveDocument(workspace: string, name: string, input: Uint8Array): Promise<{ name: string; path: string }> {
  const cleanName = sanitizeFileName(name)
  const ext = safeExtension(cleanName)
  if (!STRICT_DOC_EXTENSIONS.has(ext) && ext === '') throw new Error('Формат документа не поддерживается.')
  if (!(input instanceof Uint8Array) || !input.byteLength || input.byteLength > MAX_ATTACHMENT_BYTES) {
    throw new Error('Размер документа должен быть от 1 байта до 50 МБ.')
  }
  const bytes = Buffer.from(input)
  if (ext === 'pdf' && bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error('Некорректный PDF-файл.')
  if (['docx', 'xlsx'].includes(ext) && (bytes[0] !== 0x50 || bytes[1] !== 0x4b)) throw new Error('Некорректный документ Office.')
  const dir = await directory(workspace, true)
  const filename = `${randomUUID()}.${ext}`
  await fs.writeFile(path.join(dir, filename), bytes, { flag: 'wx' })
  return { name: cleanName, path: `.zipply/uploads/${filename}` }
}

export async function readDocumentBytes(workspace: string, relativePath: string): Promise<Buffer> {
  const { bytes } = await readUploadedFileBytes(workspace, relativePath)
  return bytes
}

function clampExtracted(text: string, relativePath?: string): string {
  if (text.length <= MAX_EXTRACTED) return text
  const hint = relativePath ? ` Полный файл: ${relativePath}.` : ''
  return `${text.slice(0, MAX_EXTRACTED)}\n[Содержимое усечено до 120 000 символов.${hint}]`
}

export async function extractDocumentBytes(
  extInput: string,
  bytes: Buffer,
  displayName?: string,
  relativePath?: string
): Promise<string> {
  const ext = extInput.replace(/^\./, '').toLowerCase()
  const label = displayName || (relativePath ? path.basename(relativePath) : `file${ext ? `.${ext}` : ''}`)
  let text = ''

  if (ext === 'pdf') {
    try {
      const parse = require('pdf-parse') as (input: Buffer) => Promise<{ text: string }>
      text = (await parse(bytes)).text || ''
    } catch (err) {
      return `${formatBinaryMetadata(label, bytes, 'application/pdf', relativePath)}\nПримечание: не удалось извлечь текст PDF (${err instanceof Error ? err.message : String(err)}).`
    }
    if (!text.trim()) {
      return `${formatBinaryMetadata(label, bytes, 'application/pdf', relativePath)}\nПримечание: PDF не содержит распознанного текстового слоя (вероятно, скан).`
    }
    return clampExtracted(text, relativePath)
  }

  if (ext === 'docx' || ext === 'xlsx') {
    let total = 0
    let count = 0
    unzipSync(bytes, {
      filter: entry => {
        if (++count > 5000 || (total += entry.originalSize) > 100 * 1024 * 1024) {
          throw new Error('Документ слишком велик после распаковки.')
        }
        return false
      }
    })
    if (ext === 'docx') {
      const mammoth = require('mammoth') as typeof import('mammoth')
      text = (await mammoth.extractRawText({ buffer: bytes })).value
    } else {
      const ExcelJS = require('exceljs') as typeof import('exceljs')
      const workbook = new ExcelJS.Workbook()
      await workbook.xlsx.load(bytes as any)
      const lines: string[] = []
      let countChars = 0
      workbook.eachSheet(sheet => {
        if (countChars > MAX_EXTRACTED) return
        lines.push(`Лист: ${sheet.name}`)
        sheet.eachRow(row => {
          if (countChars > MAX_EXTRACTED) return
          const line: string[] = []
          row.eachCell({ includeEmpty: true }, (cell, col) => { line[col - 1] = cell.text })
          const joined = line.join('\t')
          countChars += joined.length + 1
          lines.push(joined)
        })
      })
      text = lines.join('\n')
    }
    if (!text.trim()) {
      return `${formatBinaryMetadata(label, bytes, MIME_BY_EXTENSION[ext], relativePath)}\nПримечание: документ не содержит извлекаемого текста.`
    }
    return clampExtracted(text, relativePath)
  }

  if (ext === 'ipynb') {
    return clampExtracted(extractIpynbText(bytes), relativePath)
  }

  if (isSqliteBuffer(bytes, ext)) {
    return clampExtracted(await formatSqliteSummary(bytes, label), relativePath)
  }

  if (ext === 'zip' && bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
    return clampExtracted(formatZipSummary(bytes, label), relativePath)
  }

  if (bytes.length === 0) {
    return `[Файл «${label}» пуст (0 байт).${relativePath ? ` Путь: ${relativePath}` : ''}]`
  }

  const decoded = isUtf8TextBuffer(bytes)
  if (decoded !== null) {
    if (!decoded.trim()) {
      return `[Файл «${label}» содержит только пробельные символы (${bytes.length} байт).${relativePath ? ` Путь: ${relativePath}` : ''}]`
    }
    return clampExtracted(decoded, relativePath)
  }

  return formatBinaryMetadata(label, bytes, MIME_BY_EXTENSION[ext], relativePath)
}

export async function extractDocument(workspace: string, relativePath: string): Promise<string> {
  const bytes = await readDocumentBytes(workspace, relativePath)
  const ext = path.extname(relativePath).slice(1)
  return extractDocumentBytes(ext, bytes, undefined, relativePath)
}
