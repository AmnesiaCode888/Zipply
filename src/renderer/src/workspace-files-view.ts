import type { CodeContextSearchHitDto } from '../../shared/codeContext'
import type { ChangeStatus } from '../../shared/workspaceChanges'
import type { WorkspaceFileEntry } from '../../shared/workspaceFiles'
import { showContextMenu, type ContextMenuEntry } from './context-menu'
import {
  consumePendingOpenWorkspaceFile,
  consumePendingOpenWorkspaceSmartSearch,
  getActiveWorkspaceContext,
  normalizeToWorkspaceRelative,
  subscribeOpenWorkspaceFile,
  subscribeOpenWorkspaceSmartSearch,
  subscribeWorkspaceContext,
  type WorkspaceOpenFileRequest
} from './services/workspaceContext'
import { getLiveFileStream, listLiveFileStreams, subscribeLiveFileStreams } from './services/liveFileStreams'
import {
  ensureUserPromptPathLoaded,
  isUserPromptFilePath,
  looksLikeUserPromptFilePath
} from './services/settingsService'
import { mountWorkspaceChangesView, type WorkspaceChangesViewHandle } from './workspace-changes-view'
import { mountWorkspaceFileViewer, renderPathBadgeIcon, type MountedViewHandle } from './workspace-diff-view'

type FilesSubTab = 'tree' | 'changes'

type PendingInlinePrompt =
  | { kind: 'create_file'; parentDir: string }
  | { kind: 'create_dir'; parentDir: string }
  | { kind: 'rename'; entry: WorkspaceFileEntry }
  | { kind: 'delete'; entry: WorkspaceFileEntry }

const TREE_CHANGE_LETTER: Record<ChangeStatus, string> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  untracked: 'U',
  conflicted: '!'
}

function normalizeRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '')
}

function parentRel(p: string): string {
  const norm = normalizeRel(p)
  const idx = norm.lastIndexOf('/')
  return idx === -1 ? '' : norm.slice(0, idx)
}

function isAbsoluteFilePath(p: string): boolean {
  return /^(?:[a-zA-Z]:[\\/]|\/)/.test(p.trim())
}

const SEARCH_SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', '__pycache__', 'dist', 'build', '.next'])
const MAX_SEARCH_SCAN_DIRS = 200

export function mountWorkspaceFilesView(container: HTMLElement): MountedViewHandle {
  let destroyed = false
  let context = getActiveWorkspaceContext()
  let activeSubTab: FilesSubTab = 'tree'
  let filterText = ''
  let smartSearchMode = false
  let smartSearchLoading = false
  let smartSearchHits: CodeContextSearchHitDto[] = []
  let smartSearchUsedVectors = false
  let smartSearchSeq = 0
  let smartSearchTimer: number | undefined
  let openFilePath: string | null = null
  let openFileDisplayName: string | undefined
  let openFileExternalToken: string | undefined
  let openFileEditMode = false
  let renderedViewerKey: string | null = null
  let changesCount = 0
  let inlinePrompt: PendingInlinePrompt | null = null
  let renderedPromptKey = ''
  let promptSequence = 0
  let activePromptId = 0
  let actionError = ''
  let promptBusy = false

  const expandedDirs = new Set<string>()
  const dirCache = new Map<string, WorkspaceFileEntry[]>()
  const scannedDirs = new Set<string>()
  const statusByPath = new Map<string, ChangeStatus>()
  let treeError = ''
  let watchedFolder: string | undefined
  let refreshTimer: number | undefined
  let overlaySeq = 0
  let treeSeq = 0
  let scanSeq = 0
  let pointerPressedInTree = false
  let deferredTreeRender = false
  let savedTreeScrollTop = 0
  let fileViewerHandle: MountedViewHandle | null = null
  let changesViewHandle: WorkspaceChangesViewHandle | null = null

  const root = document.createElement('div')
  root.className = 'ws-files'
  container.replaceChildren(root)

  const syncWatches = (folderPath?: string): void => {
    const clean = folderPath?.trim() || undefined
    if (watchedFolder === clean) return
    if (watchedFolder) {
      window.api?.workspace?.unwatch?.(watchedFolder)
      window.api?.changes?.unwatch?.(watchedFolder)
    }
    watchedFolder = clean
    if (watchedFolder) {
      window.api?.workspace?.watch?.(watchedFolder)
      window.api?.changes?.watch?.(watchedFolder)
    }
  }

  const expandAncestors = (relPath: string): string[] => {
    const parts = normalizeRel(relPath).split('/').filter(Boolean)
    const added: string[] = []
    let acc = ''
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i]
      if (!expandedDirs.has(acc)) added.push(acc)
      expandedDirs.add(acc)
    }
    return added
  }

  const teardownViewer = (): void => {
    fileViewerHandle?.destroy()
    fileViewerHandle = null
    renderedViewerKey = null
  }

  const teardownChanges = (): void => {
    changesViewHandle?.destroy()
    changesViewHandle = null
  }

  const loadDirectory = async (relDir: string): Promise<void> => {
    const folderPath = context.folderPath
    if (!folderPath || !window.api?.workspace?.listFiles) return
    const generation = treeSeq
    const res = await window.api.workspace.listFiles(folderPath, relDir)
    if (destroyed || context.folderPath !== folderPath || generation !== treeSeq) return
    if (res.error) {
      if (relDir === '.') treeError = res.error
      return
    }
    treeError = ''
    dirCache.set(relDir, res.data || [])
    scannedDirs.add(relDir)
  }

  const ensureSearchScan = async (): Promise<void> => {
    const folderPath = context.folderPath
    if (!folderPath || !window.api?.workspace?.listFiles || !filterText.trim()) return
    const seq = ++scanSeq
    if (!dirCache.has('.')) await loadDirectory('.')
    if (destroyed || seq !== scanSeq || context.folderPath !== folderPath || !filterText.trim()) return

    const queue: string[] = ['.']
    const visited = new Set<string>()
    let count = 0
    while (queue.length > 0 && count < MAX_SEARCH_SCAN_DIRS) {
      if (destroyed || seq !== scanSeq || context.folderPath !== folderPath || !filterText.trim()) return
      const dir = queue.shift()!
      if (visited.has(dir)) continue
      visited.add(dir)

      if (!scannedDirs.has(dir)) {
        await loadDirectory(dir)
        count++
        if (destroyed || seq !== scanSeq || context.folderPath !== folderPath) return
        if (activeSubTab === 'tree') renderTreePane()
      }
      const entries = dirCache.get(dir) || []
      for (const entry of entries) {
        if (entry.kind !== 'directory') continue
        if (SEARCH_SKIP_DIRS.has(entry.name)) continue
        const norm = normalizeRel(entry.path)
        if (!visited.has(norm)) queue.push(norm)
      }
    }
  }

  const refreshChangesOverlay = async (reqFolder?: string): Promise<void> => {
    const folderPath = reqFolder ?? context.folderPath
    const sessionId = context.sessionId
    const seq = ++overlaySeq
    if (!folderPath || !window.api?.changes) {
      statusByPath.clear()
      changesCount = 0
      syncSubTabBadge()
      return
    }
    try {
      const res = await window.api.changes.getSummary(sessionId, folderPath, false)
      if (destroyed || seq !== overlaySeq || context.sessionId !== sessionId || context.folderPath !== folderPath) return
      statusByPath.clear()
      if (res.data) {
        changesCount = res.data.totals.files
        for (const entry of res.data.entries) {
          const norm = normalizeRel(entry.path)
          if (!statusByPath.has(norm)) statusByPath.set(norm, entry.status)
        }
      } else {
        changesCount = 0
      }
      syncSubTabBadge()
      if (activeSubTab === 'tree') renderTreePane()
    } catch {
      // ignore background overlay failure
    }
  }

  const refreshTree = async (): Promise<void> => {
    const req = ++treeSeq
    scannedDirs.clear()
    const folderPath = context.folderPath
    if (!folderPath) {
      dirCache.clear()
      treeError = ''
      renderBody()
      return
    }
    const dirsToLoad = ['.', ...Array.from(expandedDirs)]
    await Promise.all(dirsToLoad.map(d => loadDirectory(d)))
    if (destroyed || req !== treeSeq) return
    renderBody()
    if (filterText.trim()) void ensureSearchScan()
  }

  const scheduleRefresh = (): void => {
    if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
    refreshTimer = window.setTimeout(() => {
      refreshTimer = undefined
      void refreshTree()
    }, 150)
  }

  // Header shell
  const subHeader = document.createElement('div')
  subHeader.className = 'ws-subtabs-bar'

  const switcher = document.createElement('div')
  switcher.className = 'ws-segmented'
  switcher.role = 'group'
  switcher.ariaLabel = 'Раздел вкладки Файлы'

  const treeTabBtn = document.createElement('button')
  treeTabBtn.type = 'button'
  treeTabBtn.className = 'ws-segmented-btn'
  treeTabBtn.textContent = 'Файлы'

  const changesTabBtn = document.createElement('button')
  changesTabBtn.type = 'button'
  changesTabBtn.className = 'ws-segmented-btn'
  const changesLabel = document.createElement('span')
  changesLabel.textContent = 'Изменения'
  const changesBadge = document.createElement('span')
  changesBadge.className = 'ws-count-badge'
  changesBadge.hidden = true
  changesTabBtn.append(changesLabel, changesBadge)

  switcher.append(treeTabBtn, changesTabBtn)

  const headerTools = document.createElement('div')
  headerTools.className = 'ws-subtabs-tools'

  const newFileBtn = document.createElement('button')
  newFileBtn.type = 'button'
  newFileBtn.className = 'ws-icon-btn ws-tree-create-btn'
  newFileBtn.title = 'Создать файл'
  newFileBtn.ariaLabel = 'Создать файл'
  const newFileIcon = document.createElement('span')
  newFileIcon.className = 'ui-icon pack-icon icon-new-file'
  newFileIcon.ariaHidden = 'true'
  newFileBtn.append(newFileIcon)

  const newDirBtn = document.createElement('button')
  newDirBtn.type = 'button'
  newDirBtn.className = 'ws-icon-btn ws-tree-create-btn'
  newDirBtn.title = 'Создать папку'
  newDirBtn.ariaLabel = 'Создать папку'
  const newDirIcon = document.createElement('span')
  newDirIcon.className = 'ui-icon pack-icon icon-new-folder'
  newDirIcon.ariaHidden = 'true'
  newDirBtn.append(newDirIcon)

  const refreshBtn = document.createElement('button')
  refreshBtn.type = 'button'
  refreshBtn.className = 'ws-icon-btn'
  refreshBtn.title = 'Обновить'
  refreshBtn.ariaLabel = 'Обновить'
  refreshBtn.textContent = '↻'

  const openExternalBtn = document.createElement('button')
  openExternalBtn.type = 'button'
  openExternalBtn.className = 'ws-icon-btn'
  openExternalBtn.title = 'Открыть файл…'
  openExternalBtn.ariaLabel = 'Открыть файл…'
  const openExternalIcon = document.createElement('span')
  openExternalIcon.className = 'ui-icon pack-icon icon-preview'
  openExternalIcon.ariaHidden = 'true'
  openExternalBtn.append(openExternalIcon)
  openExternalBtn.hidden = !window.api?.workspace?.pickAndOpenExternalFile

  const openFolderBtn = document.createElement('button')
  openFolderBtn.type = 'button'
  openFolderBtn.className = 'ws-icon-btn'
  openFolderBtn.title = 'Открыть папку'
  openFolderBtn.ariaLabel = 'Открыть папку'
  const openFolderIcon = document.createElement('span')
  openFolderIcon.className = 'ui-icon pack-icon icon-folder'
  openFolderIcon.ariaHidden = 'true'
  openFolderBtn.append(openFolderIcon)

  headerTools.append(openExternalBtn, refreshBtn, openFolderBtn)
  subHeader.append(switcher, headerTools)

  const contentHost = document.createElement('div')
  contentHost.className = 'ws-files-content'

  const viewerPane = document.createElement('div')
  viewerPane.className = 'ws-files-viewer-pane'
  viewerPane.hidden = true

  const treePane = document.createElement('div')
  treePane.className = 'ws-files-tree-pane'

  const treeTools = document.createElement('div')
  treeTools.className = 'ws-tree-tools'

  const searchField = document.createElement('div')
  searchField.className = 'ws-search-field'
  const searchIcon = document.createElement('span')
  searchIcon.className = 'ui-icon pack-icon icon-search ws-search-icon'
  searchIcon.ariaHidden = 'true'
  const filterInput = document.createElement('input')
  filterInput.type = 'search'
  filterInput.className = 'ws-tree-search-input'
  filterInput.placeholder = 'Поиск файлов…'
  filterInput.ariaLabel = 'Фильтр файлов по имени'
  const clearFilterBtn = document.createElement('button')
  clearFilterBtn.type = 'button'
  clearFilterBtn.className = 'ws-search-clear'
  clearFilterBtn.title = 'Очистить поиск'
  clearFilterBtn.ariaLabel = 'Очистить поиск'
  const clearFilterIcon = document.createElement('span')
  clearFilterIcon.className = 'ui-icon pack-icon icon-close'
  clearFilterIcon.ariaHidden = 'true'
  clearFilterBtn.append(clearFilterIcon)
  clearFilterBtn.hidden = true

  const smartModeBtn = document.createElement('button')
  smartModeBtn.type = 'button'
  smartModeBtn.className = 'ws-search-mode-btn'
  smartModeBtn.title = 'Умный поиск по коду (смысл, символы, связи)'
  smartModeBtn.ariaLabel = 'Умный поиск по коду'
  smartModeBtn.setAttribute('aria-pressed', 'false')
  smartModeBtn.hidden = typeof window.api?.codeContext?.search !== 'function'
  const smartModeIcon = document.createElement('span')
  smartModeIcon.className = 'ui-icon pack-icon icon-context'
  smartModeIcon.ariaHidden = 'true'
  smartModeBtn.append(smartModeIcon)

  const runSmartSearch = async (query: string): Promise<void> => {
    const clean = query.trim()
    const folder = context.folderPath
    const api = window.api?.codeContext
    if (!clean || !folder || !api) {
      smartSearchHits = []
      smartSearchLoading = false
      renderTreePane(true)
      return
    }
    const seq = ++smartSearchSeq
    smartSearchLoading = true
    renderTreePane(true)
    try {
      const res = await api.search(folder, clean, { limit: 12, includeGraph: true })
      if (destroyed || seq !== smartSearchSeq) return
      smartSearchHits = res.hits
      smartSearchUsedVectors = res.usedVectors
    } catch {
      if (destroyed || seq !== smartSearchSeq) return
      smartSearchHits = []
    } finally {
      if (!destroyed && seq === smartSearchSeq) {
        smartSearchLoading = false
        renderTreePane(true)
      }
    }
  }

  const applyFilterValue = (next: string): void => {
    filterText = next
    clearFilterBtn.hidden = !filterText
    if (smartSearchMode) {
      if (smartSearchTimer !== undefined) window.clearTimeout(smartSearchTimer)
      if (!filterText.trim()) {
        smartSearchSeq++
        smartSearchHits = []
        smartSearchLoading = false
        renderTreePane(true)
        return
      }
      smartSearchTimer = window.setTimeout(() => {
        smartSearchTimer = undefined
        void runSmartSearch(filterText)
      }, 220)
      return
    }
    renderTreePane()
    if (filterText.trim()) void ensureSearchScan()
  }

  smartModeBtn.addEventListener('click', () => {
    smartSearchMode = !smartSearchMode
    smartModeBtn.setAttribute('aria-pressed', String(smartSearchMode))
    filterInput.placeholder = smartSearchMode ? 'Умный поиск по коду…' : 'Поиск файлов…'
    if (smartSearchTimer !== undefined) window.clearTimeout(smartSearchTimer)
    if (smartSearchMode) {
      if (filterText.trim()) void runSmartSearch(filterText)
      else renderTreePane(true)
    } else {
      smartSearchSeq++
      smartSearchHits = []
      smartSearchLoading = false
      renderTreePane(true)
      if (filterText.trim()) void ensureSearchScan()
    }
    filterInput.focus()
  })

  filterInput.addEventListener('input', () => applyFilterValue(filterInput.value))
  filterInput.addEventListener('keydown', event => {
    if (event.key === 'Enter' && smartSearchMode && filterText.trim()) {
      event.preventDefault()
      if (smartSearchTimer !== undefined) window.clearTimeout(smartSearchTimer)
      void runSmartSearch(filterText)
      return
    }
    if (event.key === 'Escape' && filterInput.value) {
      event.preventDefault()
      filterInput.value = ''
      applyFilterValue('')
    }
  })
  clearFilterBtn.addEventListener('click', () => {
    filterInput.value = ''
    applyFilterValue('')
    filterInput.focus()
  })

  searchField.append(searchIcon, filterInput, clearFilterBtn, smartModeBtn)

  const treeCreateActions = document.createElement('div')
  treeCreateActions.className = 'ws-tree-create-actions'
  treeCreateActions.append(newFileBtn, newDirBtn)

  treeTools.append(searchField, treeCreateActions)

  const promptHost = document.createElement('div')
  promptHost.className = 'ws-prompt-host'
  promptHost.hidden = true

  const treeScrollHost = document.createElement('div')
  treeScrollHost.className = 'ws-tree-host'

  treePane.append(treeTools, promptHost, treeScrollHost)

  const changesHost = document.createElement('div')
  changesHost.className = 'ws-changes-host'
  changesHost.hidden = true

  contentHost.append(viewerPane, treePane, changesHost)
  root.append(subHeader, contentHost)

  const syncSubTabBadge = (): void => {
    changesBadge.hidden = changesCount === 0
    changesBadge.textContent = String(changesCount)
  }

  const syncSubTabsUi = (): void => {
    treeTabBtn.ariaPressed = String(activeSubTab === 'tree')
    changesTabBtn.ariaPressed = String(activeSubTab === 'changes')
    const hasFolder = Boolean(context.folderPath)
    const inTree = activeSubTab === 'tree'
    newFileBtn.hidden = !hasFolder || !window.api?.workspace?.createFile
    newDirBtn.hidden = !hasFolder || !window.api?.workspace?.createDir
    treeTools.hidden = !inTree || !hasFolder
    openFolderBtn.disabled = !hasFolder
    contentHost.dataset.hasOpenFile = String(inTree && Boolean(openFilePath))
  }

  const openFile = (target: string | WorkspaceOpenFileRequest, startInEditMode = false): void => {
    const req = typeof target === 'string' ? { filePath: target } : target
    const relPath = req.externalToken ? req.filePath.trim() : normalizeToWorkspaceRelative(req.filePath, context.folderPath)
    if (!relPath) return
    openFilePath = relPath
    openFileDisplayName = req.displayName?.trim() || undefined
    openFileExternalToken = req.externalToken?.trim() || undefined
    openFileEditMode = startInEditMode
    activeSubTab = 'tree'
    if (!openFileExternalToken) {
      if (!isAbsoluteFilePath(relPath)) {
        const newlyExpanded = expandAncestors(relPath)
        if (newlyExpanded.length > 0 && context.folderPath) {
          void Promise.all(newlyExpanded.map(d => loadDirectory(d))).then(() => {
            if (!destroyed && activeSubTab === 'tree') renderTreePane()
          })
        }
      } else if (looksLikeUserPromptFilePath(relPath) && !isUserPromptFilePath(relPath)) {
        void ensureUserPromptPathLoaded().then(() => {
          if (!destroyed && activeSubTab === 'tree') renderBody()
        })
      }
    }
    renderBody()
  }

  const closeFile = (): void => {
    openFilePath = null
    openFileDisplayName = undefined
    openFileExternalToken = undefined
    openFileEditMode = false
    teardownViewer()
    renderBody()
  }

  const startPrompt = (prompt: PendingInlinePrompt): void => {
    actionError = ''
    inlinePrompt = prompt
    activePromptId = ++promptSequence
    activeSubTab = 'tree'
    renderPromptBar()
  }

  const cancelPrompt = (): void => {
    inlinePrompt = null
    activePromptId = 0
    actionError = ''
    renderPromptBar()
  }

  const runPromptSubmit = async (value: string, inputEl?: HTMLInputElement): Promise<void> => {
    const folderPath = context.folderPath
    const prompt = inlinePrompt
    if (!folderPath || !prompt || promptBusy) return
    const trimmed = value.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (!trimmed) {
      inputEl?.focus({ preventScroll: true })
      return
    }

    actionError = ''
    promptBusy = true
    try {
      if (prompt.kind === 'create_file') {
        const target = prompt.parentDir ? `${prompt.parentDir}/${trimmed}` : trimmed
        const res = await window.api.workspace.createFile!(folderPath, target, '')
        if (destroyed) return
        if (res.error || !res.data) {
          actionError = res.error || 'Не удалось создать файл.'
          renderPromptBar()
          return
        }
        inlinePrompt = null
        activePromptId = 0
        renderPromptBar()
        await refreshTree()
        openFile(res.data, true)
        return
      }
      if (prompt.kind === 'create_dir') {
        const target = prompt.parentDir ? `${prompt.parentDir}/${trimmed}` : trimmed
        const res = await window.api.workspace.createDir!(folderPath, target)
        if (destroyed) return
        if (res.error || !res.data) {
          actionError = res.error || 'Не удалось создать папку.'
          renderPromptBar()
          return
        }
        expandedDirs.add(normalizeRel(res.data))
        inlinePrompt = null
        activePromptId = 0
        renderPromptBar()
        await refreshTree()
        return
      }
      if (prompt.kind === 'rename') {
        const oldRel = normalizeRel(prompt.entry.path)
        const dir = parentRel(oldRel)
        const newRel = trimmed.includes('/') ? trimmed : (dir ? `${dir}/${trimmed}` : trimmed)
        const res = await window.api.workspace.renameEntry!(folderPath, oldRel, newRel)
        if (destroyed) return
        if (res.error || !res.data) {
          actionError = res.error || 'Не удалось переименовать.'
          renderPromptBar()
          return
        }
        if (openFilePath === oldRel) {
          openFilePath = res.data
          renderedViewerKey = null
        }
        if (expandedDirs.has(oldRel)) {
          expandedDirs.delete(oldRel)
          expandedDirs.add(res.data)
        }
        inlinePrompt = null
        activePromptId = 0
        renderPromptBar()
        await refreshTree()
        void refreshChangesOverlay()
      }
    } catch (err) {
      if (!destroyed) {
        actionError = err instanceof Error ? err.message : 'Ошибка операции.'
        renderPromptBar()
      }
    } finally {
      promptBusy = false
    }
  }

  const runDelete = async (entry: WorkspaceFileEntry): Promise<void> => {
    const folderPath = context.folderPath
    if (!folderPath || !window.api?.workspace?.deleteEntry) return
    const rel = normalizeRel(entry.path)
    try {
      const res = await window.api.workspace.deleteEntry(folderPath, rel)
      if (destroyed) return
      if (res.error) {
        actionError = res.error
        renderPromptBar()
        return
      }
      inlinePrompt = null
      activePromptId = 0
      actionError = ''
      if (openFilePath && (openFilePath === rel || openFilePath.startsWith(`${rel}/`))) {
        openFilePath = null
        teardownViewer()
      }
      expandedDirs.delete(rel)
      renderPromptBar()
      await refreshTree()
      void refreshChangesOverlay()
    } catch (err) {
      if (!destroyed) {
        actionError = err instanceof Error ? err.message : 'Не удалось удалить.'
        renderPromptBar()
      }
    }
  }

  const promptFormSlot = document.createElement('div')
  const promptErrorSlot = document.createElement('div')
  promptErrorSlot.className = 'ws-inline-notice'
  promptErrorSlot.dataset.kind = 'error'
  promptErrorSlot.hidden = true
  promptHost.append(promptFormSlot, promptErrorSlot)

  const renderPromptBar = (): void => {
    const hasPrompt = Boolean(inlinePrompt)
    const hasError = Boolean(actionError)
    promptHost.hidden = !hasPrompt && !hasError

    if (!hasPrompt) {
      renderedPromptKey = ''
      promptFormSlot.replaceChildren()
    } else {
      const nextKey = String(activePromptId)
      if (renderedPromptKey !== nextKey) {
        renderedPromptKey = nextKey
        if (inlinePrompt!.kind === 'delete') {
          const box = document.createElement('div')
          box.className = 'ws-confirm-bar'
          const msg = document.createElement('span')
          msg.className = 'ws-confirm-text'
          msg.textContent = `Удалить «${inlinePrompt!.entry.name}»?`
          const delBtn = document.createElement('button')
          delBtn.type = 'button'
          delBtn.className = 'ws-btn ws-btn-danger-ghost'
          delBtn.dataset.armed = 'true'
          delBtn.textContent = 'Удалить'
          const entry = inlinePrompt!.entry
          delBtn.addEventListener('click', () => void runDelete(entry))
          const cancelBtn = document.createElement('button')
          cancelBtn.type = 'button'
          cancelBtn.className = 'ws-btn ws-btn-ghost'
          cancelBtn.textContent = 'Отмена'
          cancelBtn.addEventListener('click', cancelPrompt)
          box.append(msg, delBtn, cancelBtn)
          promptFormSlot.replaceChildren(box)
        } else {
          const prompt = inlinePrompt!
          const form = document.createElement('form')
          form.className = 'ws-inline-prompt'
          const kindIcon = document.createElement('span')
          kindIcon.className = `ui-icon pack-icon ws-prompt-icon ${
            prompt.kind === 'create_file'
              ? 'icon-new-file'
              : prompt.kind === 'create_dir'
                ? 'icon-new-folder'
                : 'icon-edit'
          }`
          kindIcon.ariaHidden = 'true'
          const input = document.createElement('input')
          input.type = 'text'
          input.className = 'ws-prompt-input'
          input.placeholder = prompt.kind === 'create_file'
            ? (prompt.parentDir ? `Файл в ${prompt.parentDir}/…` : 'Имя файла или путь…')
            : prompt.kind === 'create_dir'
              ? (prompt.parentDir ? `Папка в ${prompt.parentDir}/…` : 'Имя папки или путь…')
              : 'Новое имя…'
          if (prompt.kind === 'rename') {
            input.value = prompt.entry.name
          }
          form.dataset.empty = String(!input.value.trim())
          input.addEventListener('input', () => {
            form.dataset.empty = String(!input.value.trim())
          })
          input.addEventListener('keydown', event => {
            if (event.key === 'Escape') {
              event.preventDefault()
              cancelPrompt()
            }
          })
          const okBtn = document.createElement('button')
          okBtn.type = 'submit'
          okBtn.className = 'ws-prompt-btn ws-prompt-submit'
          okBtn.title = prompt.kind === 'rename' ? 'Переименовать (Enter)' : 'Создать (Enter)'
          okBtn.ariaLabel = prompt.kind === 'rename' ? 'Переименовать' : 'Создать'
          const okIcon = document.createElement('span')
          okIcon.className = 'ui-icon pack-icon icon-complete'
          okIcon.ariaHidden = 'true'
          okBtn.append(okIcon)
          const cancelBtn = document.createElement('button')
          cancelBtn.type = 'button'
          cancelBtn.className = 'ws-prompt-btn ws-prompt-cancel'
          cancelBtn.title = 'Отмена (Esc)'
          cancelBtn.ariaLabel = 'Отмена'
          const cancelIcon = document.createElement('span')
          cancelIcon.className = 'ui-icon pack-icon icon-close'
          cancelIcon.ariaHidden = 'true'
          cancelBtn.append(cancelIcon)
          cancelBtn.addEventListener('click', cancelPrompt)

          form.addEventListener('pointerdown', event => {
            if (event.target !== input && !(event.target instanceof HTMLElement && event.target.closest('button'))) {
              event.preventDefault()
              input.focus({ preventScroll: true })
            }
          })
          form.addEventListener('submit', event => {
            event.preventDefault()
            void runPromptSubmit(input.value, input)
          })
          form.append(kindIcon, input, okBtn, cancelBtn)
          promptFormSlot.replaceChildren(form)

          input.focus({ preventScroll: true })
          if (prompt.kind === 'rename') {
            const dot = input.value.lastIndexOf('.')
            input.setSelectionRange(0, dot > 0 ? dot : input.value.length)
          }
        }
      }
    }

    promptErrorSlot.hidden = !hasError
    promptErrorSlot.textContent = actionError
  }

  const openEntryMenu = (event: MouseEvent, entry?: WorkspaceFileEntry): void => {
    if (!context.folderPath) return
    event.preventDefault()
    event.stopPropagation()
    const ws = window.api?.workspace
    const items: ContextMenuEntry[] = []

    if (!entry) {
      if (ws?.createFile) items.push({ label: 'Новый файл', icon: 'icon-edit', action: () => startPrompt({ kind: 'create_file', parentDir: '' }) })
      if (ws?.createDir) items.push({ label: 'Новая папка', icon: 'icon-folder', action: () => startPrompt({ kind: 'create_dir', parentDir: '' }) })
      items.push({ label: 'Обновить', icon: 'icon-search', action: () => void refreshTree() })
      if (ws?.openFolder) items.push({ label: 'Открыть папку', icon: 'icon-folder', action: () => void ws.openFolder(context.folderPath!) })
      showContextMenu(event, items)
      return
    }

    const attachToChat = async (relPath: string): Promise<void> => {
      if (!context.folderPath) return
      const readBytes = ws?.readAttachmentBytes
      if (!readBytes) return
      const res = await readBytes(context.folderPath, relPath).catch(() => null)
      if (!res?.bytes) return
      const name = relPath.split('/').pop() || 'file'
      const file = new File([new Uint8Array(res.bytes)], name, res.mime ? { type: res.mime } : undefined)
      document.dispatchEvent(new CustomEvent('zipply:composer-add-files', { detail: { files: [file] } }))
    }

    const norm = normalizeRel(entry.path)
    if (entry.kind === 'file') {
      items.push({ label: 'Открыть', icon: 'icon-document', action: () => openFile(norm) })
      if (ws?.readAttachmentBytes) {
        items.push({ label: 'Добавить в чат', icon: 'icon-attach', action: () => void attachToChat(norm) })
      }
    } else {
      if (ws?.createFile) items.push({ label: 'Новый файл здесь', icon: 'icon-edit', action: () => { expandedDirs.add(norm); startPrompt({ kind: 'create_file', parentDir: norm }) } })
      if (ws?.createDir) items.push({ label: 'Новая папка здесь', icon: 'icon-folder', action: () => { expandedDirs.add(norm); startPrompt({ kind: 'create_dir', parentDir: norm }) } })
    }

    items.push({
      label: 'Копировать путь',
      icon: 'icon-link',
      action: () => { void navigator.clipboard?.writeText?.(norm).catch(() => {}) }
    })

    if (ws?.revealFile) {
      const revealFile = ws.revealFile
      items.push({
        label: 'Показать в проводнике',
        icon: 'icon-folder',
        action: () => void revealFile(context.folderPath!, norm)
      })
    }

    if (ws?.renameEntry) {
      items.push({ label: 'Переименовать', icon: 'icon-edit', action: () => startPrompt({ kind: 'rename', entry }) })
    }

    if (ws?.deleteEntry) {
      items.push({ kind: 'separator' })
      items.push({ label: 'Удалить', icon: 'icon-close', danger: true, action: () => startPrompt({ kind: 'delete', entry }) })
    }

    showContextMenu(event, items)
  }

  const matchesFilter = (entry: WorkspaceFileEntry): boolean => {
    const query = filterText.trim().toLowerCase()
    if (!query) return true
    if (entry.name.toLowerCase().includes(query) || normalizeRel(entry.path).toLowerCase().includes(query)) return true
    if (entry.kind === 'directory') {
      const children = dirCache.get(normalizeRel(entry.path))
      return Boolean(children?.some(child => matchesFilter(child)))
    }
    return false
  }

  const mergeLiveEntries = (relDir: string, diskEntries: WorkspaceFileEntry[]): WorkspaceFileEntry[] => {
    const liveList = listLiveFileStreams(context.folderPath)
    if (liveList.length === 0) return diskEntries
    const dirNorm = relDir === '.' ? '' : normalizeRel(relDir).replace(/\/+$/, '')
    const result = [...diskEntries]
    const seen = new Set(result.map(e => normalizeRel(e.path).toLowerCase()))

    for (const live of liveList) {
      const liveNorm = normalizeRel(live.relPath)
      if (dirNorm && !liveNorm.toLowerCase().startsWith(`${dirNorm.toLowerCase()}/`)) continue
      const tail = dirNorm ? liveNorm.slice(dirNorm.length + 1) : liveNorm
      if (!tail) continue
      const slashIdx = tail.indexOf('/')
      if (slashIdx === -1) {
        const key = liveNorm.toLowerCase()
        if (!seen.has(key)) {
          seen.add(key)
          result.push({ name: tail, path: liveNorm, kind: 'file' })
        }
      } else {
        const subDirName = tail.slice(0, slashIdx)
        const subDirPath = dirNorm ? `${dirNorm}/${subDirName}` : subDirName
        const key = subDirPath.toLowerCase()
        if (!seen.has(key)) {
          seen.add(key)
          result.push({ name: subDirName, path: subDirPath, kind: 'directory' })
        }
      }
    }

    return result.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1
      return a.name.localeCompare(b.name, 'ru', { numeric: true, sensitivity: 'base' })
    })
  }

  const renderTreeEntries = (relDir: string, depth: number): DocumentFragment => {
    const frag = document.createDocumentFragment()
    const entries = mergeLiveEntries(relDir, dirCache.get(relDir) || [])
    const hasSiblingDirs = entries.some(entry => entry.kind === 'directory' && matchesFilter(entry))
    const filtering = Boolean(filterText.trim())
    for (const entry of entries) {
      if (!matchesFilter(entry)) continue
      const normPath = normalizeRel(entry.path)
      const isDir = entry.kind === 'directory'
      const hasMatchingChild = isDir && filtering && Boolean(dirCache.get(normPath)?.some(child => matchesFilter(child)))
      const isExpanded = isDir && (expandedDirs.has(normPath) || hasMatchingChild)

      const row = document.createElement('button')
      row.type = 'button'
      row.className = 'ws-tree-row'
      row.style.setProperty('--ws-tree-depth', String(depth))
      row.dataset.path = normPath
      row.dataset.active = String(!isDir && openFilePath === normPath)
      row.title = normPath
      if (!isDir) {
        row.draggable = true
        row.addEventListener('dragstart', event => {
          if (!event.dataTransfer || !context.folderPath) return
          event.dataTransfer.effectAllowed = 'copy'
          event.dataTransfer.setData(
            'application/x-zipply-workspace-file',
            JSON.stringify({ folderPath: context.folderPath, relativePath: normPath, name: entry.name })
          )
          event.dataTransfer.setData('text/plain', normPath)
        })
      }

      if (isDir) {
        const chev = document.createElement('span')
        chev.className = 'ui-icon pack-icon icon-chevron ws-tree-chevron'
        chev.dataset.expanded = String(isExpanded)
        chev.ariaHidden = 'true'
        const folderIcon = document.createElement('span')
        folderIcon.className = 'ui-icon pack-icon icon-folder ws-tree-folder-icon'
        folderIcon.ariaHidden = 'true'
        row.append(chev, folderIcon)
      } else {
        if (hasSiblingDirs) {
          const spacer = document.createElement('span')
          spacer.className = 'ws-tree-spacer'
          spacer.ariaHidden = 'true'
          row.append(spacer)
        }
        row.append(renderPathBadgeIcon(normPath))
      }

      const label = document.createElement('span')
      label.className = 'ws-tree-name'
      label.textContent = entry.name
      row.append(label)

      const liveEntry = !isDir ? getLiveFileStream(context.folderPath, normPath) : undefined
      if (liveEntry && (liveEntry.status === 'streaming' || liveEntry.status === 'applying')) {
        const livePill = document.createElement('span')
        livePill.className = 'ws-tree-live-badge'
        livePill.textContent = liveEntry.additions > 0 ? `+${liveEntry.additions}` : 'LIVE'
        row.append(livePill)
      }

      const changeStatus = !isDir ? statusByPath.get(normPath) : undefined
      if (changeStatus) {
        const badge = document.createElement('span')
        badge.className = `ws-tree-status ws-status-${changeStatus}`
        badge.textContent = TREE_CHANGE_LETTER[changeStatus]
        row.append(badge)
      }

      row.addEventListener('click', () => {
        if (isDir) {
          if (expandedDirs.has(normPath)) {
            expandedDirs.delete(normPath)
            renderTreePane(true)
          } else {
            expandedDirs.add(normPath)
            renderTreePane(true)
            void loadDirectory(normPath).then(() => {
              if (!destroyed && activeSubTab === 'tree') renderTreePane()
            })
          }
          return
        }
        openFile(normPath)
      })
      row.addEventListener('contextmenu', event => openEntryMenu(event, entry))

      frag.append(row)
      if (isDir && isExpanded) {
        frag.append(renderTreeEntries(normPath, depth + 1))
      }
    }
    return frag
  }

  const renderTreePane = (forceImmediate = false): void => {
    if (!forceImmediate && pointerPressedInTree) {
      deferredTreeRender = true
      return
    }
    deferredTreeRender = false
    const existingTree = treeScrollHost.querySelector<HTMLElement>('.ws-tree')
    if (existingTree && !treePane.hidden && existingTree.scrollHeight > 0) {
      savedTreeScrollTop = existingTree.scrollTop
    }
    const focusedRowPath =
      existingTree && document.activeElement instanceof HTMLElement && existingTree.contains(document.activeElement)
        ? document.activeElement.closest<HTMLElement>('.ws-tree-row')?.dataset.path
        : undefined
    renderPromptBar()
    if (!context.folderPath) {
      const empty = document.createElement('div')
      empty.className = 'ws-empty-state'
      empty.textContent = 'Рабочая папка появится после первого сообщения или привязки проекта.'
      treeScrollHost.replaceChildren(empty)
      return
    }
    if (treeError) {
      const err = document.createElement('div')
      err.className = 'ws-inline-notice'
      err.dataset.kind = 'error'
      err.textContent = treeError
      treeScrollHost.replaceChildren(err)
      return
    }
    if (smartSearchMode && filterText.trim()) {
      if (smartSearchLoading) {
        const loading = document.createElement('div')
        loading.className = 'ws-empty-state'
        loading.textContent = 'Ищу по индексу кода…'
        treeScrollHost.replaceChildren(loading)
        return
      }
      if (smartSearchHits.length === 0) {
        const none = document.createElement('div')
        none.className = 'ws-empty-state'
        none.textContent = 'Ничего не найдено по этому запросу.'
        treeScrollHost.replaceChildren(none)
        return
      }
      const list = document.createElement('div')
      list.className = 'ws-tree ws-smart-list zipply-scroll'
      const hint = document.createElement('div')
      hint.className = 'ws-smart-hint'
      hint.textContent = `${smartSearchHits.length} рез. · ${smartSearchUsedVectors ? 'по смыслу и тексту' : 'по тексту и связям'}`
      list.append(hint)
      const sourceLabels: Record<string, string> = {
        hybrid: 'смысл + текст',
        vector: 'смысл',
        bm25: 'текст',
        graph: 'связь'
      }
      for (const hit of smartSearchHits) {
        const item = document.createElement('button')
        item.type = 'button'
        item.className = 'ws-smart-hit'
        item.title = `${hit.filePath}:${hit.startLine}-${hit.endLine}`

        const head = document.createElement('div')
        head.className = 'ws-smart-hit-head'
        const icon = renderPathBadgeIcon(hit.filePath)
        const sym = document.createElement('span')
        sym.className = 'ws-smart-hit-symbol'
        sym.textContent = hit.parentSymbol ? `${hit.parentSymbol}.${hit.symbolName}` : hit.symbolName
        const tag = document.createElement('span')
        tag.className = 'ws-smart-hit-tag'
        tag.textContent = hit.viaEdge ? 'связь' : (sourceLabels[hit.source] ?? hit.source)
        head.append(icon, sym, tag)

        const pathLine = document.createElement('div')
        pathLine.className = 'ws-smart-hit-path'
        pathLine.textContent = `${hit.filePath}:${hit.startLine}-${hit.endLine}`

        const preview = document.createElement('pre')
        preview.className = 'ws-smart-hit-preview'
        preview.textContent = hit.preview.split(/\r?\n/).slice(0, 3).join('\n')

        item.append(head, pathLine, preview)
        item.addEventListener('click', () => {
          openFilePath = hit.filePath
          openFileEditMode = false
          renderBody()
        })
        list.append(item)
      }
      treeScrollHost.replaceChildren(list)
      return
    }
    const hasLiveStreams = listLiveFileStreams(context.folderPath).length > 0
    if (!dirCache.has('.') && !hasLiveStreams) {
      const loading = document.createElement('div')
      loading.className = 'ws-empty-state'
      loading.textContent = 'Загрузка файлов…'
      treeScrollHost.replaceChildren(loading)
      return
    }
    const rootEntries = mergeLiveEntries('.', dirCache.get('.') || [])
    const treeWrap = existingTree ?? document.createElement('div')
    if (!existingTree) {
      treeWrap.className = 'ws-tree zipply-scroll'
      treeWrap.addEventListener('contextmenu', event => openEntryMenu(event))
      treeWrap.addEventListener('scroll', () => {
        savedTreeScrollTop = treeWrap.scrollTop
      })
    }
    const contents = document.createDocumentFragment()
    if (rootEntries.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'ws-empty-state'
      empty.textContent = 'Папка пока пуста.'
      contents.append(empty)
    } else {
      const frag = renderTreeEntries('.', 0)
      if (frag.childElementCount === 0) {
        const none = document.createElement('div')
        none.className = 'ws-empty-state'
        none.textContent = 'Совпадений не найдено.'
        contents.append(none)
      } else {
        contents.append(frag)
      }
    }
    treeWrap.replaceChildren(contents)
    if (!existingTree) {
      treeScrollHost.replaceChildren(treeWrap)
    }
    treeWrap.scrollTop = savedTreeScrollTop
    if (focusedRowPath) {
      const nextFocusedRow = treeWrap.querySelector<HTMLElement>(
        `.ws-tree-row[data-path="${CSS.escape(focusedRowPath)}"]`
      )
      nextFocusedRow?.focus({ preventScroll: true })
    }
  }

  const renderBody = (): void => {
    syncSubTabsUi()

    if (activeSubTab === 'changes') {
      viewerPane.hidden = true
      treePane.hidden = true
      changesHost.hidden = false
      teardownViewer()
      if (!changesViewHandle) {
        changesViewHandle = mountWorkspaceChangesView(changesHost, {
          onOpenFile: filePath => openFile(filePath),
          onCountChange: count => {
            changesCount = count
            syncSubTabBadge()
          }
        })
      }
      return
    }

    changesHost.hidden = true
    if (changesViewHandle) {
      teardownChanges()
      void refreshChangesOverlay()
    }
    treePane.hidden = false

    const isPersonalPromptOpen = Boolean(!openFileExternalToken && openFilePath && isUserPromptFilePath(openFilePath))
    const viewerFolder = context.folderPath || ''
    if (openFilePath) {
      viewerPane.hidden = false
      const desiredKey = `${viewerFolder}::${openFileExternalToken || ''}::${openFilePath}::${openFileDisplayName || ''}::${isPersonalPromptOpen ? 'prompt' : 'ws'}::${openFileEditMode ? 'edit' : 'view'}`
      if (renderedViewerKey !== desiredKey) {
        teardownViewer()
        renderedViewerKey = desiredKey
        fileViewerHandle = mountWorkspaceFileViewer(viewerPane, {
          getSessionId: () => context.sessionId,
          folderPath: viewerFolder,
          filePath: openFilePath,
          ...(openFileDisplayName ? { displayName: openFileDisplayName } : {}),
          ...(openFileExternalToken ? { externalToken: openFileExternalToken } : {}),
          isPersonalPrompt: isPersonalPromptOpen,
          startInEditMode: openFileEditMode,
          onBack: closeFile,
          onSaved: () => {
            if (!isPersonalPromptOpen) void refreshChangesOverlay()
          }
        })
      }
    } else {
      viewerPane.hidden = true
      teardownViewer()
    }

    renderTreePane()
  }

  treeScrollHost.addEventListener('pointerdown', event => {
    if (event.button === 0) {
      pointerPressedInTree = true
    }
  })

  const releaseTreePointer = (): void => {
    if (!pointerPressedInTree) return
    pointerPressedInTree = false
    if (deferredTreeRender) {
      window.setTimeout(() => {
        if (!destroyed && deferredTreeRender && !pointerPressedInTree && activeSubTab === 'tree') {
          renderTreePane(true)
        }
      }, 0)
    }
  }
  window.addEventListener('pointerup', releaseTreePointer)
  window.addEventListener('pointercancel', releaseTreePointer)

  treeTabBtn.addEventListener('click', () => {
    if (activeSubTab === 'tree' && !openFilePath) return
    activeSubTab = 'tree'
    renderBody()
  })
  changesTabBtn.addEventListener('click', () => {
    if (activeSubTab === 'changes') return
    activeSubTab = 'changes'
    renderBody()
  })
  newFileBtn.addEventListener('click', () => startPrompt({ kind: 'create_file', parentDir: '' }))
  newDirBtn.addEventListener('click', () => startPrompt({ kind: 'create_dir', parentDir: '' }))
  refreshBtn.addEventListener('click', () => {
    if (activeSubTab === 'changes' && changesViewHandle) {
      void changesViewHandle.refresh()
    } else {
      if (openFilePath) {
        renderedViewerKey = null
      }
      void refreshTree()
      void refreshChangesOverlay()
    }
  })
  openExternalBtn.addEventListener('click', () => {
    const pick = window.api?.workspace?.pickAndOpenExternalFile
    if (!pick) return
    void pick().then(res => {
      if (destroyed || res.canceled || !res.data) return
      openFile({
        filePath: res.data.name,
        displayName: res.data.name,
        externalToken: res.data.token
      })
    }).catch(() => {})
  })
  openFolderBtn.addEventListener('click', () => {
    if (context.folderPath) void window.api?.workspace?.openFolder?.(context.folderPath)
  })

  const unsubContext = subscribeWorkspaceContext(next => {
    const folderChanged = next.folderPath !== context.folderPath
    const sessionChanged = next.sessionId !== context.sessionId
    context = next
    if (folderChanged) {
      openFilePath = null
      openFileDisplayName = undefined
      openFileExternalToken = undefined
      openFileEditMode = false
      inlinePrompt = null
      activePromptId = 0
      actionError = ''
      teardownViewer()
      expandedDirs.clear()
      dirCache.clear()
      scannedDirs.clear()
      scanSeq++
      filterText = ''
      filterInput.value = ''
      clearFilterBtn.hidden = true
      syncWatches(context.folderPath)
      void refreshTree()
    }
    if (folderChanged || sessionChanged) {
      overlaySeq++
      statusByPath.clear()
      changesCount = 0
      if (activeSubTab === 'tree') void refreshChangesOverlay()
    }
    renderBody()
  })

  const unsubOpenRequest = subscribeOpenWorkspaceFile(req => {
    openFile(req)
  })

  const activateSmartSearch = (): void => {
    if (destroyed) return
    activeSubTab = 'tree'
    openFilePath = null
    if (!smartSearchMode) {
      smartSearchMode = true
      smartModeBtn.setAttribute('aria-pressed', 'true')
      filterInput.placeholder = 'Умный поиск по коду…'
    }
    renderBody()
    filterInput.focus()
  }

  const unsubSmartSearch = subscribeOpenWorkspaceSmartSearch(activateSmartSearch)
  if (consumePendingOpenWorkspaceSmartSearch()) {
    activateSmartSearch()
  }

  const unsubWorkspaceUpdate = window.api?.workspace?.onUpdated?.(payload => {
    if (context.folderPath && payload.folderPath.toLowerCase() === context.folderPath.toLowerCase()) {
      scheduleRefresh()
    }
  }) ?? (() => {})

  const unsubChangesUpdate = window.api?.changes?.onUpdated?.(payload => {
    if (context.folderPath && payload.folderPath.toLowerCase() === context.folderPath.toLowerCase()) {
      if (activeSubTab !== 'changes') void refreshChangesOverlay()
    }
  }) ?? (() => {})

  let liveTreeTimer: number | undefined
  const unsubLiveStreams = subscribeLiveFileStreams((folder, relPath) => {
    if (!context.folderPath) return
    const cur = context.folderPath.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    if (folder.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() !== cur) return
    expandAncestors(relPath)
    if (activeSubTab !== 'tree' || liveTreeTimer !== undefined) return
    liveTreeTimer = window.setTimeout(() => {
      liveTreeTimer = undefined
      if (!destroyed && activeSubTab === 'tree') renderTreePane()
    }, 120)
  })

  const pending = consumePendingOpenWorkspaceFile()
  if (pending) {
    openFilePath = pending.externalToken
      ? pending.filePath.trim()
      : normalizeToWorkspaceRelative(pending.filePath, context.folderPath)
    openFileDisplayName = pending.displayName?.trim() || undefined
    openFileExternalToken = pending.externalToken?.trim() || undefined
    if (!openFileExternalToken) {
      if (!isAbsoluteFilePath(openFilePath)) {
        expandAncestors(openFilePath)
      } else if (looksLikeUserPromptFilePath(openFilePath) && !isUserPromptFilePath(openFilePath)) {
        void ensureUserPromptPathLoaded().then(() => {
          if (!destroyed && activeSubTab === 'tree') renderBody()
        })
      }
    }
  }

  syncWatches(context.folderPath)
  void refreshTree()
  void refreshChangesOverlay()
  renderBody()

  return {
    destroy: () => {
      destroyed = true
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
      if (liveTreeTimer !== undefined) window.clearTimeout(liveTreeTimer)
      window.removeEventListener('pointerup', releaseTreePointer)
      window.removeEventListener('pointercancel', releaseTreePointer)
      teardownViewer()
      teardownChanges()
      syncWatches(undefined)
      unsubContext()
      unsubOpenRequest()
      unsubSmartSearch()
      unsubWorkspaceUpdate()
      unsubChangesUpdate()
      unsubLiveStreams()
    }
  }
}
