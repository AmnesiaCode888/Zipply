import { isChatAttachment, isSafeUploadRelativePath, isUserMessageSegment } from '../../../shared/attachments'
import type { ComposerAttachmentItem, ComposerDraftSnapshot } from '../composer-editor'

export interface ComposerDraftChat {
  id: string
  isDraft: boolean
  folderPath?: string
  updatedAt?: number
}

const key = 'zipply_composer_drafts_v1'

type Entry = ComposerDraftChat & {
  updatedAt: number
  snapshot: ComposerDraftSnapshot
}

function sanitize(snapshot: ComposerDraftSnapshot): ComposerDraftSnapshot {
  const items = snapshot.items.filter(item => item && (item.status === 'ready' || item.status === 'error') &&
    isChatAttachment(item.attachment) && isSafeUploadRelativePath(item.attachment.path)).map(item => {
    const { id, name, path, kind, mime, size, width, height } = item.attachment!
    return {
      id, name, kind, mime, size, status: 'ready' as const,
      ...(typeof item.warning === 'string' ? { warning: item.warning } : {}),
      attachment: { id, name, path, kind, mime, size, width, height }
    }
  })
  const ids = new Set(items.map(item => item.id))
  const segments = snapshot.segments.filter(segment => isUserMessageSegment(segment) &&
    (segment.type === 'text' ? segment.text.length > 0 : ids.has(segment.attachmentId)))
  return { segments, items }
}

export function createPersistedComposerDrafts(storage: Pick<Storage, 'getItem' | 'setItem'>) {
  const drafts = new Map<string, Entry>()
  const incomplete = new Set<string>()
  let writeFailed = false
  try {
    const parsed: unknown = JSON.parse(storage.getItem(key) ?? '[]')
    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        if (typeof entry?.id !== 'string' || typeof entry.isDraft !== 'boolean' || !Number.isFinite(entry.updatedAt) ||
            !Array.isArray(entry.snapshot?.items) || !Array.isArray(entry.snapshot?.segments)) continue
        const snapshot = sanitize(entry.snapshot)
        if (!snapshot.segments.length && !snapshot.items.length) continue
        const { id, isDraft, updatedAt } = entry
        const folderPath = typeof entry.folderPath === 'string' ? entry.folderPath : undefined
        drafts.set(id, { id, isDraft, folderPath, updatedAt, snapshot })
      }
    }
  } catch (error) {
    console.warn('Не удалось прочитать черновики.', error)
  }
  const write = (): void => {
    try {
      storage.setItem(key, JSON.stringify([...drafts.values()]))
      writeFailed = false
    } catch (error) {
      writeFailed = true
      console.warn('Не удалось сохранить черновики.', error)
    }
  }
  const remove = (id: string): void => {
    incomplete.delete(id)
    if (drafts.delete(id) || writeFailed) write()
  }
  return {
    hasUnstoredData: (): boolean => writeFailed || incomplete.size > 0,
    get: (id: string): ComposerDraftSnapshot | undefined => drafts.get(id)?.snapshot,
    unsentChats: (): ComposerDraftChat[] => [...drafts.values()].filter(entry => entry.isDraft)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(({ id, isDraft, folderPath, updatedAt }) => ({ id, isDraft, folderPath, updatedAt })),
    save(chat: ComposerDraftChat, snapshot: ComposerDraftSnapshot): void {
      const cleaned = sanitize(snapshot)
      if (cleaned.items.length !== snapshot.items.length) incomplete.add(chat.id)
      else incomplete.delete(chat.id)
      if (!cleaned.items.length && !cleaned.segments.length) {
        if (drafts.delete(chat.id) || writeFailed) write()
        return
      }
      const { id, isDraft, folderPath } = chat
      drafts.set(id, { id, isDraft, folderPath, snapshot: cleaned, updatedAt: Date.now() })
      write()
    },
    remove
  }
}

export function markMissingDraftAttachments(
  items: readonly ComposerAttachmentItem[], availablePaths: readonly string[]
): ComposerAttachmentItem[] {
  const available = new Set(availablePaths)
  return items.filter(item => item.attachment && isSafeUploadRelativePath(item.attachment.path)).map(item => {
    if (available.has(item.attachment!.path)) return { ...item, status: 'ready', error: undefined }
    return { ...item, status: 'error', error: 'Файл недоступен. Подключите папку и откройте чат снова или добавьте файл заново.' }
  })
}

export function chunkedDraftAttachmentPaths(items: readonly ComposerAttachmentItem[]): string[][] {
  const paths = [...new Set(items.map(item => item.attachment?.path).filter(isSafeUploadRelativePath))]
  const chunks: string[][] = []
  for (let i = 0; i < paths.length; i += 100) chunks.push(paths.slice(i, i + 100))
  return chunks
}
