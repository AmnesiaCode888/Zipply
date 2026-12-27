import { BrowserWindow, ipcMain } from 'electron'
import { ZIPPLY_WEB_APP_URL } from '../../shared/auth'
import type { ZipplyAuthService } from '../services/ZipplyAuthService'
import { requireMainFrame } from './agentIpcTypes'

/**
 * AuthIpcHandler — routes renderer OAuth sign-in, sign-out, profile/limits, avatar, and model catalog IPC.
 */
export class AuthIpcHandler {
  constructor(
    private readonly auth: ZipplyAuthService,
    private readonly openExternal: (url: string) => Promise<void>
  ) {}

  register(): void {
    ipcMain.handle('auth:getState', event => {
      requireMainFrame(event)
      return this.auth.getState()
    })

    ipcMain.handle('auth:getAvatar', event => {
      requireMainFrame(event)
      return this.auth.getAvatar()
    })

    ipcMain.handle('auth:signIn', event => {
      requireMainFrame(event)
      return this.auth.startSignIn()
    })

    ipcMain.handle('auth:signInDevice', event => {
      requireMainFrame(event)
      return this.auth.startDeviceSignIn()
    })

    ipcMain.on('auth:cancelSignIn', event => {
      if (event.senderFrame !== event.sender.mainFrame) return
      this.auth.cancelSignIn()
    })

    ipcMain.handle('auth:signOut', event => {
      requireMainFrame(event)
      return this.auth.signOut()
    })

    ipcMain.handle('auth:refreshProfileAndLimits', event => {
      requireMainFrame(event)
      return this.auth.refreshProfileAndLimits({ force: true })
    })

    ipcMain.handle('auth:refreshModels', event => {
      requireMainFrame(event)
      return this.auth.refreshModels({ force: true })
    })

    ipcMain.handle('auth:enterGuestMode', event => {
      requireMainFrame(event)
      return this.auth.enterGuestMode()
    })

    ipcMain.handle('auth:openTopUp', event => {
      requireMainFrame(event)
      return this.openExternal(ZIPPLY_WEB_APP_URL + '/#plans?tab=topup')
    })

    ipcMain.handle('auth:openSessionsWeb', event => {
      requireMainFrame(event)
      const override = process.env.ZIPPLY_WEB_ORIGIN?.trim().replace(/\/+$/, '') || process.env.ZIPPLY_API_ORIGIN?.trim().replace(/\/+$/, '')
      const target = override && (/^https:\/\//i.test(override) || /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(override))
        ? override
        : ZIPPLY_WEB_APP_URL
      return this.openExternal(target)
    })

    this.auth.on('state-changed', state => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send('auth:stateChanged', state)
        }
      }
    })
  }
}
