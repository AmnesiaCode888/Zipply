import { ipcMain } from 'electron'
import type { BugReportInput } from '../../shared/telemetry'
import type { TelemetryService } from '../services/TelemetryService'
import { requireMainFrame } from './agentIpcTypes'

export class TelemetryIpcHandler {
  constructor(private readonly telemetry: TelemetryService) {}

  public register(): void {
    ipcMain.on('telemetry:paint', (event, ms: number, fresh: boolean, approvalMs?: number) => {
      requireMainFrame(event)
      if (Number.isFinite(ms) && ms > 0 && ms < 3600000)
        this.telemetry.recordSample({kind:3, ms:Math.round(ms), fresh:Number(fresh === true),
          approvalMs: typeof approvalMs === 'number' && Number.isFinite(approvalMs) && approvalMs > 0 && approvalMs < 86400000 ? Math.round(approvalMs) : 0})
    })
    ipcMain.handle('telemetry:getStatus', event => {
      requireMainFrame(event)
      return this.telemetry.getStatus()
    })
    ipcMain.handle('telemetry:setEnabled', (event, payload: { enabled?: unknown } = {}) => {
      requireMainFrame(event)
      return this.telemetry.setEnabled(payload.enabled !== false)
    })
    ipcMain.handle('telemetry:sendBugReport', async (event, payload: Partial<BugReportInput> = {}) => {
      requireMainFrame(event)
      const title = typeof payload.title === 'string' ? payload.title.trim() : ''
      const message = typeof payload.message === 'string' ? payload.message.trim() : ''
      if (!title || !message) return { ok: false, error: 'Заполните тему и описание проблемы.' }
      const ok = await this.telemetry.sendBugReport({
        kind: 'manual_bug',
        severity: payload.severity ?? 'medium',
        title,
        message,
        errorCode: typeof payload.errorCode === 'string' ? payload.errorCode : undefined
      })
      return { ok }
    })
  }
}
