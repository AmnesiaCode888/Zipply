import { unzipSync } from 'fflate'
import type { ArchiveEntryInfo, WorkspaceFilePreview } from '../../../shared/workspaceFiles'

const TEXT_LIMIT = 2 * 1024 * 1024
const MAX_ARCHIVE_ENTRIES = 500
const MAX_ARCHIVE_ENTRY_BYTES = 15 * 1024 * 1024

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif'
}

const VIDEO_MIME: Record<string, string> = {
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  m4v: 'video/mp4',
  ogv: 'video/ogg',
  mkv: 'video/x-matroska'
}

const AUDIO_MIME: Record<string, string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  opus: 'audio/opus',
  weba: 'audio/webm'
}

function getExt(name: string): string {
  const base = name.split(/[\\/]/u).pop()?.toLowerCase() || ''
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot >= base.length - 1) return ''
  return base.slice(dot + 1)
}

function hasNullByte(bytes: Uint8Array, limit = bytes.byteLength): boolean {
  const len = Math.min(bytes.byteLength, limit)
  for (let i = 0; i < len; i++) {
    if (bytes[i] === 0) return true
  }
  return false
}

/**
 * Pure browser/demo decoder that turns raw file bytes into a `WorkspaceFilePreview` without Node/Electron APIs.
 */
export async function buildLocalPreviewFromBytes(
  name: string,
  bytes: Uint8Array,
  mime?: string
): Promise<WorkspaceFilePreview> {
  const ext = getExt(name)
  const size = bytes.byteLength

  if (ext in IMAGE_MIME) {
    return {
      kind: 'image',
      mime: mime && mime.startsWith('image/') ? mime : IMAGE_MIME[ext],
      bytes,
      size
    }
  }

  if (ext in VIDEO_MIME) {
    return {
      kind: 'video',
      mime: mime && mime.startsWith('video/') ? mime : VIDEO_MIME[ext],
      bytes,
      size
    }
  }

  if (ext in AUDIO_MIME) {
    return {
      kind: 'audio',
      mime: mime && mime.startsWith('audio/') ? mime : AUDIO_MIME[ext],
      bytes,
      size
    }
  }

  if (ext === 'pdf' || mime === 'application/pdf') {
    return {
      kind: 'pdf',
      bytes,
      size
    }
  }

  if (ext === 'zip' || mime === 'application/zip' || mime === 'application/x-zip-compressed') {
    try {
      const entries: ArchiveEntryInfo[] = []
      let totalEntries = 0
      let totalUncompressed = 0

      unzipSync(bytes, {
        filter: (file) => {
          const dir = file.name.endsWith('/')
          const cleanPath = file.name.replace(/\/+$/u, '')
          if (!cleanPath) return false
          totalEntries++
          const originalSize = file.originalSize || 0
          totalUncompressed += originalSize
          if (entries.length < MAX_ARCHIVE_ENTRIES) {
            const entryName = cleanPath.split('/').pop() || cleanPath
            entries.push({
              path: cleanPath,
              name: entryName,
              dir,
              size: originalSize,
              compressedSize: file.size || 0,
              ext: dir ? '' : getExt(entryName)
            })
          }
          return false
        }
      })

      return {
        kind: 'archive',
        format: 'zip',
        size,
        totalEntries,
        totalUncompressed,
        truncated: totalEntries > MAX_ARCHIVE_ENTRIES,
        entries
      }
    } catch {
      return { kind: 'binary', size }
    }
  }

  if (ext === 'csv' || ext === 'tsv') {
    const truncated = size > TEXT_LIMIT
    const slice = truncated ? bytes.subarray(0, TEXT_LIMIT) : bytes
    const text = new TextDecoder('utf-8', { fatal: false }).decode(slice)
    if (truncated) {
      return { kind: 'csv', text, size, truncated: true }
    }
    return { kind: 'text', text, size }
  }

  if (size > TEXT_LIMIT) {
    if (hasNullByte(bytes, 8192)) {
      return { kind: 'binary', size }
    }
    return {
      kind: 'too-large',
      size,
      maxSize: TEXT_LIMIT,
      mediaType: 'text'
    }
  }

  if (hasNullByte(bytes)) {
    return { kind: 'binary', size }
  }

  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return { kind: 'text', text, size }
  } catch {
    return { kind: 'binary', size }
  }
}

/**
 * Extracts and decodes a single entry from an in-memory `.zip` archive using `fflate`.
 */
export async function readLocalArchiveEntryFromBytes(
  archiveBytes: Uint8Array,
  entryPath: string
): Promise<WorkspaceFilePreview> {
  const normalized = entryPath.replace(/^\/+/u, '')
  let tooLargeSize: number | null = null

  const extracted = unzipSync(archiveBytes, {
    filter: (file) => {
      if (file.name !== normalized || file.name.endsWith('/')) return false
      if ((file.originalSize || 0) > MAX_ARCHIVE_ENTRY_BYTES) {
        tooLargeSize = file.originalSize
        return false
      }
      return true
    }
  })

  if (tooLargeSize !== null) {
    return {
      kind: 'too-large',
      size: tooLargeSize,
      maxSize: MAX_ARCHIVE_ENTRY_BYTES,
      mediaType: 'archive'
    }
  }

  const entryBytes = extracted[normalized]
  if (!entryBytes) {
    return { kind: 'binary', size: 0 }
  }

  return buildLocalPreviewFromBytes(normalized, entryBytes)
}
