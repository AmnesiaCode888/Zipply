import { randomUUID } from 'node:crypto'
import { app, dialog, type BrowserWindow, type IpcMainEvent } from 'electron'
import type { WindowLeave } from '../../shared/windowUi'

/** One request at a time, before the tray or any active sessions are disposed. */
export function bindWindowClose(
  window: BrowserWindow,
  trusted: (url: string) => boolean,
  reveal: () => void,
  quitting: () => boolean
): (kind: WindowLeave) => boolean {
  const view = window.webContents
  let ready = false
  let accepted: WindowLeave | undefined
  let pending: { key: string; kind: WindowLeave; timer: NodeJS.Timeout } | undefined
  const isOwner = (event: IpcMainEvent): boolean =>
    !view.isDestroyed() && event.sender === view && event.senderFrame === view.mainFrame && trusted(view.getURL())

  function clear(): void {
    if (pending) clearTimeout(pending.timer)
    pending = undefined
  }
  function reset(): void {
    clear()
    ready = false
    accepted = undefined
  }

  view.ipc.on('window:ready', event => { if (isOwner(event)) ready = true })
  view.ipc.on('window:prepared', (event, key: unknown, answer: unknown) => {
    if (!pending || key !== pending.key || !isOwner(event)) return
    if (answer === 'attention') {
      clearTimeout(pending.timer)
      reveal()
      return
    }
    const kind = pending.kind
    clear()
    if (answer !== true || window.isDestroyed()) return
    accepted = kind
    if (kind === 'quit') app.quit()
    else window.close()
  })

  view.on('will-prevent-unload', event => {
    if (accepted || quitting()) {
      event.preventDefault()
      return
    }
    const leave = dialog.showMessageBoxSync(window, {
      type: 'warning', buttons: ['Отмена', 'Перезагрузить'], cancelId: 0, defaultId: 0,
      message: 'Перезагрузить интерфейс?',
      detail: 'Можно потерять несохранённые данные или прервать работу.'
    })
    if (leave === 1) event.preventDefault()
  })
  view.on('render-process-gone', reset)
  // A reload can be cancelled by will-prevent-unload. Keep the existing
  // renderer handshake valid until the replacement document commits.
  view.on('did-navigate', reset)
  window.once('closed', reset)

  return kind => {
    if (!ready || view.isDestroyed() || quitting() || accepted === kind) return true
    if (pending) return false
    const key = randomUUID()
    // A lost initial reply must not lock every subsequent close attempt.
    // Once a user decision is visible, it can remain open indefinitely.
    const timer = setTimeout(clear, 15_000)
    pending = { key, kind, timer }
    view.send('window:prepare', key, kind)
    return false
  }
}
