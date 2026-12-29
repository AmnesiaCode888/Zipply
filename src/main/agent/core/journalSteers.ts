import { createHash, randomUUID } from 'node:crypto'
import type { AgentContentPart, AgentSteerPayload } from '../../../shared/agentEvents'
import { isSafeUploadRelativePath } from '../../../shared/attachments'
import { readUploadedFileBytes } from '../../services/DocumentUploads'

export interface JournalSteer {
  id: string
  content: string
  receivedAt: number
  contentParts?: AgentContentPart[]
  versions?: Record<string, string>
}

const unavailable: AgentContentPart = { type: 'text', text: '[Вложение недоступно или изменилось. Запросите файл повторно.]' }

/** Rebuild the allowed shape. Never persist data URLs or external image targets from IPC. */
export function newSteer(payload: AgentSteerPayload): JournalSteer {
  const content = typeof payload === 'string' ? payload.trim() : payload.text.trim()
  const parts = typeof payload === 'string' ? [] : payload.contentParts ?? []
  const contentParts = parts.map((part): AgentContentPart => {
    const url = part?.image_url?.url
    if (part?.type === 'image_url' && typeof url === 'string' && url.startsWith('zipply-upload:') &&
        isSafeUploadRelativePath(url.slice('zipply-upload:'.length))) return { type: 'image_url', image_url: { url } }
    if (part?.type === 'text' && typeof part.text === 'string') {
      if (part.text.startsWith('zipply-document:') && !isSafeUploadRelativePath(part.text.slice('zipply-document:'.length))) return unavailable
      return { type: 'text', text: part.text }
    }
    return unavailable
  })
  return {
    id: 'steer_' + randomUUID(), content: content || '[Вложение]', receivedAt: Date.now(),
    ...(contentParts.length ? { contentParts } : {})
  }
}

export function steerPayload(entry: JournalSteer): AgentSteerPayload {
  return { id: entry.id, text: entry.content, ...(entry.contentParts?.length ? { contentParts: entry.contentParts } : {}) }
}

/** Bind an immutable upload reference to its version. On recovery never substitute new file contents. */
export async function versionSteer(workspace: string, entry: JournalSteer, restore = false): Promise<JournalSteer> {
  if (!entry.contentParts?.length) return entry
  const versions: Record<string, string> = {}
  const contentParts: AgentContentPart[] = []
  for (const part of entry.contentParts) {
    const ref = part.type === 'image_url' ? part.image_url?.url : part.text?.startsWith('zipply-document:') ? part.text : undefined
    if (!ref) { contentParts.push(part); continue }
    const relative = ref.slice(ref.indexOf(':') + 1)
    if (!isSafeUploadRelativePath(relative)) { contentParts.push(unavailable); continue }
    try {
      const { bytes } = await readUploadedFileBytes(workspace, relative)
      const hash = createHash('sha256').update(bytes).digest('hex')
      if (restore && entry.versions?.[relative] !== hash) { contentParts.push(unavailable); continue }
      versions[relative] = hash
      contentParts.push(part)
    } catch { contentParts.push(unavailable) }
  }
  return { ...entry, contentParts, versions }
}
