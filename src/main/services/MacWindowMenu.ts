import { app, BrowserWindow, Menu, type MenuItemConstructorOptions } from 'electron'
import type { WindowCommand } from '../../shared/windowUi'

/** Standard edit/window roles are owned by AppKit. Commands with a target
 * inside Zipply go through the focused document or the main renderer. */
export function installMacWindowMenu(owner: BrowserWindow, reopen: () => BrowserWindow): void {
  if (process.platform !== 'darwin') return
  const send = (id: WindowCommand): void => {
    const focused = BrowserWindow.getFocusedWindow()
    if (focused && focused !== owner) {
      if (id === 'close-current') { focused.close(); return }
      if (id.startsWith('zoom-')) {
        const view = focused.webContents
        const factor = view.getZoomFactor() + (id === 'zoom-in' ? 0.1 : -0.1)
        view.setZoomFactor(id === 'zoom-reset' ? 1 : Math.max(0.75, Math.min(2, factor)))
        return
      }
    }
    if (owner.isDestroyed()) {
      if (id === 'close-current') return
      const next = reopen()
      next.webContents.once('did-finish-load', () => {
        if (!next.isDestroyed()) next.webContents.send('window:command', id)
      })
      return
    }
    if (owner.isMinimized()) owner.restore()
    if (!owner.isVisible()) owner.show()
    if (focused !== owner) owner.focus()
    owner.webContents.send('window:command', id)
  }
  const action = (label: string, id: WindowCommand, accelerator?: string): MenuItemConstructorOptions =>
    ({ label, accelerator, click: () => send(id) })
  const separator: MenuItemConstructorOptions = { type: 'separator' }
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: app.name, submenu: [
      { role: 'about' }, separator, action('Настройки…', 'preferences', 'Cmd+,'), separator,
      { role: 'services' }, separator, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
      separator, { role: 'quit' }
    ] },
    { label: 'Файл', submenu: [
      action('Новый чат', 'new-chat', 'Cmd+N'), action('Новый проект…', 'new-project', 'Cmd+Shift+N'),
      action('Открыть папку проекта…', 'open-project', 'Cmd+O'), separator,
      action('Закрыть', 'close-current', 'Cmd+W')
    ] },
    { label: 'Правка', submenu: [
      { role: 'undo' }, { role: 'redo' }, separator, { role: 'cut' }, { role: 'copy' },
      { role: 'paste' }, { role: 'pasteAndMatchStyle' }, { role: 'delete' }, { role: 'selectAll' },
      separator, action('Найти чат…', 'find-chat', 'Cmd+K')
    ] },
    { label: 'Вид', submenu: [
      action('Показать или скрыть проекты', 'sidebar', 'Cmd+Option+S'),
      action('Показать или скрыть рабочую область', 'workspace', 'Cmd+Option+W'), separator,
      action('Увеличить', 'zoom-in', 'Cmd+Plus'), action('Уменьшить', 'zoom-out', 'Cmd+-'),
      action('Фактический размер', 'zoom-reset', 'Cmd+0'), separator, { role: 'togglefullscreen' }
    ] },
    { role: 'windowMenu', label: 'Окно' },
    { role: 'help', label: 'Справка', submenu: [action('Сочетания клавиш', 'shortcuts')] }
  ]))
}
