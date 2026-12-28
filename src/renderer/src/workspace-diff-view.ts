import { controlIcon } from './control-icon'
import { changeBadge } from './workspace-change-badge'
import { mergeWorkspaceText } from './services/mergeWorkspaceText'
import hljs from 'highlight.js/lib/common'
import type { WorkspaceChangeEntry, WorkspaceFileDiff } from '../../shared/workspaceChanges'
import type { WorkspaceDiagnostic, WorkspaceDiagnostics, WorkspaceFilePreview } from '../../shared/workspaceFiles'
import { getLiveFileStream, subscribeLiveFileStreams } from './services/liveFileStreams'
import {
  cacheUserPromptPath,
  ensureUserPromptPathLoaded,
  isUserPromptFilePath,
  looksLikeUserPromptFilePath
} from './services/settingsService'
import { normalizeToWorkspaceRelative, workspacePathKey } from './services/workspaceContext'
import {
  escapeHtml,
  HIGHLIGHT_CHAR_LIMIT,
  renderCodePreviewGrid,
  renderPathBadgeIcon,
  resolveHljsLanguage
} from './viewers/code-preview-helpers'
import { isFormattedPreviewCapable, renderPreviewContent } from './viewers/preview-router'
import { openUniversalPreviewModal } from './viewers/universal-preview-modal'

export { renderCodePreviewGrid, renderPathBadgeIcon, resolveHljsLanguage }

function hasFormattedTextMode(filePath: string): boolean {
  return /\.(?:md|mdx|markdown|csv|tsv|ipynb|svg)$/iu.test(filePath)
}

function getFormattedSwitchLabels(filePath: string): { formatted: string; raw: string; ariaLabel: string } {
  if (/\.(?:csv|tsv)$/iu.test(filePath)) return { formatted: 'Таблица', raw: 'Текст', ariaLabel: 'Формат чтения таблицы' }
  if (/\.ipynb$/iu.test(filePath)) return { formatted: 'Блокнот', raw: 'Raw', ariaLabel: 'Формат чтения блокнота' }
  if (/\.svg$/iu.test(filePath)) return { formatted: 'Превью', raw: 'Код', ariaLabel: 'Формат просмотра SVG' }
  return { formatted: 'Норм', raw: 'Raw', ariaLabel: 'Формат чтения Markdown' }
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
  displayName?: string
  externalToken?: string
  isPersonalPrompt?: boolean
  startInEditMode?: boolean
  fileActions?: HTMLButtonElement
  onBack?: () => void
  onSaved?: () => void
}

export interface MountedViewHandle {
  destroy: () => void
  hasUnsavedChanges?: () => boolean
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
  const isFormattedFile = hasFormattedTextMode(opts.filePath)
  let mode: 'view' | 'edit' | 'formatted' = opts.startInEditMode ? 'edit' : isFormattedFile ? 'formatted' : 'view'
  let diagOpen = false
  let saving = false
  let formattedDirty = false
  const hasUnsavedChanges = (): boolean =>
    saving || formattedDirty || Boolean(editorEl && editorEl.value !== diskSnapshot)
  let statusMessage = ''
  let statusKind: 'error' | 'info' | '' = ''
  let previewChildDestroy: (() => void) | undefined

  const root = document.createElement('div')
  root.className = 'ws-viewer'
  container.replaceChildren(root)

  const cleanupPreviewChild = (): void => {
    if (previewChildDestroy) {
      try {
        previewChildDestroy()
      } catch {
        // ignore child viewer cleanup errors
      }
      previewChildDestroy = undefined
    }
  }

  const cleanupResources = (): void => {
    cleanupPreviewChild()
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
  const displayLabel = opts.displayName?.trim() || opts.filePath.replace(/\\/g, '/')
  pathGroup.append(renderPathBadgeIcon(displayLabel))

  const pathLabel = document.createElement('span')
  pathLabel.className = 'ws-viewer-path'
  pathLabel.textContent = displayLabel
  pathLabel.title = opts.displayName ? `${displayLabel} (${opts.filePath.replace(/\\/g, '/')})` : displayLabel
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
  if (opts.fileActions) header.append(opts.fileActions)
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
    diagBtn.replaceChildren(controlIcon(count > 0 ? 'warning' : 'complete'))
    if (count > 0) diagBtn.append(String(count))
    diagBtn.title = count > 0 ? `Проблем диагностики: ${count}` : 'Ошибок не найдено'
    diagBtn.ariaLabel = diagBtn.title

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

  let conflictDialog: HTMLDialogElement | undefined
  const showFileConflict = (local: string, disk: string): void => {
    conflictDialog?.close()
    const base = diskSnapshot
    const merged = mergeWorkspaceText(base, local, disk)
    const panel = document.createElement('dialog')
    conflictDialog = panel
    panel.className = 'ws-conflict-dialog'
    panel.ariaLabel = 'Конфликт сохранения'
    panel.addEventListener('close', () => panel.remove(), { once: true })
    const title = document.createElement('h2')
    title.textContent = 'Файл изменился на диске'
    const versions = document.createElement('div')
    versions.className = 'ws-conflict-versions'
    const addVersion = (parent: HTMLElement, label: string, text: string, readOnly = true): HTMLTextAreaElement => {
      const field = document.createElement('label')
      field.textContent = label
      const input = document.createElement('textarea')
      input.value = text
      input.readOnly = readOnly
      input.spellcheck = false
      field.append(input)
      parent.append(field)
      return input
    }
    addVersion(versions, 'Исходный текст', base)
    addVersion(versions, 'Ваши исправления', local)
    addVersion(versions, 'Версия на диске', disk)
    panel.append(title, versions)
    const draft = addVersion(panel, merged === null ? 'Объедините правки вручную' : 'Предложенное объединение', merged ?? local, false)
    const controls = document.createElement('div')
    controls.className = 'ws-conflict-controls'
    const message = document.createElement('span')
    message.setAttribute('role', 'status')
    const button = (label: string, action: () => void): HTMLButtonElement => {
      const result = document.createElement('button')
      result.type = 'button'
      result.className = 'ws-btn ws-btn-ghost'
      result.textContent = label
      result.addEventListener('click', action)
      controls.append(result)
      return result
    }
    button('Закрыть', () => panel.close())
    const copy = button('Сохранить копию правок', () => {
      const createFile = window.api?.workspace?.createFile
      if (!createFile || !opts.folderPath) return
      copy.disabled = true
      const relative = opts.filePath.replace(/\\/g, '/')
      const extension = relative.lastIndexOf('.')
      const suffix = '.zipply-copy-' + Date.now()
      const name = extension > relative.lastIndexOf('/') + 1
        ? relative.slice(0, extension) + suffix + relative.slice(extension)
        : relative + suffix
      void createFile(opts.folderPath, name, local).then(result => {
        if (result.error) {
          message.textContent = result.error
          return
        }
        panel.close()
        setNotice('Копия сохранена: ' + name)
      }).catch(() => { message.textContent = 'Не удалось сохранить копию.' })
        .finally(() => { copy.disabled = false })
    })
    const apply = button('Применить как черновик', () => {
      diskSnapshot = disk
      previewData = { kind: 'text', text: disk, size: new Blob([disk]).size }
      if (!editorEl) { mode = 'edit'; renderBody() }
      if (editorEl) {
        editorEl.value = draft.value
        editorEl.dispatchEvent(new Event('input'))
      }
      panel.close()
      setNotice('Проверьте черновик и сохраните файл.')
    })
    apply.className = 'ws-btn ws-btn-primary'
    draft.autofocus = true
    panel.append(controls, message)
    root.append(panel)
    panel.showModal()
  }

  const finishEditorSave = (submitted: string): void => {
    if (editorEl?.value === submitted && submitted !== diskSnapshot) editorEl.value = diskSnapshot
    dirtyDot.hidden = !editorEl || editorEl.value === diskSnapshot
    setNotice(dirtyDot.hidden ? 'Сохранено' : 'Есть несохранённые изменения', 'info')
    window.setTimeout(() => {
      if (!destroyed && statusMessage === 'Сохранено') setNotice('')
    }, 1600)
    opts.onSaved?.()
  }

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
        finishEditorSave(nextText)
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
        if (res.conflict) showFileConflict(editorEl?.value ?? nextText, res.conflict.diskText)
      } else {
        diskSnapshot = nextText
        previewData = { kind: 'text', text: nextText, size: new Blob([nextText]).size }
        finishEditorSave(nextText)
      }
    } catch (err) {
      if (!destroyed) setNotice(err instanceof Error ? err.message : 'Ошибка сохранения', 'error')
    } finally {
      saving = false
      if (!destroyed) renderActions()
    }
  }

  const renderBody = (): void => {
    cleanupPreviewChild()
    formattedDirty = false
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

    if (previewData.kind === 'text' && mode === 'edit') {
      const text = previewData.text
      const textarea = document.createElement('textarea')
      textarea.className = 'ws-editor zipply-scroll'
      textarea.spellcheck = false
      textarea.value = text
      textarea.ariaLabel = `Редактирование ${opts.filePath}`
      textarea.addEventListener('input', () => {
        dirtyDot.hidden = textarea.value === diskSnapshot
        if (statusMessage === 'Сохранено' || statusMessage === 'Есть несохранённые изменения') setNotice('')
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

    const querySqliteFn = opts.externalToken
      ? (req: import('../../shared/workspaceFiles').SqliteQueryRequest) =>
          window.api!.workspace.queryExternalSqlite!(opts.externalToken!, req)
      : (req: import('../../shared/workspaceFiles').SqliteQueryRequest) =>
          window.api!.workspace.querySqlite!(opts.folderPath, opts.filePath, req)

    const querySpreadsheetFn = opts.externalToken
      ? (req: import('../../shared/workspaceFiles').SpreadsheetQueryRequest) =>
          window.api!.workspace.queryExternalSpreadsheet!(opts.externalToken!, req)
      : (req: import('../../shared/workspaceFiles').SpreadsheetQueryRequest) =>
          window.api!.workspace.querySpreadsheet!(opts.folderPath, opts.filePath, req)

    const readArchiveEntryFn = opts.externalToken
      ? (entryPath: string) =>
          window.api!.workspace.readExternalArchiveEntry!(opts.externalToken!, entryPath)
      : (entryPath: string) =>
          window.api!.workspace.readArchiveEntry!(opts.folderPath, opts.filePath, entryPath)

    const readTextChunkFn = opts.externalToken && window.api?.workspace?.readExternalTextChunk
      ? (req: import('../../shared/workspaceFiles').TextChunkQueryRequest) =>
          window.api!.workspace.readExternalTextChunk!(opts.externalToken!, req)
      : !opts.externalToken && opts.folderPath && window.api?.workspace?.readTextChunk
        ? (req: import('../../shared/workspaceFiles').TextChunkQueryRequest) =>
            window.api!.workspace.readTextChunk!(opts.folderPath, opts.filePath, req)
        : undefined

    const onSaveTextFn = !opts.externalToken && !resolvedPersonalPrompt && opts.folderPath && window.api?.workspace && previewData?.kind === 'text' && !previewData.truncated
      ? async (nextText: string): Promise<void> => {
          const res = await window.api!.workspace.writeText!(
            opts.folderPath,
            opts.filePath,
            diskSnapshot,
            nextText,
            opts.getSessionId?.()
          ).catch(error => ({ error: error instanceof Error ? error.message : 'Ошибка сохранения', conflict: undefined }))
          if (destroyed) return
          if (res.error) {
            setNotice(res.error, 'error')
            if (res.conflict) showFileConflict(nextText, res.conflict.diskText)
            throw new Error(res.error)
          }
          setNotice('')
          diskSnapshot = nextText
          previewData = { kind: 'text', text: nextText, size: nextText.length }
          opts.onSaved?.()
        }
      : undefined

    const onOpenExternalFn = opts.externalToken && window.api?.workspace?.openExternalToken
      ? () => void window.api!.workspace.openExternalToken!(opts.externalToken!)
      : !opts.externalToken && opts.folderPath && window.api?.workspace?.openAttachment
        ? () => void window.api!.workspace.openAttachment!(opts.folderPath, opts.filePath, 'open')
        : undefined

    const onRevealFn = opts.externalToken && window.api?.workspace?.revealExternalToken
      ? () => void window.api!.workspace.revealExternalToken!(opts.externalToken!)
      : !opts.externalToken && opts.folderPath && window.api?.workspace?.revealFile
        ? () => void window.api!.workspace.revealFile!(opts.folderPath, opts.filePath)
        : undefined

    const res = renderPreviewContent(body, {
      filePath: opts.displayName || opts.filePath,
      preview: previewData,
      folderPath: opts.folderPath,
      mode: mode === 'view' ? 'raw' : 'formatted',
      objectUrls,
      isDestroyed: () => destroyed,
      ...(opts.externalToken || opts.folderPath ? {
        querySqlite: querySqliteFn,
        querySpreadsheet: querySpreadsheetFn,
        readArchiveEntry: readArchiveEntryFn
      } : {}),
      ...(readTextChunkFn ? { readTextChunk: readTextChunkFn } : {}),
      ...(onSaveTextFn ? {
        onSaveText: onSaveTextFn,
        onDirtyChange: (dirty: boolean) => {
          formattedDirty = dirty
          dirtyDot.hidden = !dirty
        }
      } : {}),
      ...(onOpenExternalFn ? { onOpenExternal: onOpenExternalFn } : {}),
      ...(onRevealFn ? { onReveal: onRevealFn } : {})
    })
    previewChildDestroy = res.destroy

    if (previewData.kind === 'text') {
      const pre = body.querySelector<HTMLPreElement>('.ws-code-pre')
      const gutter = body.querySelector<HTMLDivElement>('.ws-code-gutter')
      const code = pre?.querySelector<HTMLElement>('code') ?? undefined
      if (pre && gutter && code) {
        codePreEl = pre
        codeGutterEl = gutter
        codeEl = code
        lastLiveLineCount = previewData.text.split('\n').length
      }
    }
  }

  const renderActions = (): void => {
    const items: HTMLElement[] = [diagBtn]
    const canToggleFormatted = previewData
      ? (previewData.kind === 'text' ? isFormattedFile : isFormattedPreviewCapable(opts.filePath, previewData))
      : false

    if (previewData?.kind === 'text' && mode === 'edit') {
      const isDirty = editorEl ? editorEl.value !== diskSnapshot : false
      const saveBtn = createIconButton('icon-complete', 'Сохранить (Ctrl+S)', () => void saveEditor(), 'Сохранить')
      saveBtn.disabled = !isDirty || saving
      if (isDirty) saveBtn.classList.add('ws-btn-primary')
      const cancelBtn = createIconButton('icon-close', 'Выйти из редактирования', () => {
        if (saving || (hasUnsavedChanges() && !window.confirm('Выйти без сохранения правок?'))) return
        mode = isFormattedFile ? 'formatted' : 'view'
        dirtyDot.hidden = true
        setNotice('')
        renderActions()
        renderBody()
      })
      items.push(saveBtn, cancelBtn)
    } else {
      if (canToggleFormatted) {
        const labels = getFormattedSwitchLabels(opts.filePath)
        const fmtSwitch = document.createElement('div')
        fmtSwitch.className = 'ws-segmented ws-md-switch'
        fmtSwitch.role = 'group'
        fmtSwitch.ariaLabel = labels.ariaLabel

        const normBtn = document.createElement('button')
        normBtn.type = 'button'
        normBtn.className = 'ws-segmented-btn'
        normBtn.textContent = labels.formatted
        normBtn.ariaPressed = String(mode === 'formatted')
        normBtn.addEventListener('click', () => {
          if (mode === 'formatted') return
          mode = 'formatted'
          renderActions()
          renderBody()
        })

        const rawBtn = document.createElement('button')
        rawBtn.type = 'button'
        rawBtn.className = 'ws-segmented-btn'
        rawBtn.textContent = labels.raw
        rawBtn.ariaPressed = String(mode === 'view')
        rawBtn.addEventListener('click', () => {
          if (mode === 'view') return
          if (formattedDirty && !window.confirm('Перейти к исходному тексту без сохранения правок?')) return
          dirtyDot.hidden = true
          mode = 'view'
          renderActions()
          renderBody()
        })

        fmtSwitch.append(normBtn, rawBtn)
        items.push(fmtSwitch)
      }
      if (previewData?.kind === 'text' && !previewData.truncated && !opts.externalToken) {
        const editBtn = createIconButton('icon-edit', 'Редактировать файл', () => {
          if (formattedDirty && !window.confirm('Открыть текстовый редактор без сохранения правок?')) return
          dirtyDot.hidden = true
          mode = 'edit'
          renderActions()
          renderBody()
          editorEl?.focus()
        })
        items.push(editBtn)
      }
      if (previewData && !loadError && previewData.kind !== 'binary' && previewData.kind !== 'too-large') {
        items.push(createIconButton('icon-preview', 'На весь экран', () => {
          if (!previewData) return
          const activePreview = previewData
          openUniversalPreviewModal({
            title: opts.displayName?.trim() || opts.filePath.split(/[\\/]/u).pop() || opts.filePath,
            filePath: opts.displayName || opts.filePath,
            folderPath: opts.folderPath,
            preview: activePreview,
            ...(opts.externalToken && window.api?.workspace?.queryExternalSpreadsheet ? {
              querySpreadsheet: req => window.api!.workspace.queryExternalSpreadsheet!(opts.externalToken!, req)
            } : opts.folderPath && window.api?.workspace?.querySpreadsheet ? {
              querySpreadsheet: req => window.api!.workspace.querySpreadsheet!(opts.folderPath, opts.filePath, req)
            } : {}),
            ...(opts.externalToken && window.api?.workspace?.queryExternalSqlite ? {
              querySqlite: req => window.api!.workspace.queryExternalSqlite!(opts.externalToken!, req)
            } : opts.folderPath && window.api?.workspace?.querySqlite ? {
              querySqlite: req => window.api!.workspace.querySqlite!(opts.folderPath, opts.filePath, req)
            } : {}),
            ...(opts.externalToken && window.api?.workspace?.readExternalArchiveEntry ? {
              readArchiveEntry: entryPath => window.api!.workspace.readExternalArchiveEntry!(opts.externalToken!, entryPath)
            } : opts.folderPath && window.api?.workspace?.readArchiveEntry ? {
              readArchiveEntry: entryPath => window.api!.workspace.readArchiveEntry!(opts.folderPath, opts.filePath, entryPath)
            } : {}),
            ...(opts.externalToken && window.api?.workspace?.readExternalTextChunk ? {
              readTextChunk: req => window.api!.workspace.readExternalTextChunk!(opts.externalToken!, req)
            } : !opts.externalToken && opts.folderPath && window.api?.workspace?.readTextChunk ? {
              readTextChunk: req => window.api!.workspace.readTextChunk!(opts.folderPath, opts.filePath, req)
            } : {}),
            ...(opts.externalToken && window.api?.workspace?.openExternalToken ? {
              onOpenExternal: () => void window.api!.workspace.openExternalToken!(opts.externalToken!)
            } : !opts.externalToken && opts.folderPath && window.api?.workspace?.openAttachment ? {
              onOpenExternal: () => void window.api!.workspace.openAttachment!(opts.folderPath, opts.filePath, 'open')
            } : {}),
            ...(opts.externalToken && window.api?.workspace?.revealExternalToken ? {
              onReveal: () => void window.api!.workspace.revealExternalToken!(opts.externalToken!)
            } : !opts.externalToken && opts.folderPath && window.api?.workspace?.revealFile ? {
              onReveal: () => void window.api!.workspace.revealFile!(opts.folderPath, opts.filePath)
            } : {})
          })
        }))
      }
    }
    if (resolvedPersonalPrompt) {
      const revealPersonalPrompt = window.api?.userPrompt?.reveal
      if (revealPersonalPrompt) {
        items.push(createIconButton('icon-folder', 'Показать в проводнике', () => {
          void revealPersonalPrompt()
        }))
      }
    } else if (opts.externalToken && !loadError) {
      if (window.api?.workspace?.openExternalToken) {
        items.push(createIconButton('icon-link', 'Открыть в программе ОС', () => {
          void window.api!.workspace.openExternalToken!(opts.externalToken!)
        }))
      }
      if (window.api?.workspace?.revealExternalToken) {
        items.push(createIconButton('icon-folder', 'Показать в проводнике', () => {
          void window.api!.workspace.revealExternalToken!(opts.externalToken!)
        }))
      }
    } else if (opts.folderPath && !loadError) {
      if (window.api?.workspace?.openAttachment) {
        items.push(createIconButton('icon-link', 'Открыть в программе ОС', () => {
          void window.api!.workspace.openAttachment!(opts.folderPath, opts.filePath, 'open')
        }))
      }
      const revealFile = window.api?.workspace?.revealFile
      if (revealFile) {
        items.push(createIconButton('icon-folder', 'Показать в проводнике', () => {
          void revealFile(opts.folderPath, opts.filePath)
        }))
      }
    }
    actionsGroup.replaceChildren(...items)
  }

  let wasLiveStreaming = false
  const viewerNormRel = workspacePathKey(opts.folderPath, normalizeToWorkspaceRelative(opts.filePath, opts.folderPath))

  const keepDraft = (): boolean => {
    if (!hasUnsavedChanges()) return false
    setNotice('Возможны изменения на диске. Ваши правки остались в редакторе.', 'info')
    return true
  }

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

    if (opts.externalToken) {
      const readExternalPreview = window.api?.workspace?.readExternalPreview
      if (!readExternalPreview) {
        loadError = 'Просмотр внешних файлов недоступен в этом режиме.'
        previewData = null
        setNotice(loadError, 'error')
        renderActions()
        renderBody()
        return
      }
      try {
        const res = await readExternalPreview(opts.externalToken)
        if (destroyed) return
        if (res.error || !res.data) {
          loadError = res.error || 'Не удалось открыть файл.'
          previewData = null
          setNotice(loadError, 'error')
          renderActions()
          renderBody()
          return
        }
        loadError = null
        setNotice('')
        previewData = res.data
        if (res.data.kind === 'text') diskSnapshot = res.data.text
        renderActions()
        renderBody()
      } catch (err) {
        if (!destroyed) {
          loadError = err instanceof Error ? err.message : 'Ошибка чтения файла.'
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
      if (destroyed || keepDraft()) return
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
      if (!destroyed && !getLiveFileStream(opts.folderPath, opts.filePath) && !keepDraft()) {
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
      if (mode !== 'edit' && !formattedDirty) {
        const wasNearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 64
        const streamText = live.content
        const needsActionsRender = firstLiveFrame || previewData?.kind !== 'text'
        previewData = { kind: 'text', text: streamText, size: streamText.length }
        if (needsActionsRender) {
          setNotice('')
          renderActions()
        }
        if (mode !== 'formatted' && codeGutterEl && codeEl) {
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
      if (!keepDraft()) void loadFromDisk()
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
        if (workspacePathKey(folder) !== workspacePathKey(opts.folderPath) || workspacePathKey(folder, relPath) !== viewerNormRel) return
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
    hasUnsavedChanges,
    destroy: () => {
      destroyed = true
      conflictDialog?.close()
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

  const statusTag = changeBadge(entry.status)

  const pathSpan = document.createElement('span')
  pathSpan.className = 'ws-diff-path'
  if (entry.oldPath) pathSpan.append(entry.oldPath, ' ', controlIcon('arrow-right'), ' ')
  pathSpan.append(entry.path)
  pathSpan.title = entry.oldPath ? `Из «${entry.oldPath}» в «${entry.path}»` : entry.path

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
