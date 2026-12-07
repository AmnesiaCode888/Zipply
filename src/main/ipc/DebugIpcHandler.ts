import { BrowserWindow, ipcMain, shell } from 'electron'
import * as fs from 'fs'
import { isMainFrame, requireMainFrame } from './agentIpcTypes'
import { debugLogger } from '../services/DebugLogger'

export class DebugIpcHandler {
  register(): void {
    ipcMain.handle('debug:getStatus', (event) => {
      requireMainFrame(event)
      return debugLogger.getStatus()
    })

    ipcMain.handle('debug:setEnabled', (event, enabled: unknown) => {
      requireMainFrame(event)
      debugLogger.setEnabled(Boolean(enabled))
      debugLogger.log('system', 'developer_mode_changed', { enabled: debugLogger.isEnabled() })
      return debugLogger.getStatus()
    })

    ipcMain.handle('debug:openFolder', async (event) => {
      requireMainFrame(event)
      const dir = debugLogger.getLogDir()
      if (!dir) return false
      fs.mkdirSync(dir, { recursive: true })
      const err = await shell.openPath(dir)
      return err === ''
    })

    ipcMain.handle('debug:clearLogs', (event) => {
      requireMainFrame(event)
      return debugLogger.clearLogs()
    })

    ipcMain.handle('debug:openDevTools', (event) => {
      requireMainFrame(event)
      const win = BrowserWindow.fromWebContents(event.sender)
      if (!win || win.isDestroyed()) return
      if (win.webContents.isDevToolsOpened()) {
        win.webContents.closeDevTools()
      } else {
        win.webContents.openDevTools({ mode: 'detach' })
      }
    })

    ipcMain.on('debug:log', (event, payload: unknown) => {
      if (!isMainFrame(event)) return
      if (!debugLogger.isEnabled() || !payload || typeof payload !== 'object') return
      const item = payload as { event?: unknown; data?: unknown; level?: unknown }
      const eventName = typeof item.event === 'string' && item.event.trim() ? item.event.trim() : 'renderer_event'
      const level = item.level === 'warn' || item.level === 'error' || item.level === 'debug' ? item.level : 'info'
      debugLogger.log('renderer', eventName, item.data, { level })
    })
  }
}
