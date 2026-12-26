import * as fs from 'fs/promises'
import * as path from 'path'
import type { Blackboard } from '../core/Blackboard'
import { AttachmentResolver, type AttachmentResolutionMap } from '../core/AttachmentResolver'
import {
  ToolBase,
  type ToolDisplayInfo,
  type ToolExecutionPolicy,
  type ToolParameterDef,
  type ToolResult,
  type ToolTargetRef
} from '../core/ToolBase'
import {
  MAX_ATTACHMENT_BYTES,
  extractDocumentBytes,
  formatAudioMetadata,
  formatSqliteSummary,
  formatZipSummary,
  isSqliteBuffer
} from '../../services/DocumentUploads'
import { MAX_IMAGE_BYTES as MAX_UPLOAD_IMAGE_BYTES } from '../../services/ImageUploads'
import { isBinaryFile, sha256Buffer } from '../../services/pathUtils'
import { formatHashlinedLines } from './fs/hashline'
import type { ReadRange } from '../core/ExplorationProgress'
import {
  detectLineEndingAndBom,
  extractIpynbText,
  formatMissingPathError,
  markFileRead,
  parseToolArgs,
  peekDirectoryCompact,
  resolveAndInspectPath
} from './fs/fsShared'

const DEFAULT_LIMIT = 180
const MAX_LIMIT = 1000
const MAX_LINE_CHARS = 2000
const MAX_PAGE_CHARS = 30_000
const MAX_TEXT_FILE_BYTES = 10 * 1024 * 1024
const MAX_IMAGE_BYTES = MAX_UPLOAD_IMAGE_BYTES

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon'
}

const DOC_EXTENSIONS = new Set(['.pdf', '.docx', '.odt', '.rtf', '.doc', '.xlsx', '.xlsm', '.ods', '.pptx'])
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
const SQLITE_EXTENSIONS = new Set(['.sqlite', '.sqlite3', '.db', '.s3db', '.db3'])

function probeCsvStructure(ext: string, lines: readonly string[]): string | null {
  const firstLine = lines.find(l => l.trim().length > 0)
  if (!firstLine) return null
  let delimiter = ext === '.tsv' ? '\t' : ','
  if (ext === '.csv') {
    const candidates: Array<{ ch: string; count: number }> = [
      { ch: ';', count: firstLine.split(';').length },
      { ch: ',', count: firstLine.split(',').length },
      { ch: '\t', count: firstLine.split('\t').length }
    ]
    candidates.sort((a, b) => b.count - a.count)
    if (candidates[0].count > 1) delimiter = candidates[0].ch
  }
  const cols = firstLine.split(delimiter).length
  const sepLabel = delimiter === '\t' ? 'TAB' : delimiter
  return `CSV/TSV: разделитель «${sepLabel}», колонок: ${cols}, строк: ${lines.length}`
}

function truncateLongLine(line: string): string {
  if (line.length <= MAX_LINE_CHARS) return line
  return `${line.slice(0, MAX_LINE_CHARS)}… [строка усечена: ${line.length} симв., продолжение: column=${MAX_LINE_CHARS + 1}]`
}

function paginateLines(
  lines: readonly string[],
  offset: number,
  limit: number,
  useHashlines: boolean
): { rendered: string[]; endLine: number; hasMore: boolean; nextOffset?: number } {
  const startIdx = Math.max(0, offset - 1)
  const slice = lines.slice(startIdx, startIdx + limit)
  const formatted = useHashlines
    ? formatHashlinedLines(slice, offset, truncateLongLine)
    : slice.map((line, i) => `${offset + i}|${truncateLongLine(line)}`)

  const kept: string[] = []
  let chars = 0
  for (const line of formatted) {
    if (kept.length > 0 && chars + line.length + 1 > MAX_PAGE_CHARS) break
    kept.push(line)
    chars += line.length + 1
  }

  const endLine = startIdx + kept.length
  const hasMore = endLine < lines.length
  return {
    rendered: kept,
    endLine,
    hasMore,
    ...(hasMore ? { nextOffset: endLine + 1 } : {})
  }
}

/**
 * ReadFileTool (`read_file`) — reads text files with hashline anchors,
 * paginates large files/documents, and attaches supported images.
 */
export class ReadFileTool extends ToolBase {
  get name(): string {
    return 'read_file'
  }

  get description(): string {
    return 'Read relevant ranges of path or paths[] with LINE#HASH|. Images, audio, PDF, DOCX/ODT/RTF/DOC, XLSX/XLSM/ODS, PPTX, CSV/TSV, IPYNB, SQLite, ZIP.'
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      path: {
        type: 'string',
        description: 'File path (required on EVERY call unless paths[] is given).'
      },
      paths: {
        type: 'array',
        description: '1-6 file paths.',
        items: { type: 'string' }
      },
      offset: {
        type: 'number',
        description: '1-based start line.',
        minimum: 1,
        default: 1
      },
      limit: {
        type: 'number',
        description: 'Max lines (<=1000).',
        minimum: 1,
        maximum: MAX_LIMIT,
        default: DEFAULT_LIMIT
      },
      column: { type: 'integer', minimum: 1, description: 'Single text line at offset, starting column (1-based).' },
      char_limit: { type: 'integer', minimum: 1, maximum: MAX_LINE_CHARS }
    }
  }

  getExecutionPolicy(): ToolExecutionPolicy {
    return {
      domain: 'read',
      mutates: false,
      parallelSafe: true,
      cacheable: true
    }
  }

  getTargetPaths(args: Record<string, unknown>): ToolTargetRef[] {
    if (Array.isArray(args.paths)) {
      return args.paths
        .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
        .map(p => ({ path: p.trim(), isFile: true, isMutation: false }))
    }
    if (typeof args.path !== 'string' || !args.path.trim()) return []
    return [{ path: args.path.trim(), isFile: true, isMutation: false }]
  }

  getDisplayInfo(args: Record<string, unknown>): ToolDisplayInfo {
    if (Array.isArray(args.paths) && args.paths.length > 1) {
      const cleanPaths = args.paths.map(p => String(p).trim()).filter(Boolean)
      return {
        label: `Читаю ${args.paths.length} файл(ов)`,
        ...(cleanPaths.length > 0 ? { targetName: cleanPaths.join(', ') } : {})
      }
    }
    const rawPath = typeof args.path === 'string' && args.path.trim()
      ? args.path.trim()
      : Array.isArray(args.paths) && typeof args.paths[0] === 'string'
        ? args.paths[0].trim()
        : ''
    const ext = rawPath ? path.extname(rawPath).toLowerCase() : ''
    const isImage = Boolean(IMAGE_MIME_BY_EXT[ext])
    return {
      label: isImage ? 'Читаю изображение' : 'Читаю',
      ...(rawPath ? { targetName: rawPath } : {})
    }
  }

  validate(argumentsJson: string): string | null {
    const args = parseToolArgs(argumentsJson)
    if (!args) return 'Ошибка: аргументы read_file должны быть JSON-объектом.'
    const hasPath = typeof args.path === 'string' && args.path.trim().length > 0
    const hasPaths = Array.isArray(args.paths)
    if (!hasPath && !hasPaths) {
      const received = argumentsJson.trim() || '{}'
      return `Ошибка: укажите обязательный параметр path (строка) или paths (массив из 1-6 путей). Получено: ${received.slice(0, 120)}. В каждом вызове read_file (включая пагинацию offset/limit) передавайте path, например: {"path": "src/file.ts", "offset": 1, "limit": 180}.`
    }
    if (hasPaths) {
      const list = args.paths as unknown[]
      if (list.length === 0 || list.length > 6 || !list.every(item => typeof item === 'string' && item.trim().length > 0)) {
        return 'Ошибка: paths должен быть массивом от 1 до 6 непустых путей.'
      }
    }
    if (args.offset !== undefined && (typeof args.offset !== 'number' || !Number.isInteger(args.offset) || args.offset < 1)) {
      return 'Ошибка: offset должен быть целым числом >= 1.'
    }
    if (args.column !== undefined || args.char_limit !== undefined) {
      const column = args.column ?? 1
      const length = args.char_limit ?? MAX_LINE_CHARS
      if (!Number.isInteger(column) || Number(column) < 1 || !Number.isInteger(length) ||
        Number(length) < 1 || Number(length) > MAX_LINE_CHARS || hasPaths) {
        return 'Для фрагмента строки укажите один path, column от 1 и char_limit от 1 до ' + MAX_LINE_CHARS + '.'
      }
    }
    if (args.limit !== undefined && (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > MAX_LIMIT)) {
      return `Ошибка: limit должен быть целым числом от 1 до ${MAX_LIMIT}.`
    }
    return null
  }

  async execute(argumentsJson: string, blackboard: Blackboard): Promise<ToolResult> {
    const valErr = this.validate(argumentsJson)
    const args = parseToolArgs(argumentsJson)
    if (!args || valErr) {
      let msg = valErr || 'Ошибка параметров read_file.'
      if (args && typeof args.path !== 'string' && !Array.isArray(args.paths)) {
        const readHashes = blackboard.getArtifact('readFileHashes') as Map<string, string> | undefined
        const lastReadPath = readHashes && readHashes.size > 0 ? Array.from(readHashes.keys()).at(-1) : undefined
        if (lastReadPath) {
          const cfg = blackboard.getArtifact('config') as { workspacePath?: string } | undefined
          const workspaceRoot = cfg?.workspacePath || '.'
          const rel = path.relative(workspaceRoot, lastReadPath).replace(/\\/g, '/')
          const hintPath = rel && !rel.startsWith('..') ? rel : lastReadPath
          msg += ` Последний прочитанный файл: "${hintPath}" — укажите его в path.`
        }
      }
      return { formattedContent: msg, error: true }
    }

    const offset = (args.offset as number | undefined) ?? 1
    const limit = (args.limit as number | undefined) ?? DEFAULT_LIMIT

    if (Array.isArray(args.paths)) {
      const cleanPaths = (args.paths as string[]).map(p => p.trim())
      if (cleanPaths.length === 1) {
        return await this.readSingleFile(cleanPaths[0], offset, limit, blackboard)
      }
      const perFileLimit = Math.min(limit, 90)
      const sections: string[] = []
      const ranges: ReadRange[] = []
      const images: string[] = []
      const imagePaths: string[] = []
      let usedChars = 0
      let hadError = false
      const readVersions: NonNullable<ToolResult['readVersions']> = []
      for (const p of cleanPaths) {
        const remaining = MAX_PAGE_CHARS - usedChars
        if (sections.length > 0 && remaining < 300) {
          sections.push(`[Пропущено '${p}' из-за лимита размера; вызовите read_file отдельно]`)
          hadError = true
          continue
        }
        const res = await this.readSingleFile(p, offset, perFileLimit, blackboard, undefined, false)
        if (res.images?.length) {
          images.push(...res.images)
          const data = res.data as { filePath?: string }
          if (data.filePath) imagePaths.push(data.filePath)
        }
        if (res.error) hadError = true
        const chunk = res.formattedContent.length > remaining
          ? `${res.formattedContent.slice(0, Math.max(200, remaining - 40))}\n… [файл усечён в пакете]`
          : res.formattedContent
        const range = (res.data as { range?: ReadRange } | undefined)?.range
        if (range && chunk === res.formattedContent) ranges.push(range)
        if (!res.error && chunk === res.formattedContent && res.readVersions) {
          for (const version of res.readVersions) {
            await markFileRead(blackboard, version.path, version.sha256)
            readVersions.push(version)
          }
        } else if (chunk !== res.formattedContent) hadError = true
        sections.push(chunk)
        usedChars += chunk.length + 12
      }
      return {
        formattedContent: sections.join('\n\n---\n\n'),
        ...(hadError && sections.length === cleanPaths.length && sections.every(s => s.startsWith('Ошибка')) ? { error: true } : { success: true }),
        noTruncate: true,
        ...(!hadError && readVersions.length === cleanPaths.length ? { readVersions } : {}),
        ...(images.length ? { images } : {}),
        data: { toolIcon: 'document', batch: true, count: cleanPaths.length, ranges, ...(imagePaths.length ? { imagePaths } : {}) }
      }
    }

    const range = args.column !== undefined || args.char_limit !== undefined
      ? { column: Number(args.column ?? 1), length: Number(args.char_limit ?? MAX_LINE_CHARS) } : undefined
    return await this.readSingleFile((args.path as string).trim(), offset, limit, blackboard, range)
  }

  private async readSingleFile(rawPath: string, offset: number, limit: number, blackboard: Blackboard,
    range?: { column: number; length: number }, record = true): Promise<ToolResult> {

    const target = await resolveAndInspectPath(blackboard, rawPath)
    let stat
    try {
      stat = await fs.stat(target.actualPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return {
          formattedContent: await formatMissingPathError('файл', target, rawPath, { kind: 'file' }),
          error: true
        }
      }
      return { formattedContent: `Ошибка доступа к '${target.displayPath}': ${err instanceof Error ? err.message : String(err)}`, error: true }
    }

    if (stat.isDirectory()) {
      const peek = await peekDirectoryCompact(target.actualPath, 8)
      const peekNote = peek && peek.total > 0 ? ` Внутри (${peek.total}): ${peek.summary}.` : ''
      return {
        formattedContent: `Ошибка: '${target.displayPath}' является директорией.${peekNote} Используйте list_dir или read_file для конкретного файла.`,
        error: true
      }
    }
    if (!stat.isFile()) {
      return { formattedContent: `Ошибка: '${target.displayPath}' не является обычным файлом.`, error: true }
    }

    const ext = path.extname(target.actualPath).toLowerCase()
    const imageMime = IMAGE_MIME_BY_EXT[ext]
    if (imageMime) {
      if (stat.size === 0 || stat.size > MAX_ATTACHMENT_BYTES) {
        return { formattedContent: `Ошибка: размер изображения '${target.displayPath}' должен быть от 1 байта до 50 МБ.`, error: true }
      }
      if (!target.external && stat.size <= MAX_IMAGE_BYTES) {
        return {
          formattedContent: `Изображение: ${target.displayPath} (${stat.size} байт). Передано во вложении к контексту.`,
          success: true,
          images: [target.relPath],
          data: { toolIcon: 'image', filePath: target.displayPath, isImage: true, size: stat.size }
        }
      }
      const bytes = await fs.readFile(target.actualPath)
      const map = blackboard.getArtifact<AttachmentResolutionMap>('attachmentMeta')
      const ref = map ? AttachmentResolver.registerGeneratedImage(map, bytes, imageMime) : undefined
      if (!ref) {
        return {
          formattedContent: `Ошибка: изображение '${target.displayPath}' превышает допустимый размер для передачи в модель.`,
          error: true
        }
      }
      return {
        formattedContent: `${target.external ? 'Внешнее изображение' : 'Изображение'}: ${target.displayPath} (${stat.size} байт). Передано во вложении к контексту.`,
        success: true,
        images: [ref],
        data: { toolIcon: 'image', filePath: target.displayPath, isImage: true, size: stat.size }
      }
    }

    if (DOC_EXTENSIONS.has(ext) || ext === '.ipynb') {
      if (stat.size > MAX_ATTACHMENT_BYTES) {
        return { formattedContent: `Ошибка: документ '${target.displayPath}' превышает лимит 50 МБ.`, error: true }
      }
      try {
        const bytes = await fs.readFile(target.actualPath)
        let extracted: string
        if (ext === '.ipynb') {
          extracted = extractIpynbText(bytes)
        } else {
          extracted = await extractDocumentBytes(ext, bytes, target.displayPath, target.relPath)
        }
        const lines = extracted.split('\n')
        if (offset > lines.length && lines.length > 0) {
          return {
            formattedContent: `Ошибка: offset=${offset} превышает число строк документа (${lines.length}).`,
            error: true
          }
        }
        const page = paginateLines(lines, offset, limit, false)
        const header = `Документ: ${target.displayPath} (строки ${offset}–${page.endLine} из ${lines.length})`
        const footer = page.nextOffset ? `\n\n[Показана часть документа. Для продолжения: offset=${page.nextOffset}]` : ''
        return {
          formattedContent: `${header}\n${page.rendered.join('\n')}${footer}`,
          success: true,
          noTruncate: true,
          data: {
            toolIcon: 'document',
            filePath: target.displayPath,
            totalLines: lines.length,
            startLine: offset,
            endLine: page.endLine,
            ...(page.nextOffset ? { nextOffset: page.nextOffset } : {})
          }
        }
      } catch (err) {
        return {
          formattedContent: `Ошибка чтения документа '${target.displayPath}': ${err instanceof Error ? err.message : String(err)}`,
          error: true
        }
      }
    }

    if (SQLITE_EXTENSIONS.has(ext) || ext === '.zip') {
      if (stat.size > MAX_ATTACHMENT_BYTES) {
        return { formattedContent: `Ошибка: файл '${target.displayPath}' превышает лимит 50 МБ.`, error: true }
      }
      try {
        const bytes = await fs.readFile(target.actualPath)
        const isSqlite = isSqliteBuffer(bytes, ext.slice(1))
        if (isSqlite || (ext === '.zip' && bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b)) {
          const summary = isSqlite
            ? await formatSqliteSummary(bytes, target.displayPath)
            : formatZipSummary(bytes, target.displayPath)
          const lines = summary.split('\n')
          if (offset > lines.length && lines.length > 0) {
            return {
              formattedContent: `Ошибка: offset=${offset} превышает число строк сводки (${lines.length}).`,
              error: true
            }
          }
          const page = paginateLines(lines, offset, limit, false)
          const footer = page.nextOffset ? `\n\n[Показана часть сводки. Для продолжения: offset=${page.nextOffset}]` : ''
          return {
            formattedContent: `${page.rendered.join('\n')}${footer}`,
            success: true,
            noTruncate: true,
            data: {
              toolIcon: isSqlite ? 'data' : 'folder',
              filePath: target.displayPath,
              totalLines: lines.length,
              startLine: offset,
              endLine: page.endLine,
              ...(page.nextOffset ? { nextOffset: page.nextOffset } : {})
            }
          }
        }
      } catch (err) {
        return {
          formattedContent: `Ошибка чтения файла '${target.displayPath}': ${err instanceof Error ? err.message : String(err)}`,
          error: true
        }
      }
    }

    const audioMime = AUDIO_MIME_BY_EXT[ext]
    if (audioMime) {
      if (stat.size > MAX_ATTACHMENT_BYTES) {
        return { formattedContent: `Ошибка: аудиофайл '${target.displayPath}' превышает лимит 50 МБ.`, error: true }
      }
      return {
        formattedContent: formatAudioMetadata(target.displayPath, stat.size, audioMime, target.relPath),
        success: true,
        noTruncate: true,
        data: { toolIcon: 'document', filePath: target.displayPath, size: stat.size, mime: audioMime }
      }
    }

    if (stat.size > MAX_TEXT_FILE_BYTES) {
      return {
        formattedContent: `Ошибка: файл '${target.displayPath}' слишком велик (${Math.round(stat.size / 1024)} КБ, лимит 10 МБ).`,
        error: true
      }
    }

    if (await isBinaryFile(target.actualPath)) {
      return {
        formattedContent: `Ошибка: '${target.displayPath}' является бинарным файлом (${stat.size} байт) и не может быть прочитан как текст. Поддерживаемые форматы: изображения, PDF, DOCX/ODT/RTF/DOC, XLSX/XLSM/ODS, PPTX, IPYNB, SQLite и ZIP.`,
        error: true
      }
    }

    const bytes = await fs.readFile(target.actualPath)
    let decoded
    try {
      decoded = detectLineEndingAndBom(bytes)
    } catch (err) {
      return {
        formattedContent: `Ошибка чтения '${target.displayPath}': ${err instanceof Error ? err.message : String(err)}`,
        error: true
      }
    }

    const sha = sha256Buffer(bytes)
    const readVersions = [{ path: target.actualPath, sha256: sha, size: bytes.length }]

    if (decoded.text === '') {
      if (record) await markFileRead(blackboard, target.actualPath, sha)
      return {
        readVersions,
        formattedContent: `Файл: ${target.displayPath} (пустой, 0 строк)`,
        success: true,
        noTruncate: true,
        data: { toolIcon: 'document', filePath: target.displayPath, totalLines: 0, startLine: 1, endLine: 0 }
      }
    }

    const lines = decoded.text.split('\n')
    if (offset > lines.length) {
      const lastPageOffset = Math.max(1, lines.length - Math.min(limit, 50) + 1)
      return {
        formattedContent: `Ошибка: offset=${offset} выходит за пределы файла '${target.displayPath}' (всего строк: ${lines.length}; последняя часть: offset=${lastPageOffset}).`,
        error: true
      }
    }

    const editConfig = blackboard.getArtifact('config') as { editMode?: 'hybrid' | 'hashline' | 'string' } | undefined
    const useHashlines = editConfig?.editMode !== 'string'
    if (range) {
      const line = lines[offset - 1]
      const start = range.column - 1
      if (start >= line.length && start > 0) {
        return { error: true, formattedContent: 'Column out of bounds. Line length: ' + line.length }
      }
      if (record) await markFileRead(blackboard, target.actualPath, sha)
      const end = Math.min(line.length, start + range.length)
      const fragment = useHashlines
        ? formatHashlinedLines([line], offset, text => text.slice(start, end))[0]
        : `${offset}|${line.slice(start, end)}`
      const next = end < line.length ? end + 1 : undefined
      const hint = next ? '\n[Continue: offset=' + offset + ', column=' + next + ']' : ''
      return {
        success: true, noTruncate: true, readVersions,
        formattedContent: `Fragment ${target.displayPath}, line ${offset}, cols ${range.column}-${end} of ${line.length}${useHashlines ? ' (anchor covers full line)' : ''}.\n${fragment}${hint}`,
        data: { toolIcon: 'document', filePath: target.displayPath, startLine: offset, endLine: offset,
          range: { path: target.displayPath, version: sha, start: offset, end: offset } satisfies ReadRange,
          ...(next ? { nextColumn: next } : {}) }
      }
    }
    if (record) await markFileRead(blackboard, target.actualPath, sha)
    const page = paginateLines(lines, offset, limit, useHashlines)
    const metaTags = [
      `строки ${offset}–${page.endLine} из ${lines.length}`,
      ...(decoded.eol === '\r\n' ? ['CRLF'] : []),
      ...(decoded.bom ? ['BOM'] : [])
    ].join(', ')
    const header = `Файл: ${target.displayPath} (${metaTags})`
    const csvHint = (ext === '.csv' || ext === '.tsv') && offset === 1 ? probeCsvStructure(ext, lines) : null
    const headerWithHint = csvHint ? `${header}\n${csvHint}` : header
    const minifiedHint = lines.length <= 3 && lines.some(l => l.length > MAX_LINE_CHARS)
      ? '\n\n[Похоже на минифицированный/длиннострочный файл; используйте grep_files для точного поиска.]'
      : ''
    const footer = page.nextOffset
      ? `\n\n[Показана часть файла. Если нужны следующие строки: offset=${page.nextOffset}]`
      : ''

    return {
      readVersions,
      formattedContent: `${headerWithHint}\n${page.rendered.join('\n')}${minifiedHint}${footer}`,
      success: true,
      noTruncate: true,
      data: {
        toolIcon: 'document',
        filePath: target.displayPath,
        totalLines: lines.length,
        startLine: offset,
        endLine: page.endLine,
        range: { path: target.displayPath, version: sha, start: offset, end: page.endLine } satisfies ReadRange,
        ...(page.nextOffset ? { nextOffset: page.nextOffset } : {})
      }
    }
  }
}
