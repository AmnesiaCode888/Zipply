import type { MountedViewHandle } from './workspace-diff-view'
import { webAddress } from './services/timelineRecords'
import { requestOpenWorkspaceFile, requestOpenWorkspaceTerminal } from './services/workspaceContext'
import { requestReplyComparison } from './services/replyEdits'
import { observeTranscript, revealAction, transcriptItems } from './services/transcriptView'
import { controlIcon } from './control-icon'

export function recentTargets(limit = 12): string[] {
  const links = document.querySelectorAll<HTMLElement>('.chat-messages .activity-action-file-link[data-file-path]')
  const paths = new Set<string>()
  for (let index = links.length - 1; index >= 0 && paths.size < limit; index--) {
    const path = links[index].dataset.filePath
    if (path) paths.add(path)
  }
  return [...paths]
}

const icons = {
  file_edit: 'icon-edit', file_read: 'icon-document', folder: 'icon-folder',
  terminal: 'icon-terminal', thinking: 'icon-thinking', search: 'icon-search'
}

/** Live view of the same records as the transcript, with no replay of agent events. */
export function mountWorkspaceActivity(container: HTMLElement, owner: string): MountedViewHandle & {
  reveal: (row: HTMLElement) => void
} {
  const log = document.createElement('ol')
  log.className = 'work-log zipply-scroll'
  log.ariaLabel = 'Ход работы'
  const placeholder = document.createElement('p')
  placeholder.className = 'work-no-results'
  placeholder.textContent = 'Здесь появятся действия из этого чата.'
  container.replaceChildren(log, placeholder)
  let fingerprint = ''
  let rows: HTMLElement[] = []
  const targetsByRow = new WeakMap<HTMLElement, HTMLButtonElement>()
  const stop = observeTranscript(owner, feed => {
    const entries = transcriptItems(feed)
    const snapshot = JSON.stringify(entries.map(({item, phase, row}) => [
      item.id, item.status, item.label, item.targetName, item.diff, item.filePaths,
      item.sourceUrl, item.terminalSessionId, phase, row.dataset.interrupted
    ]))
    if (fingerprint === snapshot && rows.length === entries.length && rows.every((row, i) => row === entries[i].row)) return
    rows = entries.map(entry => entry.row)
    fingerprint = snapshot
    const scroll = log.scrollTop
    const focused = document.activeElement as HTMLElement | null
    const focusedRow = focused && log.contains(focused) ? focused.closest('li') : null
    const focusedControl = focusedRow ? [...focusedRow.querySelectorAll('button, a')].indexOf(focused!) : -1
    placeholder.hidden = entries.length > 0
    log.hidden = !placeholder.hidden
    const body = document.createDocumentFragment()
    let lastPhase: HTMLElement | undefined
    for (const { row, item, phase, stage } of entries) {
      const record = document.createElement('li')
      record.dataset.record = JSON.stringify([stage.dataset.blockId, item.id])
      if (phase && stage !== lastPhase) {
        const heading = document.createElement('h3')
        heading.textContent = phase
        record.append(heading)
        lastPhase = stage
      }
      const event = document.createElement('button')
      event.type = 'button'
      event.className = 'work-log-event'
      const symbol = document.createElement('span')
      symbol.className = 'ui-icon pack-icon ' + (icons[item.type] ?? icons.thinking)
      symbol.ariaHidden = 'true'
      const label = document.createElement('span')
      label.textContent = item.label
      event.append(symbol, label)
      event.title = 'Перейти к сообщению'
      event.addEventListener('click', () => revealAction(row))
      const status = document.createElement('span')
      status.dataset.outcome = row.dataset.interrupted ? 'interrupted' : item.status ?? 'unknown'
      status.textContent = row.dataset.interrupted ? 'Прервано' :
        item.status === 'error' ? 'Ошибка' : item.status === 'running' ? 'В работе' :
        item.status !== 'completed' ? 'Нет результата' :
        item.diff ? '+' + (item.diff.added || 0) + ' −' + (item.diff.removed || 0) : 'Готово'
      event.append(status, controlIcon('chevron-right'))
      record.append(event)
      targetsByRow.set(row, event)
      const targets = document.createElement('div')
      targets.className = 'work-log-targets'
      const link = (value: string, open: () => void): void => {
        const button = document.createElement('button')
        button.type = 'button'
        button.textContent = value
        button.addEventListener('click', open)
        targets.append(button)
      }
      for (const file of item.filePaths ?? []) {
        if (item.change?.status !== 'deleted') link(file, () => requestOpenWorkspaceFile({
          filePath: file, attachment: Boolean(item.imagePaths?.includes(file))
        }))
      }
      if (item.change) link('Сравнить', () => requestReplyComparison(row))
      if (item.terminalSessionId) link(item.targetName || 'Терминал', () => requestOpenWorkspaceTerminal(item.terminalSessionId))
      const address = webAddress(item.sourceUrl)
      if (address) {
        const a = document.createElement('a')
        a.target = '_blank'
        a.rel = 'noopener noreferrer'
        a.href = a.title = address
        a.textContent = item.targetName || new URL(address).host
        targets.append(a)
      }
      if (!targets.childElementCount && item.targetName) targets.textContent = item.targetName
      if (targets.textContent) record.append(targets)
      body.append(record)
    }
    log.replaceChildren(body)
    log.scrollTop = scroll
    if (focusedRow) {
      const row = Array.from(log.children).find(el => el.getAttribute('data-record') === focusedRow.getAttribute('data-record'))
      const controls = row?.querySelectorAll<HTMLElement>('button, a')
      const target = controls?.[focusedControl] ?? controls?.[0]
      target?.focus({ preventScroll: true })
    }
  })
  return {
    destroy: stop,
    reveal(row) {
      // The record may have been attached in the same frame as the request.
      requestAnimationFrame(() => {
        const button = targetsByRow.get(row)
        if (!row.closest('.chat-messages') || !button?.isConnected || !button.offsetHeight) return
        button.focus({ preventScroll: true })
        button.scrollIntoView({ block: 'center', inline: 'nearest' })
      })
    }
  }
}
