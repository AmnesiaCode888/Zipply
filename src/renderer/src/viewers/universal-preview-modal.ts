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
import { formatByteSize } from '../services/workspaceContext'
import { renderPathBadgeIcon } from './code-preview-helpers'
import { isFormattedPreviewCapable, renderPreviewContent } from './preview-router'

export interface UniversalPreviewModalOptions {
  ownerDocument?: Document
  title: string
  filePath?: string
  folderPath?: string
  preview?: WorkspaceFilePreview
  loadPreview?: () => Promise<WorkspaceFilesResult<WorkspaceFilePreview>>
  querySpreadsheet?: (req: SpreadsheetQueryRequest) => Promise<WorkspaceFilesResult<SpreadsheetPageData>>
  querySqlite?: (req: SqliteQueryRequest) => Promise<WorkspaceFilesResult<SqliteQueryResult>>
  readArchiveEntry?: (entryPath: string) => Promise<WorkspaceFilesResult<WorkspaceFilePreview>>
  readTextChunk?: (req: TextChunkQueryRequest) => Promise<WorkspaceFilesResult<TextChunkQueryResult>>
  onOpenExternal?: () => void
  onReveal?: () => void
}

const activeClose = new WeakMap<Document, () => void>()

/**
 * Opens a full-viewport `.media-lightbox.doc-lightbox` modal for any `WorkspaceFilePreview`
 * (used for chat attachments, file chips, and workspace/demo previews).
 */
export function openUniversalPreviewModal(opts: UniversalPreviewModalOptions): { close: () => void } {
  const document = opts.ownerDocument ?? window.document
  activeClose.get(document)?.()

  const effectivePath = opts.filePath || opts.title
  let destroyed = false
  let mode: 'formatted' | 'raw' = 'formatted'
  let currentPreview: WorkspaceFilePreview | null = opts.preview ?? null
  let childDestroy: (() => void) | undefined
  const objectUrls: string[] = []

  const revokeObjectUrls = (): void => {
    while (objectUrls.length > 0) {
      const url = objectUrls.pop()
      if (url) URL.revokeObjectURL(url)
    }
  }

  const cleanupRender = (): void => {
    if (childDestroy) {
      try {
        childDestroy()
      } catch {
        // ignore child viewer cleanup errors
      }
      childDestroy = undefined
    }
    revokeObjectUrls()
  }

  const dialog = document.createElement('dialog')
  dialog.className = 'media-lightbox doc-lightbox'
  dialog.setAttribute('aria-label', `Просмотр файла: ${opts.title}`)

  const topBar = document.createElement('header')
  topBar.className = 'media-lightbox-bar doc-lightbox-bar'

  const info = document.createElement('div')
  info.className = 'media-lightbox-info doc-lightbox-info'

  const badge = renderPathBadgeIcon(effectivePath)
  badge.classList.add('doc-lightbox-icon')

  const titleEl = document.createElement('span')
  titleEl.className = 'media-lightbox-title'
  titleEl.textContent = opts.title
  titleEl.title = effectivePath

  const metaEl = document.createElement('span')
  metaEl.className = 'media-lightbox-meta'
  metaEl.hidden = true

  info.append(badge, titleEl, metaEl)

  const controls = document.createElement('div')
  controls.className = 'media-lightbox-controls doc-lightbox-controls'

  const modeSwitch = document.createElement('div')
  modeSwitch.className = 'ws-segmented doc-lightbox-mode-switch'
  modeSwitch.role = 'group'
  modeSwitch.ariaLabel = 'Режим предпросмотра'
  modeSwitch.hidden = true

  const formattedBtn = document.createElement('button')
  formattedBtn.type = 'button'
  formattedBtn.className = 'ws-segmented-btn'
  formattedBtn.textContent = 'Формат'
  formattedBtn.ariaPressed = 'true'

  const rawBtn = document.createElement('button')
  rawBtn.type = 'button'
  rawBtn.className = 'ws-segmented-btn'
  rawBtn.textContent = 'Raw'
  rawBtn.ariaPressed = 'false'

  modeSwitch.append(formattedBtn, rawBtn)
  controls.append(modeSwitch)

  if (opts.onOpenExternal) {
    const extBtn = document.createElement('button')
    extBtn.type = 'button'
    extBtn.className = 'media-lightbox-btn doc-lightbox-action-btn'
    extBtn.title = extBtn.ariaLabel = 'Открыть в программе ОС'
    extBtn.append(controlIcon('arrow-right'), extBtn.title)
    extBtn.addEventListener('click', opts.onOpenExternal)
    controls.append(extBtn)
  }

  if (opts.onReveal) {
    const revealBtn = document.createElement('button')
    revealBtn.type = 'button'
    revealBtn.className = 'media-lightbox-btn doc-lightbox-action-btn'
    revealBtn.title = revealBtn.ariaLabel = 'Показать в папке'
    revealBtn.append(controlIcon('folder'), revealBtn.title)
    revealBtn.addEventListener('click', opts.onReveal)
    controls.append(revealBtn)
  }

  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'media-lightbox-btn doc-lightbox-close-btn'
  closeBtn.append(controlIcon('close'))
  closeBtn.title = 'Закрыть (Esc)'
  closeBtn.ariaLabel = 'Закрыть'
  controls.append(closeBtn)

  topBar.append(info, controls)

  const body = document.createElement('div')
  body.className = 'doc-lightbox-body zipply-scroll'

  dialog.append(topBar, body)
  document.body.append(dialog)

  const close = (): void => {
    if (destroyed) return
    destroyed = true
    cleanupRender()
    if (dialog.open) dialog.close()
    dialog.remove()
    if (activeClose.get(document) === close) activeClose.delete(document)
    document.defaultView?.removeEventListener('pagehide', close)
  }
  activeClose.set(document, close)
  document.defaultView?.addEventListener('pagehide', close, { once: true })

  const syncModeButtons = (): void => {
    const capable = currentPreview ? isFormattedPreviewCapable(effectivePath, currentPreview) : false
    modeSwitch.hidden = !capable
    formattedBtn.ariaPressed = String(mode === 'formatted')
    rawBtn.ariaPressed = String(mode === 'raw')
  }

  const renderCurrentPreview = (): void => {
    if (destroyed || !currentPreview) return
    cleanupRender()

    if ('size' in currentPreview && typeof currentPreview.size === 'number') {
      metaEl.textContent = formatByteSize(currentPreview.size)
      metaEl.hidden = false
    } else {
      metaEl.hidden = true
    }

    syncModeButtons()
    const result = renderPreviewContent(body, {
      filePath: effectivePath,
      preview: currentPreview,
      folderPath: opts.folderPath,
      mode,
      objectUrls,
      isDestroyed: () => destroyed,
      querySpreadsheet: opts.querySpreadsheet,
      querySqlite: opts.querySqlite,
      readArchiveEntry: opts.readArchiveEntry,
      readTextChunk: opts.readTextChunk,
      onOpenExternal: opts.onOpenExternal,
      onReveal: opts.onReveal
    })
    childDestroy = result.destroy
  }

  formattedBtn.addEventListener('click', () => {
    if (mode === 'formatted') return
    mode = 'formatted'
    renderCurrentPreview()
  })

  rawBtn.addEventListener('click', () => {
    if (mode === 'raw') return
    mode = 'raw'
    renderCurrentPreview()
  })

  closeBtn.addEventListener('click', close)

  dialog.addEventListener('cancel', (event) => {
    event.preventDefault()
    close()
  })

  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) {
      close()
    }
  })

  dialog.showModal()

  if (currentPreview) {
    renderCurrentPreview()
  } else if (opts.loadPreview) {
    const loading = document.createElement('div')
    loading.className = 'ws-empty-state doc-lightbox-loading'
    loading.textContent = 'Загрузка предпросмотра…'
    body.replaceChildren(loading)

    void opts.loadPreview().then(
      (res) => {
        if (destroyed) return
        if (res.error || !res.data) {
          const errEl = document.createElement('div')
          errEl.className = 'ws-empty-state'
          errEl.textContent = res.error || 'Не удалось загрузить предпросмотр.'
          body.replaceChildren(errEl)
          return
        }
        currentPreview = res.data
        renderCurrentPreview()
      },
      (err: unknown) => {
        if (destroyed) return
        const errEl = document.createElement('div')
        errEl.className = 'ws-empty-state'
        errEl.textContent = err instanceof Error ? err.message : 'Не удалось загрузить предпросмотр.'
        body.replaceChildren(errEl)
      }
    )
  } else {
    const empty = document.createElement('div')
    empty.className = 'ws-empty-state'
    empty.textContent = 'Предпросмотр недоступен.'
    body.replaceChildren(empty)
  }

  return { close }
}
