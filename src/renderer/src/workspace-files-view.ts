import { controlIcon } from './control-icon'
import { changeBadge } from './workspace-change-badge'
import { fileIntents } from './workspace-file-intents'
import { treeNavigation } from './workspace-tree-navigation'
import { moreButton } from './workspace-buttons'
import { workspacePopoverButton } from './workspace-popover'
import type { ChangeStatus } from '../../shared/workspaceChanges'
import type { WorkspaceFileEntry } from '../../shared/workspaceFiles'
import { showContextMenu, type ContextMenuEntry } from './context-menu'
import {
  consumePendingOpenWorkspaceFile,
  getActiveWorkspaceContext,
  normalizeToWorkspaceRelative,
  workspacePathKey,
  splitAbsoluteFile,
  subscribeOpenWorkspaceFile,
  subscribeWorkspaceContext,
  type WorkspaceOpenFileRequest,
  type ActiveWorkspaceContext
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

interface FileBrowserOptions {
  owner: ActiveWorkspaceContext
  onDocument: (request: WorkspaceOpenFileRequest, root: string | undefined, edit: boolean) => void
  onChanges: () => void
  hasDraft: (path: string, root: string | undefined) => boolean
  onPathChange: (path: string, root: string, next?: string) => void
}

export function mountWorkspaceFilesView(container: HTMLElement, options?: FileBrowserOptions): MountedViewHandle {
  let destroyed = false
  let workspace = options?.owner ?? getActiveWorkspaceContext()
  let context = workspace
  const directoryErrors = new Map<string, string>()
  const visibleCounts = new Map<string, number>()
  const pageSize = 250
  let activeSubTab: FilesSubTab = 'tree'
  let filterText = ''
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
  const watcherNotice = document.createElement('div')
  watcherNotice.className = 'ws-inline-notice'
  watcherNotice.setAttribute('role', 'status')
  watcherNotice.hidden = true
  let watchedFolder: string | undefined
  let refreshTimer: number | undefined
  let overlaySeq = 0
  let treeSeq = 0
  let scanSeq = 0
  let scanIncomplete = false
  let pointerPressedInTree = false
  let deferredTreeRender = false
  let savedTreeScrollTop = 0
  let fileViewerHandle: MountedViewHandle | null = null
  let changesViewHandle: WorkspaceChangesViewHandle | null = null

  const root = document.createElement('div')
  root.className = 'ws-files'
  container.replaceChildren(root)

  const actionNotice = document.createElement('div')
  actionNotice.className = 'ws-inline-notice'
  actionNotice.dataset.kind = 'error'
  actionNotice.role = 'alert'
  actionNotice.hidden = true
  const intents = fileIntents({
    host: root, current: () => context, open: target => openFile(target),
    select: selected => {
      if (promptBusy) return
      setFolder(workspacePathKey(selected) === workspacePathKey(workspace.folderPath ?? '')
        ? workspace : { ...workspace, folderPath: selected })
    },
    report: text => {
      actionNotice.textContent = text
      actionNotice.hidden = !text
    }
  })

  const syncWatches = (folderPath?: string): void => {
    const clean = folderPath?.trim() || undefined
    if (watchedFolder === clean) return
    if (watchedFolder) {
      window.api?.workspace?.unwatch?.(watchedFolder)
      window.api?.changes?.unwatch?.(watchedFolder)
    }
    watcherNotice.hidden = true
    watchedFolder = clean
    if (watchedFolder) {
      window.api?.workspace?.watch?.(watchedFolder)
      if (context === workspace) window.api?.changes?.watch?.(watchedFolder)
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

  const hasUnsavedChanges = (): boolean => fileViewerHandle?.hasUnsavedChanges?.() ?? false
  const canLeaveFile = (): boolean =>
    !hasUnsavedChanges() || window.confirm('Закрыть файл без сохранения правок?')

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
    if (!folderPath) return
    if (!window.api?.workspace?.listFiles) {
      treeError = 'Просмотр файлов недоступен в этом режиме.'
      return
    }
    const generation = treeSeq
    const res = await window.api.workspace.listFiles(folderPath, relDir)
      .catch(error => ({ error: String(error), data: undefined }))
    if (destroyed || context.folderPath !== folderPath || generation !== treeSeq) return
    if (res.error) {
      dirCache.delete(relDir)
      if (relDir === '.') treeError = res.error
      else directoryErrors.set(relDir, res.error)
      return
    }
    directoryErrors.delete(relDir)
    if (relDir === '.') treeError = ''
    dirCache.set(relDir, res.data || [])
    scannedDirs.add(relDir)
  }

  const ensureSearchScan = async (): Promise<void> => {
    const folderPath = context.folderPath
    if (!folderPath || !window.api?.workspace?.listFiles || !filterText.trim()) return
    scanIncomplete = false
    const seq = ++scanSeq
    if (!dirCache.has('.')) await loadDirectory('.')
    if (destroyed || seq !== scanSeq || context.folderPath !== folderPath || !filterText.trim()) return

    const queue: string[] = ['.']
    const visited = new Set<string>()
    let count = 0
    let cursor = 0
    while (cursor < queue.length && count < MAX_SEARCH_SCAN_DIRS) {
      if (destroyed || seq !== scanSeq || context.folderPath !== folderPath || !filterText.trim()) return
      const dir = queue[cursor++]
      if (visited.has(dir)) continue
      visited.add(dir)

      if (!scannedDirs.has(dir) && !directoryErrors.has(dir)) {
        await loadDirectory(dir)
        count++
        if (destroyed || seq !== scanSeq || context.folderPath !== folderPath) return
        if (count % 20 === 0 && activeSubTab === 'tree') renderTreePane()
      }
      const entries = dirCache.get(dir) || []
      for (const entry of entries) {
        if (entry.kind !== 'directory') continue
        if (SEARCH_SKIP_DIRS.has(entry.name)) continue
        const norm = normalizeRel(entry.path)
        if (!visited.has(norm)) queue.push(norm)
      }
    }
    scanIncomplete = cursor < queue.length
    if (activeSubTab === 'tree') renderTreePane()
  }

  const refreshChangesOverlay = async (reqFolder?: string): Promise<void> => {
    const folderPath = reqFolder ?? context.folderPath
    const sessionId = context.sessionId
    const seq = ++overlaySeq
    if (context !== workspace || !folderPath || !window.api?.changes?.getSummary) {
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
      if (destroyed || seq !== overlaySeq) return
      changesCount = 0
      statusByPath.clear()
      syncSubTabBadge()
      if (activeSubTab === 'tree') renderTreePane()
    }
  }

  const refreshTree = async (): Promise<void> => {
    const req = ++treeSeq
    scanSeq++
    scanIncomplete = false
    directoryErrors.clear()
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
  const fileActions = workspacePopoverButton(subHeader, 'Файлы и изменения', 'folder')
  const fileBadge = document.createElement('span')
  fileBadge.className = 'ws-count-badge'
  fileBadge.hidden = true
  fileActions.append(fileBadge)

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
  refreshBtn.append(controlIcon('refresh'))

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
  subHeader.addEventListener('click', event => {
    if ((event.target as Element).closest('button') && subHeader.matches(':popover-open')) subHeader.hidePopover()
  })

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

  const applyFilterValue = (next: string): void => {
    visibleCounts.clear()
    scanIncomplete = false
    scanSeq++
    filterText = next
    clearFilterBtn.hidden = !filterText
    renderTreePane()
    if (filterText.trim()) void ensureSearchScan()
  }

  filterInput.addEventListener('input', () => applyFilterValue(filterInput.value))
  filterInput.addEventListener('keydown', event => {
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

  searchField.append(searchIcon, filterInput, clearFilterBtn)

  const treeCreateActions = document.createElement('div')
  treeCreateActions.className = 'ws-tree-create-actions'
  treeCreateActions.append(newFileBtn, newDirBtn)

  treeTools.append(searchField, treeCreateActions)

  const promptHost = document.createElement('div')
  promptHost.className = 'ws-prompt-host'
  promptHost.hidden = true

  const treeScrollHost = document.createElement('div')
  treeScrollHost.className = 'ws-tree-host'
  const navigation = options ? treeNavigation(treeScrollHost) : null

  const folderBar = document.createElement('div')
  folderBar.className = 'ws-folder-bar'
  const browse = document.createElement('button')
  browse.type = 'button'
  const folderIcon = document.createElement('span')
  folderIcon.className = 'ui-icon pack-icon icon-folder'
  folderIcon.ariaHidden = 'true'
  const folderName = document.createElement('span')
  folderName.className = 'ws-folder-name'
  browse.append(folderIcon, folderName)
  const back = document.createElement('button')
  back.type = 'button'
  back.textContent = 'К проекту'
  back.addEventListener('click', () => setFolder(workspace))
  const selectFolder = (): Promise<void> => intents.choose()
  browse.addEventListener('click', selectFolder)
  const emptyFolder = document.createElement('div')
  emptyFolder.className = 'ws-empty-state ws-folder-empty'
  if (typeof window.api?.workspace?.selectFolder === 'function') {
    const choose = document.createElement('button')
    choose.type = 'button'
    choose.append(folderIcon.cloneNode(), 'Выбрать папку')
    choose.addEventListener('click', selectFolder)
    emptyFolder.append(choose)
  }
  const hint = document.createElement('span')
  hint.textContent = 'Файлы чата появятся здесь после первого сообщения.'
  emptyFolder.append(hint)
  folderBar.append(browse, back)
  if (options) {
    changesTabBtn.className = 'ws-btn ws-btn-ghost ws-open-changes'
    changesTabBtn.title = 'Открыть изменения проекта'
    changesTabBtn.ariaLabel = changesTabBtn.title
    const branchIcon = document.createElement('span')
    branchIcon.className = 'ui-icon pack-icon icon-branch'
    branchIcon.ariaHidden = 'true'
    changesTabBtn.prepend(branchIcon)
    const actions = moreButton('Действия с папкой', () => {
      const entries: ContextMenuEntry[] = []
      if (typeof window.api?.workspace?.selectFolder === 'function') entries.push({
        label: 'Выбрать другую папку…', icon: 'icon-folder', action: selectFolder, disabled: promptBusy
      })
      if (!openExternalBtn.hidden) entries.push({ label: openExternalBtn.title, icon: 'icon-document', action: intents.external })
      if (context.folderPath && typeof window.api?.workspace?.openFolder === 'function') entries.push({
        label: document.documentElement.dataset.platform === 'darwin' ? 'Показать в Finder' : 'Открыть папку',
        icon: 'icon-folder', action: () => intents.reveal()
      })
      return entries
    })
    actions.hidden = !window.api?.workspace?.selectFolder && openExternalBtn.hidden && !window.api?.workspace?.openFolder
    headerTools.replaceChildren(changesTabBtn, refreshBtn, actions)
    subHeader.replaceChildren(folderBar, headerTools)
    treePane.append(treeTools, promptHost, treeScrollHost)
  } else treePane.append(folderBar, treeTools, promptHost, treeScrollHost)

  const changesHost = document.createElement('div')
  changesHost.className = 'ws-changes-host'
  changesHost.hidden = true

  contentHost.append(viewerPane, treePane, changesHost)
  root.append(subHeader, watcherNotice, actionNotice, contentHost)

  const syncSubTabBadge = (): void => {
    for (const badge of [changesBadge, fileBadge]) {
      badge.hidden = changesCount === 0
      badge.textContent = String(changesCount)
    }
    fileActions.ariaLabel = fileActions.title = changesCount ? `Файлы и изменения (${changesCount})` : 'Файлы и изменения'
  }

  // When the tree is alongside the preview, keep the full toolbar available.
  const syncFileActions = (): void => {
    const compact = activeSubTab === 'tree' && Boolean(openFilePath) && root.clientWidth < 520
    fileActions.hidden = !compact
    if (compact !== subHeader.hasAttribute('popover')) subHeader.popover = compact ? 'auto' : null
  }
  const toolbarObserver = new ResizeObserver(syncFileActions)
  toolbarObserver.observe(root)

  const syncSubTabsUi = (): void => {
    syncFileActions()
    treeTabBtn.ariaPressed = String(activeSubTab === 'tree')
    if (!options) changesTabBtn.ariaPressed = String(activeSubTab === 'changes')
    else {
      changesTabBtn.hidden = !workspace.folderPath || !window.api?.changes?.getSummary
      refreshBtn.hidden = !context.folderPath || !window.api?.workspace?.listFiles
    }
    folderBar.hidden = !context.folderPath || (!options && !window.api?.workspace?.selectFolder)
    browse.disabled = !window.api?.workspace?.selectFolder || promptBusy
    const path = context.folderPath || ''
    folderName.textContent = path.split(/[\\/]/).filter(Boolean).pop() || path
    browse.title = browse.disabled ? path : 'Выбрать другую папку · ' + path
    browse.ariaLabel = browse.title
    back.hidden = context === workspace
    back.textContent = workspace.isProject ? 'К проекту' : 'К чату'
    if (options && !back.hidden) {
      const parent = workspace.folderPath?.split(/[\\/]/).filter(Boolean).pop()
      if (parent) back.textContent += ' «' + parent + '»'
      back.title = workspace.folderPath || back.textContent
    }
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
    if (options) {
      options.onDocument({ ...req, filePath: relPath }, context !== workspace ? context.folderPath : undefined, startInEditMode)
      return
    }
    if (hasUnsavedChanges() && relPath === openFilePath && req.externalToken === openFileExternalToken) {
      activeSubTab = 'tree'
      renderBody()
      return
    }
    if (!canLeaveFile()) return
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
    if (!canLeaveFile()) return
    openFilePath = null
    openFileDisplayName = undefined
    openFileExternalToken = undefined
    openFileEditMode = false
    teardownViewer()
    renderBody()
  }

  const startPrompt = (prompt: PendingInlinePrompt): void => {
    if (promptBusy) return
    actionError = ''
    inlinePrompt = prompt
    activePromptId = ++promptSequence
    activeSubTab = 'tree'
    renderPromptBar()
  }

  const cancelPrompt = (): void => {
    if (promptBusy) return
    inlinePrompt = null
    activePromptId = 0
    actionError = ''
    renderPromptBar()
  }

  const runPromptSubmit = async (value: string, inputEl?: HTMLInputElement): Promise<void> => {
    const folderPath = context.folderPath
    const prompt = inlinePrompt
    if (!folderPath || !prompt || promptBusy) return
    const attempt = activePromptId
    const name = value.trim().replace(/\\/g, '/')
    if (/^(?:\/|[a-z]:)/iu.test(name) || name.split('/').some(part => part === '.' || part === '..')) {
      actionError = 'Укажите путь внутри открытой папки.'
      renderPromptBar()
      inputEl?.focus({ preventScroll: true })
      return
    }
    const trimmed = name.replace(/\/+$/g, '')
    if (!trimmed) {
      inputEl?.focus({ preventScroll: true })
      return
    }

    actionError = ''
    promptBusy = true
    renderPromptBar()
    try {
      if (prompt.kind === 'create_file') {
        const target = prompt.parentDir ? `${prompt.parentDir}/${trimmed}` : trimmed
        const res = await window.api.workspace.createFile!(folderPath, target, '')
        if (destroyed || context.folderPath !== folderPath || activePromptId !== attempt) return
        if (res.error || !res.data) {
          actionError = res.error || 'Не удалось создать файл.'
          renderPromptBar()
          return
        }
        inlinePrompt = null
        activePromptId = 0
        renderPromptBar()
        await refreshTree()
        if (!destroyed && context.folderPath === folderPath && !activePromptId &&
            (!options || (!root.closest('[hidden], [inert]') && getActiveWorkspaceContext().sessionId === workspace.sessionId))) openFile(res.data, true)
        return
      }
      if (prompt.kind === 'create_dir') {
        const target = prompt.parentDir ? `${prompt.parentDir}/${trimmed}` : trimmed
        const res = await window.api.workspace.createDir!(folderPath, target)
        if (destroyed || context.folderPath !== folderPath || activePromptId !== attempt) return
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
        const containsOpenFile = (file: string | null): file is string =>
          Boolean(file && !openFileExternalToken && (file === oldRel || file.startsWith(oldRel + '/')))
        if ((containsOpenFile(openFilePath) && hasUnsavedChanges()) || options?.hasDraft(oldRel, folderPath)) {
          actionError = 'Перед переименованием сохраните открытый файл.'
          renderPromptBar()
          return
        }
        const dir = parentRel(oldRel)
        const newRel = trimmed.includes('/') ? trimmed : (dir ? `${dir}/${trimmed}` : trimmed)
        const res = await window.api.workspace.renameEntry!(folderPath, oldRel, newRel)
        if (destroyed || context.folderPath !== folderPath || activePromptId !== attempt) return
        if (res.error || !res.data) {
          actionError = res.error || 'Не удалось переименовать.'
          renderPromptBar()
          return
        }
        options?.onPathChange(oldRel, folderPath, res.data)
        if (containsOpenFile(openFilePath)) {
          openFilePath = res.data + openFilePath.slice(oldRel.length)
          renderedViewerKey = null
        }
        for (const dir of [...expandedDirs]) {
          if (dir !== oldRel && !dir.startsWith(oldRel + '/')) continue
          expandedDirs.delete(dir)
          expandedDirs.add(res.data + dir.slice(oldRel.length))
        }
        inlinePrompt = null
        activePromptId = 0
        renderPromptBar()
        await refreshTree()
        void refreshChangesOverlay()
      }
    } catch (err) {
      if (!destroyed && activePromptId === attempt) {
        actionError = err instanceof Error ? err.message : 'Ошибка операции.'
        renderPromptBar()
      }
    } finally {
      promptBusy = false
      if (!destroyed) {
        renderPromptBar()
        if (actionError && activePromptId === attempt) inputEl?.focus({ preventScroll: true })
      }
    }
  }

  const runDelete = async (entry: WorkspaceFileEntry): Promise<void> => {
    const folderPath = context.folderPath
    if (promptBusy || !folderPath || !window.api?.workspace?.deleteEntry) return
    const attempt = activePromptId
    const rel = normalizeRel(entry.path)
    if (openFilePath && !openFileExternalToken && (openFilePath === rel || openFilePath.startsWith(rel + '/')) && !canLeaveFile()) return
    if (options?.hasDraft(rel, folderPath)) {
      actionError = 'Перед удалением сохраните открытый файл.'
      renderPromptBar()
      return
    }
    promptBusy = true
    renderPromptBar()
    try {
      const res = await window.api.workspace.deleteEntry(folderPath, rel)
      if (destroyed || activePromptId !== attempt || context.folderPath !== folderPath) return
      if (res.error) {
        actionError = res.error
        renderPromptBar()
        return
      }
      options?.onPathChange(rel, folderPath)
      inlinePrompt = null
      activePromptId = 0
      actionError = ''
      if (!openFileExternalToken && openFilePath && (openFilePath === rel || openFilePath.startsWith(`${rel}/`))) {
        openFilePath = null
        teardownViewer()
      }
      expandedDirs.delete(rel)
      renderPromptBar()
      await refreshTree()
      void refreshChangesOverlay()
    } catch (err) {
      if (!destroyed && activePromptId === attempt) {
        actionError = err instanceof Error ? err.message : 'Не удалось удалить.'
        renderPromptBar()
      }
    } finally {
      promptBusy = false
      if (!destroyed) renderPromptBar()
    }
  }

  const promptFormSlot = document.createElement('div')
  const promptErrorSlot = document.createElement('div')
  promptErrorSlot.className = 'ws-inline-notice'
  promptErrorSlot.dataset.kind = 'error'
  promptErrorSlot.hidden = true
  promptErrorSlot.role = 'alert'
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
          msg.textContent = 'Удалить ' + (inlinePrompt!.entry.kind === 'directory' ? 'папку со всем содержимым ' : '') +
            '«' + inlinePrompt!.entry.path + '»?'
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
          box.addEventListener('keydown', event => {
            if (event.key !== 'Escape') return
            event.preventDefault()
            event.stopPropagation()
            cancelPrompt()
          })
          cancelBtn.focus({ preventScroll: true })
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
          input.ariaLabel = input.placeholder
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
              event.stopPropagation()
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
            if (event.target !== input && !((event.target as Element).closest('button'))) {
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

    promptHost.ariaBusy = String(promptBusy)
    for (const button of promptFormSlot.querySelectorAll('button')) button.disabled = promptBusy
    const field = promptFormSlot.querySelector('input')
    if (field) field.readOnly = promptBusy
    browse.disabled = promptBusy || !window.api?.workspace?.selectFolder
    newDirBtn.disabled = newFileBtn.disabled = back.disabled = promptBusy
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
      if (typeof ws?.openFolder === 'function') items.push({ label: 'Открыть папку', icon: 'icon-folder', action: () => void intents.reveal() })
      showContextMenu(event, items)
      return
    }

    const norm = normalizeRel(entry.path)
    if (entry.kind === 'file') {
      items.push({ label: 'Открыть', icon: 'icon-document', action: () => openFile(norm) })
      if (ws?.readAttachmentBytes) {
        items.push({ label: 'Добавить в чат', icon: 'icon-attach', action: () => void intents.attach(norm) })
      }
    } else {
      if (ws?.createFile) items.push({ label: 'Новый файл здесь', icon: 'icon-edit', action: () => { expandedDirs.add(norm); startPrompt({ kind: 'create_file', parentDir: norm }) } })
      if (ws?.createDir) items.push({ label: 'Новая папка здесь', icon: 'icon-folder', action: () => { expandedDirs.add(norm); startPrompt({ kind: 'create_dir', parentDir: norm }) } })
    }

    items.push({
      label: 'Копировать путь',
      icon: 'icon-link',
      action: () => void intents.copy(norm)
    })

    if (ws?.revealFile) {
      items.push({
        label: document.documentElement.dataset.platform === 'darwin' ? 'Показать в Finder' : 'Показать в проводнике',
        icon: 'icon-folder',
        action: () => void intents.reveal(norm)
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
    const keyOf = (rel: string) => workspacePathKey(context.folderPath ?? '', rel)
    const seen = new Set(result.map(e => keyOf(normalizeRel(e.path))))

    for (const live of liveList) {
      const liveNorm = normalizeRel(live.relPath)
      if (dirNorm && !keyOf(liveNorm).startsWith(keyOf(dirNorm) + '/')) continue
      const tail = dirNorm ? liveNorm.slice(dirNorm.length + 1) : liveNorm
      if (!tail) continue
      const slashIdx = tail.indexOf('/')
      if (slashIdx === -1) {
        const key = keyOf(liveNorm)
        if (!seen.has(key)) {
          seen.add(key)
          result.push({ name: tail, path: liveNorm, kind: 'file' })
        }
      } else {
        const subDirName = tail.slice(0, slashIdx)
        const subDirPath = dirNorm ? `${dirNorm}/${subDirName}` : subDirName
        const key = keyOf(subDirPath)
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
    const error = directoryErrors.get(relDir)
    if (error) {
      const notice = document.createElement('div')
      notice.className = 'ws-inline-notice'
      notice.dataset.kind = 'error'
      notice.textContent = error
      frag.append(notice)
      return frag
    }
    const limit = visibleCounts.get(relDir) ?? pageSize
    let visible = 0
    const entries = mergeLiveEntries(relDir, dirCache.get(relDir) || [])
    const hasSiblingDirs = entries.some(entry => entry.kind === 'directory' && matchesFilter(entry))
    const filtering = Boolean(filterText.trim())
    for (const entry of entries) {
      if (!matchesFilter(entry)) continue
      if (++visible > limit) {
        const more = document.createElement('button')
        more.type = 'button'
        more.className = 'ws-tree-row'
        more.style.setProperty('--ws-tree-depth', String(depth))
        more.textContent = 'Показать ещё…'
        more.addEventListener('click', () => {
          visibleCounts.set(relDir, limit + pageSize)
          renderTreePane(true)
        })
        frag.append(more)
        break
      }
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
      if (options) {
        row.tabIndex = -1
        row.role = 'treeitem'
        row.ariaLevel = String(depth + 1)
        if (isDir) row.ariaExpanded = String(isExpanded)
      }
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
        row.append(changeBadge(changeStatus, 'ws-tree-status'))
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
    const active = root.ownerDocument.activeElement
    const focusedRowPath = active && existingTree?.contains(active)
      ? active.closest<HTMLElement>('.ws-tree-row')?.dataset.path : undefined
    renderPromptBar()
    if (!context.folderPath) {
      if (emptyFolder.parentNode !== treeScrollHost) treeScrollHost.replaceChildren(emptyFolder)
      return
    }
    if (treeError) {
      const err = document.createElement('div')
      err.className = 'ws-inline-notice'
      err.dataset.kind = 'error'
      err.textContent = treeError
      err.role = 'alert'
      treeScrollHost.replaceChildren(err)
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
      if (options) {
        treeWrap.role = 'tree'
        treeWrap.ariaLabel = 'Содержимое папки'
      }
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
    if (filterText.trim() && scanIncomplete) {
      const more = document.createElement('button')
      more.type = 'button'
      more.className = 'ws-tree-row'
      more.textContent = 'Продолжить поиск в остальных папках'
      more.addEventListener('click', () => {
        more.disabled = true
        void ensureSearchScan()
      })
      contents.append(more)
    }
    treeWrap.replaceChildren(contents)
    if (!existingTree) {
      treeScrollHost.replaceChildren(treeWrap)
    }
    navigation?.update()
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
      // The hidden viewer owns the draft, selection and pending saves.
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
          getSessionId: () => context === workspace ? context.sessionId : '',
          folderPath: viewerFolder,
          filePath: openFilePath,
          ...(openFileDisplayName ? { displayName: openFileDisplayName } : {}),
          ...(openFileExternalToken ? { externalToken: openFileExternalToken } : {}),
          isPersonalPrompt: isPersonalPromptOpen,
          startInEditMode: openFileEditMode,
          fileActions,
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

  let pointerWindow: Window | null = null
  treeScrollHost.addEventListener('pointerdown', event => {
    if (event.button !== 0) return
    pointerPressedInTree = true
    pointerWindow = root.ownerDocument.defaultView
    pointerWindow?.addEventListener('pointerup', releaseTreePointer)
    pointerWindow?.addEventListener('pointercancel', releaseTreePointer)
    pointerWindow?.addEventListener('blur', releaseTreePointer)
  })
  const releaseTreePointer = (): void => {
    pointerWindow?.removeEventListener('pointerup', releaseTreePointer)
    pointerWindow?.removeEventListener('pointercancel', releaseTreePointer)
    pointerWindow?.removeEventListener('blur', releaseTreePointer)
    pointerWindow = null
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

  treeTabBtn.addEventListener('click', () => {
    if (activeSubTab === 'tree') return closeFile()
    activeSubTab = 'tree'
    renderBody()
  })
  changesTabBtn.addEventListener('click', () => {
    if (options) return options.onChanges()
    if (activeSubTab === 'changes') return
    if (context !== workspace && !setFolder(workspace)) return
    activeSubTab = 'changes'
    renderBody()
  })
  newFileBtn.addEventListener('click', () => startPrompt({ kind: 'create_file', parentDir: '' }))
  newDirBtn.addEventListener('click', () => startPrompt({ kind: 'create_dir', parentDir: '' }))
  refreshBtn.addEventListener('click', () => {
    if (activeSubTab === 'changes' && changesViewHandle) {
      void changesViewHandle.refresh()
    } else {
      if (openFilePath && !hasUnsavedChanges()) {
        renderedViewerKey = null
      }
      void refreshTree()
      void refreshChangesOverlay()
    }
  })
  openExternalBtn.addEventListener('click', () => void intents.external())
  openFolderBtn.addEventListener('click', () => void intents.reveal())

  function setFolder(next: typeof workspace): boolean {
    const folderChanged = next.folderPath !== context.folderPath
    if (folderChanged && !canLeaveFile()) return false
    const sessionChanged = next.sessionId !== context.sessionId
    context = next
    if (folderChanged) {
      intents.invalidate()
      actionNotice.hidden = true
      navigation?.reset()
      savedTreeScrollTop = 0
      treeScrollHost.replaceChildren()
      directoryErrors.clear()
      visibleCounts.clear()
      treeError = ''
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
    return true
  }

  const unsubContext = subscribeWorkspaceContext(next => {
    if (next.sessionId !== workspace.sessionId || next.folderPath !== workspace.folderPath) intents.invalidate()
    if (options && next.sessionId !== options.owner.sessionId) return
    const keepFolder = context !== workspace && next.sessionId === workspace.sessionId && next.folderPath === workspace.folderPath
    workspace = next
    if (!keepFolder) setFolder(next)
  })

  const openRequest = (req: WorkspaceOpenFileRequest): void => {
    if (req.externalToken) return openFile(req)
    const relative = normalizeToWorkspaceRelative(req.filePath, workspace.folderPath)
    // A tool link from chat history must not silently replace the active workspace.
    const external = req.attachment &&
      !looksLikeUserPromptFilePath(relative) && splitAbsoluteFile(relative)
    if (external) {
      if (context.folderPath !== external.folderPath && !setFolder({ ...workspace, folderPath: external.folderPath })) return
      openFile({ ...req, filePath: external.filePath })
    } else {
      if (context !== workspace && !setFolder(workspace)) return
      openFile(req)
    }
  }
  const unsubOpenRequest = options ? () => {} : subscribeOpenWorkspaceFile(req => {
    consumePendingOpenWorkspaceFile()
    openRequest(req)
  })

  const unsubWorkspaceUpdate = window.api?.workspace?.onUpdated?.(payload => {
    if (context.folderPath && workspacePathKey(payload.folderPath) === workspacePathKey(context.folderPath)) {
      if (payload.mode) {
        watcherNotice.hidden = payload.mode === 'live'
        watcherNotice.textContent = payload.mode === 'offline'
          ? 'Связь с папкой потеряна. Данные могут устареть. Повторяем подключение…'
          : 'Проверяем файлы периодически. Изменения могут появляться с задержкой.'
      }
      scheduleRefresh()
    }
  }) ?? (() => {})

  const unsubChangesUpdate = window.api?.changes?.onUpdated?.(payload => {
    if (context.folderPath && workspacePathKey(payload.folderPath) === workspacePathKey(context.folderPath)) {
      if (activeSubTab !== 'changes') void refreshChangesOverlay()
    }
  }) ?? (() => {})

  let liveTreeTimer: number | undefined
  const unsubLiveStreams = subscribeLiveFileStreams((folder, relPath) => {
    if (!context.folderPath) return
    if (workspacePathKey(folder) !== workspacePathKey(context.folderPath)) return
    expandAncestors(relPath)
    if (activeSubTab !== 'tree' || liveTreeTimer !== undefined) return
    liveTreeTimer = window.setTimeout(() => {
      liveTreeTimer = undefined
      if (!destroyed && activeSubTab === 'tree') renderTreePane()
    }, 120)
  })

  const pending = options ? null : consumePendingOpenWorkspaceFile()
  if (pending) openRequest(pending)

  syncWatches(context.folderPath)
  void refreshTree()
  void refreshChangesOverlay()
  renderBody()

  return {
    hasUnsavedChanges,
    isSaving: () => promptBusy || Boolean(fileViewerHandle?.isSaving?.() || changesViewHandle?.isSaving?.()),
    destroy: () => {
      toolbarObserver.disconnect()
      destroyed = true
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
      if (liveTreeTimer !== undefined) window.clearTimeout(liveTreeTimer)
      intents.invalidate()
      releaseTreePointer()
      teardownViewer()
      teardownChanges()
      syncWatches(undefined)
      unsubContext()
      unsubOpenRequest()
      unsubWorkspaceUpdate()
      unsubChangesUpdate()
      unsubLiveStreams()
    }
  }
}
