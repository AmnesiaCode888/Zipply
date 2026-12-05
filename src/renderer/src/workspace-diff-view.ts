import hljs from 'highlight.js/lib/common'
import type { WorkspaceChangeEntry, WorkspaceFileDiff } from '../../shared/workspaceChanges'
import type { WorkspaceDiagnostic, WorkspaceDiagnostics, WorkspaceFilePreview } from '../../shared/workspaceFiles'
import { resolveTargetFileIcon } from './file-icons'
import { renderMarkdown } from './markdown'
import { handleMarkdownClick } from './markdown-actions'
import { getLiveFileStream, subscribeLiveFileStreams } from './services/liveFileStreams'
import {
  cacheUserPromptPath,
  ensureUserPromptPathLoaded,
  isUserPromptFilePath,
  looksLikeUserPromptFilePath
} from './services/settingsService'
import { formatByteSize, normalizeToWorkspaceRelative } from './services/workspaceContext'
import { renderWorkspaceSqliteViewer } from './workspace-sqlite-view'

const HIGHLIGHT_CHAR_LIMIT = 60_000
const STATUS_LETTER: Record<WorkspaceChangeEntry['status'], string> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  untracked: 'U',
  conflicted: '!'
}

const STATUS_TITLE: Record<WorkspaceChangeEntry['status'], string> = {
  modified: 'Изменён',
  added: 'Добавлен',
  deleted: 'Удалён',
  renamed: 'Переименован',
  copied: 'Скопирован',
  untracked: 'Новый (неотслеживаемый)',
  conflicted: 'Конфликт'
}

const HLJS_EXTENSION_MAP: Record<string, string> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  py: 'python',
  pyi: 'python',
  pyw: 'python',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  md: 'markdown',
  mdx: 'markdown',
  markdown: 'markdown',
  yml: 'yaml',
  yaml: 'yaml',
  html: 'xml',
  htm: 'xml',
  xml: 'xml',
  svg: 'xml',
  vue: 'xml',
  svelte: 'xml',
  css: 'css',
  scss: 'scss',
  less: 'less',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  ps1: 'powershell',
  psm1: 'powershell',
  psd1: 'powershell',
  bat: 'dos',
  cmd: 'dos',
  sql: 'sql',
  rs: 'rust',
  go: 'go',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  java: 'java',
  kt: 'kotlin',
  rb: 'ruby',
  php: 'php',
  swift: 'swift',
  lua: 'lua',
  toml: 'ini',
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
  env: 'ini',
  diff: 'diff',
  patch: 'diff'
}

export function renderPathBadgeIcon(target: string, fallbackClass = 'icon-document'): HTMLElement {
  const resolved = resolveTargetFileIcon(target, fallbackClass)
  if (resolved?.url) {
    const img = document.createElement('img')
    img.className = 'ws-file-icon'
    img.src = resolved.url
    img.alt = ''
    img.draggable = false
    return img
  }
  const span = document.createElement('span')
  span.className = `ui-icon pack-icon ws-file-icon-pack ${resolved?.fallbackClass || fallbackClass}`
  span.ariaHidden = 'true'
  return span
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export function resolveHljsLanguage(filePath: string): string | undefined {
  const base = filePath.split(/[\\/]/u).pop()?.toLowerCase() || ''
  if (base === 'dockerfile') return hljs.getLanguage('dockerfile') ? 'dockerfile' : undefined
  if (base === 'makefile') return hljs.getLanguage('makefile') ? 'makefile' : undefined
  if (base.startsWith('.env')) return hljs.getLanguage('ini') ? 'ini' : undefined
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot >= base.length - 1) return undefined
  const ext = base.slice(dot + 1)
  const candidate = HLJS_EXTENSION_MAP[ext] ?? ext
  return hljs.getLanguage(candidate) ? candidate : undefined
}

function isMarkdownFile(filePath: string): boolean {
  return /\.(?:md|mdx|markdown)$/iu.test(filePath)
}

function highlightCodeLineHtml(lineText: string, language?: string): string {
  if (!language || !lineText || lineText.length > 2000) return escapeHtml(lineText)
  try {
    return hljs.highlight(lineText, { language, ignoreIllegals: true }).value
  } catch {
    return escapeHtml(lineText)
  }
}

function createIconButton(
  iconClass: string,
  title: string,
  onClick: () => void,
  label?: string
): HTMLButtonElement {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = label ? 'ws-btn ws-btn-ghost' : 'ws-icon-btn'
  btn.title = title
  btn.ariaLabel = title
  const icon = document.createElement('span')
  icon.className = `ui-icon pack-icon ${iconClass}`
  icon.ariaHidden = 'true'
  btn.append(icon)
  if (label) {
    const text = document.createElement('span')
    text.textContent = label
    btn.append(text)
  }
  btn.addEventListener('click', onClick)
  return btn
}

export interface WorkspaceFileViewerOptions {
  getSessionId: () => string
  folderPath: string
  filePath: string
  isPersonalPrompt?: boolean
  startInEditMode?: boolean
  onBack?: () => void
  onSaved?: () => void
}

export interface MountedViewHandle {
  destroy: () => void
}

export function mountWorkspaceFileViewer(
  container: HTMLElement,
  opts: WorkspaceFileViewerOptions
): MountedViewHandle {
  let destroyed = false
  const objectUrls: string[] = []
  let diagTimer: number | undefined
  let diskSnapshot = ''
  let previewData: WorkspaceFilePreview | null = null
  let loadError: string | null = null
  let diagnosticsData: WorkspaceDiagnostics | null = null
  let resolvedPersonalPrompt = Boolean(opts.isPersonalPrompt)
  const isMd = isMarkdownFile(opts.filePath)
  let mode: 'view' | 'edit' | 'markdown' = opts.startInEditMode ? 'edit' : isMd ? 'markdown' : 'view'
  let diagOpen = false
  let saving = false
  let statusMessage = ''
  let statusKind: 'error' | 'info' | '' = ''

  const root = document.createElement('div')
  root.className = 'ws-viewer'
  container.replaceChildren(root)

  const cleanupResources = (): void => {
    if (diagTimer !== undefined) {
      window.clearTimeout(diagTimer)
      diagTimer = undefined
    }
    while (objectUrls.length) {
      URL.revokeObjectURL(objectUrls.pop()!)
    }
    window.api?.workspace?.cancelDiagnostics?.()
  }

  const runDiagnostics = async (sourceText?: string): Promise<void> => {
    if (resolvedPersonalPrompt || !opts.folderPath || !window.api?.workspace?.diagnostics) return
    try {
      const res = await window.api.workspace.diagnostics(opts.folderPath, opts.filePath, false, sourceText)
      if (destroyed) return
      if (res.data) {
        diagnosticsData = res.data
        updateDiagUi()
      }
    } catch {
      // ignore cancelled/unsupported diagnostics
    }
  }

  const header = document.createElement('div')
  header.className = 'ws-viewer-header'

  const pathGroup = document.createElement('div')
  pathGroup.className = 'ws-viewer-path-group'
  if (opts.onBack) {
    const backBtn = createIconButton('icon-chevron', 'К списку файлов', opts.onBack)
    backBtn.classList.add('ws-back-btn')
    pathGroup.append(backBtn)
  }
  pathGroup.append(renderPathBadgeIcon(opts.filePath))

  const pathLabel = document.createElement('span')
  pathLabel.className = 'ws-viewer-path'
  pathLabel.textContent = opts.filePath.replace(/\\/g, '/')
  pathLabel.title = pathLabel.textContent
  pathGroup.append(pathLabel)

  const dirtyDot = document.createElement('span')
  dirtyDot.className = 'ws-dirty-dot'
  dirtyDot.hidden = true
  dirtyDot.title = 'Есть несохранённые изменения'
  pathGroup.append(dirtyDot)

  const liveBadge = document.createElement('span')
  liveBadge.className = 'ws-live-badge'
  liveBadge.hidden = true
  pathGroup.append(liveBadge)

  const actionsGroup = document.createElement('div')
  actionsGroup.className = 'ws-viewer-actions'

  const diagBtn = document.createElement('button')
  diagBtn.type = 'button'
  diagBtn.className = 'ws-diag-pill'
  diagBtn.hidden = true

  const statusBar = document.createElement('div')
  statusBar.className = 'ws-inline-notice'
  statusBar.hidden = true

  const diagDrawer = document.createElement('div')
  diagDrawer.className = 'ws-diag-drawer zipply-scroll'
  diagDrawer.hidden = true

  const body = document.createElement('div')
  body.className = 'ws-viewer-body zipply-scroll'

  header.append(pathGroup, actionsGroup)
  root.append(header, statusBar, diagDrawer, body)

  const setNotice = (message: string, kind: 'error' | 'info' | '' = 'info'): void => {
    statusMessage = message
    statusKind = kind
    statusBar.hidden = !statusMessage
    statusBar.dataset.kind = statusKind
    statusBar.textContent = statusMessage
  }

  let editorEl: HTMLTextAreaElement | undefined
  let codePreEl: HTMLPreElement | undefined
  let codeGutterEl: HTMLDivElement | undefined
  let codeEl: HTMLElement | undefined
  let lastLiveLineCount = 0
  let liveStreamTimer: number | undefined
  let lastLiveRenderAt = 0

  const jumpToLine = (line: number): void => {
    if (mode === 'edit' && editorEl) {
      const lines = editorEl.value.split('\n')
      let offset = 0
      for (let i = 0; i < Math.min(line - 1, lines.length); i++) {
        offset += lines[i].length + 1
      }
      editorEl.focus()
      editorEl.setSelectionRange(offset, offset + (lines[line - 1]?.length ?? 0))
      const lineHeight = 19
      editorEl.scrollTop = Math.max(0, (line - 4) * lineHeight)
    } else if (codePreEl) {
      const lineHeight = 19
      body.scrollTop = Math.max(0, (line - 4) * lineHeight)
    }
  }

  const updateDiagUi = (): void => {
    if (!diagnosticsData || !diagnosticsData.supported) {
      diagBtn.hidden = true
      diagDrawer.hidden = true
      return
    }
    const count = diagnosticsData.items.length
    diagBtn.hidden = false
    diagBtn.dataset.hasErrors = String(count > 0)
    diagBtn.textContent = count > 0 ? `⚠ ${count}` : '✓'
    diagBtn.title = count > 0 ? `Проблем диагностики: ${count}` : 'Ошибок не найдено'

    if (!diagOpen || count === 0) {
      diagDrawer.hidden = true
      return
    }
    diagDrawer.hidden = false
    const frag = document.createDocumentFragment()
    diagnosticsData.items.forEach((item: WorkspaceDiagnostic) => {
      const row = document.createElement('button')
      row.type = 'button'
      row.className = 'ws-diag-item'
      const loc = document.createElement('span')
      loc.className = 'ws-diag-loc'
      loc.textContent = `${item.line}:${item.column}`
      const msg = document.createElement('span')
      msg.className = 'ws-diag-msg'
      msg.textContent = item.message
      row.append(loc, msg)
      row.addEventListener('click', () => jumpToLine(item.line))
      frag.append(row)
    })
    diagDrawer.replaceChildren(frag)
  }

  diagBtn.addEventListener('click', () => {
    if (!diagnosticsData?.items.length) return
    diagOpen = !diagOpen
    updateDiagUi()
  })

  const saveEditor = async (): Promise<void> => {
    if (!editorEl || saving) return
    const nextText = editorEl.value
    if (nextText === diskSnapshot) return

    if (resolvedPersonalPrompt) {
      const saveUserPrompt = window.api?.userPrompt?.save
      if (!saveUserPrompt) return
      saving = true
      setNotice('Сохраняю…', 'info')
      renderActions()
      try {
        const saved = await saveUserPrompt(nextText)
        if (destroyed) return
        cacheUserPromptPath(saved.filePath)
        diskSnapshot = saved.content
        previewData = { kind: 'text', text: saved.content, size: saved.bytes }
        dirtyDot.hidden = true
        setNotice('Сохранено', 'info')
        window.setTimeout(() => {
          if (!destroyed && statusMessage === 'Сохранено') setNotice('')
        }, 1600)
        opts.onSaved?.()
      } catch (err) {
        if (!destroyed) setNotice(err instanceof Error ? err.message : 'Ошибка сохранения', 'error')
      } finally {
        saving = false
        if (!destroyed) renderActions()
      }
      return
    }

    const writeText = window.api?.workspace?.writeText
    if (!writeText || !opts.folderPath) return
    saving = true
    setNotice('Сохраняю…', 'info')
    renderActions()
    try {
      const res = await writeText(
        opts.folderPath,
        opts.filePath,
        diskSnapshot,
        nextText,
        opts.getSessionId()
      )
      if (destroyed) return
      if (res.error) {
        setNotice(res.error, 'error')
      } else {
        diskSnapshot = nextText
        previewData = { kind: 'text', text: nextText, size: new Blob([nextText]).size }
        dirtyDot.hidden = true
        setNotice('Сохранено', 'info')
        window.setTimeout(() => {
          if (!destroyed && statusMessage === 'Сохранено') setNotice('')
        }, 1600)
        opts.onSaved?.()
      }
    } catch (err) {
      if (!destroyed) setNotice(err instanceof Error ? err.message : 'Ошибка сохранения', 'error')
    } finally {
      saving = false
      if (!destroyed) renderActions()
    }
  }

  const renderBody = (): void => {
    editorEl = undefined
    codePreEl = undefined
    codeGutterEl = undefined
    codeEl = undefined
    lastLiveLineCount = 0
    while (objectUrls.length) URL.revokeObjectURL(objectUrls.pop()!)

    if (loadError) {
      const box = document.createElement('div')
      box.className = 'ws-empty-state'
      box.textContent = 'Предпросмотр файла недоступен.'
      body.replaceChildren(box)
      return
    }

    if (!previewData) {
      const loading = document.createElement('div')
      loading.className = 'ws-empty-state'
      loading.textContent = 'Загрузка файла…'
      body.replaceChildren(loading)
      return
    }

    if (previewData.kind === 'image') {
      const wrap = document.createElement('div')
      wrap.className = 'ws-media-preview'
      const url = URL.createObjectURL(new Blob([new Uint8Array(previewData.bytes)], { type: previewData.mime }))
      objectUrls.push(url)
      const img = document.createElement('img')
      img.src = url
      img.alt = opts.filePath
      img.title = 'Нажмите, чтобы увеличить/уменьшить'
      img.addEventListener('click', () => {
        wrap.dataset.zoomed = wrap.dataset.zoomed === 'true' ? 'false' : 'true'
      })
      const meta = document.createElement('div')
      meta.className = 'ws-media-meta'
      const sizeText = formatByteSize(previewData.size)
      meta.textContent = sizeText
      img.addEventListener('load', () => {
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          meta.textContent = `${img.naturalWidth} × ${img.naturalHeight} · ${sizeText}`
        }
      })
      wrap.append(img, meta)
      body.replaceChildren(wrap)
      return
    }

    if (previewData.kind === 'video') {
      const wrap = document.createElement('div')
      wrap.className = 'ws-media-preview'
      const url = URL.createObjectURL(new Blob([new Uint8Array(previewData.bytes)], { type: previewData.mime }))
      objectUrls.push(url)
      const video = document.createElement('video')
      video.src = url
      video.controls = true
      video.playsInline = true
      video.preload = 'metadata'
      const meta = document.createElement('div')
      meta.className = 'ws-media-meta'
      const sizeText = formatByteSize(previewData.size)
      meta.textContent = sizeText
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
      wrap.append(video, meta)
      body.replaceChildren(wrap)
      return
    }

    if (previewData.kind === 'sqlite') {
      renderWorkspaceSqliteViewer(body, {
        folderPath: opts.folderPath,
        filePath: opts.filePath,
        data: previewData,
        isDestroyed: () => destroyed
      })
      return
    }

    if (previewData.kind === 'binary' || previewData.kind === 'too-large') {
      const box = document.createElement('div')
      box.className = 'ws-empty-state'
      box.textContent = previewData.kind === 'binary'
        ? `Бинарный файл (${formatByteSize(previewData.size)}).`
        : `Файл слишком велик для предпросмотра (${formatByteSize(previewData.size)}).`
      body.replaceChildren(box)
      return
    }

    const text = previewData.text
    if (mode === 'edit') {
      const textarea = document.createElement('textarea')
      textarea.className = 'ws-editor zipply-scroll'
      textarea.spellcheck = false
      textarea.value = text
      textarea.ariaLabel = `Редактирование ${opts.filePath}`
      textarea.addEventListener('input', () => {
        dirtyDot.hidden = textarea.value === diskSnapshot
        renderActions()
        if (diagTimer !== undefined) window.clearTimeout(diagTimer)
        diagTimer = window.setTimeout(() => {
          void runDiagnostics(textarea.value)
        }, 350)
      })
      textarea.addEventListener('keydown', event => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
          event.preventDefault()
          void saveEditor()
        }
      })
      editorEl = textarea
      body.replaceChildren(textarea)
      return
    }

    if (mode === 'markdown' && isMd) {
      const mdWrap = document.createElement('div')
      mdWrap.className = 'ws-markdown-preview chat-reply-copy'
      mdWrap.addEventListener('click', handleMarkdownClick)
      mdWrap.replaceChildren(renderMarkdown(text))
      body.replaceChildren(mdWrap)
      return
    }

    const lines = text.split('\n')
    const grid = document.createElement('div')
    grid.className = 'ws-code-view'

    const gutter = document.createElement('div')
    gutter.className = 'ws-code-gutter'
    gutter.ariaHidden = 'true'
    gutter.textContent = lines.map((_, idx) => String(idx + 1)).join('\n')

    const pre = document.createElement('pre')
    pre.className = 'ws-code-pre'
    const code = document.createElement('code')
    const lang = resolveHljsLanguage(opts.filePath)
    if (lang && text.length <= HIGHLIGHT_CHAR_LIMIT) {
      code.innerHTML = hljs.highlight(text, { language: lang, ignoreIllegals: true }).value
    } else {
      code.innerHTML = escapeHtml(text)
    }
    pre.append(code)
    codePreEl = pre
    codeGutterEl = gutter
    codeEl = code
    lastLiveLineCount = lines.length
    grid.append(gutter, pre)
    body.replaceChildren(grid)
  }

  const renderActions = (): void => {
    const items: HTMLElement[] = [diagBtn]
    if (previewData?.kind === 'text') {
      if (mode === 'edit') {
        const isDirty = editorEl ? editorEl.value !== diskSnapshot : false
        const saveBtn = createIconButton('icon-complete', 'Сохранить (Ctrl+S)', () => void saveEditor(), 'Сохранить')
        saveBtn.disabled = !isDirty || saving
        if (isDirty) saveBtn.classList.add('ws-btn-primary')
        const cancelBtn = createIconButton('icon-close', 'Выйти из редактирования', () => {
          mode = isMd ? 'markdown' : 'view'
          dirtyDot.hidden = true
          setNotice('')
          renderActions()
          renderBody()
        })
        items.push(saveBtn, cancelBtn)
      } else {
        if (isMd) {
          const mdSwitch = document.createElement('div')
          mdSwitch.className = 'ws-segmented ws-md-switch'
          mdSwitch.role = 'group'
          mdSwitch.ariaLabel = 'Формат чтения Markdown'

          const normBtn = document.createElement('button')
          normBtn.type = 'button'
          normBtn.className = 'ws-segmented-btn'
          normBtn.textContent = 'Норм'
          normBtn.ariaPressed = String(mode === 'markdown')
          normBtn.addEventListener('click', () => {
            if (mode === 'markdown') return
            mode = 'markdown'
            renderActions()
            renderBody()
          })

          const rawBtn = document.createElement('button')
          rawBtn.type = 'button'
          rawBtn.className = 'ws-segmented-btn'
          rawBtn.textContent = 'Raw'
          rawBtn.ariaPressed = String(mode === 'view')
          rawBtn.addEventListener('click', () => {
            if (mode === 'view') return
            mode = 'view'
            renderActions()
            renderBody()
          })

          mdSwitch.append(normBtn, rawBtn)
          items.push(mdSwitch)
        }
        const editBtn = createIconButton('icon-edit', 'Редактировать файл', () => {
          mode = 'edit'
          renderActions()
          renderBody()
          editorEl?.focus()
        })
        items.push(editBtn)
      }
    }
    if (resolvedPersonalPrompt) {
      const revealPersonalPrompt = window.api?.userPrompt?.reveal
      if (revealPersonalPrompt) {
        items.push(createIconButton('icon-folder', 'Показать в проводнике', () => {
          void revealPersonalPrompt()
        }))
      }
    } else {
      const revealFile = window.api?.workspace?.revealFile
      if (revealFile && opts.folderPath && !loadError) {
        items.push(createIconButton('icon-folder', 'Показать в проводнике', () => {
          void revealFile(opts.folderPath, opts.filePath)
        }))
      }
    }
    actionsGroup.replaceChildren(...items)
  }

  let wasLiveStreaming = false
  const viewerNormRel = normalizeToWorkspaceRelative(opts.filePath, opts.folderPath).toLowerCase()

  const loadFromDisk = async (): Promise<void> => {
    if (!resolvedPersonalPrompt && looksLikeUserPromptFilePath(opts.filePath)) {
      await ensureUserPromptPathLoaded()
      if (destroyed) return
      resolvedPersonalPrompt = isUserPromptFilePath(opts.filePath)
    }

    if (resolvedPersonalPrompt) {
      const getUserPrompt = window.api?.userPrompt?.get
      if (!getUserPrompt) {
        loadError = 'Просмотр личного промпта недоступен в этом режиме.'
        previewData = null
        setNotice(loadError, 'error')
        renderActions()
        renderBody()
        return
      }
      try {
        const state = await getUserPrompt()
        if (destroyed) return
        cacheUserPromptPath(state.filePath)
        loadError = null
        setNotice('')
        previewData = { kind: 'text', text: state.content, size: state.bytes }
        diskSnapshot = state.content
        renderActions()
        renderBody()
        if (opts.startInEditMode) editorEl?.focus()
      } catch (err) {
        if (!destroyed) {
          loadError = err instanceof Error ? err.message : 'Ошибка чтения личного промпта.'
          previewData = null
          setNotice(loadError, 'error')
          renderActions()
          renderBody()
        }
      }
      return
    }

    const readPreview = window.api?.workspace?.readPreview
    if (!readPreview) {
      loadError = 'Просмотр файлов недоступен в этом режиме.'
      previewData = null
      setNotice(loadError, 'error')
      renderActions()
      renderBody()
      return
    }
    if (!opts.folderPath) {
      loadError = 'Папка проекта не выбрана.'
      previewData = null
      setNotice(loadError, 'error')
      renderActions()
      renderBody()
      return
    }
    try {
      const res = await readPreview(opts.folderPath, opts.filePath)
      if (destroyed) return
      const activeLive = getLiveFileStream(opts.folderPath, opts.filePath)
      if (res.error || !res.data) {
        if (activeLive && (activeLive.status === 'streaming' || activeLive.status === 'applying')) {
          return
        }
        loadError = res.error || 'Не удалось открыть файл.'
        previewData = null
        setNotice(loadError, 'error')
        renderActions()
        renderBody()
        return
      }
      if (activeLive && (activeLive.status === 'streaming' || activeLive.status === 'applying')) {
        return
      }
      loadError = null
      setNotice('')
      previewData = res.data
      if (res.data.kind === 'text') {
        diskSnapshot = res.data.text
        void runDiagnostics()
      }
      renderActions()
      renderBody()
      if (opts.startInEditMode) editorEl?.focus()
    } catch (err) {
      if (!destroyed && !getLiveFileStream(opts.folderPath, opts.filePath)) {
        loadError = err instanceof Error ? err.message : 'Ошибка чтения файла.'
        previewData = null
        setNotice(loadError, 'error')
        renderActions()
        renderBody()
      }
    }
  }

  const syncLiveOverlay = (): void => {
    const live = getLiveFileStream(opts.folderPath, opts.filePath)
    if (live && (live.status === 'streaming' || live.status === 'applying')) {
      const firstLiveFrame = !wasLiveStreaming
      wasLiveStreaming = true
      liveBadge.hidden = false
      const statSuffix = live.additions > 0 || live.deletions > 0
        ? ` ${live.additions > 0 ? `+${live.additions}` : ''}${live.additions > 0 && live.deletions > 0 ? ' ' : ''}${live.deletions > 0 ? `-${live.deletions}` : ''}`
        : ''
      liveBadge.textContent = `LIVE${statSuffix}`
      if (mode !== 'edit') {
        const wasNearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 64
        const streamText = live.content
        const needsActionsRender = firstLiveFrame || previewData?.kind !== 'text'
        previewData = { kind: 'text', text: streamText, size: streamText.length }
        if (needsActionsRender) {
          setNotice('')
          renderActions()
        }
        if (mode !== 'markdown' && codeGutterEl && codeEl) {
          const lineCount = streamText.split('\n').length
          if (lineCount !== lastLiveLineCount) {
            lastLiveLineCount = lineCount
            codeGutterEl.textContent = Array.from({ length: lineCount }, (_, idx) => String(idx + 1)).join('\n')
          }
          const lang = resolveHljsLanguage(opts.filePath)
          if (lang && streamText.length <= HIGHLIGHT_CHAR_LIMIT) {
            codeEl.innerHTML = hljs.highlight(streamText, { language: lang, ignoreIllegals: true }).value
          } else {
            codeEl.textContent = streamText
          }
        } else {
          renderBody()
        }
        if (wasNearBottom) {
          body.scrollTop = body.scrollHeight
        }
      }
      lastLiveRenderAt = performance.now()
      return
    }
    liveBadge.hidden = true
    if (wasLiveStreaming) {
      wasLiveStreaming = false
      void loadFromDisk()
    }
  }

  const scheduleLiveSync = (): void => {
    const live = getLiveFileStream(opts.folderPath, opts.filePath)
    if (!live || (live.status !== 'streaming' && live.status !== 'applying')) {
      if (liveStreamTimer !== undefined) {
        window.clearTimeout(liveStreamTimer)
        liveStreamTimer = undefined
      }
      syncLiveOverlay()
      return
    }
    const wait = Math.max(0, 80 - (performance.now() - lastLiveRenderAt))
    if (wait === 0 && liveStreamTimer === undefined) {
      syncLiveOverlay()
      return
    }
    if (liveStreamTimer !== undefined) return
    liveStreamTimer = window.setTimeout(() => {
      liveStreamTimer = undefined
      if (!destroyed) syncLiveOverlay()
    }, wait)
  }

  const unsubLive = !resolvedPersonalPrompt && opts.folderPath
    ? subscribeLiveFileStreams((folder, relPath) => {
        const cleanFolder = folder.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
        const targetFolder = opts.folderPath.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
        if (cleanFolder !== targetFolder || relPath.toLowerCase() !== viewerNormRel) return
        scheduleLiveSync()
      })
    : () => {}

  const unsubUserPrompt = window.api?.userPrompt?.onChanged?.((state) => {
    cacheUserPromptPath(state.filePath)
    if (destroyed || !resolvedPersonalPrompt || mode === 'edit') return
    loadError = null
    setNotice('')
    diskSnapshot = state.content
    previewData = { kind: 'text', text: state.content, size: state.bytes }
    renderActions()
    renderBody()
  }) ?? (() => {})

  renderActions()
  renderBody()
  syncLiveOverlay()
  void loadFromDisk()

  return {
    destroy: () => {
      destroyed = true
      if (liveStreamTimer !== undefined) window.clearTimeout(liveStreamTimer)
      unsubLive()
      unsubUserPrompt()
      cleanupResources()
    }
  }
}

export interface WorkspaceDiffViewerOptions {
  folderPath: string
  entry: WorkspaceChangeEntry
  diff: WorkspaceFileDiff
  expanded?: boolean
  onToggleExpand?: () => void
  onOpenFile?: (filePath: string) => void
  onRevertHunk?: (hunkIndex: number) => Promise<void>
  onDiscardFile?: () => Promise<void>
}

export function renderWorkspaceDiffViewer(
  container: HTMLElement,
  opts: WorkspaceDiffViewerOptions
): void {
  const { entry, diff } = opts
  const wrap = document.createElement('div')
  wrap.className = 'ws-diff-viewer'

  const header = document.createElement('div')
  header.className = 'ws-diff-header'

  const titleWrap = document.createElement('div')
  titleWrap.className = 'ws-diff-title-wrap'

  const statusTag = document.createElement('span')
  statusTag.className = `ws-status-badge ws-status-${entry.status}`
  statusTag.textContent = STATUS_LETTER[entry.status]
  statusTag.title = STATUS_TITLE[entry.status]

  const pathSpan = document.createElement('span')
  pathSpan.className = 'ws-diff-path'
  pathSpan.textContent = entry.oldPath ? `${entry.oldPath} → ${entry.path}` : entry.path
  pathSpan.title = pathSpan.textContent

  titleWrap.append(statusTag, renderPathBadgeIcon(entry.path), pathSpan)

  const actionWrap = document.createElement('div')
  actionWrap.className = 'ws-diff-actions'

  if (opts.onOpenFile && entry.status !== 'deleted') {
    actionWrap.append(createIconButton('icon-document', 'Открыть файл', () => opts.onOpenFile?.(entry.path)))
  }

  if (opts.onDiscardFile) {
    let armed = false
    let armTimer: number | undefined
    const discardBtn = document.createElement('button')
    discardBtn.type = 'button'
    discardBtn.className = 'ws-btn ws-btn-danger-ghost'
    discardBtn.textContent = 'Откатить'
    discardBtn.title = 'Отменить изменения в этом файле'
    discardBtn.addEventListener('click', () => {
      if (!armed) {
        armed = true
        discardBtn.textContent = 'Точно?'
        discardBtn.dataset.armed = 'true'
        armTimer = window.setTimeout(() => {
          armed = false
          discardBtn.textContent = 'Откатить'
          delete discardBtn.dataset.armed
        }, 2500)
        return
      }
      if (armTimer !== undefined) window.clearTimeout(armTimer)
      discardBtn.disabled = true
      void opts.onDiscardFile?.()
    })
    actionWrap.append(discardBtn)
  }

  if (opts.onToggleExpand) {
    const expandBtn = createIconButton(
      'icon-chevron',
      opts.expanded ? 'Показать список файлов' : 'Развернуть diff',
      opts.onToggleExpand
    )
    expandBtn.classList.add(opts.expanded ? 'ws-expand-active' : 'ws-expand-idle')
    actionWrap.append(expandBtn)
  }

  header.append(titleWrap, actionWrap)
  wrap.append(header)

  if (diff.warning || diff.truncated) {
    const note = document.createElement('div')
    note.className = 'ws-inline-notice'
    note.dataset.kind = 'info'
    note.textContent = diff.warning || 'Показана часть различий (файл усечён).'
    wrap.append(note)
  }

  const content = document.createElement('div')
  content.className = 'ws-diff-scroll zipply-scroll'

  if (diff.kind !== 'text' || diff.hunks.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'ws-empty-state'
    empty.textContent = diff.kind === 'binary'
      ? 'Бинарный файл — текстовый diff недоступен.'
      : diff.kind === 'too-large'
        ? 'Файл слишком велик для отображения diff.'
        : 'Нет текстовых отличий для отображения.'
    content.append(empty)
  } else {
    const lang = resolveHljsLanguage(entry.path)
    const canRevertHunk = Boolean(opts.onRevertHunk) && entry.status === 'modified'
    for (const hunk of diff.hunks) {
      const hunkBox = document.createElement('div')
      hunkBox.className = 'ws-hunk'

      const hunkHead = document.createElement('div')
      hunkHead.className = 'ws-hunk-header'
      const hunkTitle = document.createElement('span')
      hunkTitle.className = 'ws-hunk-title'
      hunkTitle.textContent = hunk.header
      hunkHead.append(hunkTitle)

      if (canRevertHunk) {
        const revertBtn = document.createElement('button')
        revertBtn.type = 'button'
        revertBtn.className = 'ws-hunk-revert'
        revertBtn.textContent = 'Откатить фрагмент'
        revertBtn.addEventListener('click', () => {
          revertBtn.disabled = true
          void opts.onRevertHunk?.(hunk.index)
        })
        hunkHead.append(revertBtn)
      }
      hunkBox.append(hunkHead)

      const linesWrap = document.createElement('div')
      linesWrap.className = 'ws-hunk-lines'
      for (const line of hunk.lines) {
        const row = document.createElement('div')
        row.className = `ws-diff-line ws-diff-${line.type}`

        const oldNum = document.createElement('span')
        oldNum.className = 'ws-diff-num'
        oldNum.textContent = line.oldLine !== undefined ? String(line.oldLine) : ''

        const newNum = document.createElement('span')
        newNum.className = 'ws-diff-num'
        newNum.textContent = line.newLine !== undefined ? String(line.newLine) : ''

        const sign = document.createElement('span')
        sign.className = 'ws-diff-sign'
        sign.textContent = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '

        const text = document.createElement('span')
        text.className = 'ws-diff-text'
        if (lang) text.innerHTML = highlightCodeLineHtml(line.text, lang)
        else text.textContent = line.text

        row.append(oldNum, newNum, sign, text)
        linesWrap.append(row)
      }
      hunkBox.append(linesWrap)
      content.append(hunkBox)
    }
  }

  wrap.append(content)
  container.replaceChildren(wrap)
}
