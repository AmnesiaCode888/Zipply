import { BrowserWindow, ipcMain } from 'electron'
import type { ModelCatalogService } from '../services/ModelCatalogService'
import { requireMainFrame } from './agentIpcTypes'

/**
 * Registers IPC handlers for fetching and subscribing to the OAuth model catalog.
 */
export class ModelsIpcHandler {
  constructor(private readonly modelCatalog: ModelCatalogService) {}

  register(): void {
    ipcMain.handle('models:get', (event) => {
      requireMainFrame(event)
      return this.modelCatalog.getSnapshot(false)
    })

    ipcMain.handle('models:refresh', (event) => {
      requireMainFrame(event)
      return this.modelCatalog.refresh()
    })

    this.modelCatalog.on('updated', (snapshot) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send('models:updated', snapshot)
        }
      }
    })
  }
}
