import type { AgentApprovalKind, QuestionAnswer, QuestionItem, QuestionRequest } from '../../shared/agentEvents'
import { isSafeUploadRelativePath, type AttachmentKind, type ChatAttachment, type UserMessageSegment } from '../../shared/attachments'
import { formatByteSize } from '../../shared/codeContext'
import { createActivityCounter } from './activity-counter'
import { createActivityMessage } from './activity-message'
import { renderAppleEmojiFragment } from './apple-emoji'
import { openMediaLightbox, type LightboxItem } from './attachment-viewer'
import { normalizeUserEntryPayload } from './composer-segments'
import { resolveTargetFileIcon } from './file-icons'
import { markdownHtmlToFragment, renderInlineMarkdown, renderMarkdown, renderMarkdownBlocks, type MarkdownCodeCache } from './markdown'
import { handleMarkdownClick } from './markdown-actions'
import { requestOpenWorkspaceFile, requestOpenWorkspaceTerminal } from './services/workspaceContext'
import { isUserPromptFilePath, looksLikeUserPromptFilePath } from './services/settingsService'
import { USER_PROMPT_FILENAME } from '../../shared/userPrompt'
import { rollText } from './text-reel'

export interface TimelineActionInput {
  label: string
  target?: string
}

export interface TimelineActionDetails {
  diff?: {
    additions: number
    deletions: number
  }
  animateDiff?: boolean
  diagnosticsCount?: number
  iconClass?: string
  terminalSessionId?: string
}

export interface TimelineActionRow {
  element: HTMLLIElement
  rewrite: (nextAction: TimelineActionInput, nextIcon: string) => Promise<void>
  setResultDetails: (details: TimelineActionDetails) => void
  setProgressBadge: (elapsedSeconds?: number) => void
  setStreaming: (streaming: boolean) => void
}

export interface ApprovalCardInput {
  approvalId: string
  kind?: AgentApprovalKind
  command: string
  target?: string
  cwd?: string
  details?: string
  trustFolder?: string
}

export interface ApprovalCardController {
  element: HTMLDivElement
  resolve: (state: 'approved' | 'rejected' | 'cancelled') => void
}

export interface QuestionCardController {
  element: HTMLDivElement
  cancel: () => void
}

export interface PendingPlaceholderController {
  entry: HTMLElement
  setElapsed: (seconds?: number) => void
  replaceWith: (nextItem: HTMLElement, nextStamp?: HTMLTimeElement, surface?: HTMLElement) => HTMLElement
  remove: () => void
}

export interface StageCommentaryStream {
  appendToken: (chunk: string) => void
  flush: () => void
  finish: () => void
  discard: () => void
  getText: () => string
  hasContent: () => boolean
}

export interface StageView {
  stageItem: HTMLDivElement
  card: HTMLDivElement
  message: ReturnType<typeof createActivityMessage>
  counter: ReturnType<typeof createActivityCounter>
  status: HTMLSpanElement | undefined
  stamp: HTMLTimeElement
  actions: HTMLUListElement
  entry?: HTMLElement
  addAction: (action: TimelineActionInput, iconClass: string) => TimelineActionRow
  appendAction: (row: TimelineActionRow, iconClass: string) => void
  removeAction: (row: TimelineActionRow) => void
  addCommentary: (text: string) => void
  startCommentaryStream: () => StageCommentaryStream
  setStatusText: (nextText: string, elapsedSeconds?: number) => void
  rewrite: (nextText: string | undefined, nextState: 'working' | 'done', completedAt?: Date) => Promise<void>
}

export interface ReplyStreamController {
  entry: HTMLElement
  appendToken: (chunk: string) => void
  finish: (completedAt?: Date) => void
  removeIfEmpty: () => void
  discard: () => void
  getText: () => string
  hasContent: () => boolean
}

const timeFormat = new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit' })
const timeSelector = 'time.activity-meta'
let nextActivityDetailsId = 1

export interface UserMessageRenderOptions {
  attachments?: readonly ChatAttachment[]
  segments?: readonly UserMessageSegment[]
  folderPath?: string
  previewUrls?: ReadonlyMap<string, string>
}

export const USER_ENTRY_SELECTOR = '.chat-user-group, .chat-message-user'

const attachmentPreviewCache = new Map<string, string>()

function previewCacheKey(relPath: string, folderPath?: string): string {
  return `${folderPath || ''}::${relPath}`
}

export function getCachedAttachmentPreviewMap(): Map<string, string> {
  const result = new Map<string, string>()
  for (const [key, url] of attachmentPreviewCache) {
    const sep = key.indexOf('::')
    const relPath = sep >= 0 ? key.slice(sep + 2) : key
    if (relPath && !result.has(relPath)) result.set(relPath, url)
  }
  return result
}

function decodeDataUrlToBlobUrl(dataUrl: string, fallbackMime = 'image/png'): string | undefined {
  const match = /^data:([^;,]+)?;base64,(.+)$/i.exec(dataUrl)
  if (!match) return undefined
  try {
    const binary = atob(match[2])
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return URL.createObjectURL(new Blob([bytes], { type: match[1] || fallbackMime }))
  } catch {
    return undefined
  }
}

function cacheAttachmentPreview(relPath: string, url: string, folderPath?: string): string {
  attachmentPreviewCache.set(previewCacheKey(relPath, folderPath), url)
  if (!attachmentPreviewCache.has(relPath)) attachmentPreviewCache.set(relPath, url)
  return url
}

async function resolveAttachmentImageUrl(
  att: ChatAttachment,
  folderPath?: string,
  previewUrls?: ReadonlyMap<string, string>
): Promise<string | undefined> {
  const immediate =
    previewUrls?.get(att.path)
    ?? previewUrls?.get(att.id)
    ?? attachmentPreviewCache.get(previewCacheKey(att.path, folderPath))
    ?? attachmentPreviewCache.get(att.path)
  if (immediate) return cacheAttachmentPreview(att.path, immediate, folderPath)
  if (!att.path || att.path.startsWith('demo://')) return undefined

  const workspaceApi = typeof window !== 'undefined' ? window.api?.workspace : undefined
  if (folderPath && workspaceApi?.readAttachmentBytes) {
    try {
      const res = await workspaceApi.readAttachmentBytes(folderPath, att.path)
      if (res.bytes && res.bytes.byteLength > 0) {
        const copy = new Uint8Array(res.bytes.byteLength)
        copy.set(res.bytes)
        const blobUrl = URL.createObjectURL(new Blob([copy], { type: res.mime || att.mime || 'image/png' }))
        return cacheAttachmentPreview(att.path, blobUrl, folderPath)
      }
    } catch {
      // Fall back to readImage below
    }
  }
  if (folderPath && workspaceApi?.readImage) {
    try {
      const res = await workspaceApi.readImage(folderPath, att.path)
      if (res.dataUrl) {
        const blobUrl = decodeDataUrlToBlobUrl(res.dataUrl, att.mime)
        if (blobUrl) return cacheAttachmentPreview(att.path, blobUrl, folderPath)
      }
    } catch {
      // Ignore unavailable image
    }
  }
  return undefined
}

async function openUserImageGallery(
  images: readonly ChatAttachment[],
  initialIndex: number,
  folderPath?: string,
  previewUrls?: ReadonlyMap<string, string>
): Promise<void> {
  const resolved = await Promise.all(
    images.map(async imgAtt => ({
      att: imgAtt,
      src: await resolveAttachmentImageUrl(imgAtt, folderPath, previewUrls)
    }))
  )
  const valid = resolved.filter((entry): entry is { att: ChatAttachment; src: string } => Boolean(entry.src))
  if (!valid.length) return
  const targetId = images[initialIndex]?.id
  const targetIndex = Math.max(0, valid.findIndex(entry => entry.att.id === targetId))
  const items: LightboxItem[] = valid.map(({ att, src }) => ({
    id: att.id,
    src,
    name: att.name,
    metaText: [
      att.width && att.height ? `${att.width}×${att.height}` : undefined,
      typeof att.size === 'number' && att.size > 0 ? formatByteSize(att.size) : undefined
    ].filter(Boolean).join(' · ') || undefined,
    ...(folderPath && isSafeUploadRelativePath(att.path)
      ? { onReveal: () => openUserAttachmentFile(att, folderPath) }
      : {})
  }))
  openMediaLightbox(items, targetIndex)
}

function openUserAttachmentFile(att: ChatAttachment, folderPath?: string): void {
  const openApi = typeof window !== 'undefined' ? window.api?.workspace?.openAttachment : undefined
  if (openApi && folderPath && isSafeUploadRelativePath(att.path)) {
    void openApi(folderPath, att.path)
    return
  }
  if (isSafeUploadRelativePath(att.path)) {
    requestOpenWorkspaceFile(att.path)
  }
}

function createAttachmentBadgeNode(name: string, kind: AttachmentKind, className: string): HTMLElement {
  const resolved = resolveTargetFileIcon(name)
  if (resolved?.url) {
    const img = document.createElement('img')
    img.className = className
    img.src = resolved.url
    img.alt = ''
    img.draggable = false
    return img
  }
  const span = document.createElement('span')
  const fallback = kind === 'image'
    ? 'icon-image'
    : kind === 'sqlite'
      ? 'icon-data'
      : kind === 'archive'
        ? 'icon-folder'
        : resolved?.fallbackClass ?? 'icon-document'
  span.className = `${className} ui-icon pack-icon ${fallback}`
  span.ariaHidden = 'true'
  return span
}

function formatAttachmentMetaText(att: ChatAttachment): string {
  const dot = att.name.lastIndexOf('.')
  const ext = dot > 0 && dot < att.name.length - 1 ? att.name.slice(dot + 1).toUpperCase() : ''
  const parts: string[] = []
  if (ext) parts.push(ext)
  if (typeof att.size === 'number' && Number.isFinite(att.size) && att.size > 0) {
    parts.push(formatByteSize(att.size))
  }
  return parts.join(' · ') || 'Файл'
}

export function bubble(text: string, role: 'user' | 'assistant'): HTMLDivElement {
  const element = document.createElement('div')
  element.className = `chat-message chat-message-${role}`
  if (role === 'assistant') element.addEventListener('click', handleMarkdownClick)
  if (role === 'assistant' && text) {
    element.replaceChildren(renderMarkdown(text))
  } else if (text) {
    element.append(renderAppleEmojiFragment(text))
  }
  if (role === 'assistant' && text) {
    element.dataset.markdown = text
  } else if (role === 'user') {
    element.dataset.rawText = text
  }
  return element
}

export function createUserMessageView(text: string, options?: UserMessageRenderOptions): HTMLDivElement {
  const normalized = normalizeUserEntryPayload({
    content: text,
    attachments: options?.attachments,
    segments: options?.segments
  })
  const { attachments, segments } = normalized
  const hasInlineChips = segments.some(seg => seg.type === 'attachment')

  if (attachments.length === 0 && !hasInlineChips) {
    return bubble(text, 'user')
  }

  const group = document.createElement('div')
  group.className = 'chat-user-group'
  group.dataset.rawText = text
  group.dataset.attachments = JSON.stringify(attachments)
  if (segments.length) group.dataset.segments = JSON.stringify(segments)
  if (options?.folderPath) group.dataset.folderPath = options.folderPath

  const previewUrls = options?.previewUrls
  const folderPath = options?.folderPath
  for (const att of attachments) {
    const immediate = previewUrls?.get(att.path) ?? previewUrls?.get(att.id)
    if (immediate) cacheAttachmentPreview(att.path, immediate, folderPath)
  }

  const byId = new Map(attachments.map(att => [att.id, att]))
  const images = attachments.filter(att => att.kind === 'image')
  const files = attachments.filter(att => att.kind !== 'image')

  if (images.length > 0) {
    const media = document.createElement('div')
    media.className = 'chat-user-media'
    media.dataset.count = String(Math.min(images.length, 4))

    images.forEach((imgAtt, index) => {
      const tile = document.createElement('button')
      tile.type = 'button'
      tile.className = 'chat-media-tile'
      tile.ariaLabel = `Открыть фото «${imgAtt.name}»`
      tile.title = imgAtt.name

      const img = document.createElement('img')
      img.className = 'chat-media-img'
      img.alt = imgAtt.name
      img.loading = 'lazy'
      img.decoding = 'async'
      img.draggable = false

      const immediate =
        previewUrls?.get(imgAtt.path)
        ?? previewUrls?.get(imgAtt.id)
        ?? attachmentPreviewCache.get(previewCacheKey(imgAtt.path, folderPath))
        ?? attachmentPreviewCache.get(imgAtt.path)
      if (immediate) {
        img.src = immediate
      } else {
        tile.dataset.loading = 'true'
        void resolveAttachmentImageUrl(imgAtt, folderPath, previewUrls).then(url => {
          delete tile.dataset.loading
          if (url) img.src = url
          else tile.dataset.unavailable = 'true'
        })
      }

      tile.addEventListener('click', () => {
        void openUserImageGallery(images, index, folderPath, previewUrls)
      })
      tile.append(img)
      media.append(tile)
    })

    group.append(media)
  }

  if (files.length > 0) {
    const filesWrap = document.createElement('div')
    filesWrap.className = 'chat-user-files'

    for (const fileAtt of files) {
      const card = document.createElement('button')
      card.type = 'button'
      card.className = 'chat-file-card'
      card.title = fileAtt.name
      card.ariaLabel = `Открыть файл «${fileAtt.name}»`

      const iconWrap = document.createElement('span')
      iconWrap.className = 'chat-file-card-icon'
      iconWrap.ariaHidden = 'true'
      iconWrap.append(createAttachmentBadgeNode(fileAtt.name, fileAtt.kind, 'chat-file-card-icon-glyph'))

      const body = document.createElement('span')
      body.className = 'chat-file-card-body'

      const nameEl = document.createElement('span')
      nameEl.className = 'chat-file-card-name'
      nameEl.textContent = fileAtt.name

      const metaEl = document.createElement('span')
      metaEl.className = 'chat-file-card-meta'
      metaEl.textContent = formatAttachmentMetaText(fileAtt)

      body.append(nameEl, metaEl)
      card.append(iconWrap, body)
      card.addEventListener('click', () => openUserAttachmentFile(fileAtt, folderPath))
      filesWrap.append(card)
    }

    group.append(filesWrap)
  }

  const hasVisibleProse = segments.length > 0
    ? segments.some(seg => seg.type === 'text' && seg.text.trim().length > 0)
    : text.trim().length > 0

  if (hasVisibleProse) {
    const bubbleEl = document.createElement('div')
    bubbleEl.className = 'chat-message chat-message-user'
    bubbleEl.dataset.rawText = text

    if (hasInlineChips) {
      segments.forEach((seg, segIdx) => {
        if (seg.type === 'text') {
          let chunk = seg.text
          if (segIdx === 0) chunk = chunk.replace(/^\s+/u, '')
          if (segIdx === segments.length - 1) chunk = chunk.replace(/\s+$/u, '')
          if (chunk) bubbleEl.append(renderAppleEmojiFragment(chunk))
          return
        }
        const att = byId.get(seg.attachmentId)
        if (!att) return
        const chip = document.createElement('button')
        chip.type = 'button'
        chip.className = 'chat-inline-chip'
        chip.title = att.name

        if (att.kind === 'image') {
          const thumb = document.createElement('img')
          thumb.className = 'chat-inline-chip-thumb'
          thumb.alt = ''
          thumb.draggable = false
          const immediate =
            previewUrls?.get(att.path)
            ?? previewUrls?.get(att.id)
            ?? attachmentPreviewCache.get(previewCacheKey(att.path, folderPath))
            ?? attachmentPreviewCache.get(att.path)
          if (immediate) {
            thumb.src = immediate
            chip.append(thumb)
          } else {
            const fallbackIcon = createAttachmentBadgeNode(att.name, att.kind, 'chat-inline-chip-icon')
            chip.append(fallbackIcon)
            void resolveAttachmentImageUrl(att, folderPath, previewUrls).then(url => {
              if (!url) return
              thumb.src = url
              fallbackIcon.replaceWith(thumb)
            })
          }
          const imgIdx = Math.max(0, images.findIndex(item => item.id === att.id))
          chip.addEventListener('click', () => {
            void openUserImageGallery(images, imgIdx, folderPath, previewUrls)
          })
        } else {
          chip.append(createAttachmentBadgeNode(att.name, att.kind, 'chat-inline-chip-icon'))
          chip.addEventListener('click', () => openUserAttachmentFile(att, folderPath))
        }

        const label = document.createElement('span')
        label.className = 'chat-inline-chip-name'
        label.textContent = att.name
        chip.append(label)
        bubbleEl.append(chip)
      })
    } else if (text) {
      bubbleEl.append(renderAppleEmojiFragment(text))
    }

    group.append(bubbleEl)
  }

  return group
}

export function appendReplyFooter(turn: HTMLElement, markdown: string): void {
  const message = turn.querySelector<HTMLElement>('.chat-entry:last-child .chat-reply .chat-message-assistant')
  if (message) {
    message.dataset.markdown = [message.dataset.markdown, markdown].filter(Boolean).join('\n\n')
    message.append(renderMarkdown(markdown))
    return
  }
  createReplyStream(turn, markdown).finish(new Date())
}

export function setTime(element: HTMLTimeElement, date: Date): void {
  element.dateTime = date.toISOString()
  element.textContent = timeFormat.format(date)
}

export function createTime(date = new Date()): HTMLTimeElement {
  const element = document.createElement('time')
  element.className = 'activity-meta'
  setTime(element, date)
  return element
}

function syncTimeVisibility(stamp: HTMLTimeElement | null | undefined, next?: HTMLTimeElement | null): void {
  if (!stamp) return
  const hidden = next && stamp.dateTime.slice(0, 16) === next.dateTime.slice(0, 16) ? 'true' : null
  if (stamp.ariaHidden !== hidden) stamp.ariaHidden = hidden
}

export function syncAdjacentTimes(entry: HTMLElement, stamp: HTMLTimeElement): void {
  const turn = entry.parentElement
  const previous = entry.previousElementSibling?.querySelector<HTMLTimeElement>(timeSelector)
    ?? turn?.previousElementSibling?.lastElementChild?.querySelector<HTMLTimeElement>(timeSelector)
  const next = entry.nextElementSibling?.querySelector<HTMLTimeElement>(timeSelector)
    ?? turn?.nextElementSibling?.querySelector<HTMLTimeElement>(timeSelector)

  // A timestamp only changes its own visibility and that of the preceding timestamp.
  syncTimeVisibility(previous, stamp)
  syncTimeVisibility(stamp, next)
}

function createMessageActions({
  role,
  allowRevert
}: {
  role: 'user' | 'assistant'
  allowRevert: boolean
}): HTMLDivElement {
  const bar = document.createElement('div')
  bar.className = `chat-message-actions chat-message-actions-${role}`

  const copyBtn = document.createElement('button')
  copyBtn.type = 'button'
  copyBtn.className = 'chat-message-action-btn'
  copyBtn.dataset.messageAction = 'copy'
  copyBtn.title = 'Скопировать'
  copyBtn.ariaLabel = 'Скопировать сообщение'
  const copyIcon = document.createElement('span')
  copyIcon.className = 'ui-icon pack-icon icon-copy'
  copyIcon.ariaHidden = 'true'
  copyBtn.append(copyIcon)
  bar.append(copyBtn)

  if (allowRevert) {
    const revertBtn = document.createElement('button')
    revertBtn.type = 'button'
    revertBtn.className = 'chat-message-action-btn'
    revertBtn.dataset.messageAction = 'revert'
    revertBtn.title = 'Вернуться к этому сообщению'
    revertBtn.ariaLabel = 'Вернуться к этому сообщению'
    const revertIcon = document.createElement('span')
    revertIcon.className = 'ui-icon pack-icon icon-revert'
    revertIcon.ariaHidden = 'true'
    revertBtn.append(revertIcon)
    bar.append(revertBtn)
  }

  return bar
}

function ensureReplyFooter(reply: HTMLElement, stamp?: HTMLTimeElement): void {
  let footer = reply.querySelector<HTMLDivElement>(':scope > .chat-reply-footer')
  if (!footer) {
    footer = document.createElement('div')
    footer.className = 'chat-reply-footer'
    footer.append(createMessageActions({ role: 'assistant', allowRevert: false }))
    reply.append(footer)
  }
  const resolvedStamp = stamp ?? reply.querySelector<HTMLTimeElement>('time.activity-meta')
  if (resolvedStamp && resolvedStamp.parentElement !== footer) {
    footer.append(resolvedStamp)
  }
}

export function appendChatEntry(turn: HTMLElement, item: HTMLElement, stamp?: HTMLTimeElement): HTMLElement {
  const hasUserBubble = Boolean(turn.querySelector(USER_ENTRY_SELECTOR))
  const entry = document.createElement('div')
  entry.className = 'chat-entry'
  entry.append(item)
  if (item.classList.contains('chat-user-group') || item.classList.contains('chat-message-user')) {
    entry.append(createMessageActions({ role: 'user', allowRevert: !hasUserBubble }))
  } else if (item.classList.contains('chat-reply')) {
    ensureReplyFooter(item, stamp)
  }
  turn.append(entry)
  if (stamp) syncAdjacentTimes(entry, stamp)
  return entry
}

function createFileBadgeNode(target: string, toolIconClass?: string): HTMLElement | null {
  const resolved = resolveTargetFileIcon(target, toolIconClass)
  if (!resolved) return null
  if (resolved.url) {
    const img = document.createElement('img')
    img.className = 'activity-file-icon'
    img.src = resolved.url
    img.alt = ''
    img.draggable = false
    return img
  }
  if (resolved.fallbackClass) {
    const span = document.createElement('span')
    span.className = `activity-file-icon pack-icon ${resolved.fallbackClass}`
    span.ariaHidden = 'true'
    return span
  }
  return null
}

const OPENABLE_FILE_ICONS = new Set(['icon-document', 'icon-image', 'icon-edit', 'icon-patch'])

function isOpenableFilePathCandidate(candidate: string): boolean {
  return Boolean(candidate) && !/[*?\n\r]/u.test(candidate) && !/^https?:\/\//i.test(candidate)
}

function resolveOpenableActionTargets(action: TimelineActionInput, iconClass: string): string[] {
  if (!action.target) return []
  if (action.label.startsWith('Ошибка:') || action.label.startsWith('Удаляю')) return []
  if (iconClass === 'icon-folder') {
    if (!action.target.includes('→')) return []
    const dst = action.target.split('→').pop()!.trim()
    return isOpenableFilePathCandidate(dst) ? [dst] : []
  }
  if (!OPENABLE_FILE_ICONS.has(iconClass)) return []

  const raw = action.target.trim()
  if (!raw) return []
  if (raw.includes(',')) {
    const parts = raw
      .split(',')
      .map((part, idx, arr) => {
        const trimmed = part.trim()
        return idx === arr.length - 1 ? trimmed.replace(/…+$/u, '').trim() : trimmed
      })
      .filter(isOpenableFilePathCandidate)
    return parts
  }
  return isOpenableFilePathCandidate(raw) ? [raw] : []
}

function createActionFileButton(displayText: string, filePath: string, iconClass: string): HTMLButtonElement {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'activity-action-target activity-action-file-link'
  button.title = `Открыть ${filePath} во вкладке «Файлы»`
  button.addEventListener('click', () => {
    requestOpenWorkspaceFile(filePath)
  })
  const fileBadge = createFileBadgeNode(filePath, iconClass)
  if (fileBadge) button.append(fileBadge)
  button.append(document.createTextNode(displayText))
  return button
}

function renderActionContent(action: TimelineActionInput, iconClass: string): DocumentFragment {
  const fragment = document.createDocumentFragment()
  fragment.append(renderInlineMarkdown(action.label))
  if (action.target) {
    fragment.append(document.createTextNode(' '))
    const openableTargets = resolveOpenableActionTargets(action, iconClass)
    if (openableTargets.length > 1) {
      openableTargets.forEach((filePath, idx) => {
        if (idx > 0) fragment.append(document.createTextNode(', '))
        fragment.append(createActionFileButton(filePath, filePath, iconClass))
      })
    } else if (openableTargets.length === 1) {
      const targetPath = openableTargets[0]
      const displayLabel = isUserPromptFilePath(targetPath) || (looksLikeUserPromptFilePath(targetPath) && /^(?:[a-zA-Z]:[\\/]|\/)/.test(targetPath))
        ? USER_PROMPT_FILENAME
        : action.target
      fragment.append(createActionFileButton(displayLabel, targetPath, iconClass))
    } else {
      const targetWrap = document.createElement('span')
      targetWrap.className = 'activity-action-target'
      const fileBadge = createFileBadgeNode(action.target, iconClass)
      if (fileBadge) targetWrap.append(fileBadge)
      targetWrap.append(document.createTextNode(action.target))
      fragment.append(targetWrap)
    }
  }
  return fragment
}

export function createActionRow(action: TimelineActionInput, iconClass: string): TimelineActionRow {
  const item = document.createElement('li')
  item.className = 'activity-action'
  let currentAction = action
  let currentIcon = iconClass
  const syncDataset = (next: TimelineActionInput, nextIcon: string): void => {
    currentAction = next
    currentIcon = nextIcon
    item.dataset.toolIcon = nextIcon
    item.dataset.toolLabel = next.label
    if (next.target) item.dataset.toolTarget = next.target
    else delete item.dataset.toolTarget
  }
  syncDataset(action, iconClass)

  const rowHead = document.createElement('div')
  rowHead.className = 'activity-action-head'

  const label = action.target ? `${action.label} ${action.target}` : action.label
  const message = createActivityMessage(label, () => renderActionContent(currentAction, currentIcon))
  message.element.classList.add('activity-action-message')
  message.setIcon(iconClass)

  const badges = document.createElement('span')
  badges.className = 'activity-action-badges'
  badges.hidden = true

  const createDiffCounter = (kind: 'add' | 'del', prefix: '+' | '-') => {
    const stat = document.createElement('span')
    stat.className = `activity-diff-stat activity-diff-stat-${kind}`
    const sign = document.createElement('span')
    sign.textContent = prefix
    const reels = document.createElement('span')
    reels.className = 'activity-diff-reels'
    stat.append(sign, reels)
    let displayed = ''
    return {
      element: stat,
      update: (value: number, animate = true): boolean => {
        if (value <= 0) {
          displayed = ''
          reels.replaceChildren()
          stat.remove()
          return false
        }
        const nextStr = String(value)
        if (nextStr !== displayed) {
          const prevStr = animate && displayed
            ? displayed.slice(-nextStr.length).padStart(nextStr.length, ' ')
            : ''
          const existingReels = Array.from(reels.children) as HTMLElement[]
          if (existingReels.length === nextStr.length) {
            existingReels.forEach((reel, idx) => {
              rollText(reel, nextStr[idx], animate ? (prevStr[idx] ?? '') : '')
            })
          } else {
            reels.replaceChildren(...Array.from(nextStr, (digit, idx) => {
              const reel = document.createElement('span')
              reel.className = 'text-reel activity-counter-reel'
              rollText(reel, digit, animate ? (prevStr[idx] ?? '') : '')
              return reel
            }))
          }
          displayed = nextStr
        }
        return true
      }
    }
  }
  const addCounter = createDiffCounter('add', '+')
  const delCounter = createDiffCounter('del', '-')

  rowHead.append(message.element, badges)
  item.append(rowHead)

  const syncBadgesVisibility = (): void => {
    badges.hidden = badges.childElementCount === 0
  }

  return {
    element: item,
    rewrite: (nextAction, nextIcon) => {
      syncDataset(nextAction, nextIcon)
      if (nextIcon === 'icon-close' && nextAction.label.startsWith('Ошибка:')) {
        item.dataset.toolStatus = 'error'
      } else {
        delete item.dataset.toolStatus
      }
      const nextLabel = nextAction.target ? `${nextAction.label} ${nextAction.target}` : nextAction.label
      return message.rewrite(nextLabel, () => message.setIcon(nextIcon))
    },
    setStreaming: streaming => {
      if (streaming) item.dataset.streaming = 'true'
      else delete item.dataset.streaming
    },
    setResultDetails: ({ diff, animateDiff = true, iconClass: nextIcon, terminalSessionId }) => {
      if (nextIcon) {
        currentIcon = nextIcon
        item.dataset.toolIcon = nextIcon
        message.setIcon(nextIcon)
      }
      if (terminalSessionId) {
        item.dataset.terminalSessionId = terminalSessionId
        const targetEl = message.element.querySelector<HTMLElement>('.activity-action-target')
        if (targetEl && !(targetEl instanceof HTMLButtonElement)) {
          const btn = document.createElement('button')
          btn.type = 'button'
          btn.className = 'activity-action-target activity-action-file-link'
          btn.title = 'Открыть сессию во вкладке «Терминал»'
          btn.textContent = targetEl.textContent
          btn.addEventListener('click', () => requestOpenWorkspaceTerminal(terminalSessionId))
          targetEl.replaceWith(btn)
        }
      }

      if (diff !== undefined) {
        item.dataset.diffAdded = String(diff.additions)
        item.dataset.diffRemoved = String(diff.deletions)
        if (addCounter.update(diff.additions, animateDiff)) {
          if (!addCounter.element.parentElement) badges.prepend(addCounter.element)
        }
        if (delCounter.update(diff.deletions, animateDiff)) {
          if (!delCounter.element.parentElement) {
            if (addCounter.element.parentElement) addCounter.element.after(delCounter.element)
            else badges.prepend(delCounter.element)
          }
        }
      }

      badges.querySelector<HTMLElement>('.activity-diag-badge')?.remove()

      syncBadgesVisibility()
    },
    setProgressBadge: elapsedSeconds => {
      const existing = badges.querySelector<HTMLElement>('.activity-progress-badge')
      if (elapsedSeconds === undefined || elapsedSeconds < 2) {
        existing?.remove()
        syncBadgesVisibility()
        return
      }
      const badge = existing ?? document.createElement('span')
      badge.className = 'activity-progress-badge'
      badge.textContent = `${elapsedSeconds}с`
      if (!existing) badges.append(badge)
      badges.hidden = false
    }
  }
}

function animateLayoutChange(element: HTMLElement, change: () => void): void {
  if (!element.isConnected || reducedMotion.matches) {
    change()
    return
  }
  const before = getComputedStyle(element).blockSize
  change()
  if (getComputedStyle(element).blockSize === before) return
  const easing = getComputedStyle(element).getPropertyValue('--chat-motion-ease').trim() || 'ease-out'
  element.animate([
    { blockSize: before, overflow: 'clip' },
    { blockSize: 'auto', overflow: 'clip' }
  ], { duration: 220, easing })
}

export function createApprovalCard(
  request: ApprovalCardInput,
  onDecision: (approved: boolean, trustFolder?: string) => void
): ApprovalCardController {
  const card = document.createElement('div')
  card.className = 'approval-card'
  card.dataset.status = 'pending'
  card.dataset.approvalId = request.approvalId

  const header = document.createElement('div')
  header.className = 'approval-card-header'

  const icon = document.createElement('span')
  const iconClass = request.kind === 'command' ? 'icon-terminal'
    : request.kind === 'network' ? 'icon-preview'
    : 'icon-document'
  icon.className = `ui-icon pack-icon ${iconClass} approval-card-icon`
  icon.ariaHidden = 'true'

  const title = document.createElement('span')
  title.className = 'approval-card-title'
  title.textContent = request.kind === 'command'
    ? 'Подтвердите запуск команды'
    : request.kind === 'network'
      ? 'Подтвердите сетевой запрос'
      : request.kind === 'scheduled_task'
        ? 'Подтвердите действие с отложенной задачей'
        : 'Подтвердите доступ к файлу'

  const statusBadge = document.createElement('span')
  statusBadge.className = 'approval-card-status'
  statusBadge.textContent = 'Ожидает решения'

  header.append(icon, title, statusBadge)

  const body = document.createElement('div')
  body.className = 'approval-card-body'

  const summary = document.createElement('div')
  summary.className = 'approval-card-command'
  summary.textContent = request.command || request.target || 'Операция'
  body.append(summary)

  if (request.target && request.target !== request.command) {
    const targetEl = document.createElement('div')
    targetEl.className = 'approval-card-target'
    const fileBadge = createFileBadgeNode(request.target, request.kind === 'file' ? 'icon-document' : undefined)
    if (fileBadge) targetEl.append(fileBadge)
    targetEl.append(document.createTextNode(request.target))
    body.append(targetEl)
  }

  if (request.details) {
    const detailsEl = document.createElement('div')
    detailsEl.className = 'approval-card-details'
    detailsEl.textContent = request.details
    body.append(detailsEl)
  }

  const actions = document.createElement('div')
  actions.className = 'approval-card-actions'

  const rejectBtn = document.createElement('button')
  rejectBtn.type = 'button'
  rejectBtn.className = 'approval-btn approval-btn-reject'
  rejectBtn.textContent = 'Отклонить'

  const trustFolder = typeof request.trustFolder === 'string' && request.trustFolder.trim()
    ? request.trustFolder.trim()
    : undefined
  let trustBtn: HTMLButtonElement | undefined
  if (trustFolder) {
    trustBtn = document.createElement('button')
    trustBtn.type = 'button'
    trustBtn.className = 'approval-btn approval-btn-trust'
    trustBtn.textContent = 'Доверять папке'
    trustBtn.title = `Не спрашивать подтверждение для папки ${trustFolder}`
  }

  const approveBtn = document.createElement('button')
  approveBtn.type = 'button'
  approveBtn.className = 'approval-btn approval-btn-approve'
  approveBtn.textContent = 'Разрешить'

  let resolved = false
  const resolve = (state: 'approved' | 'rejected' | 'cancelled', trusted = false): void => {
    if (resolved) return
    resolved = true
    card.dataset.status = state
    approveBtn.disabled = true
    rejectBtn.disabled = true
    if (trustBtn) trustBtn.disabled = true
    animateLayoutChange(card, () => { actions.hidden = true })
    statusBadge.textContent = state === 'approved'
      ? (trusted ? 'Разрешено для папки' : 'Разрешено')
      : state === 'rejected'
        ? 'Отклонено'
        : 'Отменено'
    window.setTimeout(() => {
      if (!card.isConnected) return
      if (reducedMotion.matches || typeof card.animate !== 'function') {
        card.remove()
        return
      }
      const before = getComputedStyle(card).blockSize
      const easing = getComputedStyle(card).getPropertyValue('--chat-motion-ease').trim() || 'ease-out'
      const anim = card.animate([
        { blockSize: before, opacity: 1, overflow: 'clip' },
        { blockSize: '0px', opacity: 0, overflow: 'clip' }
      ], { duration: 200, easing, fill: 'forwards' })
      anim.addEventListener('finish', () => card.remove(), { once: true })
    }, 350)
  }

  approveBtn.addEventListener('click', () => {
    if (resolved) return
    resolve('approved')
    onDecision(true)
  })
  trustBtn?.addEventListener('click', () => {
    if (resolved || !trustFolder) return
    resolve('approved', true)
    onDecision(true, trustFolder)
  })
  rejectBtn.addEventListener('click', () => {
    if (resolved) return
    resolve('rejected')
    onDecision(false)
  })

  if (trustBtn) actions.append(rejectBtn, trustBtn, approveBtn)
  else actions.append(rejectBtn, approveBtn)
  card.append(header, body, actions)

  return { element: card, resolve }
}

export function createQuestionCard(
  questionId: string,
  request: QuestionRequest,
  onAnswer: (answer: QuestionAnswer) => void
): QuestionCardController {
  const isBatch = 'questions' in request
  const items: QuestionItem[] = isBatch ? request.questions : [request]
  const selections = new Array<string>(items.length).fill('')

  const card = document.createElement('div')
  card.className = 'approval-card question-card'
  card.dataset.status = 'pending'
  card.dataset.questionId = questionId

  const header = document.createElement('div')
  header.className = 'approval-card-header'

  const icon = document.createElement('span')
  icon.className = 'ui-icon pack-icon icon-thinking approval-card-icon'
  icon.ariaHidden = 'true'

  const title = document.createElement('span')
  title.className = 'approval-card-title'
  title.textContent = items.length > 1 ? 'Уточните детали' : 'Уточнение'

  const statusBadge = document.createElement('span')
  statusBadge.className = 'approval-card-status'
  statusBadge.setAttribute('role', 'status')

  header.append(icon, title, statusBadge)

  const body = document.createElement('div')
  body.className = 'approval-card-body question-card-body'

  const allControls: Array<HTMLButtonElement | HTMLInputElement> = []
  let resolved = false

  const finishWith = (state: 'answered' | 'cancelled', payload: QuestionAnswer, summaryLabel: string): void => {
    if (resolved) return
    resolved = true
    card.dataset.status = state
    for (const ctrl of allControls) ctrl.disabled = true
    animateLayoutChange(card, () => { footerActions.hidden = true })
    statusBadge.textContent = summaryLabel
    onAnswer(payload)
  }

  const syncSubmitState = (): void => {
    submitBtn.disabled = resolved || selections.some(val => !val.trim())
  }

  items.forEach((item, qIdx) => {
    const block = document.createElement('div')
    block.className = 'question-item'

    const qText = document.createElement('div')
    qText.className = 'approval-card-command question-item-prompt'
    qText.textContent = item.question
    block.append(qText)

    const optRow = document.createElement('div')
    optRow.className = 'question-options'
    const optBtns: HTMLButtonElement[] = []

    const customInput = document.createElement('input')
    customInput.type = 'text'
    customInput.className = 'question-custom-input'
    customInput.placeholder = 'Свой вариант…'
    customInput.ariaLabel = `Свой ответ на «${item.question}»`

    const setSelection = (val: string, chosenBtn?: HTMLButtonElement): void => {
      selections[qIdx] = val
      for (const button of optBtns) button.ariaPressed = String(button === chosenBtn)
      if (chosenBtn) customInput.value = ''
      syncSubmitState()
    }

    for (const optionText of item.options) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'question-option-btn'
      btn.ariaPressed = 'false'
      btn.textContent = optionText
      btn.addEventListener('click', () => {
        if (resolved) return
        setSelection(optionText, btn)
        if (!isBatch) {
          finishWith('answered', optionText, optionText)
        } else if (selections.every(v => v.trim())) {
          finishWith('answered', selections.map(v => v.trim()), 'Отправлено')
        }
      })
      optBtns.push(btn)
      allControls.push(btn)
      optRow.append(btn)
    }

    customInput.addEventListener('input', () => {
      setSelection(customInput.value.trim())
    })
    customInput.addEventListener('keydown', event => {
      if (event.key === 'Enter' && customInput.value.trim()) {
        event.preventDefault()
        if (!isBatch) {
          finishWith('answered', customInput.value.trim(), customInput.value.trim())
        } else if (selections.every(v => v.trim())) {
          finishWith('answered', selections.map(v => v.trim()), 'Отправлено')
        }
      }
    })
    allControls.push(customInput)
    block.append(optRow, customInput)
    body.append(block)
  })

  const footerActions = document.createElement('div')
  footerActions.className = 'approval-card-actions'

  const skipBtn = document.createElement('button')
  skipBtn.type = 'button'
  skipBtn.className = 'approval-btn approval-btn-reject'
  skipBtn.textContent = 'Пропустить'
  skipBtn.addEventListener('click', () => finishWith('cancelled', null, 'Пропущено'))

  const submitBtn = document.createElement('button')
  submitBtn.type = 'button'
  submitBtn.className = 'approval-btn approval-btn-approve'
  submitBtn.textContent = 'Ответить'
  submitBtn.disabled = true
  submitBtn.addEventListener('click', () => {
    if (selections.some(v => !v.trim())) return
    if (isBatch) {
      finishWith('answered', selections.map(v => v.trim()), 'Отправлено')
    } else {
      finishWith('answered', selections[0].trim(), selections[0].trim())
    }
  })
  allControls.push(skipBtn, submitBtn)
  footerActions.append(skipBtn, submitBtn)

  card.append(header, body, footerActions)
  return {
    element: card,
    cancel: () => {
      if (resolved) return
      resolved = true
      card.dataset.status = 'cancelled'
      for (const ctrl of allControls) ctrl.disabled = true
      animateLayoutChange(card, () => { footerActions.hidden = true })
      statusBadge.textContent = 'Отменено'
    }
  }
}

export function createPendingPlaceholder(turn: HTMLElement): PendingPlaceholderController {
  const card = document.createElement('div')
  card.className = 'chat-message chat-message-assistant chat-pending-card'
  card.setAttribute('role', 'status')

  const copy = document.createElement('span')
  copy.className = 'chat-pending-text'
  copy.textContent = 'Готовлю ответ…'

  const elapsed = document.createElement('span')
  elapsed.className = 'chat-pending-elapsed'
  elapsed.ariaHidden = 'true'
  elapsed.hidden = true

  card.append(copy, elapsed)
  const entry = appendChatEntry(turn, card)

  return {
    entry,
    setElapsed: seconds => {
      if (typeof seconds === 'number' && seconds >= 3) {
        elapsed.hidden = false
        elapsed.textContent = `· ${seconds} с`
      } else {
        elapsed.hidden = true
        elapsed.textContent = ''
      }
    },
    replaceWith: (nextItem, nextStamp, surface = nextItem) => {
      const animate = entry.isConnected && !reducedMotion.matches
      const before = animate ? card.getBoundingClientRect() : undefined
      animateLayoutChange(entry, () => {
        entry.replaceChildren(nextItem)
        if (nextStamp) syncAdjacentTimes(entry, nextStamp)
      })
      if (before && before.width > 0) {
        const after = surface.getBoundingClientRect()
        card.className = 'chat-message chat-pending-outgoing'
        card.removeAttribute('role')
        card.ariaHidden = 'true'
        entry.append(card)

        const easing = getComputedStyle(entry).getPropertyValue('--chat-motion-ease').trim() || 'ease-out'
        const timing = { duration: 220, easing }
        const morph = card.animate([
          { inlineSize: `${before.width}px`, blockSize: `${before.height}px`, opacity: 1 },
          { opacity: 0, offset: 0.6 },
          { inlineSize: `${after.width}px`, blockSize: `${after.height}px`, opacity: 0 }
        ], timing)
        nextItem.animate([{ opacity: 0 }, { opacity: 1, offset: 0.65 }, { opacity: 1 }], timing)
        void morph.finished.then(() => card.remove(), () => card.remove())
      }
      return entry
    },
    remove: () => {
      entry.remove()
    }
  }
}

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
const graphemeSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null

function advanceGrapheme(text: string, index: number): number {
  if (index >= text.length) return text.length
  const code = text.charCodeAt(index)
  const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0
  if (code < 0xd800 && next < 0x0300) return index + 1
  if (graphemeSegmenter) {
    const slice = text.slice(index, Math.min(text.length, index + 64))
    const first = graphemeSegmenter.segment(slice)[Symbol.iterator]().next()
    if (!first.done && first.value.segment.length > 0) {
      return Math.min(text.length, index + first.value.segment.length)
    }
  }
  return code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff
    ? Math.min(text.length, index + 2)
    : index + 1
}

function findOpenFence(text: string, limit: number): { char: string; length: number } | null {
  let fence: { char: string; length: number } | null = null
  let pos = 0
  while (pos < limit) {
    const lineEnd = text.indexOf('\n', pos)
    if (lineEnd === -1 || lineEnd >= limit) break
    const line = text.slice(pos, lineEnd)
    const match = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (match) {
      const [, marker, info] = match
      if (!fence) {
        if (marker[0] !== '`' || !info.includes('`')) {
          fence = { char: marker[0], length: marker.length }
        }
      } else if (marker[0] === fence.char && marker.length >= fence.length && /^[ \t]*\r?$/.test(info)) {
        fence = null
      }
    }
    pos = lineEnd + 1
  }
  return fence
}

function isInsideInlineCode(text: string, index: number): boolean {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1
  let openRun = 0
  for (let i = lineStart; i < index; i++) {
    if (text[i] !== '`' || (i > lineStart && text[i - 1] === '\\')) continue
    let run = 1
    while (i + run < index && text[i + run] === '`') run++
    if (openRun === 0) openRun = run
    else if (run === openRun) openRun = 0
    i += run - 1
  }
  return openRun > 0
}

function trySkipMarkdownSyntax(text: string, index: number, blockSyntax: boolean): number {
  const ch = text[index]
  if (!ch) return index
  const possibleSyntax = blockSyntax
    ? /[#>*+\-0-9`~_[\]! \t]/u.test(ch)
    : /[`~_*[\]!]/u.test(ch)
  if (!possibleSyntax) return index

  const atLineStart = index === 0 || text[index - 1] === '\n'
  const fence = blockSyntax ? findOpenFence(text, index) : null
  if (fence) {
    if (atLineStart) {
      const closeMatch = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*(?:\r?\n|$)/.exec(text.slice(index))
      if (closeMatch && closeMatch[1][0] === fence.char && closeMatch[1].length >= fence.length) {
        return index + closeMatch[0].length
      }
    }
    return index
  }

  if (blockSyntax && atLineStart) {
    const rest = text.slice(index)
    const openFence = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)\n/.exec(rest)
    if (openFence && (openFence[1][0] !== '`' || !openFence[2].includes('`'))) {
      const info = openFence[2].trim()
      if (/^(?:zipply-)?visual(?:\s|$)/iu.test(info)) {
        const markerChar = openFence[1][0]
        const markerLen = openFence[1].length
        let pos = index + openFence[0].length
        while (pos < text.length) {
          const nextNl = text.indexOf('\n', pos)
          const lineEnd = nextNl === -1 ? text.length : nextNl
          const closeLine = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(text.slice(pos, lineEnd))
          if (closeLine && closeLine[1][0] === markerChar && closeLine[1].length >= markerLen) {
            return nextNl === -1 ? text.length : nextNl + 1
          }
          if (nextNl === -1) break
          pos = nextNl + 1
        }
        return text.length
      }
      return index + openFence[0].length
    }
    if (text.indexOf('\n', index) === -1 && /^[ \t]{0,3}(`{3,}|~{3,})[^\n]*$/.test(rest)) {
      return text.length
    }
    const blockPrefix = /^(?:#{1,6}[ \t]|>[ \t]?|[-*+][ \t]|[0-9]{1,9}[.)][ \t])/.exec(rest)
    if (blockPrefix) return index + blockPrefix[0].length
  }

  const prevChar = index > 0 ? text[index - 1] : ''
  if (!isInsideInlineCode(text, index)) {
    if (ch === '!' && text[index + 1] === '[' && prevChar !== '\\' && index + 2 < text.length && text[index + 2] !== ']' && text[index + 2] !== '\n') {
      return index + 2
    }
    if (ch === '[' && prevChar !== '\\' && prevChar !== '!' && text[index + 1] !== '^' && index + 1 < text.length && text[index + 1] !== ']' && text[index + 1] !== '\n') {
      return index + 1
    }
    if (ch === ']' && text[index + 1] === '(' && prevChar !== '\\') {
      let depth = 1
      for (let i = index + 2; i < text.length; i++) {
        const c = text[i]
        if (c === '\\') i++
        else if (c === '(') depth++
        else if (c === ')' && --depth === 0) return i + 1
        else if (c === '\n') return index
      }
      return text.length
    }
    if (ch === '`' || ((ch === '*' || ch === '_' || ch === '~') && (
      text[index + 1] === ch ||
      (index + 1 < text.length && !/\s/u.test(text[index + 1])) ||
      (prevChar !== '' && !/\s/u.test(prevChar))
    ))) {
      let end = index + 1
      while (end < text.length && text[end] === ch) end++
      return end
    }
  } else if (ch === '`' && prevChar !== '\\') {
    let end = index + 1
    while (end < text.length && text[end] === '`') end++
    return end
  }

  return index
}

function advanceStreamCursor(text: string, index: number, steps: number, blockSyntax: boolean): number {
  let cursor = index
  let remaining = steps
  while (remaining > 0 && cursor < text.length) {
    const skipped = trySkipMarkdownSyntax(text, cursor, blockSyntax)
    if (skipped > cursor) {
      cursor = skipped
      continue
    }
    cursor = advanceGrapheme(text, cursor)
    remaining--
  }
  return cursor
}

interface StreamTextBuffer {
  append: (chunk: string) => void
  consume: (now: number, forceAll: boolean) => { text: string; changed: boolean; pending: boolean }
  getText: () => string
  hasContent: () => boolean
  hasTrimmedContent: () => boolean
}

function createStreamTextBuffer(initialText: string, blockSyntax: boolean): StreamTextBuffer {
  let targetText = initialText
  let visibleLength = initialText.length
  let lastStepAt = 0

  return {
    append: chunk => {
      targetText += chunk
    },
    consume: (now, forceAll) => {
      if (forceAll || reducedMotion.matches) {
        const changed = visibleLength !== targetText.length
        visibleLength = targetText.length
        lastStepAt = 0
        return { text: targetText, changed, pending: false }
      }
      if (visibleLength >= targetText.length) {
        lastStepAt = 0
        return { text: targetText, changed: false, pending: false }
      }
      const backlog = targetText.length - visibleLength
      const dt = lastStepAt > 0 ? Math.min(now - lastStepAt, 120) : 16.6
      if (lastStepAt > 0 && dt < 13 && backlog <= 24) {
        return { text: targetText.slice(0, visibleLength), changed: false, pending: true }
      }
      const steps = backlog <= 24 && dt <= 28
        ? 1
        : Math.max(1, Math.min(backlog, Math.round((dt / 1000) * (backlog <= 24 ? 60 : Math.min(1200, Math.max(60, backlog * 4))))))
      const nextLength = advanceStreamCursor(targetText, visibleLength, steps, blockSyntax)
      const changed = nextLength !== visibleLength
      visibleLength = nextLength
      const pending = visibleLength < targetText.length
      lastStepAt = pending ? now : 0
      return { text: targetText.slice(0, visibleLength), changed, pending }
    },
    getText: () => targetText,
    hasContent: () => targetText.length > 0,
    hasTrimmedContent: () => targetText.trim().length > 0
  }
}

export function createStageView(
  title: string,
  state: 'working' | 'done',
  timestamp = new Date()
): StageView {
  const stageItem = document.createElement('div')
  stageItem.className = 'activity-stage'
  stageItem.dataset.stageTitle = title
  const card = document.createElement('div')
  card.className = 'activity-card'
  card.dataset.state = state

  const details = document.createElement('div')
  details.className = 'activity-details'
  details.id = `activity-details-${nextActivityDetailsId++}`
  details.inert = true

  const toggle = document.createElement('button')
  toggle.className = 'activity-toggle'
  toggle.type = 'button'
  toggle.setAttribute('aria-controls', details.id)
  toggle.setAttribute('aria-expanded', 'false')
  const message = createActivityMessage(title)
  const chevron = document.createElement('span')
  chevron.className = 'ui-icon pack-icon icon-chevron activity-chevron'
  chevron.setAttribute('aria-hidden', 'true')
  toggle.append(message.element, chevron)

  const counter = createActivityCounter()
  const status = state === 'working' ? document.createElement('span') : undefined
  const statusLabel = status ? document.createElement('span') : undefined
  const statusTimer = status ? document.createElement('span') : undefined
  const statusReels = status ? document.createElement('span') : undefined
  const timerSep = status ? document.createElement('span') : undefined
  const timerUnit = status ? document.createElement('span') : undefined
  let displayedElapsed = ''
  if (status && statusLabel && statusTimer && statusReels && timerSep && timerUnit) {
    status.className = 'activity-status'
    statusLabel.className = 'activity-status-label text-reel'
    statusLabel.setAttribute('data-reel-resize', '')
    rollText(statusLabel, 'В работе')
    statusTimer.className = 'activity-status-timer'
    statusTimer.hidden = true
    timerSep.className = 'activity-status-sep'
    timerSep.textContent = ' · '
    statusReels.className = 'activity-status-reels'
    statusReels.ariaHidden = 'true'
    timerUnit.className = 'activity-status-unit'
    timerUnit.textContent = 'с'
    status.append(statusLabel, statusTimer)
  }
  const stamp = createTime(timestamp)
  const footer = document.createElement('div')
  footer.className = 'activity-footer'
  footer.append(...(status ? [counter.element, status, stamp] : [counter.element, stamp]))

  const actions = document.createElement('ul')
  actions.className = 'activity-actions'
  details.append(actions)
  card.append(toggle, details)
  stageItem.append(card, footer)

  let detailsAnimation: Animation | undefined
  let detailsTargetHeight = 0

  const isExpanded = (): boolean => toggle.getAttribute('aria-expanded') === 'true'

  const resizeDetails = (from: number, to: number, disclosure = false): void => {
    if (!disclosure && Math.abs(to - detailsTargetHeight) < 0.5) return
    detailsAnimation?.cancel()
    detailsAnimation = undefined
    detailsTargetHeight = to
    if (reducedMotion.matches || Math.abs(to - from) < 0.5) return

    const animation = details.animate([{ blockSize: `${from}px` }, { blockSize: `${to}px` }], {
      duration: disclosure ? 170 : 220,
      easing: disclosure ? 'cubic-bezier(0.42, 0, 0.58, 1)' : 'cubic-bezier(0.22, 1, 0.36, 1)'
    })
    detailsAnimation = animation
    animation.addEventListener('finish', () => {
      if (detailsAnimation === animation) detailsAnimation = undefined
    }, { once: true })
  }

  const detailsObserver = new ResizeObserver(() => {
    if (!isExpanded() || !details.isConnected) return
    const from = detailsAnimation ? details.getBoundingClientRect().height : detailsTargetHeight
    resizeDetails(from, actions.getBoundingClientRect().height)
  })

  const setExpanded = (expanded: boolean, from = details.getBoundingClientRect().height): void => {
    toggle.setAttribute('aria-expanded', String(expanded))
    details.inert = !expanded
    if (expanded) detailsObserver.observe(actions)
    else detailsObserver.disconnect()
    resizeDetails(from, expanded ? actions.getBoundingClientRect().height : 0, true)
  }

  const animateDetailsChange = (mutate: () => void): void => {
    if (!isExpanded() || !details.isConnected || reducedMotion.matches) {
      mutate()
      return
    }
    const from = details.getBoundingClientRect().height
    mutate()
    if (actions.childElementCount === 0) setExpanded(false, from)
    else resizeDetails(from, actions.getBoundingClientRect().height)
  }

  toggle.addEventListener('click', () => {
    if (actions.childElementCount > 0) setExpanded(!isExpanded())
  })

  const createCommentaryItem = (clean: string, displayText = clean): { item: HTMLLIElement; body: HTMLDivElement } => {
    const item = document.createElement('li')
    item.className = 'activity-commentary'
    item.dataset.commentary = clean
    const body = document.createElement('div')
    body.className = 'activity-commentary-text'
    body.append(renderInlineMarkdown(displayText))
    item.append(body)
    return { item, body }
  }

  const view: StageView = {
    stageItem,
    card,
    message,
    counter,
    status,
    stamp,
    actions,
    addAction: (action, iconClass) => {
      const row = createActionRow(action, iconClass)
      view.appendAction(row, iconClass)
      return row
    },
    appendAction: (row, iconClass) => {
      animateDetailsChange(() => { actions.append(row.element) })
      if (card.dataset.state === 'working') message.setIcon(iconClass)
      counter.setCount(actions.querySelectorAll('.activity-action').length)
    },
    removeAction: row => {
      animateDetailsChange(() => { row.element.remove() })
      if (actions.childElementCount === 0 && isExpanded()) setExpanded(false)
      counter.setCount(actions.querySelectorAll('.activity-action').length)
    },
    addCommentary: (text) => {
      const clean = text.trim()
      if (!clean) return
      const { item } = createCommentaryItem(clean)
      animateDetailsChange(() => {
        actions.append(item)
      })
    },
    startCommentaryStream: () => {
      const buffer = createStreamTextBuffer('', false)
      let item: HTMLLIElement | undefined
      let body: HTMLDivElement | undefined
      let renderFrame = 0
      let finished = false

      const renderNow = (forceAll = finished): void => {
        renderFrame = 0
        const { text, changed, pending } = buffer.consume(performance.now(), forceAll)
        if (!changed && !forceAll) {
          if (pending && !finished) renderFrame = requestAnimationFrame(() => renderNow(false))
          return
        }
        const clean = text.trim()
        if (clean) {
          const displayText = text.trimStart()
          animateDetailsChange(() => {
            if (!item) {
              const created = createCommentaryItem(clean, displayText)
              item = created.item
              body = created.body
              actions.append(item)
              return
            }
            item.dataset.commentary = clean
            if (body) syncReplyNodes(body, renderInlineMarkdown(displayText, !finished), false)
          })
        }
        if (pending && !finished && !renderFrame) {
          renderFrame = requestAnimationFrame(() => renderNow(false))
        }
      }

      return {
        appendToken: chunk => {
          if (!chunk || finished) return
          buffer.append(chunk)
          if (!buffer.hasTrimmedContent()) return
          if (!renderFrame) renderFrame = requestAnimationFrame(() => renderNow(false))
        },
        flush: () => {
          if (renderFrame) {
            cancelAnimationFrame(renderFrame)
            renderFrame = 0
          }
          renderNow(true)
        },
        finish: () => {
          if (finished) return
          finished = true
          if (renderFrame) {
            cancelAnimationFrame(renderFrame)
            renderFrame = 0
          }
          renderNow(true)
        },
        discard: () => {
          finished = true
          if (renderFrame) {
            cancelAnimationFrame(renderFrame)
            renderFrame = 0
          }
          if (item) {
            const toRemove = item
            item = undefined
            body = undefined
            animateDetailsChange(() => {
              toRemove.remove()
            })
            if (actions.childElementCount === 0 && isExpanded()) setExpanded(false)
          }
        },
        getText: () => buffer.getText(),
        hasContent: () => buffer.hasTrimmedContent()
      }
    },
    setStatusText: (nextText, elapsedSeconds) => {
      if (!status || !statusLabel || !statusTimer || !statusReels || !timerSep || !timerUnit || !status.isConnected || card.dataset.state !== 'working') return
      rollText(statusLabel, nextText)
      if (typeof elapsedSeconds === 'number' && elapsedSeconds > 0) {
        const nextStr = String(elapsedSeconds)
        if (statusTimer.hidden) {
          statusTimer.hidden = false
          statusTimer.replaceChildren(timerSep, statusReels, timerUnit)
        }
        if (nextStr !== displayedElapsed) {
          const prevStr = displayedElapsed && displayedElapsed.slice(-nextStr.length).padStart(nextStr.length, ' ')
          const existingReels = Array.from(statusReels.children) as HTMLElement[]
          if (existingReels.length === nextStr.length) {
            existingReels.forEach((reel, index) => {
              rollText(reel, nextStr[index], prevStr[index] ?? '')
            })
          } else {
            statusReels.replaceChildren(...Array.from(nextStr, (digit, index) => {
              const reel = document.createElement('span')
              reel.className = 'text-reel activity-counter-reel'
              rollText(reel, digit, prevStr[index] ?? '')
              return reel
            }))
          }
          displayedElapsed = nextStr
        }
      } else {
        statusTimer.hidden = true
        displayedElapsed = ''
        statusReels.replaceChildren()
        statusTimer.replaceChildren()
      }
    },
    rewrite: async (nextText, nextState, completedAt = new Date()) => {
      const applyState = (): void => {
        card.dataset.state = nextState
        if (nextState === 'done') status?.remove()
      }
      setTime(stamp, completedAt)
      if (view.entry) syncAdjacentTimes(view.entry, stamp)
      if (nextText !== undefined && nextText.trim()) {
        stageItem.dataset.stageTitle = nextText.trim()
        await message.rewrite(nextText, applyState)
      } else {
        applyState()
      }
    }
  }
  return view
}

const blockFormatting = '.md-heading, .md-list, li, .md-quote, .md-code-frame, .md-table-scroll, .md-math-block, .footnotes, .md-spoiler, .md-definition-list, zipply-visual'
const inlineFormatting = '.md-link, .md-inline-code, strong, em, s, math, .task-list-item-checkbox'

function revealFormatting(node: ChildNode): void {
  if (!(node instanceof Element) || !node.isConnected) return
  const block = node.matches(blockFormatting) ||
    (node.matches('.md-paragraph') && Boolean(node.querySelector(inlineFormatting)))
  if (!block && !node.matches(inlineFormatting)) return

  node.animate(
    [{ opacity: 0.55 }, { opacity: 1 }],
    { id: 'reply-format-enter', duration: block ? 140 : 110, easing: 'cubic-bezier(0.36, 0.04, 0.25, 1)' }
  )
}

function syncReplyNodes(
  target: HTMLElement,
  next: DocumentFragment | HTMLElement,
  reveal: boolean,
  currentChild = target.firstChild
): void {
  // Keep existing links in place so incoming tokens do not interrupt focus or clicks.
  for (let nextChild = next.firstChild; nextChild;) {
    const current = currentChild
    const incoming = nextChild
    const following = incoming.nextSibling
    const sibling = current?.nextSibling ?? null
    if (!current) {
      target.append(incoming)
      if (reveal) revealFormatting(incoming)
    } else if (current instanceof Text && incoming instanceof Text) {
      if (current.data !== incoming.data) current.data = incoming.data
    } else if (!current.isEqualNode(incoming)) {
      if (current instanceof HTMLElement && incoming instanceof HTMLElement && canReuseMarkdownNode(current, incoming)) {
        const interactive = current.matches('.md-code-copy, .md-image-preview, zipply-visual')
        if (!interactive) syncReplyNodes(current, incoming, reveal)
      } else {
        target.replaceChild(incoming, current)
        if (reveal) revealFormatting(incoming)
      }
    }
    currentChild = sibling
    nextChild = following
  }
  while (currentChild) {
    const sibling = currentChild.nextSibling
    target.removeChild(currentChild)
    currentChild = sibling
  }
}

function canReuseMarkdownNode(current: HTMLElement, incoming: HTMLElement): boolean {
  if (current.tagName !== incoming.tagName) return false
  if (current.matches('img.apple-emoji') && incoming.matches('img.apple-emoji')) {
    return current.getAttribute('alt') === incoming.getAttribute('alt')
  }
  if (current.matches('.md-code-copy') && incoming.matches('.md-code-copy')) return true
  if (current.matches('.md-image-preview') && incoming.matches('.md-image-preview')) {
    return Boolean(current.querySelector('a')?.isEqualNode(incoming.querySelector('a')))
  }
  const runtimeAttribute = current.matches('zipply-visual[data-visual-type="poll"]') ? 'data-vote'
    : current.matches('.md-spoiler') && incoming.matches('.md-spoiler') ? 'data-revealed'
    : current.matches('.md-spoiler-toggle') && incoming.matches('.md-spoiler-toggle') ? 'aria-expanded'
    : current.matches('.md-spoiler-content') && incoming.matches('.md-spoiler-content') ? 'inert'
    : undefined
  const currentAttributes = current.getAttributeNames().filter(name => name !== runtimeAttribute)
  const incomingAttributes = incoming.getAttributeNames().filter(name => name !== runtimeAttribute)
  return currentAttributes.length === incomingAttributes.length &&
    currentAttributes.every(name => current.getAttribute(name) === incoming.getAttribute(name))
}

export function createReplyStream(
  turn: HTMLElement,
  initialText = '',
  pending?: PendingPlaceholderController
): ReplyStreamController {
  const message = bubble('', 'assistant')
  message.setAttribute('aria-busy', 'true')

  const stream = document.createElement('div')
  stream.className = 'chat-reply-stream'
  const copy = document.createElement('div')
  copy.className = 'chat-reply-copy'
  const markdownId = crypto.randomUUID()
  const codeCache: MarkdownCodeCache = new Map()
  const renderedBlocks: Array<{ html: string; nodeCount: number }> = []
  const buffer = createStreamTextBuffer(initialText, true)
  let rawText = initialText
  const renderReply = (streaming: boolean, reveal: boolean): void => {
    // Parse the full document so definitions below a block can still change its HTML.
    // Rebuild only the suffix whose rendered blocks differ.
    const blocks = renderMarkdownBlocks(rawText, streaming, markdownId, codeCache)
    let unchanged = 0
    let firstChangedNode = copy.firstChild
    while (unchanged < blocks.length && renderedBlocks[unchanged]?.html === blocks[unchanged]) {
      for (let index = 0; index < renderedBlocks[unchanged].nodeCount; index++) {
        firstChangedNode = firstChangedNode?.nextSibling ?? null
      }
      unchanged++
    }
    if (unchanged === blocks.length && unchanged === renderedBlocks.length) return

    const next = document.createDocumentFragment()
    renderedBlocks.length = unchanged
    for (let index = unchanged; index < blocks.length; index++) {
      const html = blocks[index]
      const block = markdownHtmlToFragment(html)
      renderedBlocks.push({ html, nodeCount: block.childNodes.length })
      next.append(block)
    }
    syncReplyNodes(copy, next, reveal, firstChangedNode)
  }
  if (rawText) {
    message.dataset.markdown = rawText
    renderReply(true, false)
  }
  stream.append(copy)
  message.append(stream)

  const reply = document.createElement('div')
  reply.className = 'chat-reply'
  const stamp = createTime()
  reply.append(message)
  ensureReplyFooter(reply, stamp)
  const entry = pending ? pending.replaceWith(reply, stamp, message) : appendChatEntry(turn, reply, stamp)

  let resizeFrame = 0
  let renderFrame = 0
  let renderTimer = 0
  let nextRenderAt = 0
  let finished = false
  const observer = new ResizeObserver(([measured]) => {
    cancelAnimationFrame(resizeFrame)
    const { height } = measured.contentRect
    // Resize the wrapper outside the observer's layout pass.
    resizeFrame = requestAnimationFrame(() => {
      if (copy.isConnected && !finished) stream.style.blockSize = `${height}px`
      else stream.style.removeProperty('block-size')
    })
  })
  observer.observe(copy)

  const scheduleRender = (): void => {
    if (finished || renderFrame || renderTimer) return
    const delay = nextRenderAt - performance.now()
    if (delay <= 0) renderFrame = requestAnimationFrame(flushMarkdown)
    else renderTimer = window.setTimeout(() => {
      renderTimer = 0
      renderFrame = requestAnimationFrame(flushMarkdown)
    }, delay)
  }

  const flushMarkdown = (): void => {
    renderFrame = 0
    const { text, changed, pending } = buffer.consume(performance.now(), finished)
    if (!changed && !finished) {
      if (pending) scheduleRender()
      return
    }
    rawText = text
    message.dataset.markdown = rawText
    const reveal = copy.hasChildNodes() && !reducedMotion.matches
    const started = performance.now()
    renderReply(!finished, reveal)
    const ended = performance.now()
    // Leave time for input and animation frames between expensive stream updates.
    const cost = ended - started
    nextRenderAt = cost > 8 ? ended + Math.min(cost * 2, 100) : ended
    if (!finished && pending) scheduleRender()
  }

  const cancelRender = (): void => {
    if (renderFrame) {
      cancelAnimationFrame(renderFrame)
      renderFrame = 0
    }
    if (renderTimer) {
      window.clearTimeout(renderTimer)
      renderTimer = 0
    }
  }

  const cleanupObserver = (): void => {
    cancelRender()
    flushMarkdown()
    codeCache.clear()
    renderedBlocks.length = 0
    observer.disconnect()
    cancelAnimationFrame(resizeFrame)
    stream.style.removeProperty('block-size')
    message.removeAttribute('aria-busy')
  }

  return {
    entry,
    appendToken: chunk => {
      if (!chunk || finished) return
      buffer.append(chunk)
      scheduleRender()
    },
    finish: completedAt => {
      if (finished) return
      finished = true
      cleanupObserver()
      if (completedAt) {
        setTime(stamp, completedAt)
        syncAdjacentTimes(entry, stamp)
      }
    },
    removeIfEmpty: () => {
      if (buffer.hasTrimmedContent()) return
      finished = true
      cleanupObserver()
      entry.remove()
    },
    discard: () => {
      finished = true
      codeCache.clear()
      renderedBlocks.length = 0
      cancelRender()
      observer.disconnect()
      cancelAnimationFrame(resizeFrame)
      entry.remove()
    },
    getText: () => buffer.getText(),
    hasContent: () => buffer.hasContent()
  }
}
