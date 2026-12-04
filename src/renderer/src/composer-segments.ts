import {
  isSafeUploadRelativePath,
  summarizeAttachmentsForTitle,
  type AgentContentPart,
  type ChatAttachment,
  type UserMessageSegment
} from '../../shared/attachments'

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
