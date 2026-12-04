export type AttachmentKind = 'image' | 'document' | 'text' | 'sqlite' | 'archive' | 'binary'

export const ATTACHMENT_KINDS: readonly AttachmentKind[] = [
  'image',
  'document',
  'text',
  'sqlite',
  'archive',
  'binary'
]

export interface ChatAttachment {
  id: string
  name: string
  path: string
  kind: AttachmentKind
  mime?: string
  size?: number
  width?: number
  height?: number
}

export type UserMessageSegment =
  | { type: 'text'; text: string }
  | { type: 'attachment'; attachmentId: string }

export interface AgentContentPart {
  type: string
  text?: string
  image_url?: { url: string }
}

export const UPLOAD_RELATIVE_PATH_PATTERN = /^\.zipply\/uploads\/[a-f0-9-]{36}(?:\.[a-z0-9]{1,16})?$/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isSafeUploadRelativePath(value: unknown): value is string {
  return typeof value === 'string' && UPLOAD_RELATIVE_PATH_PATTERN.test(value)
}

export function isAttachmentKind(value: unknown): value is AttachmentKind {
  return typeof value === 'string' && (ATTACHMENT_KINDS as readonly string[]).includes(value)
}

export function isChatAttachment(value: unknown): value is ChatAttachment {
  if (!isRecord(value)) return false
  if (typeof value.id !== 'string' || !value.id.trim()) return false
  if (typeof value.name !== 'string' || !value.name.trim()) return false
  if (!isSafeUploadRelativePath(value.path)) return false
  if (!isAttachmentKind(value.kind)) return false
  if (value.mime !== undefined && typeof value.mime !== 'string') return false
  if (value.size !== undefined && (typeof value.size !== 'number' || !Number.isFinite(value.size) || value.size < 0)) return false
  if (value.width !== undefined && (typeof value.width !== 'number' || !Number.isFinite(value.width) || value.width < 0)) return false
  if (value.height !== undefined && (typeof value.height !== 'number' || !Number.isFinite(value.height) || value.height < 0)) return false
  return true
}

export function isLegacyChatAttachment(value: unknown): value is { name: string; path: string } {
  return isRecord(value)
    && typeof value.name === 'string'
    && value.name.length > 0
    && isSafeUploadRelativePath(value.path)
}

export function isUserMessageSegment(value: unknown): value is UserMessageSegment {
  if (!isRecord(value)) return false
  if (value.type === 'text') return typeof value.text === 'string'
  if (value.type === 'attachment') return typeof value.attachmentId === 'string' && value.attachmentId.trim().length > 0
  return false
}

export function summarizeAttachmentsForTitle(
  attachments: readonly Pick<ChatAttachment, 'name' | 'kind'>[]
): string {
  if (!attachments.length) return ''
  return attachments
    .slice(0, 4)
    .map(att => `[${att.kind === 'image' ? 'Фото' : 'Файл'}: ${att.name}]`)
    .join(' ')
}
