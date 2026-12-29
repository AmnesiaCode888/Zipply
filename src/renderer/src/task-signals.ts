import type { DemoChatSession } from './chat-sessions'

const priorities = ['approval', 'question', 'error', 'working', 'draft'] as const
const labels = {
  approval: 'Нужно разрешение',
  question: 'Нужен ответ',
  error: 'Ошибка',
  working: 'В работе',
  draft: 'Черновик'
}
const icons = { approval: 'icon-lock', question: 'icon-captions', error: 'icon-warning', working: '', draft: 'icon-edit' }
type Signal = typeof priorities[number]

const weekday = new Intl.DateTimeFormat('ru', { weekday: 'short' })
const day = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'short' })

export function taskTime(time?: number, now = Date.now()): string {
  if (!time || !Number.isFinite(time) || Number.isNaN(new Date(time).getTime())) return ''
  const minutes = Math.floor((now - time) / 60000)
  if (minutes < 1) return 'сейчас'
  if (minutes < 60) return minutes + ' мин'
  if (minutes < 24 * 60) return Math.floor(minutes / 60) + ' ч'
  if (minutes < 7 * 24 * 60) {
    const name = weekday.format(time)
    return name.charAt(0).toUpperCase() + name.slice(1)
  }
  return day.format(time).replace(/\.$/, '')
}

function setSignal(node: HTMLElement, value?: Signal): void {
  if (node.dataset.signal === value) return
  node.replaceChildren()
  if (!value) {
    delete node.dataset.signal
    return
  }
  node.dataset.signal = value
  if (icons[value]) {
    const icon = document.createElement('span')
    icon.className = 'ui-icon pack-icon ' + icons[value]
    icon.ariaHidden = 'true'
    node.append(icon)
  }
}

export function updateFolderSignal(folder: HTMLElement): void {
  const button = folder.querySelector<HTMLButtonElement>('.sidebar-project-button, #task-unfiled')
  if (!button) return
  let slot = button.querySelector<HTMLElement>('.folder-status')
  if (!slot) {
    slot = document.createElement('span')
    slot.className = 'folder-status'
    slot.ariaHidden = 'true'
    button.prepend(slot)
  }
  const group = button.id === 'task-unfiled' ? folder.nextElementSibling : folder
  const next = button.ariaExpanded !== 'true'
    ? priorities.find(type => group?.querySelector(`.sidebar-chat-indicator[data-signal="${type}"]`))
    : undefined
  setSignal(slot, next)
  button.ariaLabel = [button.querySelector('.sidebar-chat-title')?.textContent ?? 'Без проекта', next && labels[next]]
    .filter(Boolean).join(', ')
}

export function updateTaskSignal(chat: DemoChatSession): void {
  const button = chat.row?.querySelector<HTMLButtonElement>('.sidebar-chat-button')
  const slot = button?.querySelector<HTMLElement>('.sidebar-chat-indicator')
  if (!slot || !button) return
  const signal: Signal | undefined = chat.activeTurn?.decision ??
    (chat.failed || chat.saveFailed ? 'error' : chat.activeTurn ? 'working' : chat.hasDraft ? 'draft' : undefined)
  const time = taskTime(chat.updatedAt ?? chat.createdAt)
  const label = signal === 'error' && chat.saveFailed ? 'Чат не сохранён' : signal ? labels[signal] : ''
  const sub = button.querySelector<HTMLElement>('.task-description')
  if (sub) {
    const style = document.documentElement.dataset.listStyle
    const next = !style || style === 'projects' ? '' : label || (style === 'preview' && chat.preview) || time
    if (sub.textContent !== next) sub.textContent = next
    sub.hidden = !next
    button.toggleAttribute('data-task-detail', Boolean(label))
  }
  const name = [chat.title, label, chat.hasDraft && signal !== 'draft' && labels.draft].filter(Boolean).join(', ')
  if (button.ariaLabel !== name) button.ariaLabel = name
  const description = [name, time].filter(Boolean).join(', ')
  if (button.title !== description) button.title = description
  const changed = slot.dataset.signal !== signal
  setSignal(slot, signal)
  if (changed) {
    const folder = button.closest<HTMLElement>('.sidebar-project-item') ?? document.getElementById('sidebar-chats-header')
    if (folder && folder.querySelector('[aria-expanded="false"]')) updateFolderSignal(folder)
  }
}
