import { controlIcon } from '../control-icon'
import type {
  SpreadsheetPageData,
  SpreadsheetQueryRequest,
  SqliteQueryRequest,
  SqliteQueryResult,
  TextChunkQueryRequest,
  TextChunkQueryResult,
  WorkspaceFilePreview,
  WorkspaceFilesResult
} from '../../../shared/workspaceFiles'
import { openMediaLightbox } from '../attachment-viewer'
import { renderMarkdown } from '../markdown'
import { handleMarkdownClick } from '../markdown-actions'
import { formatByteSize } from '../services/workspaceContext'
import { renderCodePreviewGrid } from './code-preview-helpers'
import { renderWorkspaceSqliteViewer } from '../workspace-sqlite-view'
import { renderWorkspaceArchiveViewer } from './archive-viewer'
import { renderWorkspaceAudioPlayer } from './audio-player'
import { renderWorkspaceCsvViewer } from './csv-viewer'
import { renderWorkspaceDocumentViewer, renderWorkspacePptxViewer } from './document-viewer'
import { renderWorkspaceNotebookViewer } from './notebook-viewer'
import { renderWorkspacePdfViewer } from './pdf-viewer'
import { renderWorkspaceSpreadsheetViewer } from './spreadsheet-viewer'
import { renderWorkspaceSvgViewer } from './svg-viewer'

export interface PreviewRenderOptions {
  filePath: string
  preview: WorkspaceFilePreview
  folderPath?: string
  mode?: 'formatted' | 'raw'
  objectUrls: string[]
  isDestroyed: () => boolean
  querySqlite?: (req: SqliteQueryRequest) => Promise<WorkspaceFilesResult<SqliteQueryResult>>
  querySpreadsheet?: (req: SpreadsheetQueryRequest) => Promise<WorkspaceFilesResult<SpreadsheetPageData>>
  readArchiveEntry?: (entryPath: string) => Promise<WorkspaceFilesResult<WorkspaceFilePreview>>
  readTextChunk?: (req: TextChunkQueryRequest) => Promise<WorkspaceFilesResult<TextChunkQueryResult>>
  onSaveText?: (nextText: string) => Promise<void>
  onDirtyChange?: (dirty: boolean, revision?: number) => void
  onOpenExternal?: () => void
  onReveal?: () => void
}

const FORMATTED_TEXT_EXT_RE = /\.(?:csv|tsv|ipynb|svg|md|mdx|markdown)$/iu

/**
 * Returns true if the preview supports toggling between formatted view and raw text/code view.
 */
export function isFormattedPreviewCapable(filePath: string, preview: WorkspaceFilePreview): boolean {
  if (preview.kind === 'csv') return true
  if (preview.kind === 'text') return FORMATTED_TEXT_EXT_RE.test(filePath)
  return false
}

function getBaseName(filePath: string): string {
  return filePath.split(/[\\/]/u).pop() || filePath
}

function renderUnsupportedState(
  body: HTMLElement,
  preview: Extract<WorkspaceFilePreview, { kind: 'binary' | 'too-large' }>,
  opts: PreviewRenderOptions
): void {
  const box = document.createElement('div')
  box.className = 'ws-empty-state ws-binary-state'

  const title = document.createElement('div')
  title.className = 'ws-binary-title'
  title.textContent = preview.kind === 'binary'
    ? `Бинарный файл (${formatByteSize(preview.size)})`
    : `Файл слишком велик для предпросмотра (${formatByteSize(preview.size)})`

  const hint = document.createElement('div')
  hint.className = 'ws-binary-hint'
  hint.textContent = 'Встроенный просмотр для этого формата недоступен. Откройте файл в системном приложении или покажите его в папке.'

  box.append(title, hint)

  if (opts.onOpenExternal || opts.onReveal) {
    const actions = document.createElement('div')
    actions.className = 'ws-binary-actions'
    if (opts.onOpenExternal) {
      const openBtn = document.createElement('button')
      openBtn.type = 'button'
      openBtn.className = 'ws-binary-btn'
      openBtn.textContent = 'Открыть в приложении'
      openBtn.addEventListener('click', opts.onOpenExternal)
      actions.append(openBtn)
    }
    if (opts.onReveal) {
      const revealBtn = document.createElement('button')
      revealBtn.type = 'button'
      revealBtn.className = 'ws-binary-btn'
      revealBtn.textContent = 'Показать в папке'
      revealBtn.addEventListener('click', opts.onReveal)
      actions.append(revealBtn)
    }
    box.append(actions)
  }

  body.replaceChildren(box)
}

const CHUNK_STEP_BYTES = 512 * 1024

function renderChunkedTextViewer(
  body: HTMLElement,
  opts: {
    filePath: string
    text: string
    size: number
    nextOffsetBytes?: number
    readTextChunk?: (req: TextChunkQueryRequest) => Promise<WorkspaceFilesResult<TextChunkQueryResult>>
  }
): void {
  let currentText = opts.text
  let chunkOffsetBytes = 0
  let chunkNextOffsetBytes = opts.nextOffsetBytes ?? opts.text.length
  let totalBytes = opts.size
  let hasPrev = false
  let hasMore = chunkNextOffsetBytes < totalBytes
  let loading = false
  let statusNote = ''

  const root = document.createElement('div')
  root.className = 'ws-chunked-text-viewer'

  const chunkBar = document.createElement('div')
  chunkBar.className = 'ws-chunk-bar'

  const infoEl = document.createElement('span')
  infoEl.className = 'ws-chunk-info'
  chunkBar.append(infoEl)

  let startBtn: HTMLButtonElement | null = null
  let prevBtn: HTMLButtonElement | null = null
  let nextBtn: HTMLButtonElement | null = null
  let endBtn: HTMLButtonElement | null = null
  let searchInput: HTMLInputElement | null = null
  let searchBtn: HTMLButtonElement | null = null

  if (opts.readTextChunk) {
    const nav = document.createElement('div')
    nav.className = 'ws-chunk-nav'

    startBtn = document.createElement('button')
    startBtn.type = 'button'
    startBtn.className = 'ws-btn ws-btn-ghost'
    startBtn.textContent = 'В начало'

    prevBtn = document.createElement('button')
    prevBtn.type = 'button'
    prevBtn.className = 'ws-btn ws-btn-ghost'
    prevBtn.append(controlIcon('chevron-left'), 'Пред. фрагмент')

    nextBtn = document.createElement('button')
    nextBtn.type = 'button'
    nextBtn.className = 'ws-btn ws-btn-ghost'
    nextBtn.append('След. фрагмент', controlIcon('chevron-right'))

    endBtn = document.createElement('button')
    endBtn.type = 'button'
    endBtn.className = 'ws-btn ws-btn-ghost'
    endBtn.textContent = 'В конец'

    searchInput = document.createElement('input')
    searchInput.type = 'search'
    searchInput.className = 'ws-sql-input ws-chunk-search'
    searchInput.placeholder = 'Найти во всём файле…'
    searchInput.ariaLabel = 'Найти во всём файле'
    searchInput.spellcheck = false

    searchBtn = document.createElement('button')
    searchBtn.type = 'button'
    searchBtn.className = 'ws-btn ws-btn-ghost'
    searchBtn.textContent = 'Найти'

    nav.append(startBtn, prevBtn, nextBtn, endBtn, searchInput, searchBtn)
    chunkBar.append(nav)
  }

  const gridHost = document.createElement('div')
  gridHost.className = 'ws-chunked-text-host zipply-scroll'
  root.append(chunkBar, gridHost)
  body.replaceChildren(root)

  const sync = (): void => {
    const range = `${formatByteSize(chunkOffsetBytes)} – ${formatByteSize(chunkNextOffsetBytes)}`
    const total = formatByteSize(totalBytes)
    infoEl.textContent = statusNote
      ? `Фрагмент ${range} из ${total} · ${statusNote}`
      : `Фрагмент ${range} из ${total} (потоковый режим)`
    if (startBtn) startBtn.disabled = loading || !hasPrev
    if (prevBtn) prevBtn.disabled = loading || !hasPrev
    if (nextBtn) nextBtn.disabled = loading || !hasMore
    if (endBtn) endBtn.disabled = loading || !hasMore
    if (searchBtn) searchBtn.disabled = loading
    const { grid } = renderCodePreviewGrid(opts.filePath, currentText)
    gridHost.replaceChildren(grid)
    gridHost.scrollTop = 0
  }

  let searchContinuation: { term: string; offset: number } | null = null

  const load = async (req: TextChunkQueryRequest): Promise<void> => {
    if (!opts.readTextChunk || loading) return
    loading = true
    statusNote = req.search ? 'поиск…' : 'загрузка…'
    sync()
    try {
      const res = await opts.readTextChunk(req)
      if (!res.data) {
        statusNote = res.error || 'ошибка чтения'
        return
      }
      const d = res.data
      searchContinuation = req.search && d.searchNextOffsetBytes !== undefined
        ? { term: req.search, offset: d.searchNextOffsetBytes } : null
      if (searchBtn) searchBtn.textContent = searchContinuation ? 'Продолжить поиск' : 'Найти'
      if (req.search && d.matchOffsetBytes === null) {
        statusNote = searchContinuation
          ? `Проверено до ${formatByteSize(searchContinuation.offset)}. Можно продолжить поиск.`
          : `«${req.search}» не найдено до конца файла`
        return
      }
      currentText = d.text
      chunkOffsetBytes = d.offsetBytes
      chunkNextOffsetBytes = d.nextOffsetBytes
      totalBytes = d.totalBytes
      hasPrev = d.hasPrev
      hasMore = d.hasMore
      statusNote = req.search ? `найдено на ${formatByteSize(d.matchOffsetBytes ?? d.offsetBytes)}` : ''
    } finally {
      loading = false
      sync()
    }
  }

  startBtn?.addEventListener('click', () => { void load({ offsetBytes: 0, maxBytes: CHUNK_STEP_BYTES, direction: 'forward' }) })
  prevBtn?.addEventListener('click', () => { void load({ offsetBytes: chunkOffsetBytes, maxBytes: CHUNK_STEP_BYTES, direction: 'backward' }) })
  nextBtn?.addEventListener('click', () => { void load({ offsetBytes: chunkNextOffsetBytes, maxBytes: CHUNK_STEP_BYTES, direction: 'forward' }) })
  endBtn?.addEventListener('click', () => { void load({ offsetBytes: totalBytes, maxBytes: CHUNK_STEP_BYTES, direction: 'backward' }) })

  const runSearch = (): void => {
    const term = searchInput?.value.trim()
    if (!term) return
    const startFrom = searchContinuation?.term === term ? searchContinuation.offset : 0
    void load({ offsetBytes: startFrom, maxBytes: CHUNK_STEP_BYTES, search: term })
  }
  searchBtn?.addEventListener('click', runSearch)
  searchInput?.addEventListener('input', () => {
    searchContinuation = null
    if (searchBtn) searchBtn.textContent = 'Найти'
  })
  searchInput?.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault()
      runSearch()
    }
  })

  sync()
}

/**
 * Shared 12-way router for rendering any `WorkspaceFilePreview` into a host container.
 */
export function renderPreviewContent(body: HTMLElement, opts: PreviewRenderOptions): { destroy?: () => void } {
  const { filePath, preview, objectUrls, isDestroyed } = opts
  const fileName = getBaseName(filePath)
  const rawMode = opts.mode === 'raw'

  switch (preview.kind) {
    case 'image': {
      const wrap = document.createElement('div')
      wrap.className = 'ws-media-preview'
      const url = URL.createObjectURL(new Blob([new Uint8Array(preview.bytes)], { type: preview.mime }))
      objectUrls.push(url)

      const img = document.createElement('img')
      img.src = url
      img.alt = filePath
      img.title = 'Открыть в полном просмотре'
      img.role = 'button'
      img.tabIndex = 0
      img.ariaLabel = 'Открыть изображение «' + fileName + '»'
      img.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        img.click()
      })

      const sizeText = formatByteSize(preview.size)
      img.addEventListener('click', () => {
        openMediaLightbox([{
          id: filePath,
          name: fileName,
          src: url,
          kind: 'image',
          metaText: sizeText,
          onReveal: opts.onReveal
        }], 0, img)
      })

      const meta = document.createElement('div')
      meta.className = 'ws-media-meta'
      meta.textContent = sizeText
      img.addEventListener('error', () => {
        img.hidden = true
        meta.textContent = 'Не удалось прочитать изображение. Проверьте формат файла.'
        meta.role = 'alert'
      }, { once: true })
      img.addEventListener('load', () => {
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          meta.textContent = `${img.naturalWidth} × ${img.naturalHeight} · ${sizeText}`
        }
      })

      wrap.append(img, meta)
      body.replaceChildren(wrap)
      return {}
    }

    case 'video': {
      const wrap = document.createElement('div')
      wrap.className = 'ws-media-preview'
      const url = URL.createObjectURL(new Blob([new Uint8Array(preview.bytes)], { type: preview.mime }))
      objectUrls.push(url)

      const trigger = document.createElement('button')
      trigger.type = 'button'
      trigger.className = 'ws-video-trigger'
      trigger.title = 'Открыть видео в плеере'
      trigger.ariaLabel = `Открыть видео «${filePath}»`

      const video = document.createElement('video')
      video.src = url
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
      trigger.append(video, playBadge)

      const sizeText = formatByteSize(preview.size)
      const meta = document.createElement('div')
      meta.className = 'ws-media-meta'
      meta.textContent = sizeText
      video.addEventListener('error', () => {
        meta.textContent = 'Не удалось загрузить видео. Проверьте формат файла.'
        meta.role = 'alert'
      }, { once: true })

      trigger.addEventListener('click', () => {
        openMediaLightbox([{
          id: filePath,
          name: fileName,
          src: url,
          kind: 'video',
          metaText: sizeText,
          onReveal: opts.onReveal
        }], 0, trigger)
      })

      video.addEventListener('loadedmetadata', () => {
        const parts: string[] = []
        if (video.videoWidth > 0 && video.videoHeight > 0) {
          parts.push(`${video.videoWidth} × ${video.videoHeight}`)
        }
        if (Number.isFinite(video.duration) && video.duration > 0) {
          const totalSec = Math.round(video.duration)
          const mins = Math.floor(totalSec / 60)
          const secs = String(totalSec % 60).padStart(2, '0')
          parts.push(`${mins}:${secs}`)
        }
        parts.push(sizeText)
        meta.textContent = parts.join(' · ')
      })

      wrap.append(trigger, meta)
      body.replaceChildren(wrap)
      return {}
    }

    case 'audio':
      return renderWorkspaceAudioPlayer(body, {
        mime: preview.mime,
        bytes: preview.bytes,
        size: preview.size,
        name: fileName,
        objectUrls
      })

    case 'pdf':
      return renderWorkspacePdfViewer(body, {
        bytes: preview.bytes,
        size: preview.size,
        fallbackText: preview.fallbackText,
        isDestroyed
      })

    case 'sqlite':
      renderWorkspaceSqliteViewer(body, {
        folderPath: opts.folderPath ?? '',
        filePath,
        data: preview,
        isDestroyed,
        querySqlite: opts.querySqlite
      })
      return {}

    case 'spreadsheet': {
      const queryPage = opts.querySpreadsheet
        ?? (opts.folderPath && window.api?.workspace?.querySpreadsheet
          ? (req: SpreadsheetQueryRequest) => window.api!.workspace!.querySpreadsheet!(opts.folderPath!, filePath, req)
          : async () => ({ error: 'Загрузка страниц таблицы недоступна в этом режиме.' }))
      return renderWorkspaceSpreadsheetViewer(body, {
        data: preview,
        queryPage,
        isDestroyed
      })
    }

    case 'docx':
      renderWorkspaceDocumentViewer(body, {
        data: preview,
        objectUrls,
        onOpenExternal: opts.onOpenExternal
      })
      return {}

    case 'pptx':
      renderWorkspacePptxViewer(body, {
        data: preview,
        objectUrls
      })
      return {}

    case 'archive': {
      const onPreviewEntry = opts.readArchiveEntry
        ?? (opts.folderPath && window.api?.workspace?.readArchiveEntry
          ? (entryPath: string) => window.api!.workspace!.readArchiveEntry!(opts.folderPath!, filePath, entryPath)
          : async () => ({ error: 'Просмотр содержимого архива недоступен в этом режиме.' }))

      return renderWorkspaceArchiveViewer(body, {
        data: preview,
        onPreviewEntry,
        renderNestedPreview: (host, nestedPreview, _entryName, entryPath, nestedObjectUrls) => {
          const nested = renderPreviewContent(host, {
            filePath: entryPath,
            preview: nestedPreview,
            folderPath: opts.folderPath,
            mode: 'formatted',
            objectUrls: nestedObjectUrls,
            isDestroyed,
            onOpenExternal: opts.onOpenExternal,
            onReveal: opts.onReveal
          })
          return nested.destroy
        },
        isDestroyed
      })
    }

    case 'csv': {
      if (rawMode) {
        const { grid } = renderCodePreviewGrid(filePath, preview.text)
        body.replaceChildren(grid)
        return {}
      }
      renderWorkspaceCsvViewer(body, {
        text: preview.text,
        defaultDelimiter: /\.tsv$/iu.test(filePath) ? '\t' : 'auto',
        truncated: preview.truncated,
        size: preview.size,
        nextOffsetBytes: preview.nextOffsetBytes,
        readTextChunk: opts.readTextChunk,
        onSaveText: opts.onSaveText,
        onDirtyChange: opts.onDirtyChange
      })
      return {}
    }

    case 'text': {
      if (!rawMode && !preview.truncated) {
        if (/\.(?:csv|tsv)$/iu.test(filePath)) {
          renderWorkspaceCsvViewer(body, {
            text: preview.text,
            defaultDelimiter: /\.tsv$/iu.test(filePath) ? '\t' : 'auto',
            size: preview.size,
            onSaveText: opts.onSaveText,
            onDirtyChange: opts.onDirtyChange
          })
          return {}
        }
        if (/\.ipynb$/iu.test(filePath)) {
          renderWorkspaceNotebookViewer(body, {
            text: preview.text,
            objectUrls,
            onSaveText: opts.onSaveText,
            onDirtyChange: opts.onDirtyChange
          })
          return {}
        }
        if (/\.svg$/iu.test(filePath)) {
          renderWorkspaceSvgViewer(body, {
            text: preview.text,
            objectUrls
          })
          return {}
        }
        if (/\.(?:md|mdx|markdown)$/iu.test(filePath)) {
          const mdWrap = document.createElement('div')
          mdWrap.className = 'ws-markdown-preview chat-reply-copy'
          mdWrap.addEventListener('click', handleMarkdownClick)
          mdWrap.replaceChildren(renderMarkdown(preview.text))
          body.replaceChildren(mdWrap)
          return {}
        }
      }

      if (preview.truncated) {
        renderChunkedTextViewer(body, {
          filePath,
          text: preview.text,
          size: preview.size,
          nextOffsetBytes: preview.nextOffsetBytes,
          readTextChunk: opts.readTextChunk
        })
        return {}
      }

      const { grid } = renderCodePreviewGrid(filePath, preview.text)
      body.replaceChildren(grid)
      return {}
    }

    case 'binary':
    case 'too-large':
      renderUnsupportedState(body, preview, opts)
      return {}
  }
}
