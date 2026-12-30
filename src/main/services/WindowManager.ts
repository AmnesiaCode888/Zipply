/// <reference types="electron-vite/node" />

import { app, BrowserWindow, dialog, shell } from 'electron'
import { join, resolve } from 'path'
import { fileURLToPath } from 'url'
import { is } from '@electron-toolkit/utils'
import icon from '../../../resources/icon.png?asset'
import { MAX_INTERFACE_SCALE, type InterfaceScale } from '../../shared/appearanceSettings'
import { bindWindowClose } from './WindowClose'
import { installMacWindowMenu } from './MacWindowMenu'
import type { WindowLeave } from '../../shared/windowUi'

export function sanitizeExternalHttpUrl(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null
  try {
    const parsed = new URL(rawUrl.trim())
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : null
  } catch {
    return null
  }
}

export function isAllowedRendererNavigation(
  rawUrl: string,
  rendererRootDir: string,
  devRendererUrl?: string
): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false
  try {
    const parsed = new URL(rawUrl)
    if (devRendererUrl) {
      return parsed.origin === new URL(devRendererUrl).origin
    }
    if (parsed.protocol !== 'file:') return false
    const targetPath = resolve(fileURLToPath(parsed))
    const rootPath = resolve(rendererRootDir)
    const normalizedTarget = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath
    const normalizedRoot = process.platform === 'win32' ? rootPath.toLowerCase() : rootPath
    const sep = process.platform === 'win32' ? '\\' : '/'
    return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`)
  } catch {
    return false
  }
}

export interface WindowLifecycleHooks {
  shouldHideOnClose: () => boolean
  shouldHideOnMinimize: () => boolean
  onHiddenToTray?: () => void
  onWindowShown?: () => void
}

export class WindowManager {
  private mainWindow: BrowserWindow | null = null
  private interfaceScale: InterfaceScale = null
  private quitting = false
  private canLeave?: (kind: WindowLeave) => boolean
  private lifecycleHooks: WindowLifecycleHooks = {
    shouldHideOnClose: () => false,
    shouldHideOnMinimize: () => false
  }

  public setLifecycleHooks(hooks: WindowLifecycleHooks): void {
    this.lifecycleHooks = hooks
  }

  public prepareQuit(): boolean {
    return this.quitting || !this.canLeave || this.canLeave('quit')
  }

  public markQuitting(quitting = true): void {
    this.quitting = quitting
  }

  public isQuitting(): boolean {
    return this.quitting
  }

  public setInterfaceScale(scale: InterfaceScale): void {
    this.interfaceScale = scale
    if (this.mainWindow) this.syncZoom(this.mainWindow)
  }

  public showMainWindow(): BrowserWindow | null {
    const win = this.mainWindow
    if (!win || win.isDestroyed()) return null
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.show()
    win.focus()
    this.lifecycleHooks.onWindowShown?.()
    return win
  }

  public hideMainWindow(): void {
    const win = this.mainWindow
    if (!win || win.isDestroyed()) return
    win.hide()
    this.lifecycleHooks.onHiddenToTray?.()
  }

  public toggleMainWindow(): void {
    const win = this.mainWindow
    if (!win || win.isDestroyed()) return
    if (win.isVisible() && !win.isMinimized() && win.isFocused()) {
      this.hideMainWindow()
      return
    }
    this.showMainWindow()
  }

  private syncZoom(window: BrowserWindow): void {
    if (window.isDestroyed() || window.webContents.isDestroyed()) return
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

  public createMainWindow(options: { startHidden?: boolean } = {}): BrowserWindow {
    const startHidden = options.startHidden === true
    const mac = process.platform === 'darwin'
    const window = new BrowserWindow({
      width: 1000,
      height: 700,
      minWidth: 320,
      minHeight: 300,
      show: false,
      frame: mac,
      ...(mac ? { titleBarStyle: 'hidden' as const, trafficLightPosition: { x: 16, y: 19 } } : {}),
      transparent: false,
      backgroundColor: '#121212',
      icon,
      roundedCorners: mac,
      hasShadow: mac,
      autoHideMenuBar: true,
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        sandbox: true,
        contextIsolation: true,
        backgroundThrottling: false
      }
    })
    this.mainWindow = window
    installMacWindowMenu(window, () => this.mainWindow ?? this.createMainWindow())

    const syncZoom = (): void => this.syncZoom(window)
    window.on('resize', syncZoom)
    window.webContents.on('did-finish-load', syncZoom)
    if (!mac) {
      const syncMaximize = (): void => {
        if (window.isDestroyed() || window.webContents.isDestroyed()) return
        window.webContents.send('window:maximized', window.isMaximized())
      }
      window.on('maximize', syncMaximize)
      window.on('unmaximize', syncMaximize)
      window.webContents.on('did-finish-load', syncMaximize)
    }
    window.once('ready-to-show', () => {
      syncZoom()
      if (!startHidden) {
        window.show()
      }
    })

    window.on('close', (event) => {
      if (this.quitting) return
      if (this.lifecycleHooks.shouldHideOnClose()) {
        event.preventDefault()
        window.hide()
        this.lifecycleHooks.onHiddenToTray?.()
      } else if (this.canLeave && !this.canLeave('close')) {
        event.preventDefault()
      }
    })

    window.on('minimize', () => {
      if (this.quitting) return
      if (this.lifecycleHooks.shouldHideOnMinimize()) {
        setTimeout(() => {
          if (!window.isDestroyed() && !this.quitting && this.lifecycleHooks.shouldHideOnMinimize()) {
            window.hide()
            this.lifecycleHooks.onHiddenToTray?.()
          }
        }, 0)
      }
    })

    const rendererRoot = join(__dirname, '../renderer')
    const devRendererUrl = is.dev ? process.env['ELECTRON_RENDERER_URL'] : undefined

    const openExternal = (url: string): void => {
      const safeUrl = sanitizeExternalHttpUrl(url)
      if (safeUrl) void shell.openExternal(safeUrl).catch(error => console.warn('Не удалось открыть ссылку.', error))
    }
    const trusted = (url: string): boolean => isAllowedRendererNavigation(url, rendererRoot, devRendererUrl)
    window.webContents.setWindowOpenHandler(({ url }) => {
      openExternal(url)
      return { action: 'deny' }
    })
    this.canLeave = bindWindowClose(window, trusted, () => this.showMainWindow(), () => this.quitting)

    const guardNavigation = (event: Electron.Event, url: string): void => {
      if (isAllowedRendererNavigation(url, rendererRoot, devRendererUrl)) return
      event.preventDefault()
      openExternal(url)
    }
    window.webContents.on('will-navigate', guardNavigation)
    window.webContents.on('will-redirect', guardNavigation)

    let recoveryTimer: NodeJS.Timeout | undefined
    let lastRecovery = 0
    let loadId = 0
    const isActive = (): boolean => !this.quitting && !window.isDestroyed() && !window.webContents.isDestroyed()
    const recover = (error: unknown): void => {
      if (!isActive() || recoveryTimer) return
      console.error('[WindowManager] Сбой интерфейса', error)
      // Invalidate a pending load when the renderer dies before it resolves.
      loadId++
      if (lastRecovery && Date.now() - lastRecovery < 60_000) {
        dialog.showErrorBox('Не удалось загрузить окно Zipply', error instanceof Error ? error.message : String(error))
        app.quit()
        return
      }
      lastRecovery = Date.now()
      recoveryTimer = setTimeout(() => {
        recoveryTimer = undefined
        if (isActive()) void loadRenderer()
      }, 750)
    }
    const loadRenderer = async (): Promise<void> => {
      const id = ++loadId
      try {
        if (devRendererUrl) await window.loadURL(devRendererUrl)
        else await window.loadFile(join(rendererRoot, 'index.html'))
      } catch (error) {
        if (id !== loadId || !isActive()) return
        // A manual reload can replace the initial navigation before the last
        // assets finish. It must not schedule a second reload over new edits.
        const replaced = error instanceof Error && 'code' in error && error.code === 'ERR_ABORTED'
        if (replaced && (window.webContents.isLoadingMainFrame() || trusted(window.webContents.getURL()))) return
        recover(error)
      }
    }
    window.webContents.on('did-fail-load', (_event, code, message, url, main) => {
      if (main && code !== -3 && trusted(url)) recover(new Error(message))
    })
    window.webContents.on('render-process-gone', (_event, details) => {
      if (details.reason !== 'clean-exit') recover(new Error(`Процесс интерфейса завершён (${details.reason}, код ${details.exitCode}).`))
    })
    window.webContents.on('preload-error', (_event, _path, error) => recover(error))
    void loadRenderer()

    window.on('closed', () => {
      clearTimeout(recoveryTimer)
      this.canLeave = undefined
      this.mainWindow = null
    })

    return window
  }

  public getMainWindow(): BrowserWindow | null {
    return this.mainWindow
  }
}
