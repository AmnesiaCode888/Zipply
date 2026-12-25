import { BrowserWindow, ipcMain } from 'electron'
import type { AppStatusService } from '../services/AppStatusService'
import { requireMainFrame } from './agentIpcTypes'

export class AppStatusIpcHandler {
  constructor(private readonly statusService: AppStatusService) {}

  public register(): void {
    ipcMain.handle('status:getState', (event) => {
      requireMainFrame(event)
      return this.statusService.getState()
    })
    ipcMain.handle('status:refresh', (event) => {
      requireMainFrame(event)
      return this.statusService.refresh()
    })

    this.statusService.on('state-changed', (state) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send('status:stateChanged', state)
        }
      }
    })
  }
}
