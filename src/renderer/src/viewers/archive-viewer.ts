import { controlIcon } from '../control-icon'
import type {
  ArchiveEntryInfo,
  WorkspaceFilePreview,
  WorkspaceFilesResult
} from '../../../shared/workspaceFiles'
import { formatByteSize } from '../services/workspaceContext'
import { renderPathBadgeIcon } from './code-preview-helpers'

type ArchivePreviewData = Extract<WorkspaceFilePreview, { kind: 'archive' }>

function formatCompressionSummary(data: ArchivePreviewData): string {
  if (data.totalUncompressed <= 0) {
    return `${data.totalEntries} файлов · ${formatByteSize(data.size)}`
  }
  const ratio = Math.max(0, Math.round((1 - data.size / data.totalUncompressed) * 100))
  return `${data.totalEntries} файлов · ${formatByteSize(data.totalUncompressed)} · сжатие ${ratio}%`
}

/**
 * Renders a ZIP archive explorer with search, sorted entries, and inline nested preview without disk extraction.
 */
export function renderWorkspaceArchiveViewer(
  body: HTMLElement,
  opts: {
    data: ArchivePreviewData
    onPreviewEntry: (entryPath: string) => Promise<WorkspaceFilesResult<WorkspaceFilePreview>>
    renderNestedPreview: (
      host: HTMLElement,
      preview: WorkspaceFilePreview,
      entryName: string,
      entryPath: string,
      objectUrls: string[]
    ) => (() => void) | void
    isDestroyed: () => boolean
  }
): { destroy: () => void } {
  const { data, onPreviewEntry, renderNestedPreview, isDestroyed } = opts
  let destroyed = false
  let requestToken = 0
  let nestedCleanup: (() => void) | null = null
  const nestedObjectUrls: string[] = []

  const cleanupNested = (): void => {
    requestToken++
    if (nestedCleanup) {
      try {
        nestedCleanup()
      } catch {
        // ignore nested cleanup errors
      }
      nestedCleanup = null
    }
    while (nestedObjectUrls.length > 0) {
      const url = nestedObjectUrls.pop()
      if (url) URL.revokeObjectURL(url)
    }
  }

  const root = document.createElement('div')
  root.className = 'ws-zip-viewer'

  const bar = document.createElement('div')
  bar.className = 'ws-zip-bar'

  const searchInput = document.createElement('input')
  searchInput.type = 'search'
  searchInput.className = 'ws-filter-input ws-zip-search'
  searchInput.placeholder = 'Поиск в архиве...'
  searchInput.ariaLabel = 'Поиск в архиве'

  const summary = document.createElement('span')
  summary.className = 'ws-zip-summary'
  summary.textContent = formatCompressionSummary(data)

  bar.append(searchInput, summary)
  root.append(bar)

  let truncatedNotice: HTMLDivElement | null = null
  if (data.truncated) {
    truncatedNotice = document.createElement('div')
    truncatedNotice.className = 'ws-viewer-notice'
    truncatedNotice.textContent = `Показаны первые ${data.entries.length} из ${data.totalEntries} записей`
    root.append(truncatedNotice)
  }

  const listEl = document.createElement('div')
  listEl.className = 'ws-zip-list zipply-scroll'
  root.append(listEl)

  const nestedPane = document.createElement('div')
  nestedPane.className = 'ws-zip-nested'
  nestedPane.hidden = true

  const nestedBar = document.createElement('div')
  nestedBar.className = 'ws-zip-nested-bar'

  const backBtn = document.createElement('button')
  backBtn.type = 'button'
  backBtn.className = 'ws-btn ws-btn-ghost ws-zip-back-btn'
  backBtn.append(controlIcon('arrow-left'), 'Назад к архиву')

  const nestedPath = document.createElement('span')
  nestedPath.className = 'ws-zip-nested-path'

  nestedBar.append(backBtn, nestedPath)

  const nestedHost = document.createElement('div')
  nestedHost.className = 'ws-zip-nested-body'

  nestedPane.append(nestedBar, nestedHost)
  root.append(nestedPane)
  body.replaceChildren(root)

  const sortedEntries = [...data.entries].sort((a, b) => {
    if (a.dir !== b.dir) return a.dir ? -1 : 1
    return a.path.localeCompare(b.path, undefined, { sensitivity: 'base' })
  })

  const showListView = (): void => {
    cleanupNested()
    nestedHost.replaceChildren()
    nestedPane.hidden = true
    bar.hidden = false
    if (truncatedNotice) truncatedNotice.hidden = false
    listEl.hidden = false
  }

  const openEntryPreview = async (entry: ArchiveEntryInfo): Promise<void> => {
    cleanupNested()
    const token = ++requestToken
    bar.hidden = true
    if (truncatedNotice) truncatedNotice.hidden = true
    listEl.hidden = true
    nestedPane.hidden = false
    nestedPath.textContent = entry.path
    nestedPath.title = entry.path

    const loading = document.createElement('div')
    loading.className = 'ws-viewer-empty'
    loading.textContent = 'Загрузка файла из архива...'
    nestedHost.replaceChildren(loading)

    const res = await onPreviewEntry(entry.path)
    if (destroyed || isDestroyed() || token !== requestToken) return

    if (res.error || !res.data) {
      const errNotice = document.createElement('div')
      errNotice.className = 'ws-viewer-notice'
      errNotice.textContent = res.error || 'Не удалось прочитать файл из архива'
      nestedHost.replaceChildren(errNotice)
      return
    }

    nestedHost.replaceChildren()
    const cleanup = renderNestedPreview(
      nestedHost,
      res.data,
      entry.name,
      entry.path,
      nestedObjectUrls
    )
    if (typeof cleanup === 'function') {
      nestedCleanup = cleanup
    }
  }

  const renderEntries = (query: string): void => {
    const q = query.trim().toLowerCase()
    const filtered = q
      ? sortedEntries.filter(entry => entry.path.toLowerCase().includes(q))
      : sortedEntries

    if (filtered.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'ws-viewer-empty'
      empty.textContent = q ? 'Ничего не найдено' : 'Архив пуст'
      listEl.replaceChildren(empty)
      return
    }

    const frag = document.createDocumentFragment()
    for (const entry of filtered) {
      const row = document.createElement(entry.dir ? 'div' : 'button')
      row.className = entry.dir ? 'ws-zip-row is-dir' : 'ws-zip-row'
      if (row instanceof HTMLButtonElement) {
        row.type = 'button'
        row.addEventListener('click', () => {
          void openEntryPreview(entry)
        })
      }

      const icon = renderPathBadgeIcon(
        entry.dir ? `${entry.name}/` : entry.name,
        entry.dir ? 'icon-folder' : 'icon-document'
      )

      const pathEl = document.createElement('span')
      pathEl.className = 'ws-zip-path'
      pathEl.textContent = entry.path
      pathEl.title = entry.path

      const sizeEl = document.createElement('span')
      sizeEl.className = 'ws-zip-sizes'
      if (entry.dir) {
        sizeEl.textContent = 'Папка'
      } else if (entry.compressedSize > 0 && entry.compressedSize !== entry.size) {
        sizeEl.textContent = `${formatByteSize(entry.size)} (${formatByteSize(entry.compressedSize)})`
      } else {
        sizeEl.textContent = formatByteSize(entry.size)
      }

      row.append(icon, pathEl, sizeEl)
      frag.append(row)
    }
    listEl.replaceChildren(frag)
  }

  searchInput.addEventListener('input', () => renderEntries(searchInput.value))
  backBtn.addEventListener('click', showListView)
  renderEntries('')

  return {
    destroy: () => {
      destroyed = true
      cleanupNested()
    }
  }
}
