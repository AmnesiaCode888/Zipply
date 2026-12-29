import { controlIcon } from './control-icon'
import { createIconButton, moreButton } from './workspace-buttons'
import { askDecision } from './decision-dialog'
import type { ContextMenuEntry } from './context-menu'
import { presentFileConflict } from './workspace-conflict'
import { documentAccess } from './viewers/document-access'
import { bindEditorHistory } from './services/editorHistory'
import hljs from 'highlight.js/lib/common'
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

function getFormattedSwitchLabels(filePath: string, grouped: boolean): { formatted: string; raw: string; ariaLabel: string } {
  if (/\.(?:csv|tsv)$/iu.test(filePath)) return { formatted: 'Таблица', raw: 'Текст', ariaLabel: 'Формат чтения таблицы' }
  if (/\.ipynb$/iu.test(filePath)) return { formatted: 'Блокнот', raw: grouped ? 'Код' : 'Raw', ariaLabel: 'Формат чтения блокнота' }
  if (/\.svg$/iu.test(filePath)) return { formatted: 'Превью', raw: 'Код', ariaLabel: 'Формат просмотра SVG' }
  if (grouped) return { formatted: 'Чтение', raw: 'Текст', ariaLabel: 'Вид Markdown' }
  return { formatted: 'Норм', raw: 'Raw', ariaLabel: 'Формат чтения Markdown' }
}

export interface WorkspaceFileViewerOptions {
  getSessionId: () => string
  folderPath: string
  filePath: string
  displayName?: string
  externalToken?: string
  isPersonalPrompt?: boolean
  startInEditMode?: boolean
  onStateChange?: () => void
  fileActions?: HTMLButtonElement
  onBack?: () => void
  onSaved?: () => void
}

export interface MountedViewHandle {
  destroy: () => void
  hasUnsavedChanges?: () => boolean
  isSaving?: () => boolean
  refreshIfClean?: () => void
}

export function mountWorkspaceFileViewer(
  container: HTMLElement,
  opts: WorkspaceFileViewerOptions
): MountedViewHandle {
  let destroyed = false
  const grouped = container.classList.contains('work-resource')
  const lifetime = new AbortController()
  let editVersion = 0
  let loadSeq = 0
  let diagnosticSeq = 0
  let previewSeq = 0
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
  const setSaving = (value: boolean): void => {
    saving = value
    opts.onStateChange?.()
  }
  let formattedDirty = false
  const hasUnsavedChanges = (): boolean =>
    saving || formattedDirty || Boolean(editorEl && editorEl.value !== diskSnapshot)
  let statusMessage = ''
  let statusKind: 'error' | 'info' | '' = ''
  let previewChildDestroy: (() => void) | undefined

  const root = document.createElement('div')
  root.className = 'ws-viewer'
  container.replaceChildren(root)
  const visible = (): boolean => !destroyed && root.isConnected && !root.closest('[hidden], [inert]')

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
    if (!grouped) window.api?.workspace?.cancelDiagnostics?.()
  }

  const runDiagnostics = async (sourceText?: string): Promise<void> => {
    if (opts.externalToken || resolvedPersonalPrompt || !opts.folderPath || !window.api?.workspace?.diagnostics) return
    const request = ++diagnosticSeq
    try {
      const res = await window.api.workspace.diagnostics(opts.folderPath, opts.filePath, false, sourceText)
      if (destroyed || request !== diagnosticSeq) return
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
  statusBar.role = 'status'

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
  const access = documentAccess(opts.folderPath, opts.filePath, opts.externalToken, error => {
    if (!destroyed) setNotice(error, 'error')
  })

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
      const lineHeight = parseFloat(getComputedStyle(editorEl).lineHeight) || 19
      editorEl.scrollTop = Math.max(0, (line - 4) * lineHeight)
    } else if (codePreEl) {
      const lineHeight = parseFloat(getComputedStyle(codePreEl).lineHeight) || 19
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
    if (!visible()) {
      setNotice('Файл изменился на диске. Повторите сохранение, чтобы сравнить версии.', 'error')
      return
    }
    conflictDialog?.close()
    const version = editVersion
    conflictDialog = presentFileConflict({
      root, base: diskSnapshot, local, disk, filePath: opts.filePath, folderPath: opts.folderPath,
      valid: () => visible() && version === editVersion,
      notice: text => { if (!destroyed) setNotice(text) },
      busy: value => {
        setSaving(value)
        if (!destroyed) renderActions()
      },
      accept: (original, value) => {
        if (!visible() || version !== editVersion) return
        loadSeq++
        diskSnapshot = original
        previewData = { kind: 'text', text: original, size: new Blob([original]).size }
        if (!editorEl) { mode = 'edit'; renderBody() }
        if (editorEl) {
          editorEl.value = value
          editorEl.dispatchEvent(new Event('input', { bubbles: true }))
          editorEl.focus()
        }
        setNotice(value === original ? 'Открыта версия с диска.' : 'Проверьте черновик и сохраните файл.')
      }
    })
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
    if (!editorEl || saving || conflictDialog?.open || !visible()) return
    const nextText = editorEl.value
    if (nextText === diskSnapshot) return
    loadSeq++

    if (resolvedPersonalPrompt) {
      const saveUserPrompt = window.api?.userPrompt?.save
      if (!saveUserPrompt) return
      setSaving(true)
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
        setSaving(false)
        if (!destroyed) renderActions()
      }
      return
    }

    const writeText = window.api?.workspace?.writeText
    if (!writeText || !opts.folderPath) return
    setSaving(true)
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
      setSaving(false)
      if (!destroyed) renderActions()
    }
  }

  const renderBody = (): void => {
    const renderId = ++previewSeq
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
      const retry = document.createElement('button')
      retry.type = 'button'
      retry.className = 'ws-btn ws-btn-subtle'
      retry.textContent = 'Повторить'
      retry.addEventListener('click', () => {
        retry.disabled = true
        void loadFromDisk().finally(() => { retry.disabled = false })
      })
      box.append(retry)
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
      bindEditorHistory(textarea)
      textarea.addEventListener('input', () => {
        editVersion++
        diagnosticSeq++
        const previouslyDirty = !dirtyDot.hidden
        dirtyDot.hidden = textarea.value === diskSnapshot
        if (statusMessage === 'Сохранено' || statusMessage === 'Есть несохранённые изменения') setNotice('')
        if (previouslyDirty === dirtyDot.hidden) renderActions()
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

    const onSaveTextFn = !opts.externalToken && !resolvedPersonalPrompt && opts.folderPath &&
      typeof window.api?.workspace?.writeText === 'function' && previewData.kind === 'text' && !previewData.truncated
      ? async (nextText: string): Promise<void> => {
          if (destroyed || previewSeq !== renderId || saving || !visible()) throw new Error('Сохранение недоступно.')
          const version = editVersion
          loadSeq++
          setSaving(true)
          renderActions()
          try {
            const res = await window.api.workspace.writeText(opts.folderPath, opts.filePath, diskSnapshot, nextText, opts.getSessionId())
            if (destroyed || previewSeq !== renderId) return
            if (res.error) {
              if (res.conflict && editVersion === version) showFileConflict(nextText, res.conflict.diskText)
              throw new Error(res.error)
            }
            setNotice('')
            diskSnapshot = nextText
            previewData = { kind: 'text', text: nextText, size: new Blob([nextText]).size }
            opts.onSaved?.()
          } catch (error) {
            if (!destroyed) setNotice(error instanceof Error ? error.message : 'Ошибка сохранения.', 'error')
            throw error
          } finally {
            setSaving(false)
            if (!destroyed) renderActions()
          }
        }
      : undefined
    let tableVersion = 0

    const res = renderPreviewContent(body, {
      filePath: opts.displayName || opts.filePath,
      preview: previewData,
      folderPath: opts.folderPath,
      mode: mode === 'view' ? 'raw' : 'formatted',
      objectUrls,
      isDestroyed: () => destroyed || previewSeq !== renderId,
      ...access,
      ...(onSaveTextFn ? {
        onSaveText: onSaveTextFn,
        onDirtyChange: (dirty: boolean, revision = 0) => {
          if (destroyed || previewSeq !== renderId) return
          if (tableVersion !== revision) {
            editVersion++
            tableVersion = revision
          }
          const changed = formattedDirty !== dirty
          formattedDirty = dirty
          dirtyDot.hidden = !dirty
          opts.onStateChange?.()
          if (changed) renderActions()
        }
      } : {})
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

  const allowDiscard = async (reason: string): Promise<boolean> => {
    if (saving || destroyed) return false
    if (!hasUnsavedChanges()) return true
    if (!grouped) return window.confirm(reason)
    const version = editVersion
    const accepted = await askDecision({
      ownerDocument: root.ownerDocument, signal: lifetime.signal,
      title: 'Отменить несохранённые правки?', subject: displayLabel,
      detail: reason, danger: true, confirm: 'Отменить правки'
    })
    return accepted && version === editVersion && visible() && !saving
  }

  const renderActions = (): void => {
    const items: HTMLElement[] = [diagBtn]
    const secondary: ContextMenuEntry[] = []
    const action = (icon: string, label: string, command: () => void, disabled = false): void => {
      if (grouped) secondary.push({ icon, label, action: command, disabled })
      else {
        const button = createIconButton(icon, label, command)
        button.disabled = disabled
        items.push(button)
      }
    }
    const canToggleFormatted = previewData && !loadError &&
      (previewData.kind === 'text' ? isFormattedFile : isFormattedPreviewCapable(opts.filePath, previewData))
    if (previewData?.kind === 'text' && mode === 'edit') {
      const isDirty = editorEl ? editorEl.value !== diskSnapshot : false
      const shortcut = document.documentElement.dataset.platform === 'darwin' ? '⌘S' : 'Ctrl+S'
      const saveBtn = createIconButton('icon-complete', 'Сохранить (' + shortcut + ')', () => void saveEditor(),
        saving ? 'Сохраняю…' : 'Сохранить')
      saveBtn.disabled = !isDirty || saving
      if (isDirty) saveBtn.classList.add('ws-btn-primary')
      const cancelBtn = createIconButton('icon-close', 'Выйти из редактирования', async () => {
        if (!await allowDiscard('Выйти без сохранения правок?')) return
        mode = isFormattedFile ? 'formatted' : 'view'
        dirtyDot.hidden = true
        setNotice('')
        renderActions()
        renderBody()
      })
      cancelBtn.disabled = saving
      items.push(saveBtn, cancelBtn)
    } else {
      if (canToggleFormatted) {
        const labels = getFormattedSwitchLabels(opts.filePath, grouped)
        const fmtSwitch = document.createElement('div')
        fmtSwitch.className = 'ws-segmented ws-md-switch'
        fmtSwitch.role = 'group'
        fmtSwitch.ariaLabel = labels.ariaLabel
        for (const [label, target] of [[labels.formatted, 'formatted'], [labels.raw, 'view']] as const) {
          const choice = document.createElement('button')
          choice.type = 'button'
          choice.className = 'ws-segmented-btn'
          choice.textContent = label
          choice.ariaPressed = String(mode === target)
          choice.disabled = saving
          choice.addEventListener('click', async () => {
            if (mode === target || !await allowDiscard('Перейти к другому виду без сохранения правок?')) return
            dirtyDot.hidden = true
            mode = target
            renderActions()
            renderBody()
            actionsGroup.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus({ preventScroll: true })
          })
          fmtSwitch.append(choice)
        }
        items.push(fmtSwitch)
      }
      const writable = resolvedPersonalPrompt ? window.api?.userPrompt?.save : window.api?.workspace?.writeText
      if (writable && previewData?.kind === 'text' && !previewData.truncated && !opts.externalToken && !loadError) {
        const editBtn = createIconButton('icon-edit', 'Редактировать файл', async () => {
          if (!await allowDiscard('Открыть текстовый редактор без сохранения правок?')) return
          dirtyDot.hidden = true
          mode = 'edit'
          renderActions()
          renderBody()
          editorEl?.focus()
        })
        editBtn.disabled = saving
        items.push(editBtn)
      }
      if (previewData && !loadError && previewData.kind !== 'binary' && previewData.kind !== 'too-large') {
        action('icon-preview', 'На весь экран', () => {
          if (!previewData || formattedDirty || !visible()) return
          openUniversalPreviewModal({
            ownerDocument: root.ownerDocument,
            title: opts.displayName?.trim() || opts.filePath.split(/[\\/]/u).pop() || opts.filePath,
            filePath: opts.displayName || opts.filePath,
            folderPath: opts.folderPath,
            preview: previewData,
            ...access
          })
        }, formattedDirty)
      }
    }
    const revealLabel = document.documentElement.dataset.platform === 'darwin' ? 'Показать в Finder' : 'Показать в проводнике'
    if (resolvedPersonalPrompt) {
      const reveal = window.api?.userPrompt?.reveal
      if (reveal) action('icon-folder', revealLabel, () => {
        void reveal().catch(() => setNotice('Не удалось показать файл.', 'error'))
      })
    } else if (!loadError) {
      if (access.onOpenExternal) action('icon-link', 'Открыть в программе ОС', access.onOpenExternal)
      if (access.onReveal) action('icon-folder', revealLabel, access.onReveal)
    }
    if (grouped) {
      if (!opts.externalToken) action('icon-link', 'Копировать путь', () => {
        void navigator.clipboard.writeText(opts.filePath).catch(() => setNotice('Не удалось скопировать путь.', 'error'))
      })
      action('icon-document', 'Обновить с диска', () => {
        if (!hasUnsavedChanges()) void loadFromDisk()
      }, hasUnsavedChanges())
      items.push(moreButton('Действия с файлом', () => secondary))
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
    if (destroyed || keepDraft()) return
    const request = ++loadSeq
    const version = editVersion
    const valid = (): boolean => !destroyed && loadSeq === request && editVersion === version &&
      !hasUnsavedChanges() && !wasLiveStreaming
    const firstOpen = !previewData
    const prior = editorEl
    const requestedFocus = root.ownerDocument.activeElement
    const accept = (data: WorkspaceFilePreview): void => {
      if (!valid()) return
      const sameText = data.kind === 'text' && previewData?.kind === 'text' &&
        previewData.text === data.text && previewData.truncated === data.truncated
      const wasError = Boolean(loadError)
      loadError = null
      setNotice('')
      previewData = data
      if (data.kind === 'text') diskSnapshot = data.text
      if (!resolvedPersonalPrompt && !opts.externalToken && data.kind === 'text') void runDiagnostics()
      if (sameText && !wasError && !firstOpen) return
      if (data.kind !== 'text' || data.truncated || opts.externalToken) {
        if (mode === 'edit') mode = isFormattedFile ? 'formatted' : 'view'
      }
      const focused = prior && prior === root.ownerDocument.activeElement
      const { scrollTop, scrollLeft } = body
      renderBody()
      renderActions()
      body.scrollTop = scrollTop
      body.scrollLeft = scrollLeft
      if (prior && editorEl) {
        editorEl.setSelectionRange(prior.selectionStart, prior.selectionEnd, prior.selectionDirection)
        editorEl.scrollTop = prior.scrollTop
        editorEl.scrollLeft = prior.scrollLeft
      }
      if (visible() && (focused || (firstOpen && opts.startInEditMode &&
        root.ownerDocument.activeElement === requestedFocus))) editorEl?.focus({ preventScroll: true })
    }
    try {
      if (!resolvedPersonalPrompt && !opts.externalToken && looksLikeUserPromptFilePath(opts.filePath)) {
        await ensureUserPromptPathLoaded()
        if (!valid()) return
        resolvedPersonalPrompt = isUserPromptFilePath(opts.filePath)
      }
      if (resolvedPersonalPrompt) {
        const getUserPrompt = window.api?.userPrompt?.get
        if (!getUserPrompt) throw new Error('Просмотр личного промпта недоступен в этом режиме.')
        const state = await getUserPrompt()
        if (!valid()) return
        cacheUserPromptPath(state.filePath)
        accept({ kind: 'text', text: state.content, size: state.bytes })
        return
      }
      const api = window.api?.workspace
      const read = opts.externalToken ? api?.readExternalPreview : api?.readPreview
      if (!read) throw new Error('Просмотр файлов недоступен в этом режиме.')
      if (!opts.externalToken && !opts.folderPath) throw new Error('Папка проекта не выбрана.')
      const result = opts.externalToken ? await api.readExternalPreview!(opts.externalToken)
        : await api.readPreview!(opts.folderPath, opts.filePath)
      if (!valid()) return
      if (!result.data) throw new Error(result.error || 'Не удалось открыть файл.')
      accept(result.data)
    } catch (error) {
      if (!valid()) return
      const reason = error instanceof Error ? error.message : 'Ошибка чтения файла.'
      setNotice(reason, 'error')
      // A temporary read error must not destroy an existing editor or undo stack.
      if (previewData) return
      loadError = reason
      renderActions()
      renderBody()
    }
  }

  const syncLiveOverlay = (): void => {
    const live = getLiveFileStream(opts.folderPath, opts.filePath)
    if (live && (live.status === 'streaming' || live.status === 'applying')) {
      const firstLiveFrame = !wasLiveStreaming
      wasLiveStreaming = true
      if (firstLiveFrame) loadSeq++
      liveBadge.hidden = false
      const statSuffix = live.additions > 0 || live.deletions > 0
        ? ` ${live.additions > 0 ? `+${live.additions}` : ''}${live.additions > 0 && live.deletions > 0 ? ' ' : ''}${live.deletions > 0 ? `-${live.deletions}` : ''}`
        : ''
      liveBadge.textContent = `LIVE${statSuffix}`
      if (mode !== 'edit' && !formattedDirty && !saving) {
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
    loadSeq++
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
    isSaving: () => saving,
    refreshIfClean: () => { if (!destroyed && !hasUnsavedChanges()) void loadFromDisk() },
    destroy: () => {
      destroyed = true
      lifetime.abort()
      conflictDialog?.close()
      if (liveStreamTimer !== undefined) window.clearTimeout(liveStreamTimer)
      unsubLive()
      unsubUserPrompt()
      cleanupResources()
    }
  }
}
