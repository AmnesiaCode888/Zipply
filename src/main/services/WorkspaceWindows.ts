import { randomUUID } from 'node:crypto'
import { screen, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'

type DocumentWindow = { child: BrowserWindow; ready: boolean; timer: NodeJS.Timeout; resume: boolean }

/** These are same-renderer document views, never additional application instances.
 * No general-purpose BrowserWindow options, URLs or IPC handles cross the bridge. */
export function bindWorkspaceWindows(
  owner: BrowserWindow,
  trusted: (url: string) => boolean,
  external: (url: string) => void
): void {
  const view = owner.webContents
  const allowed = new Map<string, number>()
  const opened = new Map<string, DocumentWindow>()
  const isOwner = (event: IpcMainInvokeEvent): boolean =>
    !view.isDestroyed() && event.sender === view && event.senderFrame === view.mainFrame && trusted(view.getURL())

  view.ipc.handle('window:requestDocumentView', event => {
    if (!isOwner(event)) return null
    const now = Date.now()
    for (const [ticket, deadline] of allowed) if (now >= deadline) allowed.delete(ticket)
    if (opened.size + allowed.size >= 12) return null
    const ticket = 'zipply-view-' + randomUUID()
    allowed.set(ticket, now + 5000)
    return ticket
  })

  view.setWindowOpenHandler(details => {
    const key = details.frameName
    const deadline = allowed.get(key)
    allowed.delete(key)
    if (details.url !== 'about:blank' || !deadline || deadline <= Date.now() ||
        !trusted(view.getURL()) || details.postBody) {
      external(details.url)
      return { action: 'deny' }
    }
    const bounds = screen.getDisplayMatching(owner.getBounds()).workArea
    return {
      action: 'allow', outlivesOpener: false,
      overrideBrowserWindowOptions: {
        show: false, frame: true, transparent: false, alwaysOnTop: false,
        width: Math.min(bounds.width, 760), height: Math.min(bounds.height, 620),
        minWidth: 320, minHeight: 230, backgroundColor: '#151515', autoHideMenuBar: true,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true }
      }
    }
  })

  view.on('did-create-window', (child, details) => {
    const key = details.frameName
    if (details.url !== 'about:blank' || !key.startsWith('zipply-view-')) {
      child.destroy()
      return
    }
    child.setMenuBarVisibility(false)
    child.webContents.setWindowOpenHandler(({ url }) => {
      external(url)
      return { action: 'deny' }
    })
    child.webContents.on('will-navigate', event => event.preventDefault())
    child.webContents.on('will-redirect', event => event.preventDefault())
    child.webContents.on('will-attach-webview', event => event.preventDefault())
    const timer = setTimeout(() => {
      if (!opened.get(key)?.ready && !child.isDestroyed()) child.destroy()
    }, 7500)
    opened.set(key, { child, ready: false, timer, resume: false })
    child.once('closed', () => {
      clearTimeout(timer)
      opened.delete(key)
    })
  })

  view.ipc.handle('window:showDocumentView', (event, key: unknown) => {
    if (!isOwner(event) || typeof key !== 'string') return false
    const entry = opened.get(key)
    if (!entry || entry.child.isDestroyed() || entry.ready) return false
    const { child } = entry
    if (child.webContents.getURL() !== 'about:blank') return false
    clearTimeout(entry.timer)
    entry.ready = true
    if (owner.isVisible()) child.show()
    else entry.resume = true
    return true
  })

  function fitToDisplay(): void {
    for (const { child } of opened.values()) {
      if (child.isDestroyed()) continue
      const { x, y, width, height } = child.getBounds()
      const area = screen.getDisplayMatching({ x, y, width, height }).workArea
      if (x + width >= area.x + 120 && x < area.x + area.width - 120 && y >= area.y && y < area.y + area.height - 44) continue
      const w = Math.min(width, area.width)
      const h = Math.min(height, area.height)
      child.setBounds({ x: area.x + Math.floor((area.width - w) / 2), y: area.y + Math.floor((area.height - h) / 2), width: w, height: h })
    }
  }

  function closeChildren(): void {
    allowed.clear()
    for (const { child, timer } of opened.values()) {
      clearTimeout(timer)
      if (!child.isDestroyed()) child.destroy()
    }
    opened.clear()
  }
  // The tray hides the whole application. Do not lose a document which
  // finished mounting while the main window was hidden.
  owner.on('hide', () => {
    for (const entry of opened.values()) {
      if (!entry.ready || entry.child.isDestroyed() || !entry.child.isVisible()) continue
      entry.resume = true
      entry.child.hide()
    }
  })
  owner.on('show', () => {
    fitToDisplay()
    for (const entry of opened.values()) {
      if (!entry.resume || entry.child.isDestroyed()) continue
      entry.resume = false
      entry.child.showInactive()
    }
  })
  screen.on('display-removed', fitToDisplay)
  view.on('render-process-gone', closeChildren)
  view.on('did-navigate', closeChildren)
  owner.once('closed', () => {
    screen.off('display-removed', fitToDisplay)
    closeChildren()
  })
}
