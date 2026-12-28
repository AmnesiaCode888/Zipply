import type {
  AgentApprovalKind,
  QuestionAnswer,
  QuestionItem,
  QuestionRequest
} from '../../shared/agentEvents'
import { isSafeAttachmentRelativePath, isSafeUploadRelativePath, type AttachmentKind, type ChatAttachment, type UserMessageSegment } from '../../shared/attachments'
import { formatByteSize } from '../../shared/formatBytes'
import { createActivityCounter } from './activity-counter'
import { createActivityMessage } from './activity-message'
import { renderAppleEmojiFragment } from './apple-emoji'
import { openMediaLightbox, type LightboxItem } from './attachment-viewer'
import { buildLocalPreviewFromBytes, readLocalArchiveEntryFromBytes } from './viewers/browser-preview-decoder'
import { openUniversalPreviewModal } from './viewers/universal-preview-modal'
import { normalizeUserEntryPayload } from './composer-segments'
import { showContextMenu, type ContextMenuEntry } from './context-menu'
import { resolveTargetFileIcon } from './file-icons'
import { markdownHtmlToFragment, renderInlineMarkdown, renderMarkdown, renderMarkdownBlocks, type MarkdownCodeCache } from './markdown'
import { handleMarkdownClick } from './markdown-actions'
import { splitAbsoluteFile, requestOpenWorkspaceFile, requestOpenWorkspaceTerminal } from './services/workspaceContext'
import { isUserPromptFilePath, looksLikeUserPromptFilePath } from './services/settingsService'
import { USER_PROMPT_FILENAME } from '../../shared/userPrompt'
import { PreviewCache, PreviewReader } from './services/previewCache'
import { rollText } from './text-reel'
import {
  clampSingleMediaAspectRatio,
  resolveUserFilesLayout,
  resolveUserMediaLayout
} from './user-attachment-layout'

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
  imagePaths?: string[]
  folderPath?: string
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
  serverId?: string
  toolId?: string
  toolName?: string
  rememberKey?: string
  rememberLabel?: string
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
  addAttachments: (attachments: readonly ChatAttachment[], folderPath?: string) => void
  startCommentaryStream: () => StageCommentaryStream
  setStatusText: (nextText: string, elapsedSeconds?: number) => void
  rewrite: (nextText: string | undefined, nextState: 'working' | 'done', completedAt?: Date) => Promise<void>
}

export interface ReplyStreamController {
  entry: HTMLElement
  reply: HTMLElement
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
let nextQuestionBodyId = 1

export interface UserMessageRenderOptions {
  attachments?: readonly ChatAttachment[]
  segments?: readonly UserMessageSegment[]
  folderPath?: string
  previewUrls?: ReadonlyMap<string, string>
}

export const USER_ENTRY_SELECTOR = '.chat-user-group, .chat-message-user'

const attachmentPreviewCache = new PreviewCache()
const previewReader = new PreviewReader()

function previewCacheKey(relPath: string, folderPath?: string): string {
  return `${folderPath || ''}::${relPath}`
}

export function getCachedAttachmentPreviewMap(folderPath?: string): Map<string, string> {
  const result = new Map<string, string>()
  const prefix = folderPath ? `${folderPath}::` : ''
  for (const [key, url] of attachmentPreviewCache) {
    if (folderPath) {
      if (!key.startsWith(prefix)) continue
      const relPath = key.slice(prefix.length)
      if (relPath && !result.has(relPath)) result.set(relPath, url)
      continue
    }
    const sep = key.indexOf('::')
    const relPath = sep >= 0 ? key.slice(sep + 2) : key
    if (relPath && !result.has(relPath)) result.set(relPath, url)
  }
  for (const url of result.values()) attachmentPreviewCache.pin(result, url)
  return result
}

export function revokeFolderPreviewCache(folderPath?: string): void {
  if (!folderPath) return
  const prefix = `${folderPath}::`
  for (const key of attachmentPreviewCache.keys()) {
    if (key.startsWith(prefix)) attachmentPreviewCache.delete(key)
  }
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

export function cacheAttachmentPreview(relPath: string, url: string, folderPath?: string): string {
  attachmentPreviewCache.set(previewCacheKey(relPath, folderPath), url)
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
    ?? (!folderPath ? attachmentPreviewCache.get(att.path) : undefined)
  if (immediate) return cacheAttachmentPreview(att.path, immediate, folderPath)
  if (!att.path || att.path.startsWith('demo://')) return undefined

  const key = previewCacheKey(att.path, folderPath)
  return previewReader.read(key, async () => {
    const loaded = await readAttachmentUrl(att, folderPath)
    if (!loaded) return undefined
    const newer = attachmentPreviewCache.get(key)
    if (newer) {
      URL.revokeObjectURL(loaded)
      return newer
    }
    return cacheAttachmentPreview(att.path, loaded, folderPath)
  })
}

async function readAttachmentUrl(att: ChatAttachment, folderPath?: string): Promise<string | undefined> {
  const workspaceApi = typeof window !== 'undefined' ? window.api?.workspace : undefined
  if (folderPath && workspaceApi?.readAttachmentBytes) {
    try {
      const res = await workspaceApi.readAttachmentBytes(folderPath, att.path)
      if (res.bytes && res.bytes.byteLength > 0) {
        const copy = new Uint8Array(res.bytes.byteLength)
        copy.set(res.bytes)
        const blobUrl = URL.createObjectURL(new Blob([copy], { type: res.mime || att.mime || 'image/png' }))
        return blobUrl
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
        if (blobUrl) return blobUrl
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
  previewUrls?: ReadonlyMap<string, string>,
  originEl?: HTMLElement
): Promise<void> {
  const items: LightboxItem[] = []
  const resolved = await Promise.all(
    images.map(async att => {
      const src = await resolveAttachmentImageUrl(att, folderPath, previewUrls)
      if (src) attachmentPreviewCache.pin(items, src)
      return { att, src }
    })
  )
  const valid = resolved.filter((entry): entry is { att: ChatAttachment; src: string } => Boolean(entry.src))
  if (!valid.length) return
  const targetId = images[initialIndex]?.id
  const targetIndex = Math.max(0, valid.findIndex(entry => entry.att.id === targetId))
  for (const { att, src } of valid) items.push({
    id: att.id,
    src,
    name: att.name,
    kind: att.kind === 'video' ? 'video' : 'image',
    metaText: [
      att.width && att.height ? `${att.width}×${att.height}` : undefined,
      typeof att.size === 'number' && att.size > 0 ? formatByteSize(att.size) : undefined
    ].filter(Boolean).join(' · ') || undefined,
    ...(folderPath && isSafeUploadRelativePath(att.path)
      ? { onReveal: () => openUserAttachmentFile(att, folderPath) }
      : {})
  })
  openMediaLightbox(items, targetIndex, originEl)
}

function openUserAttachmentFile(
  att: ChatAttachment,
  folderPath?: string,
  mode: 'workspace' | 'external' | 'reveal' = 'workspace',
  previewUrls?: ReadonlyMap<string, string>
): void {
  if (!isSafeAttachmentRelativePath(att.path)) return
  const openApi = typeof window !== 'undefined' ? window.api?.workspace?.openAttachment : undefined
  const readPreview = typeof window !== 'undefined' ? window.api?.workspace?.readPreview : undefined
  if (mode === 'workspace') {
    if (readPreview && folderPath) {
      requestOpenWorkspaceFile({ filePath: att.path, displayName: att.name, attachment: true })
      return
    }
    if (!isSafeUploadRelativePath(att.path) && !/^demo:\/\//i.test(att.path)) {
      requestOpenWorkspaceFile({ filePath: att.path, displayName: att.name, attachment: true })
      return
    }
    const localUrl = previewUrls?.get(att.path)
      ?? previewUrls?.get(att.id)
      ?? attachmentPreviewCache.get(previewCacheKey(att.path, folderPath))
      ?? attachmentPreviewCache.get(att.path)
    if (localUrl) {
      let cachedBytes: Uint8Array | null = null
      const loadBytes = async (): Promise<Uint8Array | null> => {
        if (cachedBytes) return cachedBytes
        try {
          const resp = await fetch(localUrl)
          if (!resp.ok) return null
          cachedBytes = new Uint8Array(await resp.arrayBuffer())
          return cachedBytes
        } catch {
          return null
        }
      }
      openUniversalPreviewModal({
        title: att.name,
        filePath: att.name,
        loadPreview: async () => {
          const bytes = await loadBytes()
          if (!bytes) return { error: 'Предпросмотр файла недоступен.' }
          return { data: await buildLocalPreviewFromBytes(att.name, bytes, att.mime) }
        },
        readArchiveEntry: async entryPath => {
          const bytes = await loadBytes()
          if (!bytes) return { error: 'Архив недоступен.' }
          return { data: await readLocalArchiveEntryFromBytes(bytes, entryPath) }
        }
      })
      return
    }
  }
  if (openApi && folderPath) {
    void openApi(folderPath, att.path, mode === 'reveal' ? 'reveal' : 'open')
    return
  }
  if (!isSafeUploadRelativePath(att.path)) {
    requestOpenWorkspaceFile({ filePath: att.path, displayName: att.name, attachment: true })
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
    : kind === 'audio'
      ? 'icon-audio-bars'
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

function createUserFileCard(
  fileAtt: ChatAttachment,
  folderPath?: string,
  previewUrls?: ReadonlyMap<string, string>
): HTMLButtonElement {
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
  card.addEventListener('click', () => openUserAttachmentFile(fileAtt, folderPath, 'workspace', previewUrls))
  bindAttachmentContextMenu(card, fileAtt, folderPath, previewUrls)
  return card
}

function bindAttachmentContextMenu(
  element: HTMLElement,
  att: ChatAttachment,
  folderPath?: string,
  previewUrls?: ReadonlyMap<string, string>
): void {
  element.addEventListener('contextmenu', event => {
    event.preventDefault()
    event.stopPropagation()
    const entries: ContextMenuEntry[] = [
      {
        label: 'Открыть в приложении',
        action: () => openUserAttachmentFile(att, folderPath, 'workspace', previewUrls)
      }
    ]
    if (folderPath && window.api?.workspace?.openAttachment) {
      entries.push(
        {
          label: 'Открыть в программе ОС',
          action: () => openUserAttachmentFile(att, folderPath, 'external', previewUrls)
        },
        {
          label: 'Показать в папке',
          action: () => openUserAttachmentFile(att, folderPath, 'reveal', previewUrls)
        }
      )
    }
    showContextMenu(event, entries)
  })
}

function formatShortMediaDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const total = Math.floor(seconds)
  const mins = Math.floor(total / 60)
  const secs = total % 60
  return `${mins}:${String(secs).padStart(2, '0')}`
}

function renderAttachmentMediaGrid(
  images: readonly ChatAttachment[],
  folderPath?: string,
  previewUrls?: ReadonlyMap<string, string>
): HTMLDivElement {
  const mediaLayout = resolveUserMediaLayout(images)
  const media = document.createElement('div')
  media.className = 'chat-user-media'
  media.dataset.count = String(mediaLayout.visibleCount)
  media.dataset.totalCount = String(mediaLayout.totalCount)

  images.slice(0, mediaLayout.visibleCount).forEach((imgAtt, index) => {
    const isVideo = imgAtt.kind === 'video'
    const tile = document.createElement('button')
    tile.type = 'button'
    tile.className = isVideo ? 'chat-media-tile is-video' : 'chat-media-tile'
    const isOverflowTile = index === mediaLayout.visibleCount - 1 && mediaLayout.overflowCount > 0
    const mediaWord = isVideo ? 'видео' : 'фото'
    tile.ariaLabel = isOverflowTile
      ? `Открыть ${mediaWord} «${imgAtt.name}» и ещё ${mediaLayout.overflowCount}`
      : `Открыть ${mediaWord} «${imgAtt.name}»`
    tile.title = imgAtt.name
    if (isOverflowTile) tile.dataset.moreCount = String(mediaLayout.overflowCount)

    if (mediaLayout.visibleCount === 1 && mediaLayout.singleAspectRatio !== undefined) {
      tile.style.aspectRatio = String(mediaLayout.singleAspectRatio)
    }

    const immediate =
      previewUrls?.get(imgAtt.path)
      ?? previewUrls?.get(imgAtt.id)
      ?? attachmentPreviewCache.get(previewCacheKey(imgAtt.path, folderPath))
      ?? attachmentPreviewCache.get(imgAtt.path)

    if (isVideo) {
      const video = document.createElement('video')
      video.className = 'chat-media-video'
      video.muted = true
      video.playsInline = true
      video.preload = 'metadata'
      const playBadge = document.createElement('span')
      playBadge.className = 'chat-media-play-badge'
      playBadge.ariaHidden = 'true'
      const playIcon = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      playIcon.setAttribute('viewBox', '0 0 16 16')
      playIcon.setAttribute('width', '16')
      playIcon.setAttribute('height', '16')
      playIcon.setAttribute('fill', 'none')
      const playPath = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      playPath.setAttribute('d', 'M5.2 3.6v8.8L12.4 8 5.2 3.6z')
      playPath.setAttribute('fill', 'currentColor')
      playIcon.append(playPath)
      playBadge.append(playIcon)
      const durationBadge = document.createElement('span')
      durationBadge.className = 'chat-media-duration'
      durationBadge.hidden = true

      video.addEventListener('loadedmetadata', () => {
        if (mediaLayout.visibleCount === 1 && mediaLayout.singleAspectRatio === undefined) {
          const computedAspect = clampSingleMediaAspectRatio(video.videoWidth, video.videoHeight)
          if (computedAspect !== undefined && !tile.style.aspectRatio) {
            tile.style.aspectRatio = String(computedAspect)
          }
        }
        if (Number.isFinite(video.duration) && video.duration > 0) {
          durationBadge.textContent = formatShortMediaDuration(video.duration)
          durationBadge.hidden = false
        }
      }, { once: true })

      if (immediate) {
        video.src = attachmentPreviewCache.pin(video, immediate)
      } else {
        tile.dataset.loading = 'true'
        void resolveAttachmentImageUrl(imgAtt, folderPath, previewUrls).then(url => {
          delete tile.dataset.loading
          if (url) video.src = attachmentPreviewCache.pin(video, url)
          else tile.dataset.unavailable = 'true'
        })
      }
      tile.append(video, playBadge, durationBadge)
    } else {
      const img = document.createElement('img')
      img.className = 'chat-media-img'
      img.alt = imgAtt.name
      img.loading = 'lazy'
      img.decoding = 'async'
      img.draggable = false
      if (mediaLayout.visibleCount === 1 && mediaLayout.singleAspectRatio === undefined) {
        img.addEventListener('load', () => {
          const computedAspect = clampSingleMediaAspectRatio(img.naturalWidth, img.naturalHeight)
          if (computedAspect !== undefined && !tile.style.aspectRatio) {
            tile.style.aspectRatio = String(computedAspect)
          }
        }, { once: true })
      }

      if (immediate) {
        img.src = attachmentPreviewCache.pin(img, immediate)
      } else {
        tile.dataset.loading = 'true'
        void resolveAttachmentImageUrl(imgAtt, folderPath, previewUrls).then(url => {
          delete tile.dataset.loading
          if (url) img.src = attachmentPreviewCache.pin(img, url)
          else tile.dataset.unavailable = 'true'
        })
      }
      tile.append(img)
    }

    tile.addEventListener('click', () => {
      void openUserImageGallery(images, index, folderPath, previewUrls, tile)
    })

    if (isOverflowTile) {
      const moreBadge = document.createElement('span')
      moreBadge.className = 'chat-media-more'
      moreBadge.ariaHidden = 'true'
      moreBadge.textContent = `+${mediaLayout.overflowCount}`
      tile.append(moreBadge)
    }

    media.append(tile)
  })

  return media
}

function createAudioPlayGlyph(playing: boolean): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('width', '14')
  svg.setAttribute('height', '14')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', playing ? 'M4.5 3.5h2.2v9H4.5v-9zm4.8 0h2.2v9H9.3v-9z' : 'M5 3.5v9l7.5-4.5L5 3.5z')
  path.setAttribute('fill', 'currentColor')
  svg.append(path)
  return svg
}

let activeChatAudio: HTMLAudioElement | null = null

export function createAudioAttachmentCard(
  audioAtt: ChatAttachment,
  folderPath?: string,
  previewUrls?: ReadonlyMap<string, string>
): HTMLDivElement {
  const card = document.createElement('div')
  card.className = 'chat-audio-card'
  card.title = audioAtt.name

  const playBtn = document.createElement('button')
  playBtn.type = 'button'
  playBtn.className = 'chat-audio-play-btn'
  playBtn.ariaLabel = `Воспроизвести «${audioAtt.name}»`
  playBtn.append(createAudioPlayGlyph(false))

  const main = document.createElement('div')
  main.className = 'chat-audio-main'

  const head = document.createElement('div')
  head.className = 'chat-audio-head'

  const nameEl = document.createElement('span')
  nameEl.className = 'chat-audio-name'
  nameEl.textContent = audioAtt.name

  const metaEl = document.createElement('span')
  metaEl.className = 'chat-audio-meta'
  const baseMeta = formatAttachmentMetaText(audioAtt)
  metaEl.textContent = baseMeta

  head.append(nameEl, metaEl)

  const seekInput = document.createElement('input')
  seekInput.type = 'range'
  seekInput.className = 'chat-audio-seek'
  seekInput.min = '0'
  seekInput.max = '1000'
  seekInput.value = '0'
  seekInput.ariaLabel = `Позиция аудио «${audioAtt.name}»`
  seekInput.style.setProperty('--seek-progress', '0%')

  const audio = document.createElement('audio')
  audio.preload = 'metadata'
  audio.hidden = true

  let srcPromise: Promise<string | undefined> | undefined
  const ensureAudioSrc = async (): Promise<boolean> => {
    if (audio.src) return true
    if (!srcPromise) {
      srcPromise = resolveAttachmentImageUrl(audioAtt, folderPath, previewUrls)
    }
    const url = await srcPromise
    if (!url) {
      srcPromise = undefined
      card.dataset.unavailable = 'true'
      return false
    }
    delete card.dataset.unavailable
    audio.src = attachmentPreviewCache.pin(audio, url)
    return true
  }

  const syncTimeReadout = (): void => {
    const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0
    const cur = Number.isFinite(audio.currentTime) && audio.currentTime > 0 ? audio.currentTime : 0
    const ratio = dur > 0 ? Math.max(0, Math.min(1, cur / dur)) : 0
    seekInput.value = String(Math.round(ratio * 1000))
    seekInput.style.setProperty('--seek-progress', `${(ratio * 100).toFixed(2)}%`)
    if (dur > 0) {
      metaEl.textContent = cur > 0 || !audio.paused
        ? `${formatShortMediaDuration(cur)} / ${formatShortMediaDuration(dur)}`
        : formatShortMediaDuration(dur)
    }
  }

  const syncPlayState = (): void => {
    const playing = !audio.paused && !audio.ended
    card.dataset.playing = String(playing)
    playBtn.ariaLabel = playing ? `Пауза «${audioAtt.name}»` : `Воспроизвести «${audioAtt.name}»`
    playBtn.replaceChildren(createAudioPlayGlyph(playing))
  }

  audio.addEventListener('loadedmetadata', syncTimeReadout)
  audio.addEventListener('timeupdate', syncTimeReadout)
  audio.addEventListener('play', () => {
    if (activeChatAudio && activeChatAudio !== audio) activeChatAudio.pause()
    activeChatAudio = audio
    syncPlayState()
  })
  audio.addEventListener('pause', () => {
    if (activeChatAudio === audio) activeChatAudio = null
    syncPlayState()
  })
  audio.addEventListener('ended', () => {
    if (activeChatAudio === audio) activeChatAudio = null
    syncPlayState()
    syncTimeReadout()
  })

  playBtn.addEventListener('click', () => {
    void (async () => {
      if (!audio.paused && !audio.ended) {
        audio.pause()
        return
      }
      if (!await ensureAudioSrc()) return
      try {
        await audio.play()
      } catch {
        syncPlayState()
      }
    })()
  })

  seekInput.addEventListener('input', () => {
    const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0
    if (dur <= 0) return
    const ratio = Number(seekInput.value) / 1000
    audio.currentTime = Math.max(0, Math.min(dur, ratio * dur))
    syncTimeReadout()
  })

  const immediate =
    previewUrls?.get(audioAtt.path)
    ?? previewUrls?.get(audioAtt.id)
    ?? attachmentPreviewCache.get(previewCacheKey(audioAtt.path, folderPath))
    ?? attachmentPreviewCache.get(audioAtt.path)
  if (immediate) {
    audio.src = attachmentPreviewCache.pin(audio, immediate)
  } else {
    void ensureAudioSrc()
  }

  bindAttachmentContextMenu(card, audioAtt, folderPath, previewUrls)

  main.append(head, seekInput)
  card.append(playBtn, main, audio)
  return card
}

function renderAttachmentFilesList(
  files: readonly ChatAttachment[],
  folderPath?: string,
  previewUrls?: ReadonlyMap<string, string>
): HTMLDivElement {
  const filesLayout = resolveUserFilesLayout(files.length)
  const filesWrap = document.createElement('div')
  filesWrap.className = 'chat-user-files'
  const buildCard = (att: ChatAttachment): HTMLElement => att.kind === 'audio'
    ? createAudioAttachmentCard(att, folderPath, previewUrls)
    : createUserFileCard(att, folderPath, previewUrls)

  for (const fileAtt of files.slice(0, filesLayout.visibleCount)) {
    filesWrap.append(buildCard(fileAtt))
  }

  if (filesLayout.collapsible) {
    const extraWrap = document.createElement('div')
    extraWrap.className = 'chat-user-files-extra'
    extraWrap.dataset.expanded = 'false'
    extraWrap.inert = true

    const extraInner = document.createElement('div')
    extraInner.className = 'chat-user-files-extra-inner'
    for (const fileAtt of files.slice(filesLayout.visibleCount)) {
      extraInner.append(buildCard(fileAtt))
    }
    extraWrap.append(extraInner)

    const toggleBtn = document.createElement('button')
    toggleBtn.type = 'button'
    toggleBtn.className = 'chat-files-toggle'
    toggleBtn.ariaExpanded = 'false'

    const toggleLabel = document.createElement('span')
    toggleLabel.className = 'chat-files-toggle-label'
    toggleLabel.textContent = filesLayout.expandLabel

    const chevron = document.createElement('span')
    chevron.className = 'ui-icon pack-icon icon-chevron chat-files-toggle-chevron'
    chevron.ariaHidden = 'true'

    toggleBtn.append(toggleLabel, chevron)
    toggleBtn.addEventListener('click', () => {
      const expanded = toggleBtn.ariaExpanded !== 'true'
      toggleBtn.ariaExpanded = String(expanded)
      extraWrap.dataset.expanded = String(expanded)
      extraWrap.inert = !expanded
      toggleLabel.textContent = expanded ? 'Свернуть' : filesLayout.expandLabel
    })

    filesWrap.append(extraWrap, toggleBtn)
  }

  return filesWrap
}

function mergeAttachmentLists(
  existingJson: string | undefined,
  incoming: readonly ChatAttachment[]
): ChatAttachment[] {
  const existing = existingJson ? normalizeUserEntryPayload({ rawAttachmentsJson: existingJson }).attachments : []
  const seen = new Set(existing.map(att => att.path || att.id))
  const merged = [...existing]
  for (const att of incoming) {
    const key = att.path || att.id
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(att)
  }
  return merged
}

function renderAttachmentsIntoGroup(
  container: HTMLElement,
  attachments: readonly ChatAttachment[],
  folderPath?: string,
  previewUrls?: ReadonlyMap<string, string>,
  beforeNode?: ChildNode | null
): void {
  const images = attachments.filter(att => att.kind === 'image' || att.kind === 'video')
  const files = attachments.filter(att => att.kind !== 'image' && att.kind !== 'video')

  container.querySelector(':scope > .chat-user-media')?.remove()
  container.querySelector(':scope > .chat-user-files')?.remove()

  if (images.length > 0) container.dataset.hasMedia = 'true'
  else delete container.dataset.hasMedia
  if (files.length > 0) container.dataset.hasFiles = 'true'
  else delete container.dataset.hasFiles
  container.dataset.attachments = JSON.stringify(attachments)
  if (folderPath) container.dataset.folderPath = folderPath

  const insertRef = beforeNode ?? null
  if (images.length > 0) {
    container.insertBefore(renderAttachmentMediaGrid(images, folderPath, previewUrls), insertRef)
  }
  if (files.length > 0) {
    container.insertBefore(renderAttachmentFilesList(files, folderPath, previewUrls), insertRef)
  }
}

export function setReplyAttachments(
  reply: HTMLElement,
  attachments: readonly ChatAttachment[],
  folderPath?: string
): void {
  if (!attachments.length) return
  const merged = mergeAttachmentLists(reply.dataset.attachments, attachments)
  reply.dataset.attachments = JSON.stringify(merged)

  let group = reply.querySelector<HTMLDivElement>(':scope > .chat-assistant-group')
  const message = reply.querySelector<HTMLElement>(':scope > .chat-message-assistant')
    ?? group?.querySelector<HTMLElement>(':scope > .chat-message-assistant')
  if (!group) {
    group = document.createElement('div')
    group.className = 'chat-assistant-group'
    const footer = reply.querySelector(':scope > .chat-reply-footer')
    reply.insertBefore(group, footer)
    if (message && message.parentElement === reply) {
      group.append(message)
      group.dataset.hasText = 'true'
    }
  } else if (message) {
    group.dataset.hasText = 'true'
  }

  renderAttachmentsIntoGroup(group, merged, folderPath, undefined, message ?? null)
}

export function createAssistantMessageReply(
  turn: HTMLElement,
  options: {
    text?: string
    attachments?: readonly ChatAttachment[]
    folderPath?: string
    pending?: PendingPlaceholderController
    completedAt?: Date
  }
): HTMLElement {
  const reply = document.createElement('div')
  reply.className = 'chat-reply'
  const stamp = createTime(options.completedAt ?? new Date())
  const cleanText = options.text?.trim() || ''
  const message = cleanText ? bubble(cleanText, 'assistant') : undefined
  if (message) reply.append(message)
  ensureReplyFooter(reply, stamp)
  if (options.attachments?.length) {
    setReplyAttachments(reply, options.attachments, options.folderPath)
  }
  const surface = reply.querySelector<HTMLElement>('.chat-assistant-group') ?? message ?? reply
  return options.pending ? options.pending.replaceWith(reply, stamp, surface) : appendChatEntry(turn, reply, stamp)
}

export function createAssistantAttachmentsReply(
  turn: HTMLElement,
  attachments: readonly ChatAttachment[],
  folderPath?: string,
  pending?: PendingPlaceholderController
): HTMLElement {
  return createAssistantMessageReply(turn, { attachments, folderPath, pending })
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
    if (immediate && previewUrls) {
      attachmentPreviewCache.pin(previewUrls, immediate)
      cacheAttachmentPreview(att.path, immediate, folderPath)
    }
  }

  const byId = new Map(attachments.map(att => [att.id, att]))
  const images = attachments.filter(att => att.kind === 'image' || att.kind === 'video')
  const hasVisibleProse = segments.length > 0
    ? segments.some(seg => seg.type === 'text' && seg.text.trim().length > 0)
    : text.trim().length > 0

  if (hasVisibleProse) group.dataset.hasText = 'true'
  if (attachments.length > 0) {
    renderAttachmentsIntoGroup(group, attachments, folderPath, previewUrls)
  }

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

        if (att.kind === 'image' || att.kind === 'video') {
          const thumb = document.createElement(att.kind === 'video' ? 'video' : 'img')
          thumb.className = 'chat-inline-chip-thumb'
          if (thumb instanceof HTMLImageElement) {
            thumb.alt = ''
            thumb.draggable = false
          } else {
            thumb.muted = true
            thumb.playsInline = true
            thumb.preload = 'metadata'
          }
          const immediate =
            previewUrls?.get(att.path)
            ?? previewUrls?.get(att.id)
            ?? attachmentPreviewCache.get(previewCacheKey(att.path, folderPath))
            ?? attachmentPreviewCache.get(att.path)
          if (immediate) {
            thumb.src = attachmentPreviewCache.pin(thumb, immediate)
            chip.append(thumb)
          } else {
            const fallbackIcon = createAttachmentBadgeNode(att.name, att.kind, 'chat-inline-chip-icon')
            chip.append(fallbackIcon)
            void resolveAttachmentImageUrl(att, folderPath, previewUrls).then(url => {
              if (!url) return
              thumb.src = attachmentPreviewCache.pin(thumb, url)
              fallbackIcon.replaceWith(thumb)
            })
          }
          const imgIdx = Math.max(0, images.findIndex(item => item.id === att.id))
          chip.addEventListener('click', () => {
            void openUserImageGallery(images, imgIdx, folderPath, previewUrls)
          })
        } else {
          chip.append(createAttachmentBadgeNode(att.name, att.kind, 'chat-inline-chip-icon'))
          chip.addEventListener('click', () => openUserAttachmentFile(att, folderPath, 'workspace', previewUrls))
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

const OPENABLE_FILE_ICONS = new Set(['icon-document', 'icon-image', 'icon-edit', 'icon-patch', 'icon-code', 'icon-branch'])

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
    // Only paths already presented in this tool's image gallery are attachments.
    const gallery = button.closest<HTMLElement>('.activity-action')?.dataset.imagePaths
    const images: unknown = gallery ? JSON.parse(gallery) : []
    requestOpenWorkspaceFile({ filePath, attachment: Array.isArray(images) && images.includes(filePath) })
  })
  const fileBadge = createFileBadgeNode(filePath, iconClass)
  if (fileBadge) button.append(fileBadge)
  const name = document.createElement('span')
  // Prefer directory boundaries, keeping the visible and copied path intact.
  for (const part of displayText.split(/(?<=[\\/])/)) {
    if (name.childNodes.length) name.append(document.createElement('wbr'))
    name.append(part)
  }
  button.append(name)
  return button
}

function renderActionContent(action: TimelineActionInput, iconClass: string): HTMLElement {
  const content = document.createElement('span')
  content.append(renderInlineMarkdown(action.label))
  if (action.target) {
    content.append(document.createTextNode(' '))
    const openableTargets = resolveOpenableActionTargets(action, iconClass)
    if (openableTargets.length > 1) {
      openableTargets.forEach((filePath, idx) => {
        if (idx > 0) content.append(document.createTextNode(', '))
        content.append(createActionFileButton(filePath, filePath, iconClass))
      })
    } else if (openableTargets.length === 1) {
      const targetPath = openableTargets[0]
      const displayLabel = isUserPromptFilePath(targetPath) || (looksLikeUserPromptFilePath(targetPath) && /^(?:[a-zA-Z]:[\\/]|\/)/.test(targetPath))
        ? USER_PROMPT_FILENAME
        : action.target
      content.append(createActionFileButton(displayLabel, targetPath, iconClass))
    } else {
      const targetWrap = document.createElement('span')
      targetWrap.className = 'activity-action-target'
      const fileBadge = createFileBadgeNode(action.target, iconClass)
      if (fileBadge) targetWrap.append(fileBadge)
      targetWrap.append(document.createTextNode(action.target))
      content.append(targetWrap)
    }
  }
  return content
}

function createReadImages(paths: string[], folderPath?: string): HTMLElement {
  const details = document.createElement('details')
  details.className = 'activity-images'
  const summary = document.createElement('summary')
  summary.textContent = 'Изображения · ' + paths.length
  const grid = document.createElement('div')
  details.append(summary, grid)
  const urls = new Set<string>()
  let generation = 0
  const observer = new MutationObserver(() => {
    if (!details.isConnected) release()
  })
  function release(): void {
    generation++
    observer.disconnect()
    grid.replaceChildren()
    for (const url of urls) URL.revokeObjectURL(url)
    urls.clear()
  }
  details.addEventListener('toggle', async () => {
    release()
    const current = generation
    if (!details.open || !details.isConnected) return
    for (let node = details.parentNode; node; node = node.parentNode) {
      observer.observe(node, { childList: true })
    }
    const gallery: LightboxItem[] = []
    for (const path of paths) {
      const target = splitAbsoluteFile(path) ?? { folderPath, filePath: path }
      const name = path.split(/[\\/]/).pop() || path
      const tile = document.createElement('button')
      tile.type = 'button'
      tile.title = path
      tile.disabled = true
      tile.textContent = name
      grid.append(tile)
      try {
        if (!target.folderPath) throw new Error('Нет папки')
        const api = window.api?.workspace
        const preview = (await api?.readPreview?.(target.folderPath, target.filePath))?.data
        const image = preview?.kind === 'too-large' && preview.mediaType === 'image'
          ? await api?.readAttachmentBytes?.(target.folderPath, target.filePath)
          : preview?.kind === 'image' ? preview : undefined
        if (!image?.bytes || !image.mime?.startsWith('image/')) throw new Error('Недоступно')
        const { bytes, mime } = image
        if (current !== generation || !details.isConnected) return
        const src = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mime }))
        urls.add(src)
        const img = new Image()
        img.alt = ''
        img.src = src
        await img.decode()
        if (current !== generation || !details.isConnected) return
        const index = gallery.push({ id: path, kind: 'image', src, name, originEl: tile }) - 1
        tile.prepend(img)
        tile.disabled = false
        tile.addEventListener('click', () => openMediaLightbox([...gallery], index, tile))
      } catch {
        tile.textContent = name + ' · недоступно'
        tile.title = path + ' — не удалось открыть изображение'
      }
      if (current !== generation || !details.isConnected) return
    }
  })
  return details
}

export function createActionRow(action: TimelineActionInput, iconClass: string): TimelineActionRow {
  const item = document.createElement('li')
  item.className = 'activity-action'
  const onEnterAnimationEnd = (event: AnimationEvent): void => {
    if (event.target === item && event.animationName === 'activity-row-enter') {
      item.dataset.settled = 'true'
      item.removeEventListener('animationend', onEnterAnimationEnd)
    }
  }
  item.addEventListener('animationend', onEnterAnimationEnd)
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
  const message = createActivityMessage(label, () => renderActionContent(currentAction, currentIcon), { animateResize: false })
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
          const prevStr = animate
            ? (displayed
                ? displayed.slice(-nextStr.length).padStart(nextStr.length, ' ')
                : Array.from(nextStr, ch => (ch === '0' ? ' ' : '0')).join(''))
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
  let displayedProgress = ''

  return {
    element: item,
    rewrite: async (nextAction, nextIcon) => {
      syncDataset(nextAction, nextIcon)
      if (nextIcon === 'icon-close' && nextAction.label.startsWith('Ошибка:')) {
        item.dataset.toolStatus = 'error'
      } else {
        delete item.dataset.toolStatus
      }
      const nextLabel = nextAction.target ? `${nextAction.label} ${nextAction.target}` : nextAction.label
      await message.rewrite(nextLabel, () => message.setIcon(nextIcon))
    },
    setStreaming: streaming => {
      if (streaming) item.dataset.streaming = 'true'
      else delete item.dataset.streaming
    },
    setResultDetails: ({ diff, animateDiff = true, diagnosticsCount, iconClass: nextIcon, terminalSessionId, imagePaths, folderPath }) => {
      if (imagePaths?.length && !item.dataset.imagePaths) {
        const paths = [...new Set(imagePaths)]
        item.dataset.imagePaths = JSON.stringify(paths)
        item.append(createReadImages(paths, folderPath))
      }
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

      if (diagnosticsCount !== undefined) {
        badges.querySelector('.activity-diag-badge')?.remove()
        if (diagnosticsCount > 0) {
          const warning = document.createElement('span')
          warning.className = 'activity-diag-badge'
          warning.title = 'Замечания диагностики'
          warning.textContent = '⚠ ' + diagnosticsCount
          badges.append(warning)
        }
      }

      syncBadgesVisibility()
    },
    setProgressBadge: elapsedSeconds => {
      const existing = badges.querySelector<HTMLElement>('.activity-progress-badge')
      if (elapsedSeconds === undefined || elapsedSeconds < 2) {
        existing?.remove()
        displayedProgress = ''
        syncBadgesVisibility()
        return
      }
      const nextStr = String(elapsedSeconds)
      const badge = existing ?? document.createElement('span')
      let reels = badge.querySelector<HTMLElement>('.activity-progress-reels')
      let unit = badge.querySelector<HTMLElement>('.activity-progress-unit')
      if (!existing || !reels || !unit) {
        badge.className = 'activity-progress-badge'
        reels = document.createElement('span')
        reels.className = 'activity-progress-reels'
        reels.ariaHidden = 'true'
        unit = document.createElement('span')
        unit.className = 'activity-progress-unit'
        unit.textContent = 'с'
        badge.replaceChildren(reels, unit)
        if (!existing) badges.append(badge)
      }
      if (nextStr !== displayedProgress) {
        syncDigitReels(reels, nextStr, displayedProgress)
        displayedProgress = nextStr
      }
      badge.setAttribute('aria-label', `${nextStr} с`)
      badges.hidden = false
    }
  }
}

function syncDigitReels(reelsEl: HTMLElement, nextStr: string, prevDisplayed: string): void {
  const prevStr = prevDisplayed && prevDisplayed.slice(-nextStr.length).padStart(nextStr.length, ' ')
  const existingReels = Array.from(reelsEl.children) as HTMLElement[]
  if (existingReels.length === nextStr.length) {
    existingReels.forEach((reel, index) => {
      rollText(reel, nextStr[index], prevStr[index] ?? '')
    })
    return
  }
  reelsEl.replaceChildren(...Array.from(nextStr, (digit, index) => {
    const reel = document.createElement('span')
    reel.className = 'text-reel activity-counter-reel'
    rollText(reel, digit, prevStr[index] ?? '')
    return reel
  }))
}

function animateLayoutChange(element: HTMLElement, change: () => void): void {
  if (!element.isConnected || document.hidden || reducedMotion.matches) {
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
  onDecision: (approved: boolean, trustFolder?: string, remember?: boolean) => void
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
    : request.kind === 'mcp' ? 'icon-plugins'
    : request.kind === 'mcp_connection' ? 'icon-link'
    : 'icon-document'
  icon.className = `ui-icon pack-icon ${iconClass} approval-card-icon`
  icon.ariaHidden = 'true'

  const title = document.createElement('span')
  title.className = 'approval-card-title'
  title.textContent = request.kind === 'command'
    ? 'Подтвердите запуск команды'
    : request.kind === 'network'
      ? 'Подтвердите сетевой запрос'
      : request.kind === 'mcp'
        ? 'Подтвердите действие MCP'
        : request.kind === 'mcp_connection'
          ? 'Подтвердите подключение MCP'
          : request.kind === 'scheduled_task'
            ? 'Подтвердите действие с отложенной задачей'
            : 'Подтвердите доступ к файлу'

  const statusBadge = document.createElement('span')
  statusBadge.className = 'approval-card-status'
  statusBadge.textContent = 'Ожидает решения'

  header.append(icon, title, statusBadge)

  const body = document.createElement('div')
  body.className = 'approval-card-body'

  const commandText = request.command?.trim() || ''
  const targetText = request.target?.trim() || ''
  const showTarget = Boolean(targetText && targetText !== commandText)

  if (commandText || !showTarget) {
    const summary = document.createElement('div')
    summary.className = 'approval-card-command'
    summary.textContent = commandText || 'Операция'
    body.append(summary)
  }

  if (showTarget) {
    const targetEl = document.createElement('div')
    targetEl.className = 'approval-card-target'
    const fileBadge = createFileBadgeNode(targetText, request.kind === 'file' ? 'icon-document' : undefined)
    if (fileBadge) targetEl.append(fileBadge)
    const targetLabel = document.createElement('span')
    targetLabel.className = 'approval-card-target-text'
    targetLabel.textContent = targetText
    targetEl.append(targetLabel)
    body.append(targetEl)
  }

  if (request.details) {
    const detailsEl = document.createElement('div')
    detailsEl.className = 'approval-card-details zipply-scroll'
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
  const canRememberMcp = Boolean(
    !trustFolder &&
    (request.kind === 'mcp' || request.kind === 'mcp_connection') &&
    typeof request.rememberKey === 'string' && request.rememberKey.trim() &&
    typeof request.serverId === 'string' && request.serverId.trim() &&
    typeof request.toolName === 'string' && request.toolName.trim()
  )
  let trustBtn: HTMLButtonElement | undefined
  if (trustFolder) {
    trustBtn = document.createElement('button')
    trustBtn.type = 'button'
    trustBtn.className = 'approval-btn approval-btn-trust'
    trustBtn.textContent = 'Доверять папке'
    trustBtn.title = `Не спрашивать подтверждение для папки ${trustFolder}`
  } else if (canRememberMcp) {
    trustBtn = document.createElement('button')
    trustBtn.type = 'button'
    trustBtn.className = 'approval-btn approval-btn-trust'
    trustBtn.textContent = request.rememberLabel?.trim() || 'Запомнить инструмент'
    trustBtn.title = 'Не спрашивать повторно, пока схема и описание инструмента не изменились'
  }

  const approveBtn = document.createElement('button')
  approveBtn.type = 'button'
  approveBtn.className = 'approval-btn approval-btn-approve'
  approveBtn.textContent = 'Разрешить'

  let resolved = false
  const resolve = (
    state: 'approved' | 'rejected' | 'cancelled',
    trusted = false,
    remembered = false
  ): void => {
    if (resolved) return
    resolved = true
    card.dataset.status = state
    approveBtn.disabled = true
    rejectBtn.disabled = true
    if (trustBtn) trustBtn.disabled = true
    animateLayoutChange(card, () => { actions.hidden = true })
    statusBadge.textContent = state === 'approved'
      ? (trusted ? 'Разрешено для папки' : remembered ? 'Запомнено для инструмента' : 'Разрешено')
      : state === 'rejected'
        ? 'Отклонено'
        : 'Отменено'
    window.setTimeout(() => {
      if (!card.isConnected) return
      if (document.hidden || reducedMotion.matches || typeof card.animate !== 'function') {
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
    if (resolved) return
    if (trustFolder) {
      resolve('approved', true, false)
      onDecision(true, trustFolder)
      return
    }
    if (canRememberMcp) {
      resolve('approved', false, true)
      onDecision(true, undefined, true)
    }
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

  const header = document.createElement('button')
  header.type = 'button'
  header.className = 'approval-card-header question-card-toggle'
  header.disabled = true

  const icon = document.createElement('span')
  icon.className = 'ui-icon pack-icon icon-thinking approval-card-icon'
  icon.ariaHidden = 'true'

  const title = document.createElement('span')
  title.className = 'approval-card-title'
  title.textContent = items.length > 1 ? 'Уточните детали' : 'Уточнение'

  const statusBadge = document.createElement('span')
  statusBadge.className = 'approval-card-status'
  statusBadge.setAttribute('role', 'status')

  const chevron = document.createElement('span')
  chevron.className = 'ui-icon pack-icon icon-chevron question-card-chevron'
  chevron.ariaHidden = 'true'
  chevron.hidden = true

  header.append(icon, title, statusBadge, chevron)

  const bodyWrap = document.createElement('div')
  bodyWrap.className = 'question-card-collapse'
  bodyWrap.id = `question-card-body-${nextQuestionBodyId++}`

  const bodyInner = document.createElement('div')
  bodyInner.className = 'question-card-collapse-inner'

  const body = document.createElement('div')
  body.className = 'approval-card-body question-card-body'

  const allControls: Array<HTMLButtonElement | HTMLInputElement> = []
  let resolved = false
  let collapseAnimation: Animation | undefined
  let collapseTargetHeight = 0

  const isExpanded = (): boolean => card.dataset.expanded === 'true'

  const resizeBody = (from: number, to: number): Animation | undefined => {
    if (Math.abs(to - collapseTargetHeight) < 0.5 && collapseAnimation) return collapseAnimation
    collapseAnimation?.cancel()
    collapseAnimation = undefined
    collapseTargetHeight = to
    if (!bodyWrap.isConnected || document.hidden || reducedMotion.matches || Math.abs(to - from) < 0.5) return undefined

    const animation = bodyWrap.animate([{ blockSize: `${from}px` }, { blockSize: `${to}px` }], {
      duration: 170,
      easing: 'cubic-bezier(0.42, 0, 0.58, 1)'
    })
    collapseAnimation = animation
    animation.addEventListener('finish', () => {
      if (collapseAnimation === animation) collapseAnimation = undefined
    }, { once: true })
    return animation
  }

  const setExpanded = (expanded: boolean, from = bodyWrap.getBoundingClientRect().height): Animation | undefined => {
    card.dataset.expanded = String(expanded)
    header.setAttribute('aria-expanded', String(expanded))
    bodyWrap.inert = !expanded
    return resizeBody(from, expanded ? bodyInner.getBoundingClientRect().height : 0)
  }

  const renderCompletedSummary = (state: 'answered' | 'cancelled', summaryLabel: string): void => {
    const summaryRows = items.map((item, qIdx) => {
      const row = document.createElement('div')
      row.className = 'question-summary-item'

      const prompt = document.createElement('div')
      prompt.className = 'approval-card-command question-summary-prompt'
      prompt.textContent = item.question

      const answerEl = document.createElement('div')
      answerEl.className = 'question-summary-answer'
      const chosen = state === 'answered' ? selections[qIdx]?.trim() : ''
      if (chosen) {
        answerEl.textContent = chosen
      } else {
        answerEl.dataset.empty = 'true'
        answerEl.textContent = state === 'cancelled' ? summaryLabel : 'Не указано'
      }

      row.append(prompt, answerEl)
      return row
    })
    body.classList.add('question-card-summary')
    body.replaceChildren(...summaryRows)
  }

  const completeCard = (state: 'answered' | 'cancelled', summaryLabel: string): void => {
    if (resolved) return
    resolved = true
    const from = bodyWrap.getBoundingClientRect().height
    card.dataset.status = state
    for (const ctrl of allControls) ctrl.disabled = true
    renderCompletedSummary(state, summaryLabel)
    footerActions.remove()
    statusBadge.textContent = summaryLabel
    statusBadge.title = summaryLabel
    header.disabled = false
    header.setAttribute('aria-controls', bodyWrap.id)
    chevron.hidden = false
    setExpanded(false, from)
  }

  const finishWith = (state: 'answered' | 'cancelled', payload: QuestionAnswer, summaryLabel: string): void => {
    if (resolved) return
    completeCard(state, summaryLabel)
    onAnswer(payload)
  }

  header.addEventListener('click', () => {
    if (!resolved) return
    anchorChatFeedScroll(header, () => setExpanded(!isExpanded()))
  })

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

  bodyInner.append(body, footerActions)
  bodyWrap.append(bodyInner)
  card.append(header, bodyWrap)
  return {
    element: card,
    cancel: () => {
      completeCard('cancelled', 'Отменено')
    }
  }
}

export function createPendingPlaceholder(turn: HTMLElement, performanceLabel = ''): PendingPlaceholderController {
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
  if (performanceLabel) {
    const stats = document.createElement('span')
    stats.className = 'chat-pending-elapsed'
    stats.textContent = performanceLabel
    card.append(stats)
  }
  const entry = appendChatEntry(turn, card)

  return {
    entry,
    setElapsed: seconds => {
      if (typeof seconds === 'number' && seconds >= 1) {
        elapsed.hidden = false
        elapsed.textContent = `· ${seconds} с`
      } else {
        elapsed.hidden = true
        elapsed.textContent = ''
      }
    },
    replaceWith: (nextItem, nextStamp, surface = nextItem) => {
      const animate = entry.isConnected && !document.hidden && !reducedMotion.matches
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

/** Keep a disclosure header anchored inside `.chat-feed` (`column-reverse`) while its body expands or collapses. */
export function anchorChatFeedScroll(anchorEl: HTMLElement, mutate: () => Animation | undefined): void {
  const feed = anchorEl.closest<HTMLElement>('.chat-feed')
  if (!feed) {
    mutate()
    return
  }

  const beforeTop = anchorEl.getBoundingClientRect().top
  const syncAnchor = (): void => {
    const afterTop = anchorEl.getBoundingClientRect().top
    const delta = afterTop - beforeTop
    if (Math.abs(delta) > 0.25) {
      feed.scrollTop += delta
    }
  }

  const animation = mutate()
  syncAnchor()

  if (!animation || animation.playState !== 'running') return

  let cancelled = false
  let rafId = 0
  const cleanup = (): void => {
    cancelled = true
    if (rafId) cancelAnimationFrame(rafId)
    feed.removeEventListener('wheel', onUserScroll)
    feed.removeEventListener('touchstart', onUserScroll)
  }
  const onUserScroll = (): void => {
    cleanup()
  }

  feed.addEventListener('wheel', onUserScroll, { passive: true, once: true })
  feed.addEventListener('touchstart', onUserScroll, { passive: true, once: true })

  const step = (): void => {
    if (cancelled || !anchorEl.isConnected) return
    syncAnchor()
    if (animation.playState === 'running') {
      rafId = requestAnimationFrame(step)
    } else {
      cleanup()
    }
  }

  rafId = requestAnimationFrame(step)
  animation.addEventListener('finish', () => {
    if (!cancelled) {
      syncAnchor()
      cleanup()
    }
  }, { once: true })
  animation.addEventListener('cancel', cleanup, { once: true })
}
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
  details.className = 'activity-details zipply-scroll'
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
  let stickDetailsToBottom = true

  const isExpanded = (): boolean => toggle.getAttribute('aria-expanded') === 'true'
  const isDetailsNearBottom = (): boolean => details.scrollHeight - details.scrollTop - details.clientHeight <= 24

  const syncDetailsFades = (): void => {
    if (!isExpanded() || details.scrollHeight <= details.clientHeight + 2) {
      delete details.dataset.fadeTop
      delete details.dataset.fadeBottom
      return
    }
    if (details.scrollTop > 2) details.dataset.fadeTop = 'true'
    else delete details.dataset.fadeTop

    if (details.scrollHeight - details.scrollTop - details.clientHeight > 2) details.dataset.fadeBottom = 'true'
    else delete details.dataset.fadeBottom
  }

  const getTargetDetailsHeight = (): number => {
    const contentHeight = actions.getBoundingClientRect().height
    const maxBlockSize = Number.parseFloat(getComputedStyle(details).maxBlockSize)
    return Number.isFinite(maxBlockSize) ? Math.min(contentHeight, maxBlockSize) : contentHeight
  }

  const resizeDetails = (from: number, to: number, disclosure = false): Animation | undefined => {
    if (!disclosure && Math.abs(to - detailsTargetHeight) < 0.5) return detailsAnimation
    detailsAnimation?.cancel()
    detailsAnimation = undefined
    delete details.dataset.animating
    detailsTargetHeight = to
    if (document.hidden || reducedMotion.matches || Math.abs(to - from) < 0.5) {
      if (isExpanded() && stickDetailsToBottom && card.dataset.state === 'working') {
        details.scrollTop = details.scrollHeight
      }
      syncDetailsFades()
      return undefined
    }

    details.dataset.animating = 'true'
    const animation = details.animate([{ blockSize: `${from}px` }, { blockSize: `${to}px` }], {
      duration: disclosure ? 170 : 220,
      easing: disclosure ? 'cubic-bezier(0.42, 0, 0.58, 1)' : 'cubic-bezier(0.22, 1, 0.36, 1)'
    })
    detailsAnimation = animation
    const clearAnimating = (): void => {
      if (detailsAnimation === animation) {
        detailsAnimation = undefined
        delete details.dataset.animating
        if (isExpanded() && stickDetailsToBottom && (card.dataset.state === 'working' || !disclosure)) {
          details.scrollTop = details.scrollHeight
        }
        syncDetailsFades()
      }
    }
    animation.addEventListener('finish', clearAnimating, { once: true })
    animation.addEventListener('cancel', clearAnimating, { once: true })
    return animation
  }

  details.addEventListener('scroll', () => {
    if (details.dataset.animating !== 'true') {
      stickDetailsToBottom = isDetailsNearBottom()
    }
    syncDetailsFades()
  }, { passive: true })

  const detailsObserver = new ResizeObserver(() => {
    if (!isExpanded() || !details.isConnected) return
    const from = detailsAnimation ? details.getBoundingClientRect().height : detailsTargetHeight
    resizeDetails(from, getTargetDetailsHeight())
    if (stickDetailsToBottom) details.scrollTop = details.scrollHeight
    syncDetailsFades()
  })

  const setExpanded = (expanded: boolean, from = details.getBoundingClientRect().height): Animation | undefined => {
    toggle.setAttribute('aria-expanded', String(expanded))
    details.inert = !expanded
    if (expanded) {
      stickDetailsToBottom = card.dataset.state === 'working'
      detailsObserver.observe(actions)
    } else {
      detailsObserver.disconnect()
      delete details.dataset.fadeTop
      delete details.dataset.fadeBottom
    }
    return resizeDetails(from, expanded ? getTargetDetailsHeight() : 0, true)
  }

  const animateDetailsChange = (mutate: () => void): void => {
    const expanded = isExpanded()
    const shouldStick = expanded && (stickDetailsToBottom || isDetailsNearBottom())
    if (!expanded || !details.isConnected || reducedMotion.matches) {
      mutate()
      if (expanded) {
        if (shouldStick) details.scrollTop = details.scrollHeight
        syncDetailsFades()
      }
      return
    }
    const from = details.getBoundingClientRect().height
    mutate()
    if (actions.childElementCount === 0) {
      setExpanded(false, from)
      return
    }
    resizeDetails(from, getTargetDetailsHeight())
    if (shouldStick) details.scrollTop = details.scrollHeight
    syncDetailsFades()
  }

  toggle.addEventListener('click', () => {
    if (actions.childElementCount > 0) {
      anchorChatFeedScroll(toggle, () => setExpanded(!isExpanded()))
    }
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
          if (pending && !finished && !document.hidden) renderFrame = requestAnimationFrame(() => renderNow(false))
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
        if (pending && !finished && !renderFrame && !document.hidden) {
          renderFrame = requestAnimationFrame(() => renderNow(false))
        }
      }

      const onVisibilityResume = (): void => {
        if (!document.hidden && !finished && !renderFrame && buffer.hasTrimmedContent()) {
          renderFrame = requestAnimationFrame(() => renderNow(false))
        }
      }
      document.addEventListener('visibilitychange', onVisibilityResume)

      const stopVisibility = (): void => {
        document.removeEventListener('visibilitychange', onVisibilityResume)
      }

      return {
        appendToken: chunk => {
          if (!chunk || finished) return
          buffer.append(chunk)
          if (!buffer.hasTrimmedContent() || document.hidden) return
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
          stopVisibility()
          if (renderFrame) {
            cancelAnimationFrame(renderFrame)
            renderFrame = 0
          }
          renderNow(true)
        },
        discard: () => {
          finished = true
          stopVisibility()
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
    addAttachments: (attachments, folderPath) => {
      if (!attachments.length) return
      const merged = mergeAttachmentLists(stageItem.dataset.attachments, attachments)
      stageItem.dataset.attachments = JSON.stringify(merged)
      let container = card.querySelector<HTMLDivElement>(':scope > .chat-stage-attachments')
      if (!container) {
        container = document.createElement('div')
        container.className = 'chat-stage-attachments'
        card.insertBefore(container, details)
      }
      renderAttachmentsIntoGroup(container, merged, folderPath)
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
          syncDigitReels(statusReels, nextStr, displayedElapsed)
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
  pending?: PendingPlaceholderController,
  options?: { attachments?: readonly ChatAttachment[]; folderPath?: string; resumeReply?: HTMLElement }
): ReplyStreamController {
  const reply = options?.resumeReply ?? document.createElement('div')
  const message = reply.querySelector<HTMLElement>('.chat-message-assistant') ?? bubble('', 'assistant')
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
  message.replaceChildren(stream)

  reply.className = 'chat-reply'
  const stamp = reply.querySelector<HTMLTimeElement>('time.activity-meta') ?? createTime()
  if (!message.parentElement) reply.append(message)
  ensureReplyFooter(reply, stamp)
  if (options?.attachments?.length) {
    setReplyAttachments(reply, options.attachments, options.folderPath)
  }
  const entry = reply.closest<HTMLElement>('.chat-entry')
    ?? (pending ? pending.replaceWith(reply, stamp, message) : appendChatEntry(turn, reply, stamp))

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
    if (finished || renderFrame || renderTimer || document.hidden) return
    const delay = nextRenderAt - performance.now()
    if (delay <= 0) renderFrame = requestAnimationFrame(flushMarkdown)
    else renderTimer = window.setTimeout(() => {
      renderTimer = 0
      if (!document.hidden && !finished) renderFrame = requestAnimationFrame(flushMarkdown)
    }, delay)
  }

  const onVisibilityResume = (): void => {
    if (!document.hidden && !finished && buffer.hasContent()) {
      scheduleRender()
    }
  }
  document.addEventListener('visibilitychange', onVisibilityResume)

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
    document.removeEventListener('visibilitychange', onVisibilityResume)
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
    reply,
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
      document.removeEventListener('visibilitychange', onVisibilityResume)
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
