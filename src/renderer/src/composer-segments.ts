import {
  isSafeUploadRelativePath,
  summarizeAttachmentsForTitle,
  type AgentContentPart,
  type AttachmentKind,
  type ChatAttachment,
  type UserMessageSegment
} from '../../shared/attachments'

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'ico'])
const DOC_EXTS = new Set(['pdf', 'docx', 'xlsx', 'ipynb'])
const SQLITE_EXTS = new Set(['sqlite', 'sqlite3', 'db', 's3db', 'db3'])
const ARCHIVE_EXTS = new Set(['zip'])

export function inferClientAttachmentKind(name: string, mime = ''): AttachmentKind {
  const cleanMime = mime.toLowerCase()
  const ext = name.split('.').pop()?.toLowerCase() || ''
  if ((cleanMime.startsWith('image/') && cleanMime !== 'image/svg+xml') || IMAGE_EXTS.has(ext)) {
    return 'image'
  }
  if (DOC_EXTS.has(ext)) return 'document'
  if (SQLITE_EXTS.has(ext)) return 'sqlite'
  if (ARCHIVE_EXTS.has(ext)) return 'archive'
  if (cleanMime.startsWith('text/') || ['txt', 'md', 'log', 'csv', 'tsv', 'json', 'ts', 'tsx', 'js', 'jsx', 'py', 'html', 'css', 'svg', 'yaml', 'yml', 'sql', 'xml', 'sh'].includes(ext)) {
    return 'text'
  }
  return 'binary'
}

export interface StoredDraftSnapshot<TItem = unknown> {
  segments: UserMessageSegment[]
  items: TItem[]
}

export function createComposerDraftStore<TItem = unknown>() {
  const drafts = new Map<string, StoredDraftSnapshot<TItem>>()
  return {
    save: (sessionId: string, snapshot: StoredDraftSnapshot<TItem>): void => {
      if (!sessionId) return
      if (snapshot.items.length === 0 && snapshot.segments.length === 0) {
        drafts.delete(sessionId)
        return
      }
      drafts.set(sessionId, {
        segments: snapshot.segments.map(seg => ({ ...seg })),
        items: [...snapshot.items]
      })
    },
    take: (sessionId: string): StoredDraftSnapshot<TItem> | undefined => {
      const existing = drafts.get(sessionId)
      if (!existing) return undefined
      drafts.delete(sessionId)
      return existing
    },
    peek: (sessionId: string): StoredDraftSnapshot<TItem> | undefined => drafts.get(sessionId),
    set: (sessionId: string, snapshot: StoredDraftSnapshot<TItem>): void => {
      drafts.set(sessionId, snapshot)
    },
    delete: (sessionId: string): void => {
      drafts.delete(sessionId)
    }
  }
}

function mergeSegments(segments: readonly UserMessageSegment[]): UserMessageSegment[] {
  const merged: UserMessageSegment[] = []
  for (const seg of segments) {
    if (seg.type === 'text') {
      if (!seg.text) continue
      const prev = merged[merged.length - 1]
      if (prev && prev.type === 'text') prev.text += seg.text
      else merged.push({ type: 'text', text: seg.text })
    } else {
      merged.push({ ...seg })
    }
  }
  return merged
}

export function applyVoiceSegmentInsertion(
  prefixSegments: readonly UserMessageSegment[],
  suffixSegments: readonly UserMessageSegment[],
  rawTranscript: string
): UserMessageSegment[] {
  const clean = rawTranscript.trim()
  if (!clean) return mergeSegments([...prefixSegments, ...suffixSegments])

  const lastPrefix = prefixSegments[prefixSegments.length - 1]
  const firstSuffix = suffixSegments[0]
  const needSpaceBefore = prefixSegments.length > 0 && (
    lastPrefix.type === 'attachment' || !/[\s(\[{«"']$/.test(lastPrefix.text)
  )
  const needSpaceAfter = suffixSegments.length > 0 && (
    firstSuffix.type === 'attachment' || !/^[\s.,!?;:)\]}»"']/.test(firstSuffix.text)
  )
  const inserted = `${needSpaceBefore ? ' ' : ''}${clean}${needSpaceAfter ? ' ' : ''}`
  return mergeSegments([
    ...prefixSegments,
    { type: 'text', text: inserted },
    ...suffixSegments
  ])
}

function pushTextPart(parts: AgentContentPart[], text: string): void {
  if (!text) return
  const prev = parts[parts.length - 1]
  if (prev && prev.type === 'text' && typeof prev.text === 'string' && !prev.text.startsWith('zipply-document:')) {
    prev.text += text
    return
  }
  parts.push({ type: 'text', text })
}

function appendAttachmentParts(
  parts: AgentContentPart[],
  att: ChatAttachment,
  index: number,
  emittedDocuments: Set<string>
): void {
  const safeUpload = isSafeUploadRelativePath(att.path)
  if (att.kind === 'image') {
    pushTextPart(parts, `[Вложение-фото #${index}: "${att.name}"${safeUpload ? ` (путь: ${att.path})` : ''}]`)
    if (safeUpload) {
      parts.push({ type: 'image_url', image_url: { url: `zipply-upload:${att.path}` } })
    }
    return
  }

  if (!emittedDocuments.has(att.id)) {
    emittedDocuments.add(att.id)
    pushTextPart(parts, `[Вложение-файл #${index}: "${att.name}"${safeUpload ? ` (путь: ${att.path})` : ''}]`)
    if (safeUpload) {
      parts.push({ type: 'text', text: `zipply-document:${att.path}` })
    }
  } else {
    pushTextPart(parts, `[Упоминание файла #${index}: "${att.name}"]`)
  }
}

export function buildContextualModelParts(
  segments: readonly UserMessageSegment[],
  attachments: readonly ChatAttachment[]
): AgentContentPart[] {
  const byId = new Map<string, ChatAttachment>()
  const indexById = new Map<string, number>()
  attachments.forEach((att, idx) => {
    byId.set(att.id, att)
    indexById.set(att.id, idx + 1)
  })

  const parts: AgentContentPart[] = []
  const referenced = new Set<string>()
  const emittedDocuments = new Set<string>()

  for (const seg of segments) {
    if (seg.type === 'text') {
      pushTextPart(parts, seg.text)
      continue
    }
    const att = byId.get(seg.attachmentId)
    if (!att) continue
    referenced.add(att.id)
    appendAttachmentParts(parts, att, indexById.get(att.id) ?? 1, emittedDocuments)
  }

  for (const att of attachments) {
    if (referenced.has(att.id)) continue
    appendAttachmentParts(parts, att, indexById.get(att.id) ?? 1, emittedDocuments)
  }

  return parts
}

export function segmentsToPlainText(
  segments: readonly UserMessageSegment[],
  attachments: readonly ChatAttachment[]
): string {
  const byId = new Map(attachments.map(att => [att.id, att]))
  return segments
    .map(seg => {
      if (seg.type === 'text') return seg.text
      const att = byId.get(seg.attachmentId)
      return att ? `[${att.name}]` : ''
    })
    .join('')
}

export function segmentsToPromptText(
  segments: readonly UserMessageSegment[],
  attachments: readonly ChatAttachment[]
): string {
  const plain = segmentsToPlainText(segments, attachments).trim()
  if (plain) return plain
  return summarizeAttachmentsForTitle(attachments)
}
