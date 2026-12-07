import * as path from 'path'
import { Unzip, UnzipInflate, unzipSync, type UnzipFileInfo } from 'fflate'
import type { ArchiveEntryInfo } from '../../shared/workspaceFiles'

const DEFAULT_MAX_ZIP_ENTRIES = 10_000
const DEFAULT_MAX_ZIP_BYTES = 512 * 1024 * 1024
const MAX_LISTED_ARCHIVE_ENTRIES = 2000
const DEFAULT_ENTRY_MAX_BYTES = 15 * 1024 * 1024

export const OFFICE_ZIP_LIMITS: Readonly<Required<SafeZipLimits>> = {
  maxEntries: 5000,
  maxTotalBytes: 100 * 1024 * 1024
}

export interface SafeZipLimits {
  maxEntries?: number
  maxTotalBytes?: number
}

function scanZipHeaders(
  bytes: Uint8Array,
  opts?: SafeZipLimits,
  onEntry?: (entry: UnzipFileInfo) => void
): { totalEntries: number; totalUncompressed: number } {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new Error('Некорректный или пустой ZIP-архив.')
  }
  const maxEntries = opts?.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES
  const maxTotalBytes = opts?.maxTotalBytes ?? DEFAULT_MAX_ZIP_BYTES
  let totalEntries = 0
  let totalUncompressed = 0

  unzipSync(bytes, {
    filter: entry => {
      totalEntries++
      const uncompressedSize = Number.isFinite(entry.originalSize) && entry.originalSize > 0 ? entry.originalSize : 0
      totalUncompressed += uncompressedSize
      if (totalEntries > maxEntries) {
        throw new Error(`Архив содержит слишком много записей (лимит ${maxEntries}).`)
      }
      if (totalUncompressed > maxTotalBytes) {
        throw new Error('Распакованный объём архива превышает допустимый лимит.')
      }
      onEntry?.(entry)
      return false
    }
  })

  return { totalEntries, totalUncompressed }
}

/**
 * Validates ZIP central-directory headers against entry-count and uncompressed-size limits
 * without inflating any entries.
 */
export function assertSafeZipArchive(
  bytes: Uint8Array,
  opts?: SafeZipLimits
): { totalEntries: number; totalUncompressed: number } {
  return scanZipHeaders(bytes, opts)
}

function validateSafeArchiveEntryPath(entryPath: string): string {
  if (typeof entryPath !== 'string' || !entryPath.trim() || entryPath.includes('\0')) {
    throw new Error('Недопустимый путь к файлу в архиве.')
  }
  if (entryPath.startsWith('/') || entryPath.startsWith('\\') || /^[a-zA-Z]:/.test(entryPath)) {
    throw new Error('Недопустимый путь к файлу в архиве.')
  }
  const normalized = entryPath.replace(/\\/g, '/')
  if (normalized.endsWith('/')) {
    throw new Error('Недопустимый путь к файлу в архиве.')
  }
  const segments = normalized.split('/')
  if (segments.some(seg => seg === '' || seg === '.' || seg === '..')) {
    throw new Error('Недопустимый путь к файлу в архиве.')
  }
  return normalized
}

/**
 * Inspects a ZIP archive directory listing without decompressing file contents.
 */
export function inspectZipArchiveBytes(bytes: Uint8Array): {
  totalEntries: number
  totalUncompressed: number
  truncated: boolean
  entries: ArchiveEntryInfo[]
} {
  const allEntries: ArchiveEntryInfo[] = []
  const { totalEntries, totalUncompressed } = scanZipHeaders(bytes, undefined, entry => {
    const rawPath = entry.name.replace(/\\/g, '/')
    const dir = rawPath.endsWith('/')
    const cleanPath = (dir ? rawPath.replace(/\/+$/, '') : rawPath).replace(/^\/+/, '')
    if (!cleanPath) return
    const name = path.posix.basename(cleanPath) || cleanPath
    const ext = dir ? '' : path.posix.extname(name).slice(1).toLowerCase()
    allEntries.push({
      path: cleanPath,
      name,
      dir,
      size: Number.isFinite(entry.originalSize) && entry.originalSize > 0 ? entry.originalSize : 0,
      compressedSize: Number.isFinite(entry.size) && entry.size > 0 ? entry.size : 0,
      ext
    })
  })

  allEntries.sort((a, b) => {
    if (a.dir !== b.dir) return a.dir ? -1 : 1
    return (
      a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' }) ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    )
  })

  const truncated = totalEntries > MAX_LISTED_ARCHIVE_ENTRIES
  const entries = truncated ? allEntries.slice(0, MAX_LISTED_ARCHIVE_ENTRIES) : allEntries
  return { totalEntries, totalUncompressed, truncated, entries }
}

/**
 * Safely decompresses only entries matching `filterFn` while tracking actual inflated bytes
 * across chunks so crafted ZIP headers with spoofed `originalSize` cannot bypass limits.
 */
export function safeUnzipSelected(
  bytes: Uint8Array,
  filterFn: (name: string) => boolean,
  opts?: SafeZipLimits & { maxEntryBytes?: number }
): Record<string, Uint8Array> {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new Error('Некорректный или пустой ZIP-архив.')
  }
  const maxEntries = opts?.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES
  const maxTotalBytes = opts?.maxTotalBytes ?? DEFAULT_MAX_ZIP_BYTES
  const maxEntryBytes = opts?.maxEntryBytes ?? maxTotalBytes

  let seenEntries = 0
  let actualTotal = 0
  const out: Record<string, Uint8Array> = {}

  const unzipper = new Unzip(file => {
    seenEntries++
    if (seenEntries > maxEntries) {
      throw new Error(`Архив содержит слишком много записей (лимит ${maxEntries}).`)
    }
    const normalized = file.name.replace(/\\/g, '/')
    if (normalized.endsWith('/') || !filterFn(normalized)) return

    const declaredSize = typeof file.originalSize === 'number' && Number.isFinite(file.originalSize) && file.originalSize > 0 ? file.originalSize : 0
    if (declaredSize > maxEntryBytes) {
      throw new Error(`Файл «${path.posix.basename(normalized)}» превышает допустимый размер.`)
    }

    const chunks: Uint8Array[] = []
    let entryTotal = 0
    file.ondata = (err, data, final) => {
      if (err) throw err
      if (data && data.byteLength > 0) {
        entryTotal += data.byteLength
        actualTotal += data.byteLength
        if (entryTotal > maxEntryBytes) {
          throw new Error(`Файл «${path.posix.basename(normalized)}» превышает допустимый размер.`)
        }
        if (actualTotal > maxTotalBytes) {
          throw new Error('Распакованный объём архива превышает допустимый лимит.')
        }
        chunks.push(data)
      }
      if (final) {
        const merged = new Uint8Array(entryTotal)
        let offset = 0
        for (const c of chunks) {
          merged.set(c, offset)
          offset += c.byteLength
        }
        out[file.name] = merged
      }
    }
    file.start()
  })
  unzipper.register(UnzipInflate)
  unzipper.push(bytes, true)
  return out
}

/**
 * Safely extracts a single relative entry from a ZIP archive with path-traversal and size guards.
 */
export function readZipEntryBytes(
  archiveBytes: Uint8Array,
  entryPath: string,
  maxBytes = DEFAULT_ENTRY_MAX_BYTES
): { bytes: Uint8Array; name: string } {
  const normalized = validateSafeArchiveEntryPath(entryPath)
  assertSafeZipArchive(archiveBytes)

  let matchedKey: string | null = null
  const files = safeUnzipSelected(
    archiveBytes,
    raw => {
      if (matchedKey !== null) return false
      if (raw !== normalized) return false
      matchedKey = raw
      return true
    },
    { maxTotalBytes: maxBytes, maxEntryBytes: maxBytes }
  )

  const bytes = Object.values(files)[0]
  if (matchedKey === null || !bytes) {
    throw new Error(`Файл «${normalized}» в архиве не найден.`)
  }
  return {
    bytes,
    name: path.posix.basename(normalized)
  }
}
