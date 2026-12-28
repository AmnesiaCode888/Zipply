import type { ChangeStatus } from '../../shared/workspaceChanges'
import { controlIcon } from './control-icon'

const STATUS_LETTER: Record<Exclude<ChangeStatus, 'conflicted'>, string> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  untracked: 'U'
}

const STATUS_TITLE: Record<ChangeStatus, string> = {
  modified: 'Изменён',
  added: 'Добавлен',
  deleted: 'Удалён',
  renamed: 'Переименован',
  copied: 'Скопирован',
  untracked: 'Новый (неотслеживаемый)',
  conflicted: 'Конфликт'
}

export function changeBadge(status: ChangeStatus, className = 'ws-status-badge'): HTMLSpanElement {
  const badge = document.createElement('span')
  badge.className = `${className} ws-status-${status}`
  badge.title = STATUS_TITLE[status]
  if (status === 'conflicted') {
    badge.role = 'img'
    badge.ariaLabel = badge.title
    badge.append(controlIcon('warning'))
  } else {
    badge.textContent = STATUS_LETTER[status]
  }
  return badge
}
