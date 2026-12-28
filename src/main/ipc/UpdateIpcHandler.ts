import { BrowserWindow, ipcMain } from 'electron'
import type { UpdateService } from '../services/UpdateService'
import type { UpdatePreferences } from '../../shared/updates'
import { requireMainFrame } from './agentIpcTypes'

export class UpdateIpcHandler {
  constructor(private readonly updateService: UpdateService) {}

  public register(): void {
    ipcMain.handle('updates:getState', (event) => {
      requireMainFrame(event)
      return this.updateService.getState()
    })
    ipcMain.handle('updates:check', (event) => {
      requireMainFrame(event)
      return this.updateService.checkForUpdates({ manual: true })
    })
    ipcMain.handle('updates:download', (event) => {
      requireMainFrame(event)
      return this.updateService.downloadUpdate()
    })
    ipcMain.handle('updates:pause', (event) => {
      requireMainFrame(event)
      return this.updateService.pauseDownload()
    })
    ipcMain.handle('updates:installAndRestart', (event) => {
      requireMainFrame(event)
      return this.updateService.installAndRestart()
    })
    ipcMain.handle('updates:setPreferences', (event, raw: unknown) => {
      requireMainFrame(event)
      const patch = (raw && typeof raw === 'object' ? raw : {}) as Partial<UpdatePreferences>
      return this.updateService.setPreferences(patch)
    })
    ipcMain.handle('updates:openDownload', (event) => {
      requireMainFrame(event)
      return this.updateService.openDownloadPage()
    })

    this.updateService.on('state-changed', (state) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send('updates:stateChanged', state)
        }
      }
    })
  }
}
