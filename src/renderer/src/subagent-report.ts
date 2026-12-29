import { isSubagentActiveStatus, type NormalizedSubagentSnapshot } from '../../shared/subagents'
import { renderMarkdown } from './markdown'
import { handleMarkdownClick } from './markdown-actions'
import { addToDraft, revealChat } from './services/draftInsert'
import { getActiveWorkspaceContext } from './services/workspaceContext'
import { copyTextToClipboard } from './utils/clipboard'
import { reducedMotion } from './motion-preference'

function node<T extends keyof HTMLElementTagNameMap>(tag: T, name: string, text?: string): HTMLElementTagNameMap[T] {
  const element = document.createElement(tag)
  element.className = name
  if (text) element.textContent = text
  if (element instanceof HTMLButtonElement) element.type = 'button'
  return element
}

export function jumpToAgent(card: HTMLElement, expand = false): void {
  if (!card.isConnected || !card.closest('.chat-messages')) return
  revealChat()
  const toggle = card.querySelector<HTMLButtonElement>('.subagent-toggle')
  if (expand && toggle?.ariaExpanded === 'false') toggle.click()
  const target = toggle ?? card
  target.focus({ preventScroll: true })
  card.scrollIntoView({ block: 'center', behavior: reducedMotion.matches ? 'auto' : 'smooth' })
}

/** Only replace changed output. Keeping the same DOM matters for text selections,
 * open disclosures and keyboard focus while another agent reports progress. */
export function createAgentReport(owner: string) {
  const root = node('section', 'agent-report zipply-scroll')
  const heading = node('h3', 'agent-report-heading')
  const task = node('p', 'agent-report-task')
  const state = node('p', 'agent-report-state')
  const content = node('div', 'agent-report-result ws-markdown-preview')
  content.addEventListener('click', handleMarkdownClick)
  const actions = node('div', 'agent-report-actions')
  const add = node('button', 'ws-btn ws-btn-subtle agent-insert', 'В черновик')
  const copy = node('button', 'ws-icon-btn agent-copy')
  copy.ariaLabel = copy.title = 'Копировать отчёт'
  const icon = node('span', 'ui-icon pack-icon icon-copy')
  icon.ariaHidden = 'true'
  copy.append(icon)
  const jump = node('button', 'ws-link-btn agent-jump', 'Показать в чате')
  const feedback = node('span', 'agent-feedback')
  feedback.role = 'status'
  const details = node('details', 'agent-report-steps')
  const label = node('summary', 'agent-report-label')
  const steps = node('ol', 'agent-steps')
  details.append(label, steps)
  actions.append(add, copy, jump)
  root.append(heading, task, state, content, actions, feedback, details)
  let current: HTMLElement | undefined
  let snapshot: NormalizedSubagentSnapshot | undefined
  let output = ''
  let activityLog = ''
  const valid = (): boolean => Boolean(current?.isConnected && root.isConnected &&
    !root.closest('[inert], [hidden]') && getActiveWorkspaceContext().sessionId === owner)
  const selection = (): string => {
    const value = document.getSelection()
    if (!value || value.isCollapsed || !content.contains(value.anchorNode) || !content.contains(value.focusNode)) return ''
    return value.toString().trim()
  }
  const syncSelection = (): void => {
    const active = Boolean(selection())
    const title = active ? 'Добавить выделение' : 'В черновик'
    if (add.textContent !== title) add.textContent = title
    copy.ariaLabel = copy.title = active ? 'Копировать выделение' : 'Копировать отчёт'
  }
  document.addEventListener('selectionchange', syncSelection)
  for (const action of [copy, add]) action.addEventListener('mousedown', event => {
    if (event.button === 0 && selection()) event.preventDefault()
  })
  add.addEventListener('click', () => {
    if (!valid()) return
    const text = selection() || output
    feedback.textContent = addToDraft(owner, text) ? 'Добавлено в черновик.' : 'Сейчас нельзя изменить черновик.'
  })
  copy.addEventListener('click', () => {
    if (!valid()) return
    const before = current
    const result = output
    void copyTextToClipboard(selection() || output).then(ok => {
      if (valid() && before === current && result === output) feedback.textContent = ok ? 'Скопировано.' : 'Не удалось скопировать.'
    })
  })
  jump.addEventListener('click', () => {
    if (current && valid()) jumpToAgent(current, true)
  })
  const update = (card: HTMLElement, next: NormalizedSubagentSnapshot): void => {
    if (current === card && next === snapshot) return
    const changed = current !== card
    snapshot = next
    current = card
    const active = isSubagentActiveStatus(next.status)
    heading.textContent = next.name
    root.ariaLabel = 'Отчёт · ' + next.name
    task.textContent = next.task
    const last = next.activities.at(-1)
    const result = next.result?.trim() || (last?.kind === 'result' ? last.text.trim() : '')
    const lastStep = next.currentActivity || (last?.kind !== 'result' && last?.text)
    state.textContent = active ? lastStep || 'Ожидаем первый шаг…'
      : result ? '' : next.status === 'interrupted' ? 'Работа прервалась. Отчёт не сохранился.'
        : lastStep || 'Отчёта нет.'
    if (changed || result !== output) {
      feedback.textContent = ''
      content.replaceChildren(...(result ? [renderMarkdown(result)] : []))
      output = result
      content.hidden = add.hidden = copy.hidden = !output
      syncSelection()
    }
    const items = next.activities.filter(step => step.kind !== 'result')
    const signature = JSON.stringify(items.map(item => [item.id, item.text, item.status]))
    if (signature !== activityLog || changed) {
      activityLog = signature
      label.textContent = 'Ход работы · ' + items.length
      details.hidden = !items.length
      steps.replaceChildren(...items.map(item => {
        const line = node('li', 'agent-step', item.text)
        if (item.status === 'error') line.prepend('Ошибка · ')
        if (item.status) line.dataset.status = item.status
        return line
      }))
    }
    if (changed) {
      details.open = false
      root.scrollTop = 0
    }
  }
  return { root, update, destroy: () => document.removeEventListener('selectionchange', syncSelection) }
}
