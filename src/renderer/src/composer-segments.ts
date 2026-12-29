import {
  isAttachmentKind,
  isChatAttachment,
  isLegacyChatAttachment,
  isSafeUploadRelativePath,
  isUserMessageSegment,
  summarizeAttachmentsForTitle,
  type AgentContentPart,
  type AttachmentKind,
  type ChatAttachment,
  type UserMessageSegment
} from '../../shared/attachments'

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'ico'])
const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v', 'mkv', 'avi', 'ogv'])
const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'opus', 'flac', 'm4a', 'aac', 'weba'])
const DOC_EXTS = new Set(['pdf', 'docx', 'odt', 'rtf', 'doc', 'xlsx', 'xlsm', 'ods', 'pptx', 'ipynb'])
const SQLITE_EXTS = new Set(['sqlite', 'sqlite3', 'db', 's3db', 'db3'])
const ARCHIVE_EXTS = new Set(['zip'])

export function inferClientAttachmentKind(name: string, mime = ''): AttachmentKind {
  const cleanMime = mime.toLowerCase()
  const ext = name.split('.').pop()?.toLowerCase() || ''
  if ((cleanMime.startsWith('image/') && cleanMime !== 'image/svg+xml') || IMAGE_EXTS.has(ext)) {
    return 'image'
  }
  if (cleanMime.startsWith('video/') || VIDEO_EXTS.has(ext)) {
    return 'video'
  }
  if (cleanMime.startsWith('audio/') || AUDIO_EXTS.has(ext)) {
    return 'audio'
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

export function revokeDraftBlobUrls<TItem extends { previewUrl?: string }>(
  snapshot: StoredDraftSnapshot<TItem> | undefined
): void {
  if (!snapshot) return
  for (const item of snapshot.items) {
    if (item.previewUrl?.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(item.previewUrl)
      } catch {
        /* ignore */
      }
    }
  }
}

export function syncDraftSessionTransition<TItem extends { previewUrl?: string }>(options: {
  mode: 'switch' | 'delete-active'
  deletedSessionId?: string
  currentSessionId: string
  nextSessionId: string
  draftStore: ReturnType<typeof createComposerDraftStore<TItem>>
  snapshotActiveDraft: () => StoredDraftSnapshot<TItem>
  clearEditor: () => void
  restoreEditor: (snapshot: StoredDraftSnapshot<TItem>) => void
}): string {
  const {
    mode,
    deletedSessionId,
    currentSessionId,
    nextSessionId,
    draftStore,
    snapshotActiveDraft,
    clearEditor,
    restoreEditor
  } = options
  if (mode === 'delete-active') {
    const targetId = deletedSessionId ?? currentSessionId
    revokeDraftBlobUrls(draftStore.take(targetId))
    if (currentSessionId === targetId) {
      revokeDraftBlobUrls(snapshotActiveDraft())
      clearEditor()
      return ''
    }
    return currentSessionId
  }

  if (currentSessionId !== nextSessionId) {
    if (currentSessionId) {
      draftStore.save(currentSessionId, snapshotActiveDraft())
    }
    const nextDraft = nextSessionId ? draftStore.take(nextSessionId) : undefined
    if (nextDraft) restoreEditor(nextDraft)
    else clearEditor()
  }
  return nextSessionId
}

export interface UploadSessionRecord {
  id: string
  title: string
  folderPath?: string
}

export interface UploadSessionsController<TChat extends UploadSessionRecord = UploadSessionRecord> {
  getChats: () => readonly TChat[]
  getActiveChat: () => TChat
  saveChat: (chat: TChat) => void
}

export async function resolveSessionUploadTarget<TChat extends UploadSessionRecord>(options: {
  targetSessionId: string
  sessions?: UploadSessionsController<TChat>
  fallbackSessionId?: string
  fallbackWorkspacePath?: string
  ensureWorkspaceFolder: (sessionId: string, title?: string) => Promise<string | undefined>
  onFallbackFolder?: (folderPath: string) => void
}): Promise<{ sessionId: string; folderPath?: string; isActive: boolean; exists: boolean }> {
  const { targetSessionId, sessions, ensureWorkspaceFolder } = options
  if (sessions) {
    const findChat = (): TChat | undefined =>
      sessions.getChats().find(c => c.id === targetSessionId)
      ?? (sessions.getActiveChat().id === targetSessionId ? sessions.getActiveChat() : undefined)
    const initialChat = findChat()
    if (!initialChat) {
      return { sessionId: targetSessionId, folderPath: undefined, isActive: false, exists: false }
    }
    let folderPath = initialChat.folderPath
    if (!folderPath) {
      folderPath = await ensureWorkspaceFolder(initialChat.id, initialChat.title)
      const currentChat = findChat()
      if (!currentChat) {
        return { sessionId: targetSessionId, folderPath: undefined, isActive: false, exists: false }
      }
      if (folderPath && !currentChat.folderPath) {
        currentChat.folderPath = folderPath
        sessions.saveChat(currentChat)
      }
      folderPath = currentChat.folderPath ?? folderPath
    }
    const latestChat = findChat()
    return {
      sessionId: initialChat.id,
      folderPath,
      isActive: Boolean(latestChat && sessions.getActiveChat() === latestChat),
      exists: Boolean(latestChat)
    }
  }
  const sessionId = options.fallbackSessionId || targetSessionId
  let folderPath = options.fallbackWorkspacePath
  if (!folderPath && sessionId) {
    const created = await ensureWorkspaceFolder(sessionId, undefined)
    if (created) {
      folderPath = created
      options.onFallbackFolder?.(created)
    }
  }
  return { sessionId, folderPath, isActive: true, exists: true }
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

export function voiceInsertionText(
  prefixSegments: readonly UserMessageSegment[],
  suffixSegments: readonly UserMessageSegment[],
  rawTranscript: string
): string {
  const clean = rawTranscript.trim()
  if (!clean) return ''

  const lastPrefix = prefixSegments[prefixSegments.length - 1]
  const firstSuffix = suffixSegments[0]
  const needSpaceBefore = prefixSegments.length > 0 && (
    lastPrefix.type === 'attachment' || !/[\s(\[{«"']$/.test(lastPrefix.text)
  )
  const needSpaceAfter = suffixSegments.length > 0 && (
    firstSuffix.type === 'attachment' || !/^[\s.,!?;:)\]}»"']/.test(firstSuffix.text)
  )
  return `${needSpaceBefore ? ' ' : ''}${clean}${needSpaceAfter ? ' ' : ''}`
}

export function applyVoiceSegmentInsertion(
  prefixSegments: readonly UserMessageSegment[],
  suffixSegments: readonly UserMessageSegment[],
  rawTranscript: string
): UserMessageSegment[] {
  const inserted = voiceInsertionText(prefixSegments, suffixSegments, rawTranscript)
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
  if (att.kind === 'video') {
    pushTextPart(parts, `[Вложение-видео #${index}: "${att.name}"${safeUpload ? ` (путь: ${att.path})` : ''}]`)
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

export interface NormalizedUserEntryPayload {
  text: string
  attachments: ChatAttachment[]
  segments: UserMessageSegment[]
  hasContentOrAttachments: boolean
}

export interface RestoredComposerDraftItem {
  id: string
  name: string
  kind: AttachmentKind
  mime?: string
  size?: number
  previewUrl?: string
  attachment: ChatAttachment
  status: 'ready'
}

export interface RestoredComposerDraft {
  segments: UserMessageSegment[]
  items: RestoredComposerDraftItem[]
}

function tryParseJsonArray(rawJson: string | undefined): unknown[] | undefined {
  if (typeof rawJson !== 'string' || !rawJson.trim()) return undefined
  try {
    const parsed = JSON.parse(rawJson)
    return Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function isDemoAttachment(value: unknown): value is ChatAttachment {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return typeof rec.id === 'string' && rec.id.trim().length > 0
    && typeof rec.name === 'string' && rec.name.trim().length > 0
    && typeof rec.path === 'string' && /^demo:\/\/[a-z0-9_-]+$/i.test(rec.path)
    && isAttachmentKind(rec.kind)
}

export function normalizeAttachmentList(
  raw?: readonly unknown[],
  rawJson?: string
): ChatAttachment[] {
  const source = Array.isArray(raw) ? raw : tryParseJsonArray(rawJson)
  if (!source) return []
  const result: ChatAttachment[] = []
  source.forEach((item, index) => {
    if (isChatAttachment(item) || isDemoAttachment(item)) {
      result.push({ ...item })
      return
    }
    if (isLegacyChatAttachment(item)) {
      result.push({
        id: `legacy_${index}_${item.path.slice(-12)}`,
        name: item.name,
        path: item.path,
        kind: inferClientAttachmentKind(item.name)
      })
    }
  })
  return result
}

export function normalizeSegmentList(
  raw: readonly unknown[] | undefined,
  rawJson: string | undefined,
  validIds: ReadonlySet<string>
): UserMessageSegment[] {
  const source = Array.isArray(raw) ? raw : tryParseJsonArray(rawJson)
  if (!source) return []
  const result: UserMessageSegment[] = []
  for (const item of source) {
    if (!isUserMessageSegment(item)) continue
    if (item.type === 'attachment' && !validIds.has(item.attachmentId)) continue
    result.push({ ...item })
  }
  return result
}

export function normalizeUserEntryPayload(input: {
  content?: string
  attachments?: readonly unknown[]
  segments?: readonly unknown[]
  rawAttachmentsJson?: string
  rawSegmentsJson?: string
}): NormalizedUserEntryPayload {
  const text = typeof input.content === 'string' ? input.content.trim() : ''
  const attachments = normalizeAttachmentList(input.attachments, input.rawAttachmentsJson)
  const validIds = new Set(attachments.map(att => att.id))
  const segments = normalizeSegmentList(input.segments, input.rawSegmentsJson, validIds)
  return {
    text,
    attachments,
    segments,
    hasContentOrAttachments: text.length > 0 || attachments.length > 0
  }
}

export function toPersistedUserFields(payload: NormalizedUserEntryPayload): {
  content: string
  attachments?: ChatAttachment[]
  segments?: UserMessageSegment[]
} {
  return {
    content: payload.text,
    ...(payload.attachments.length ? { attachments: payload.attachments } : {}),
    ...(payload.segments.length ? { segments: payload.segments } : {})
  }
}

export function resolveUserEntryCopyText(input: {
  rawText?: string
  textContent?: string
  attachments?: readonly ChatAttachment[]
  segments?: readonly UserMessageSegment[]
}): string {
  const attachments = normalizeAttachmentList(input.attachments)
  if (attachments.length === 0) {
    return input.rawText ?? input.textContent ?? ''
  }
  const validIds = new Set(attachments.map(att => att.id))
  const segments = normalizeSegmentList(input.segments, undefined, validIds)
  const referenced = new Set<string>()
  for (const seg of segments) {
    if (seg.type === 'attachment') referenced.add(seg.attachmentId)
  }
  if (referenced.size > 0) {
    const inline = segmentsToPlainText(segments, attachments).trim()
    const remaining = attachments.filter(att => !referenced.has(att.id))
    if (remaining.length > 0) {
      return [inline, summarizeAttachmentsForTitle(remaining)].filter(Boolean).join(' ')
    }
    return inline
  }
  const base = (input.rawText ?? input.textContent ?? '').trim()
  return [base, summarizeAttachmentsForTitle(attachments)].filter(Boolean).join(' ')
}

export function buildRestoredComposerDraft(input: {
  rawText?: string
  attachments?: readonly ChatAttachment[]
  segments?: readonly UserMessageSegment[]
  previewUrls?: ReadonlyMap<string, string>
}): RestoredComposerDraft {
  const attachments = normalizeAttachmentList(input.attachments)
  const items: RestoredComposerDraftItem[] = attachments.map(att => {
    const previewUrl = input.previewUrls?.get(att.path) ?? input.previewUrls?.get(att.id)
    return {
      id: att.id,
      name: att.name,
      kind: att.kind,
      ...(att.mime ? { mime: att.mime } : {}),
      ...(att.size !== undefined ? { size: att.size } : {}),
      ...(previewUrl ? { previewUrl } : {}),
      attachment: { ...att },
      status: 'ready'
    }
  })
  const validIds = new Set(items.map(item => item.id))
  const normalizedSegments = normalizeSegmentList(input.segments, undefined, validIds)
  const segments = normalizedSegments.length > 0
    ? normalizedSegments
    : input.rawText
      ? [{ type: 'text' as const, text: input.rawText }]
      : []
  return { segments, items }
}
