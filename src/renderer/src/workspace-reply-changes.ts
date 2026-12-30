import type { WorkspaceChangeEntry } from '../../shared/workspaceChanges'
import { showButtonMenu } from './context-menu'
import { controlIcon } from './control-icon'
import { replyPatch } from './services/replyEdits'
import { observeTranscript, revealAction, transcriptItems, type TranscriptItem } from './services/transcriptView'
import { getActiveWorkspaceContext } from './services/workspaceContext'
import { renderWorkspaceDiffViewer } from './workspace-comparison'
import { renderPathBadgeIcon } from './viewers/code-preview-helpers'
import { createIconButton } from './workspace-buttons'

const key = (entry: TranscriptItem): string => JSON.stringify([entry.stage.dataset.blockId, entry.item.id])
const turnTitle = (turn: HTMLElement): string => {
  const title = turn.querySelector<HTMLElement>('.chat-user-group, .chat-message-user')?.dataset.rawText
  return title?.trim().replace(/\s+/g, ' ').slice(0, 120) || 'Ответ'
}

function button(label: string, style: string): HTMLButtonElement {
  const element = document.createElement('button')
  element.type = 'button'
  element.className = style
  element.textContent = label
  return element
}

/** Read-only per-turn comparisons are isolated from the working tree. In
 * particular, no commit, stage or revert operation is bound to this view. */
export function mountReplyChanges(root: HTMLElement, owner: string, onOpenFile?: (path: string) => void) {
  const scope = document.createElement('div')
  scope.className = 'ws-change-scope ws-segmented'
  scope.role = 'group'
  scope.ariaLabel = 'Источник изменений'
  const project = button('Рабочая папка', 'ws-segmented-btn')
  const response = button('За ответ', 'ws-segmented-btn')
  scope.append(project, response)
  const pane = document.createElement('div')
  pane.className = 'ws-reply-changes'
  const bar = document.createElement('div')
  bar.className = 'ws-reply-header'
  const choose = button('', 'ws-btn ws-btn-ghost ws-reply-choose')
  const title = document.createElement('span')
  const arrow = controlIcon('chevron')
  choose.append(title, arrow)
  const jump = createIconButton('icon-arrow-left', 'Показать в чате', () => {
    const entry = entries.find(entry => key(entry) === selected)
    if (entry) revealAction(entry.row)
  })
  bar.append(choose, jump)
  const records = document.createElement('div')
  records.className = 'ws-reply-edits zipply-scroll'
  const preview = document.createElement('div')
  preview.className = 'ws-changes-diff-pane'
  pane.append(bar, records, preview)
  root.prepend(scope, pane)

  let entries: TranscriptItem[] = []
  let selected = ''
  let split = false
  let expanded = false
  let signature = ''
  const selectedItem = (): TranscriptItem | undefined => entries.find(entry => key(entry) === selected)
  const current = (): boolean => root.isConnected && owner === getActiveWorkspaceContext().sessionId
  const byTurn = (): HTMLElement[] => [...new Set(entries.map(entry => entry.turn))].reverse()

  const render = (force = false): void => {
    if (pane.hidden) return
    const target = selectedItem() ?? entries.at(-1)
    if (!target?.item.change) return
    selected = key(target)
    const changes = entries.filter(entry => entry.turn === target.turn)
    const patch = replyPatch(target.row)
    const next = JSON.stringify([selected, byTurn().length, changes.map(row => [key(row), row.item.diff, row.item.change]), !!patch])
    if (!force && next === signature) return
    signature = next
    const focus = document.activeElement as HTMLElement | null
    const focusedRow = focus?.closest<HTMLElement>('.ws-reply-row')?.dataset.record
    const priorButton = focus && preview.contains(focus) ? focus.ariaLabel : null
    const priorTop = records.scrollTop
    const previous = preview.querySelector<HTMLElement>('.ws-diff-scroll')
    const scrollTop = preview.dataset.record === selected ? previous?.scrollTop : 0
    preview.dataset.record = selected
    title.textContent = turnTitle(target.turn)
    choose.title = title.textContent
    choose.disabled = arrow.hidden = byTurn().length <= 1
    if (choose.disabled) choose.removeAttribute('aria-haspopup')
    else choose.ariaHasPopup = 'menu'
    records.hidden = expanded || changes.length <= 1
    records.replaceChildren(...changes.map((entry, index) => {
      const file = entry.item.change!
      const row = button('', 'ws-reply-row')
      row.dataset.record = key(entry)
      row.ariaPressed = String(row.dataset.record === selected)
      row.title = entry.phase + ' · ' + file.path
      const path = document.createElement('span')
      path.className = 'ws-reply-file'
      path.textContent = file.path
      const number = document.createElement('small')
      number.textContent = String(index + 1)
      row.append(number, renderPathBadgeIcon(file.path), path)
      const delta = entry.item.diff
      if (delta) for (const [prefix, count] of [['+', delta.added], ['−', delta.removed]] as const) {
        if (!count) continue
        const stat = document.createElement('span')
        stat.className = prefix === '+' ? 'ws-stat-add' : 'ws-stat-del'
        stat.textContent = prefix + count
        row.append(stat)
      }
      row.addEventListener('click', () => { selected = key(entry); render() })
      return row
    }))
    records.scrollTop = priorTop
    const { path, oldPath, status } = target.item.change
    const entry: WorkspaceChangeEntry = {
      id: selected, path, oldPath, status, scope: 'session', isBinary: false,
      added: target.item.diff?.added ?? null, removed: target.item.diff?.removed ?? null
    }
    renderWorkspaceDiffViewer(preview, {
      entry, folderPath: getActiveWorkspaceContext().folderPath ?? '', split, expanded,
      diff: { path, oldPath, status, scope: 'session', kind: patch ? 'text' : 'empty',
        hunks: patch?.hunks ?? [], truncated: patch?.truncated },
      onSplit: value => { split = value; render(true) },
      onToggleExpand: changes.length > 1 ? () => { expanded = !expanded; render(true) } : undefined,
      onOpenFile
    })
    if (!patch) {
      const blank = preview.querySelector<HTMLElement>('.ws-empty-state')
      if (blank) blank.textContent = status === 'renamed' ? 'Файл перемещён. Построчного сравнения нет.'
        : 'Для этой правки нет снимка строк. Актуальное состояние доступно в разделе «Рабочая папка».'
    }
    if (scrollTop) preview.querySelector('.ws-diff-scroll')?.scrollTo(0, scrollTop)
    if (focusedRow) records.querySelector<HTMLElement>('[aria-pressed=true]')?.focus({ preventScroll: true })
    if (priorButton) {
      const controls = [...preview.querySelectorAll('button')]
      const next = controls.find(el => el.ariaLabel === priorButton) ??
        controls.find(el => el.classList.contains('ws-expand-active') || el.classList.contains('ws-expand-idle'))
      next?.focus({ preventScroll: true })
    }
  }

  const show = (reply: boolean): void => {
    scope.hidden = !entries.length
    const active = reply && !scope.hidden
    root.toggleAttribute('data-reply-scope', active)
    project.ariaPressed = String(!active)
    response.ariaPressed = String(active)
    pane.hidden = !active
    if (active) render()
  }
  project.addEventListener('click', () => show(false))
  response.addEventListener('click', () => show(true))
  choose.addEventListener('click', () => {
    const target = selectedItem()
    showButtonMenu(choose, byTurn().map((turn, index) => ({
      label: turnTitle(turn), checked: target?.turn === turn,
      detail: index === 0 ? 'Последний ответ с правками' : undefined,
      action: () => {
        if (!current()) return
        const first = entries.find(entry => entry.turn === turn)
        if (!first) return
        selected = key(first)
        expanded = false
        render()
      }
    })))
  })
  show(false)
  const stop = observeTranscript(owner, feed => {
    entries = transcriptItems(feed, true)
    show(!pane.hidden)
  })
  return {
    reveal: (row: HTMLElement) => {
      const feed = row.closest<HTMLElement>('.chat-messages')
      if (!current() || !feed) return
      entries = transcriptItems(feed, true)
      const entry = entries.find(entry => entry.row === row)
      if (!entry) return
      selected = key(entry)
      expanded = false
      show(true)
      render(true)
      records.querySelector<HTMLElement>('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest' })
      preview.querySelector<HTMLElement>('.ws-diff-scroll')?.focus({ preventScroll: true })
    },
    destroy() {
      stop()
      root.removeAttribute('data-reply-scope')
      scope.remove()
      pane.remove()
    }
  }
}
