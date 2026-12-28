import * as fs from 'fs/promises'
import * as path from 'path'
import { randomUUID, createHash } from 'crypto'
import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate'
import { isSafeUploadRelativePath } from '../../shared/attachments'
import { isValidChatSessions } from '../../shared/chatValidation'
import { readImage, saveImage } from './ImageUploads'
import { readUploadedFileBytes, saveAttachment } from './DocumentUploads'

type ArchiveSession = { id: string; folderPath?: string; messages: unknown[]; [key: string]: unknown }
const MAX_ARCHIVE = 250 * 1024 * 1024
const MAX_CONTENT = 220 * 1024 * 1024
const MAX_ENTRIES = 2000
const WEB_IMAGE_EXT = /\.(png|jpg|webp|gif)$/i
const UPLOAD_REF_PATTERN = /zipply-(?:upload|document):(\.zipply\/uploads\/[a-f0-9-]{36}(?:\.[a-z0-9]{1,16})?)/gi
const ARCHIVE_ENTRY_PATTERN = /^(manifest\.json|images\/\d+\/[a-f0-9-]{36}(?:\.[a-z0-9]{1,16})?)$/i

function attachmentPaths(session: ArchiveSession): Set<string> {
  const found = new Set<string>()
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      for (const match of value.matchAll(UPLOAD_REF_PATTERN)) found.add(match[1])
      if ((value.includes('zipply-upload:') || value.includes('zipply-document:')) && value.startsWith('[')) {
        try { visit(JSON.parse(value)) } catch { /* normal text is not a snapshot */ }
      }
    } else if (Array.isArray(value)) {
      value.forEach(visit)
    } else if (value && typeof value === 'object') {
      const object = value as Record<string, unknown>
      if (isSafeUploadRelativePath(object.path) && typeof object.name === 'string') found.add(object.path)
      Object.values(object).forEach(visit)
    }
  }
  visit(session.messages)
  return found
}

export async function createChatArchive(sessions: ArchiveSession[], confirmMissing?: (paths: string[]) => Promise<boolean>): Promise<Uint8Array> {
  if (!isValidChatSessions(sessions)) throw new Error('Неверный формат истории чатов.')
  const portableSessions = sessions.map(({ folderPath: _folderPath, ...session }) => session)
  const images: Record<string, string> = {}
  const files: Record<string, Uint8Array> = {}
  const omitted: string[] = []
  const missing: string[] = []
  let size = 0
  for (const [index, session] of sessions.entries()) {
    for (const relPath of attachmentPaths(session)) {
      let bytes: Buffer | Uint8Array
      try {
        bytes = WEB_IMAGE_EXT.test(relPath)
          ? Buffer.from((await readImage(session.folderPath || '', relPath)).split(',')[1], 'base64')
          : (await readUploadedFileBytes(session.folderPath || '', relPath)).bytes
      } catch {
        omitted.push('images/' + index + '/' + path.posix.basename(relPath))
        missing.push((index + 1) + '. ' + session.title + ' — ' + relPath)
        continue
      }
      size += bytes.length
      if (size > MAX_CONTENT || Object.keys(files).length >= MAX_ENTRIES - 1) throw new Error('История слишком велика для экспорта.')
      const key = `images/${index}/${path.posix.basename(relPath)}`
      files[key] = bytes
      images[key] = createHash('sha256').update(bytes).digest('hex')
    }
  }
  if (missing.length && !await confirmMissing?.(missing)) {
    throw new Error('Экспорт отменён. Недоступные вложения:\n' + missing.join('\n'))
  }
  files['manifest.json'] = strToU8(JSON.stringify({
    version: omitted.length ? 2 : 1, sessions: portableSessions, images,
    ...(omitted.length ? { omitted } : {})
  }))
  if (files['manifest.json'].length > 20 * 1024 * 1024 || size + files['manifest.json'].length > MAX_CONTENT) {
    throw new Error('История слишком велика для экспорта.')
  }
  const result = zipSync(files, { level: 6 })
  if (result.length > MAX_ARCHIVE) throw new Error('Архив слишком велик.')
  return result
}

export async function restoreChatArchive(data: Uint8Array, root: string): Promise<ArchiveSession[]> {
  if (!(data instanceof Uint8Array) || data.length > MAX_ARCHIVE || data.length < 22) {
    throw new Error('Архив повреждён или слишком велик.')
  }
  let total = 0
  let count = 0
  const names = new Set<string>()
  const sizes = new Map<string, number>()
  const files = unzipSync(data, {
    filter: entry => {
      if (++count > MAX_ENTRIES || names.has(entry.name) || !ARCHIVE_ENTRY_PATTERN.test(entry.name)) {
        throw new Error('Недопустимое содержимое архива.')
      }
      names.add(entry.name)
      sizes.set(entry.name, entry.originalSize)
      if (entry.compression === 0 && entry.size !== entry.originalSize) throw new Error('Архив повреждён.')
      total += entry.originalSize
      if (entry.originalSize > 50 * 1024 * 1024 || total > MAX_CONTENT) throw new Error('Архив слишком велик.')
      return true
    }
  })
  for (const [name, bytes] of Object.entries(files)) {
    if (bytes.length !== sizes.get(name)) throw new Error('Архив повреждён.')
  }
  let manifest: { omitted?: unknown; version?: unknown; sessions?: unknown; images?: Record<string, string> }
  try { manifest = JSON.parse(strFromU8(files['manifest.json'])) } catch { throw new Error('Не удалось прочитать описание архива.') }
  if (!manifest || (manifest.version !== 1 && manifest.version !== 2) || !isValidChatSessions(manifest.sessions)) throw new Error('Неверный формат истории чатов.')
  const sessions = manifest.sessions as ArchiveSession[]
  const omissions = manifest.version === 2 ? manifest.omitted : []
  if (!Array.isArray(omissions) || omissions.some(key => typeof key !== 'string')) throw new Error('Неверные отметки пропусков.')
  const missing = new Set<string>(omissions)
  if (missing.size !== omissions.length) throw new Error('Повторяющиеся отметки пропусков.')
  const expected = new Set(['manifest.json'])
  for (const [index, session] of sessions.entries()) {
    for (const relPath of attachmentPaths(session)) {
      const key = `images/${index}/${path.posix.basename(relPath)}`
      if (missing.delete(key)) {
        if (files[key] || manifest.images?.[key]) throw new Error('Противоречивое описание вложения.')
        continue
      }
      expected.add(key)
      if (!files[key]) throw new Error(`В архиве отсутствует изображение или вложение: ${relPath}`)
      if (!manifest.images || manifest.images[key] !== createHash('sha256').update(files[key]).digest('hex')) {
        throw new Error(`Изображение или вложение повреждено: ${relPath}`)
      }
    }
  }
  if (missing.size) throw new Error("Неизвестный пропуск вложения.")
  if ([...names].some(name => !expected.has(name))) throw new Error('Архив содержит лишние файлы.')
  const transaction = path.join(root, randomUUID())
  try {
    await fs.mkdir(transaction, { recursive: true })
    const restored: ArchiveSession[] = []
    for (const [index, session] of sessions.entries()) {
      const folderPath = path.join(transaction, String(index))
      await fs.mkdir(folderPath)
      for (const relPath of attachmentPaths(session)) {
        const key = `images/${index}/${path.posix.basename(relPath)}`
        const fileBytes = files[key]
        if (!fileBytes) continue
        const isImage = WEB_IMAGE_EXT.test(relPath)
        const saved = isImage
          ? await saveImage(folderPath, path.posix.basename(relPath), fileBytes)
          : await saveAttachment(folderPath, path.posix.basename(relPath), fileBytes)
        if (saved.path !== relPath) {
          await fs.rename(path.join(folderPath, saved.path), path.join(folderPath, relPath))
        }
        if (isImage) await readImage(folderPath, relPath)
        else await readUploadedFileBytes(folderPath, relPath)
      }
      restored.push({ ...session, folderPath })
    }
    return restored
  } catch (error) {
    await fs.rm(transaction, { recursive: true, force: true })
    throw error
  }
}
