import { ipcMain, BrowserWindow } from 'electron'
import { isInterfaceScale, type InterfaceScale } from '../../shared/appearanceSettings'
import { isMainFrame } from './agentIpcTypes'

export class WindowIpcHandler {
  public register(onScaleChange: (scale: InterfaceScale) => void): void {
    ipcMain.on('window:setInterfaceScale', (event, scale: unknown) => {
      if (!isMainFrame(event) || !isInterfaceScale(scale)) return
      onScaleChange(scale)
    })

    ipcMain.on('window:minimize', (event) => {
      if (!isMainFrame(event)) return
      const win = BrowserWindow.fromWebContents(event.sender)
      win?.minimize()
    })

    ipcMain.on('window:maximize', (event) => {
      if (!isMainFrame(event)) return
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
      if (!isMainFrame(event)) return
      const win = BrowserWindow.fromWebContents(event.sender)
      win?.close()
    })
  }
}
