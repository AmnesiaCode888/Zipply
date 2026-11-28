import { app, BrowserWindow, ipcMain, powerMonitor, safeStorage, shell } from 'electron'
import * as fs from 'fs/promises'
import * as path from 'path'
import { electronApp, optimizer } from '@electron-toolkit/utils'
import { WindowManager } from './services/WindowManager'
import { WindowIpcHandler } from './ipc/WindowIpcHandler'
import { AgentIpcHandler } from './ipc/AgentIpcHandler'
import { AuthIpcHandler } from './ipc/AuthIpcHandler'
import { ModelsIpcHandler } from './ipc/ModelsIpcHandler'
import { UpdateIpcHandler } from './ipc/UpdateIpcHandler'
import { WorkspaceIpcHandler } from './ipc/WorkspaceIpcHandler'
import { TerminalIpcHandler } from './ipc/TerminalIpcHandler'
import { AuthService } from './services/AuthService'
import { ModelCatalogService } from './services/ModelCatalogService'
import { UpdateService } from './services/UpdateService'
import { SecretStore } from './services/SecretStore'
import { processManager } from './agent/services/ProcessManager'
import { terminalSessionManager } from './agent/services/TerminalSessionManager'
import { subagentManager } from './agent/services/SubagentManager'
import { setupLinuxUserDataPath, migrateLegacyLinuxFolders } from './services/PlatformPaths'
import { PluginManager } from './agent/plugins/PluginManager'
import { RunJournalStore } from './agent/core/RunJournal'
import { AppStorage } from './services/AppStorage'
import { SessionStore } from './services/SessionStore'
import { WorkspaceChangesService } from './services/changes/WorkspaceChangesService'
import { McpConfigStore } from './agent/mcp/McpConfigStore'
import { McpRuntimeManager } from './agent/mcp/McpRuntimeManager'
import { McpTrustStore } from './agent/mcp/McpTrustStore'
import { createSkillRepository } from './agent/skills/createSkillRepository'
import { SkillImportService } from './agent/skills/SkillImportService'
import { McpConnectionService } from './agent/mcp/McpConnectionService'
import { McpRegistryClient } from './agent/mcp/McpRegistryClient'
import { registerRendererSecretIpc } from './ipc/RendererSecretIpc'
import { DEFAULT_AGENT_INSTRUCTION } from '../shared/agentDefaults'

setupLinuxUserDataPath()

const windowManager = new WindowManager()
const windowIpcHandler = new WindowIpcHandler()
const gotSingleInstanceLock = process.env.ZIPPLY_E2E_ROOT ? true : app.requestSingleInstanceLock()

if (!gotSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const mainWindow = windowManager.getMainWindow()
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })
}

if (gotSingleInstanceLock) app.whenReady().then(async () => {
  await migrateLegacyLinuxFolders()

  const storage = new AppStorage(app.getPath('userData'))
  const sessions = new SessionStore(app.getPath('userData'))
  ipcMain.on('storage:get', (event, key: string) => {
    try { event.returnValue = storage.get(key) } catch { event.returnValue = { error: true } }
  })
  ipcMain.on('storage:set', (event, key: string, value: string | null) => {
    try { storage.set(key, value); event.returnValue = { ok: true } } catch { event.returnValue = { error: true } }
  })
  ipcMain.on('storage:keys', event => {
    try { event.returnValue = { keys: storage.keys() } } catch { event.returnValue = { error: true } }
  })
  ipcMain.handle('storage:prepareCheckpoint', async (_, { sessionId, messages }: { sessionId: string; messages: unknown[] }) => {
    try { return await storage.prepareCheckpoint(sessionId, messages) }
    catch (error) { return { status: 'error', error: error instanceof Error ? error.message : String(error) } }
  })
  ipcMain.on('storage:commitCheckpoint', (event, token: string) => {
    try {
      event.returnValue = storage.commitCheckpoint(token, session => {
        void sessions.saveCheckpoint(session).catch(() => {
          if (!event.sender.isDestroyed()) event.sender.send('storage:checkpointBackupError')
        })
      })
    } catch { event.returnValue = { status: 'error' } }
  })
  ipcMain.on('storage:discardCheckpoint', (_, token: string) => storage.discardCheckpoint(token))

  const secrets = new SecretStore(app.getPath('userData'), safeStorage)
  registerRendererSecretIpc(secrets, (channel, listener) => {
    ipcMain.on(channel, (event, payload) => listener(event, payload))
  })
  electronApp.setAppUserModelId('com.zipply.app')

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  windowIpcHandler.register()
  const authService = new AuthService({
    secrets,
    openExternal: (url) => shell.openExternal(url)
  })
  new AuthIpcHandler(authService).register()
  const modelCatalogService = new ModelCatalogService({
    getAuthStatus: () => authService.getState().status,
    authorizedFetch: (pathOrUrl, init) => authService.authorizedFetch(pathOrUrl, init),
    onAuthStateChanged: (listener) => {
      authService.on('stateChanged', listener)
      return () => authService.removeListener('stateChanged', listener)
    }
  })
  new ModelsIpcHandler(modelCatalogService).register()
  void authService.initialize()
  const updateService = new UpdateService({
    currentVersion: app.getVersion(),
    isPackaged: app.isPackaged,
    openExternal: (url) => shell.openExternal(url)
  })
  new UpdateIpcHandler(updateService).register()
  updateService.start()
  powerMonitor.on('resume', () => {
    void authService.ensureFreshSession()
  })
  powerMonitor.on('unlock-screen', () => {
    void authService.ensureFreshSession()
  })
  app.on('browser-window-focus', () => {
    void authService.ensureFreshSession({ minRetryIntervalMs: 10_000 })
  })
  app.on('before-quit', () => {
    modelCatalogService.dispose()
    authService.dispose()
    updateService.dispose()
  })
  const pluginManager = new PluginManager(app.getPath('userData'))
  const mcpConfig = new McpConfigStore(app.getPath('userData'), secrets)
  const mcpTrust = new McpTrustStore(app.getPath('userData'))
  const mcpRuntime = new McpRuntimeManager({ getHeaders: serverId => mcpConfig.getHeaders(serverId) })
  try {
    for (const stored of mcpConfig.list()) {
      try { mcpRuntime.registerServer(mcpConfig.getDefinition(stored.id)) }
      catch (error) { console.warn(`[MCP] Не удалось загрузить сервер ${stored.id}:`, error) }
    }
  } catch (error) {
    console.warn('[MCP] Не удалось прочитать сохранённые серверы:', error)
  }
  const runJournal = new RunJournalStore(path.join(app.getPath('userData'), 'run-journals'))
  const workspaceChanges = new WorkspaceChangesService(app.getPath('userData'), (absPath) =>
    shell.trashItem(absPath).catch(() => fs.rm(absPath, { force: true }))
  )
  new AgentIpcHandler(pluginManager, authService, runJournal, workspaceChanges, {
    mcpRuntime, mcpConfig, mcpTrust,
    mcpConnections: new McpConnectionService(mcpConfig, mcpRuntime, new McpRegistryClient()),
    createSkillRepository: workspacePath => createSkillRepository(workspacePath, app.getPath('userData')),
    skillImport: new SkillImportService(app.getPath('userData'), path.join(app.getPath('home'), '.agents', 'skills')),
    modelCatalog: modelCatalogService,
    globalMemoryPath: path.join(app.getPath('userData'), 'ZIPPLY.md'),
    readFallbackSystemPrompt: () => {
      try {
        const stored = storage.get('zipply_app_settings_v1')
        if (stored.exists && stored.value) {
          const parsed = JSON.parse(stored.value) as { systemPrompt?: unknown }
          if (typeof parsed?.systemPrompt === 'string') return parsed.systemPrompt
        }
      } catch {}
      return DEFAULT_AGENT_INSTRUCTION
    }
  }).register()
  const workspaceIpcHandler = new WorkspaceIpcHandler(pluginManager, sessions, workspaceChanges)
  workspaceIpcHandler.register()
  terminalSessionManager.setLogDirectory(path.join(app.getPath('userData'), 'terminal-logs'))
  subagentManager.setStorageDirectory(path.join(app.getPath('userData'), 'subagents'))
  new TerminalIpcHandler().register()
  windowManager.createMainWindow()

  shutdownExtensions = async () => {
    workspaceIpcHandler.closeAllWatchers()
    workspaceChanges.closeAllWatchers()
    await Promise.allSettled([mcpRuntime.dispose(), subagentManager.flushAll()])
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      windowManager.createMainWindow()
    }
  })
})

let stoppingProcesses = false
let shutdownExtensions: (() => Promise<void>) | undefined

if (gotSingleInstanceLock) {
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit()
    }
  })

  app.on('before-quit', (event) => {
    if (stoppingProcesses) return
    event.preventDefault()
    stoppingProcesses = true
    void Promise.allSettled([
      processManager.shutdown(),
      terminalSessionManager.shutdown(),
      shutdownExtensions?.()
    ]).finally(() => app.quit())
  })
}
