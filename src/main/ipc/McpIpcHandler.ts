import { ipcMain } from 'electron'
import type {
  McpImportResult,
  McpLastTestSummary,
  McpServerPublicView,
  McpServerUpsertInput,
  McpStateSnapshot
} from '../../shared/mcp'
import { McpConfigStore, type McpServerResolvedConfig } from '../services/mcp/McpConfigStore'
import { probeMcpServer } from '../services/mcp/McpProbeClient'
import { isPlainObject, requireMainFrame } from './agentIpcTypes'

export type McpProbeFn = (config: McpServerResolvedConfig) => Promise<McpLastTestSummary>

export interface McpIpcLifecycleHooks {
  onInvalidateServer?: (serverId: string) => void | Promise<void>
  onRevokeTrust?: (serverId: string) => void
}

/**
 * McpIpcHandler — manages MCP server configs, SecretStore-backed credentials,
 * JSON config imports, and explicit on-demand connection probes.
 */
export class McpIpcHandler {
  constructor(
    private readonly store: McpConfigStore,
    private readonly probeFn: McpProbeFn = probeMcpServer,
    private readonly hooks?: McpIpcLifecycleHooks
  ) {}

  register(): void {
    ipcMain.handle('mcp:list', async (event): Promise<McpStateSnapshot> => {
      requireMainFrame(event)
      return this.store.listPublic()
    })

    ipcMain.handle('mcp:saveServer', async (event, payload: unknown): Promise<McpServerPublicView> => {
      requireMainFrame(event)
      if (!isPlainObject(payload)) {
        throw new Error('Некорректные данные MCP-сервера.')
      }
      const rawId = typeof payload.id === 'string' ? payload.id.trim() : ''
      const prev = rawId ? this.store.getResolved(rawId) : null
      const saved = this.store.upsertServer(payload as unknown as McpServerUpsertInput)
      const next = this.store.getResolved(saved.id)
      if (prev && next && (prev.transport !== next.transport || prev.url !== next.url || prev.command !== next.command)) {
        this.hooks?.onRevokeTrust?.(saved.id)
      }
      await this.hooks?.onInvalidateServer?.(saved.id)
      return saved
    })

    ipcMain.handle('mcp:toggleServer', async (event, payload: unknown): Promise<McpServerPublicView> => {
      requireMainFrame(event)
      if (!isPlainObject(payload) || typeof payload.id !== 'string' || typeof payload.enabled !== 'boolean') {
        throw new Error('Укажите ID и состояние MCP-сервера.')
      }
      const updated = this.store.setEnabled(payload.id, payload.enabled)
      await this.hooks?.onInvalidateServer?.(updated.id)
      return updated
    })

    ipcMain.handle('mcp:deleteServer', async (event, payload: unknown): Promise<{ ok: boolean }> => {
      requireMainFrame(event)
      if (!isPlainObject(payload) || typeof payload.id !== 'string' || !payload.id.trim()) {
        throw new Error('Укажите ID MCP-сервера для удаления.')
      }
      const serverId = payload.id.trim()
      const ok = this.store.deleteServer(serverId)
      if (ok) {
        this.hooks?.onRevokeTrust?.(serverId)
        await this.hooks?.onInvalidateServer?.(serverId)
      }
      return { ok }
    })

    ipcMain.handle('mcp:importJson', async (event, payload: unknown): Promise<McpImportResult> => {
      requireMainFrame(event)
      const rawJson = isPlainObject(payload) && typeof payload.rawJson === 'string'
        ? payload.rawJson
        : (typeof payload === 'string' ? payload : '')
      const result = this.store.importJson(rawJson)
      for (const id of result.importedIds) {
        this.hooks?.onRevokeTrust?.(id)
        await this.hooks?.onInvalidateServer?.(id)
      }
      return result
    })

    ipcMain.handle('mcp:testServer', async (event, payload: unknown): Promise<McpServerPublicView> => {
      requireMainFrame(event)
      if (!isPlainObject(payload) || typeof payload.id !== 'string' || !payload.id.trim()) {
        throw new Error('Укажите ID MCP-сервера для проверки.')
      }
      const resolved = this.store.getResolved(payload.id.trim())
      if (!resolved) {
        throw new Error('MCP-сервер не найден.')
      }
      const result = await this.probeFn(resolved)
      return this.store.recordTestResult(resolved.id, result)
    })
  }
}
