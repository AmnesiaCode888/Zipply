import { ipcMain } from 'electron'
import type {
  CodeContextMemorySnapshot,
  CodeContextSearchResponse,
  CodeContextSettings
} from '../../shared/codeContext'
import type { CodeContextService } from '../services/context/CodeContextService'
import { requireMainFrame } from './agentIpcTypes'

function requireWorkspacePath(event: Electron.IpcMainInvokeEvent, workspacePath: unknown): string {
  requireMainFrame(event)
  if (typeof workspacePath !== 'string' || !workspacePath.trim()) {
    throw new Error('Укажите путь к рабочей папке.')
  }
  return workspacePath
}

/**
 * CodeContextIpcHandler — exposes Code Context Engine status, reindex, savings, and settings to renderer.
 */
export class CodeContextIpcHandler {
  private unsubscribe: (() => void) | null = null

  constructor(
    private readonly codeContext: CodeContextService,
    private readonly getWebContents?: () => Electron.WebContents | undefined
  ) {}

  register(): void {
    this.unsubscribe?.()
    this.unsubscribe = this.codeContext.onStatusChanged(status => {
      const contents = this.getWebContents?.()
      if (contents && !contents.isDestroyed()) {
        contents.send('codeContext:statusChanged', status)
      }
    })

    const handleWorkspaceAction = (
      channel: string,
      fn: (workspacePath: string) => Promise<unknown>
    ): void => {
      ipcMain.handle(channel, async (event, workspacePath: unknown) => fn(requireWorkspacePath(event, workspacePath)))
    }

    handleWorkspaceAction('codeContext:getStatus', wp => this.codeContext.getStatus(wp))
    handleWorkspaceAction('codeContext:activateWorkspace', wp => this.codeContext.activateWorkspace(wp))
    handleWorkspaceAction('codeContext:startVectorization', wp => this.codeContext.startVectorization(wp))
    handleWorkspaceAction('codeContext:pauseVectorization', wp => this.codeContext.pauseVectorization(wp))
    handleWorkspaceAction('codeContext:cancelVectorization', wp => this.codeContext.cancelVectorization(wp))
    handleWorkspaceAction('codeContext:skipVectorization', wp => this.codeContext.skipVectorization(wp))

    ipcMain.handle('codeContext:getStorageStats', async event => {
      requireMainFrame(event)
      return this.codeContext.getStorageStats()
    })

    ipcMain.handle('codeContext:reindex', async (event, workspacePath: unknown, force?: unknown) => {
      return this.codeContext.reindex(requireWorkspacePath(event, workspacePath), { force: force === true })
    })

    ipcMain.handle('codeContext:getSavings', async (event, workspacePath: unknown, sessionId?: unknown) => {
      return this.codeContext.getSavings(
        requireWorkspacePath(event, workspacePath),
        typeof sessionId === 'string' && sessionId.trim() ? sessionId : undefined
      )
    })

    ipcMain.handle('codeContext:getSettings', event => {
      requireMainFrame(event)
      return this.codeContext.getSettings()
    })

    ipcMain.handle('codeContext:updateSettings', (event, patch: unknown) => {
      requireMainFrame(event)
      const safePatch = patch && typeof patch === 'object' ? (patch as Partial<CodeContextSettings>) : {}
      return this.codeContext.updateSettings(safePatch)
    })

    ipcMain.handle('codeContext:clearCache', async (event, workspacePath?: unknown) => {
      requireMainFrame(event)
      const target = typeof workspacePath === 'string' && workspacePath.trim() ? workspacePath : undefined
      return this.codeContext.clearCache(target)
    })

    ipcMain.handle('codeContext:search', async (event, workspacePath: unknown, query: unknown, options?: unknown): Promise<CodeContextSearchResponse> => {
      requireMainFrame(event)
      if (typeof workspacePath !== 'string' || !workspacePath.trim()) {
        throw new Error('Укажите путь к рабочей папке.')
      }
      if (typeof query !== 'string' || !query.trim()) {
        return { hits: [], usedVectors: false, savedTokens: 0, baselineTokens: 0, returnedTokens: 0 }
      }
      const opts = options && typeof options === 'object' ? (options as Record<string, unknown>) : {}
      const limit = typeof opts.limit === 'number' ? Math.max(1, Math.min(20, Math.floor(opts.limit))) : 8
      const includeGraph = opts.includeGraph !== false
      const res = await this.codeContext.search(workspacePath, { query: query.trim(), limit, includeGraph }, 'ui')
      return {
        hits: res.hits.map(h => ({
          id: h.chunk.id,
          filePath: h.chunk.filePath,
          symbolName: h.chunk.symbolName,
          parentSymbol: h.chunk.parentSymbol,
          kind: h.chunk.kind,
          startLine: h.chunk.startLine,
          endLine: h.chunk.endLine,
          signature: h.chunk.signature,
          docstring: h.chunk.docstring,
          preview: h.chunk.content.split(/\r?\n/).slice(0, 8).join('\n'),
          source: h.source,
          ...(h.viaEdge ? { viaEdge: h.viaEdge } : {})
        })),
        usedVectors: res.usedVectors,
        savedTokens: res.savedTokens,
        baselineTokens: res.baselineTokens,
        returnedTokens: res.returnedTokens
      }
    })

    ipcMain.handle('codeContext:expandChunk', async (event, workspacePath: unknown, chunkId: unknown): Promise<string> => {
      requireMainFrame(event)
      if (typeof workspacePath !== 'string' || !workspacePath.trim() || typeof chunkId !== 'string' || !chunkId.trim()) {
        return ''
      }
      return this.codeContext.expandChunk(workspacePath, [chunkId.trim()])
    })

    ipcMain.handle('codeContext:getMemory', async (event, workspacePath: unknown, query?: unknown): Promise<CodeContextMemorySnapshot> => {
      requireMainFrame(event)
      if (typeof workspacePath !== 'string' || !workspacePath.trim()) {
        return { decisions: [], codeAreas: [], events: [] }
      }
      const q = typeof query === 'string' ? query.trim() : ''
      const res = await this.codeContext.recallMemory(workspacePath, q, 20)
      return {
        decisions: res.decisions,
        codeAreas: res.codeAreas,
        events: res.events
      }
    })

    ipcMain.handle('codeContext:recordDecision', async (event, workspacePath: unknown, title: unknown, rationale: unknown, tags?: unknown) => {
      requireMainFrame(event)
      if (typeof workspacePath !== 'string' || !workspacePath.trim() || typeof title !== 'string' || !title.trim() || typeof rationale !== 'string' || !rationale.trim()) {
        throw new Error('Укажите заголовок и обоснование решения.')
      }
      const tagList = Array.isArray(tags) ? tags.filter((x): x is string => typeof x === 'string') : []
      return this.codeContext.recordDecision(workspacePath, 'ui', title.trim(), rationale.trim(), tagList)
    })

    ipcMain.handle('codeContext:deleteMemoryItem', async (event, workspacePath: unknown, kind: unknown, id: unknown): Promise<boolean> => {
      requireMainFrame(event)
      if (typeof workspacePath !== 'string' || !workspacePath.trim() || typeof id !== 'string' || !id.trim()) {
        return false
      }
      if (kind !== 'decision' && kind !== 'code_area') return false
      return this.codeContext.deleteMemoryItem(workspacePath, kind, id.trim())
    })
  }

  dispose(): void {
    this.unsubscribe?.()
    this.unsubscribe = null
  }
}
