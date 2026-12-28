import { ipcMain } from 'electron'
import {
  TRAY_GET_SETTINGS_CHANNEL,
  TRAY_GET_STATE_CHANNEL,
  TRAY_HIDE_WINDOW_CHANNEL,
  TRAY_QUIT_APP_CHANNEL,
  TRAY_SETTINGS_SYNC_CHANNEL,
  TRAY_SHOW_WINDOW_CHANNEL,
  TRAY_STATE_SYNC_CHANNEL,
  type TrayRendererStatePayload
} from '../../shared/tray'
import { requireMainFrame } from './agentIpcTypes'
import type { TrayCoordinator } from '../services/TrayCoordinator'

export class TrayIpcHandler {
  constructor(private readonly coordinator: TrayCoordinator) {}

  public register(): void {
    ipcMain.handle(TRAY_GET_SETTINGS_CHANNEL, (event) => {
      requireMainFrame(event)
      return this.coordinator.getSettings()
    })

    ipcMain.handle(TRAY_GET_STATE_CHANNEL, (event) => {
      requireMainFrame(event)
      return this.coordinator.getSnapshot()
    })

    ipcMain.on(TRAY_SETTINGS_SYNC_CHANNEL, (event, payload: unknown) => {
      try {
        requireMainFrame(event)
      } catch {
        return
      }
      this.coordinator.syncSettingsFromRenderer(payload)
    })

    ipcMain.on(TRAY_STATE_SYNC_CHANNEL, (event, payload: unknown) => {
      try {
        requireMainFrame(event)
      } catch {
        return
      }
      if (!payload || typeof payload !== 'object') return
      this.coordinator.syncRendererState(payload as TrayRendererStatePayload)
    })

    ipcMain.on(TRAY_SHOW_WINDOW_CHANNEL, (event) => {
      try {
        requireMainFrame(event)
      } catch {
        return
      }
      this.coordinator.showMainWindow()
    })

    ipcMain.on(TRAY_HIDE_WINDOW_CHANNEL, (event) => {
      try {
        requireMainFrame(event)
      } catch {
        return
      }
      this.coordinator.hideMainWindow()
    })

    ipcMain.on(TRAY_QUIT_APP_CHANNEL, (event) => {
      try {
        requireMainFrame(event)
      } catch {
        return
      }
      this.coordinator.requestQuit()
    })
  }
}
