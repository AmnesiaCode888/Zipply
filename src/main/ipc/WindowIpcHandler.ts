import { ipcMain, BrowserWindow } from 'electron'
import { isInterfaceScale, type InterfaceScale } from '../../shared/appearanceSettings'

export class WindowIpcHandler {
  public register(onScaleChange: (scale: InterfaceScale) => void): void {
    ipcMain.on('window:setInterfaceScale', (event, scale: unknown) => {
      if (event.senderFrame !== event.sender.mainFrame || !isInterfaceScale(scale)) return
      onScaleChange(scale)
    })

    ipcMain.on('window:minimize', (event) => {
      const win = BrowserWindow.fromWebContents(event.sender)
      win?.minimize()
    })

    ipcMain.on('window:maximize', (event) => {
      const win = BrowserWindow.fromWebContents(event.sender)
      if (win) {
        if (win.isMaximized()) {
          win.unmaximize()
        } else {
          win.maximize()
        }
      }
    })

    ipcMain.on('window:close', (event) => {
      const win = BrowserWindow.fromWebContents(event.sender)
      win?.close()
    })
  }
}
