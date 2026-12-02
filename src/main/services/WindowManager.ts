/// <reference types="electron-vite/node" />

import { BrowserWindow, shell } from 'electron'
import { join } from 'path'
import { is } from '@electron-toolkit/utils'
import icon from '../../../resources/icon.png?asset'
import { MAX_INTERFACE_SCALE, type InterfaceScale } from '../../shared/appearanceSettings'

export class WindowManager {
  private mainWindow: BrowserWindow | null = null
  private interfaceScale: InterfaceScale = null

  public setInterfaceScale(scale: InterfaceScale): void {
    this.interfaceScale = scale
    if (this.mainWindow) this.syncZoom(this.mainWindow)
  }

  private syncZoom(window: BrowserWindow): void {
    let zoomPercent = this.interfaceScale
    if (zoomPercent === null) {
      const { width, height } = window.getContentBounds()
      // Native bounds stay in device independent pixels when the page zoom changes.
      const fit = Math.min(width / 1440, height / 864)
      zoomPercent = Math.max(100, Math.min(MAX_INTERFACE_SCALE, 100 + Math.round((fit - 1) * 30)))
    }
    const zoom = zoomPercent / 100
    if (Math.abs(window.webContents.getZoomFactor() - zoom) >= 0.005) {
      window.webContents.setZoomFactor(zoom)
    }
  }

  public createMainWindow(): BrowserWindow {
    const window = new BrowserWindow({
      width: 1000,
      height: 700,
      minWidth: 400,
      minHeight: 300,
      show: false,
      frame: false,
      transparent: false,
      backgroundColor: '#101010',
      icon,
      roundedCorners: false,
      hasShadow: false,
      autoHideMenuBar: true,
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        sandbox: false,
        contextIsolation: true,
        backgroundThrottling: false
      }
    })
    this.mainWindow = window

    const syncZoom = (): void => this.syncZoom(window)
    window.on('resize', syncZoom)
    window.webContents.on('did-finish-load', syncZoom)
    window.once('ready-to-show', () => {
      syncZoom()
      window.show()
    })

    window.webContents.setWindowOpenHandler((details) => {
      shell.openExternal(details.url)
      return { action: 'deny' }
    })

    if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
      window.loadURL(process.env['ELECTRON_RENDERER_URL'])
    } else {
      window.loadFile(join(__dirname, '../renderer/index.html'))
    }

    window.on('closed', () => {
      this.mainWindow = null
    })

    return window
  }

  public getMainWindow(): BrowserWindow | null {
    return this.mainWindow
  }
}
