import { windowService } from './services/windowService'
import { bindWindowLifecycle } from './window-lifecycle'
import { closeContextMenu } from './context-menu'
import type { WindowCommand } from '../../shared/windowUi'

bindWindowLifecycle()

document.querySelector('#window-minimize')?.addEventListener('click', windowService.minimize)
const maximize = document.querySelector<HTMLButtonElement>('#window-maximize')
if (maximize) {
  maximize.addEventListener('click', windowService.maximize)
  window.api?.onWindowMaximized?.(active => {
    maximize.ariaLabel = maximize.title = active ? 'Восстановить размер окна' : 'Развернуть окно'
    maximize.querySelector('rect')?.setAttribute('display', active ? 'none' : 'inline')
    maximize.querySelector('.restore-mark')?.setAttribute('display', active ? 'inline' : 'none')
  })
}
document.querySelector('#window-close')?.addEventListener('click', windowService.close)

function shortcuts(): void {
  const panel = document.createElement('dialog')
  panel.className = 'decision-dialog shortcuts-dialog'
  panel.ariaLabel = 'Сочетания клавиш'
  const title = document.createElement('h2')
  title.textContent = panel.ariaLabel
  const keys = document.createElement('dl')
  for (const [label, command] of [
    ['Новый чат', '⌘ N'], ['Новый проект', '⇧ ⌘ N'], ['Открыть папку', '⌘ O'], ['Найти чат', '⌘ K'],
    ['Настройки', '⌘ ,'], ['Панель проектов', '⌥ ⌘ S'], ['Рабочая область', '⌥ ⌘ W'],
    ['Следующая вкладка', '⌃ ⇥'], ['Закрыть текущий объект', '⌘ W']
  ]) {
    const term = document.createElement('dt')
    term.textContent = label
    const code = document.createElement('dd')
    for (const key of command.split(' ')) {
      const cap = document.createElement('kbd')
      cap.textContent = key
      code.append(cap)
    }
    keys.append(term, code)
  }
  const footer = document.createElement('footer')
  const done = document.createElement('button')
  done.type = 'button'
  done.className = 'decision-allow'
  done.textContent = 'Готово'
  done.addEventListener('click', () => panel.close())
  footer.append(done)
  panel.append(title, keys, footer)
  panel.addEventListener('close', () => panel.remove(), { once: true })
  document.body.append(panel)
  panel.showModal()
}

function windowCommand(command: WindowCommand): void {
  const closing = command === 'close-current'
  const menuOpen = document.querySelector('.zipply-context-menu')
  const popup = document.querySelector<HTMLElement>(':popover-open')
  if (menuOpen) closeContextMenu()
  else if (popup) popup.hidePopover()
  if (closing && (menuOpen || popup)) return

  const dialog = document.activeElement?.closest<HTMLDialogElement>('dialog[open]') ??
    Array.from(document.querySelectorAll<HTMLDialogElement>('dialog[open]')).at(-1)
  if (closing && dialog) {
    if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close()
    return
  }
  const dispatch = (): boolean => window.dispatchEvent(new CustomEvent('zipply:window-command', {
    detail: command, cancelable: true
  }))
  if (command.startsWith('zoom-')) { dispatch(); return }
  if (closing) {
    if (document.body.dataset.section === 'settings') document.getElementById('settings-back')?.click()
    else if (dispatch()) windowService.close()
    return
  }
  if (dialog?.matches(':modal') || document.body.dataset.authGate === 'true') return
  if (command === 'shortcuts') { shortcuts(); return }
  if (command === 'preferences') { window.dispatchEvent(new CustomEvent('zipply:open-settings')); return }
  if (document.body.dataset.section === 'settings') window.dispatchEvent(new CustomEvent('zipply:suspend-settings'))
  if (command === 'sidebar') document.getElementById('sidebar-workspace')?.click()
  else if (command === 'workspace') document.getElementById('window-workspace')?.click()
  else if (dispatch()) {
    // Older layouts have no task controller.
    if (command === 'new-chat') document.querySelector<HTMLButtonElement>('.sidebar-new-chat')?.click()
    if (command === 'new-project' || command === 'open-project') {
      document.querySelector<HTMLButtonElement>('.sidebar-new-project')?.click()
      if (command === 'open-project') document.getElementById('project-create-pick')?.click()
    }
  }
}

window.api?.onWindowCommand?.(windowCommand)
