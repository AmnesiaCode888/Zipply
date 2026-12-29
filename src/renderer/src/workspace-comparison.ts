import hljs from 'highlight.js/lib/common'
import type { DiffHunkLine, WorkspaceChangeEntry, WorkspaceFileDiff } from '../../shared/workspaceChanges'
import { escapeHtml, renderPathBadgeIcon, resolveHljsLanguage } from './viewers/code-preview-helpers'
import { controlIcon } from './control-icon'
import { changeBadge } from './workspace-change-badge'
import { createIconButton, moreButton } from './workspace-buttons'
import type { ContextMenuEntry } from './context-menu'

function highlightCodeLineHtml(lineText: string, language?: string): string {
  if (!language || !lineText || lineText.length > 2000) return escapeHtml(lineText)
  try {
    return hljs.highlight(lineText, { language, ignoreIllegals: true }).value
  } catch {
    return escapeHtml(lineText)
  }
}

type Pair = [DiffHunkLine | undefined, DiffHunkLine | undefined]

/** Pair deleted and added lines within a single edit, keeping the next unchanged
 * line at exactly the same height in both columns, even when text wraps. */
function paired(lines: DiffHunkLine[]): Pair[] {
  const rows: Pair[] = []
  let before: DiffHunkLine[] = []
  let after: DiffHunkLine[] = []
  const flush = (): void => {
    for (let i = 0; i < Math.max(before.length, after.length); i++) rows.push([before[i], after[i]])
    before = []
    after = []
  }
  for (const line of lines) {
    if (line.type === 'del') before.push(line)
    else if (line.type === 'add') after.push(line)
    else {
      flush()
      rows.push([line, line])
    }
  }
  flush()
  return rows
}

function renderLines(host: HTMLElement, lines: DiffHunkLine[], lang: string | undefined, split: boolean): void {
  const cell = (line?: DiffHunkLine): HTMLElement => {
    const row = document.createElement('div')
    if (!line) {
      row.className = 'ws-diff-gap'
      row.ariaHidden = 'true'
      return row
    }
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
    return row
  }

  if (!split) {
    for (const line of lines) host.append(cell(line))
    return
  }
  for (const [left, right] of paired(lines)) {
    const pair = document.createElement('div')
    pair.className = 'ws-diff-pair'
    const original = cell(left)
    pair.append(original, left === right ? original.cloneNode(true) : cell(right))
    host.append(pair)
  }
}

export interface WorkspaceDiffViewerOptions {
  folderPath: string
  entry: WorkspaceChangeEntry
  diff: WorkspaceFileDiff
  expanded?: boolean
  split?: boolean
  onSplit?: (value: boolean) => void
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

  if (opts.onSplit) {
    const choices: ContextMenuEntry[] = []
    if (diff.kind === 'text' && diff.hunks.length) {
      choices.push(
        { label: 'В одну колонку', checked: !opts.split, action: () => opts.onSplit?.(false) },
        { label: 'В две колонки', checked: Boolean(opts.split), action: () => opts.onSplit?.(true) }
      )
    }
    if (opts.onDiscardFile) {
      if (choices.length) choices.push({ kind: 'separator' })
      choices.push({ label: 'Откатить изменения файла…', danger: true, action: () => { void opts.onDiscardFile?.() } })
    }
    if (choices.length) actionWrap.append(moreButton('Вид и действия сравнения', () => choices))
  } else if (opts.onDiscardFile) {
    const discardBtn = document.createElement('button')
    discardBtn.type = 'button'
    discardBtn.className = 'ws-btn ws-btn-danger-ghost'
    discardBtn.textContent = 'Откатить'
    discardBtn.title = 'Отменить изменения в этом файле'
    discardBtn.addEventListener('click', () => {
      discardBtn.disabled = true
      void opts.onDiscardFile?.().finally(() => { discardBtn.disabled = false })
    })
    actionWrap.append(discardBtn)
  }

  if (opts.onToggleExpand) {
    const expandBtn = createIconButton(
      'icon-chevron',
      opts.expanded ? 'Показать список файлов' : 'Скрыть список файлов',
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
  if (opts.split) content.dataset.split = 'true'
  content.ariaLabel = 'Сравнение ' + entry.path
  content.tabIndex = 0

  if (diff.kind !== 'text' || diff.hunks.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'ws-empty-state'
    empty.textContent = diff.kind === 'binary'
      ? 'У двоичного файла нет текстового представления.'
      : diff.kind === 'too-large'
        ? 'Файл слишком большой для сравнения.'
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
          void opts.onRevertHunk?.(hunk.index).finally(() => { revertBtn.disabled = false })
        })
        hunkHead.append(revertBtn)
      }
      hunkBox.append(hunkHead)

      const linesWrap = document.createElement('div')
      linesWrap.className = 'ws-hunk-lines'
      renderLines(linesWrap, hunk.lines, lang, Boolean(opts.split))
      hunkBox.append(linesWrap)
      content.append(hunkBox)
    }
  }

  wrap.append(content)
  container.replaceChildren(wrap)
}
