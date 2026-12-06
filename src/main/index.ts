import { app, BrowserWindow, ipcMain, powerMonitor, safeStorage, session, shell } from 'electron'
import * as fs from 'fs/promises'
import * as path from 'path'
import { electronApp, optimizer } from '@electron-toolkit/utils'
import { WindowManager } from './services/WindowManager'
import { WindowIpcHandler } from './ipc/WindowIpcHandler'
import { AgentIpcHandler } from './ipc/AgentIpcHandler'
import { UpdateIpcHandler } from './ipc/UpdateIpcHandler'
import { WorkspaceIpcHandler } from './ipc/WorkspaceIpcHandler'
import { TerminalIpcHandler } from './ipc/TerminalIpcHandler'
import { WakeWordIpcHandler } from './ipc/WakeWordIpcHandler'
import { VoiceAssistantIpcHandler } from './ipc/VoiceAssistantIpcHandler'
import { LocalSttService } from './services/LocalSttService'
import { SpeakerModelService } from './services/SpeakerModelService'
import { SpeechRecognitionService } from './services/SpeechRecognitionService'
import { VoiceQaPipeline } from './services/voice/VoiceQaPipeline'
import { VoiceAgent } from './services/voice/VoiceAgent'
import { VoiceFastClassifier } from './services/voice/VoiceFastClassifier'
import { VoiceScreenService } from './services/voice/VoiceScreenService'
import { VoiceTerminalService } from './services/voice/VoiceTerminalService'
import { VoiceTurnOrchestrator } from './services/voice/VoiceTurnOrchestrator'
import { VoiceOverlayWindow } from './services/VoiceOverlayWindow'
import { ProviderSettings } from './services/ProviderSettings'
import { ZipplyAuthService } from './services/ZipplyAuthService'
import { AuthIpcHandler } from './ipc/AuthIpcHandler'
import { requireMainFrame } from './ipc/agentIpcTypes'
import { UpdateService } from './services/UpdateService'
import { SecretStore } from './services/SecretStore'
import { processManager } from './agent/services/ProcessManager'
import { terminalSessionManager } from './agent/services/TerminalSessionManager'
import { setupLinuxUserDataPath, migrateLegacyLinuxFolders } from './services/PlatformPaths'
import { RunJournalStore } from './agent/core/RunJournal'
import { AppStorage } from './services/AppStorage'
import { debugLogger } from './services/DebugLogger'
import { DebugIpcHandler } from './ipc/DebugIpcHandler'
import { SessionStore } from './services/SessionStore'
import { ScheduledTaskStore } from './services/ScheduledTaskStore'
import { WorkspaceChangesService } from './services/changes/WorkspaceChangesService'
import { registerRendererSecretIpc } from './ipc/RendererSecretIpc'
import { CodeContextService } from './services/context/CodeContextService'
import { CodeContextIpcHandler } from './ipc/CodeContextIpcHandler'
import { UserPromptStore } from './services/UserPromptStore'
import { UserPromptIpcHandler } from './ipc/UserPromptIpcHandler'
import { APPEARANCE_STORAGE_KEY, parseAppearanceSettings } from '../shared/appearanceSettings'

setupLinuxUserDataPath()

if (app?.commandLine?.appendSwitch) {
  app.commandLine.appendSwitch('enable-features', 'ChromeWideEchoCancellation')
  app.commandLine.appendSwitch('disable-renderer-backgrounding')
  app.commandLine.appendSwitch('disable-background-timer-throttling')
}

const windowManager = new WindowManager()
const windowIpcHandler = new WindowIpcHandler()

const extractDeepLink = (argv: readonly string[]): string | undefined =>
  argv.find(arg => typeof arg === 'string' && arg.startsWith('zipplycode://'))

if (!process.env.ZIPPLY_E2E_ROOT && typeof app?.requestSingleInstanceLock === 'function') {
  if (!app.requestSingleInstanceLock()) {
    app.quit()
  }
}

let pendingDeepLinkUrl = extractDeepLink(process.argv)
let activeAuthService: ZipplyAuthService | undefined

app.on('second-instance', (_event, argv) => {
  const url = extractDeepLink(argv)
  const main = windowManager.getMainWindow()
  if (main && !main.isDestroyed()) {
    if (main.isMinimized()) main.restore()
    main.focus()
  }
  if (url) {
    if (activeAuthService) void activeAuthService.handleCallbackUrl(url)
    else pendingDeepLinkUrl = url
  }
})

app.on('open-url', (event, url) => {
  event.preventDefault()
  if (!url.startsWith('zipplycode://')) return
  if (activeAuthService) void activeAuthService.handleCallbackUrl(url)
  else pendingDeepLinkUrl = url
})

app.whenReady().then(async () => {
  if (!process.env.ZIPPLY_E2E_ROOT && typeof app.setAsDefaultProtocolClient === 'function') {
    if (process.defaultApp && process.argv.length >= 2) {
      app.setAsDefaultProtocolClient('zipplycode', process.execPath, [path.resolve(process.argv[1])])
    } else {
      app.setAsDefaultProtocolClient('zipplycode')
    }
  }
  await migrateLegacyLinuxFolders()

  const storage = new AppStorage(app.getPath('userData'))
  debugLogger.init(app.getPath('userData'), storage)
  debugLogger.log('system', 'app_ready', {
    version: app.getVersion(),
    isPackaged: app.isPackaged,
    platform: process.platform,
    arch: process.arch
  })
  try {
    windowManager.setInterfaceScale(parseAppearanceSettings(storage.get(APPEARANCE_STORAGE_KEY).value).scale)
  } catch (error) {
    console.warn('Не удалось прочитать настройки оформления.', error)
  }
  const sessions = new SessionStore(app.getPath('userData'))
  ipcMain.on('storage:get', (event, key: string) => {
    try { event.returnValue = storage.get(key) } catch { event.returnValue = { error: true } }
  })
  ipcMain.on('storage:set', (event, key: string, value: string | null) => {
    try {
      storage.set(key, value)
      if (key === 'zipply_app_settings_v1') debugLogger.refreshFromStorage()
      event.returnValue = { ok: true }
    } catch { event.returnValue = { error: true } }
  })
  ipcMain.on('storage:keys', event => {
    try { event.returnValue = { keys: storage.keys() } } catch { event.returnValue = { error: true } }
  })
  const secrets = new SecretStore(app.getPath('userData'), safeStorage)
  registerRendererSecretIpc(secrets, (channel, listener) => {
    ipcMain.on(channel, (event, payload) => listener(event, payload))
  })
  electronApp.setAppUserModelId('com.zipply.app')

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  windowIpcHandler.register(scale => windowManager.setInterfaceScale(scale))
  const authService = new ZipplyAuthService({
    userDataDir: app.getPath('userData'),
    secrets,
    storage,
    openExternal: url => shell.openExternal(url),
    focusWindow: () => {
      const main = windowManager.getMainWindow()
      if (!main || main.isDestroyed()) return
      if (main.isMinimized()) main.restore()
      main.focus()
    }
  })
  activeAuthService = authService
  if (pendingDeepLinkUrl) {
    const url = pendingDeepLinkUrl
    pendingDeepLinkUrl = undefined
    void authService.handleCallbackUrl(url)
  }
  new AuthIpcHandler(authService, url => shell.openExternal(url)).register()
  app.on('before-quit', () => authService.dispose())

  const provider = new ProviderSettings(secrets, authService)
  ipcMain.handle('provider:getStatus', event => {
    requireMainFrame(event)
    return provider.getStatus()
  })
  ipcMain.handle('provider:save', (event, settings: unknown) => {
    requireMainFrame(event)
    return provider.save(settings)
  })
  ipcMain.handle('provider:setActiveModel', (event, payload: { model?: unknown; reasoningEffort?: unknown } = {}) => {
    requireMainFrame(event)
    return provider.setActiveModel(
      typeof payload.model === 'string' ? payload.model : '',
      typeof payload.reasoningEffort === 'string' ? payload.reasoningEffort : undefined
    )
  })
  ipcMain.handle('provider:setVoiceModel', (event, payload: { voiceModel?: unknown } = {}) => {
    requireMainFrame(event)
    return provider.setVoiceModel(typeof payload.voiceModel === 'string' ? payload.voiceModel : '')
  })
  ipcMain.handle('provider:importModels', async (event, payload: { baseUrl?: unknown; apiKey?: unknown } = {}) => {
    requireMainFrame(event)
    if (authService.getState().authMode === 'zipply') {
      await authService.refreshModels()
      return provider.getStatus()
    }
    return provider.importGuestModels(
      typeof payload.baseUrl === 'string' ? payload.baseUrl : undefined,
      typeof payload.apiKey === 'string' ? payload.apiKey : undefined
    )
  })
  const updateService = new UpdateService({
    currentVersion: app.getVersion(),
    isPackaged: app.isPackaged,
    openExternal: (url) => shell.openExternal(url)
  })
  new UpdateIpcHandler(updateService).register()
  new DebugIpcHandler().register()
  updateService.start()
  app.on('before-quit', () => updateService.dispose())

  const runJournal = new RunJournalStore(path.join(app.getPath('userData'), 'run-journals'))
  const workspaceChanges = new WorkspaceChangesService(app.getPath('userData'), (absPath) =>
    shell.trashItem(absPath).catch(() => fs.rm(absPath, { force: true }))
  )
  const scheduledTasks = new ScheduledTaskStore(path.join(app.getPath('userData'), 'scheduled-tasks'), () => {
    const contents = windowManager.getMainWindow()?.webContents
    if (contents && !contents.isDestroyed()) contents.send('agent:scheduledTasksChanged')
  })
  const codeContext = new CodeContextService({
    userDataDir: app.getPath('userData'),
    storage,
    getChatConfig: () => provider.getChatConfig()
  })
  const codeContextIpc = new CodeContextIpcHandler(codeContext, () => windowManager.getMainWindow()?.webContents)
  codeContextIpc.register()
  const userPromptStore = new UserPromptStore(app.getPath('userData'), storage, (state) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send('userPrompt:changed', state)
      }
    }
  })
  void userPromptStore.ensureInitialized().catch((err) => {
    console.warn('[UserPromptStore] Failed to initialize user-prompt.md:', err)
  })
  new UserPromptIpcHandler(userPromptStore).register()
  new AgentIpcHandler(provider, runJournal, workspaceChanges, scheduledTasks, codeContext, userPromptStore).register()
  const workspaceIpcHandler = new WorkspaceIpcHandler(sessions, workspaceChanges, scheduledTasks)
  workspaceIpcHandler.register()
  terminalSessionManager.setLogDirectory(path.join(app.getPath('userData'), 'terminal-logs'))
  new TerminalIpcHandler().register()
  const localStt = new LocalSttService({ userDataDir: app.getPath('userData') })
  const speakerModel = new SpeakerModelService({ userDataDir: app.getPath('userData') })
  app.on('before-quit', () => localStt.dispose())
  const speechRecognition = new SpeechRecognitionService(() => provider.getSpeechConfig(), localStt)
  new WakeWordIpcHandler(speechRecognition, localStt, speakerModel).register(payload => {
    console.info(`[wake-word] "${payload.phrase}" score=${payload.score.toFixed(3)}`)
  })
  const voiceOrchestrator = new VoiceTurnOrchestrator({
    getChatConfig: () => provider.getChatConfig(),
    getFishAudioConfig: () => provider.getFishAudioConfig(),
    fastToolkits: true,
    fastClassifier: new VoiceFastClassifier(),
    screenService: new VoiceScreenService(),
    terminalService: new VoiceTerminalService(),
    voiceAgent: new VoiceAgent(),
    qaPipeline: new VoiceQaPipeline()
  })
  const voiceOverlay = new VoiceOverlayWindow(() => windowManager.getMainWindow())
  app.on('before-quit', () => voiceOverlay.dispose())
  new VoiceAssistantIpcHandler(voiceOrchestrator, (payload) => voiceOverlay.update(payload)).register()
  const allowedPermissions = new Set(['media', 'clipboard-sanitized-write', 'clipboard-read'])
  session.defaultSession.setPermissionCheckHandler((_webContents, permission) => allowedPermissions.has(permission))
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(allowedPermissions.has(permission))
  })
  const mainWindow = windowManager.createMainWindow()
  void authService.syncInBackground().catch(() => {})
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (!debugLogger.isEnabled() || input.type !== 'keyDown') return
    const isF12 = input.key === 'F12'
    const isCtrlShiftI = (input.control || input.meta) && input.shift && input.key.toLowerCase() === 'i'
    if (isF12 || isCtrlShiftI) {
      event.preventDefault()
      mainWindow.webContents.toggleDevTools()
    }
  })
  voiceOverlay.attachMainWindow(mainWindow)
  const onSystemResume = () => scheduledTasks.refresh()
  powerMonitor.on('resume', onSystemResume)
  scheduledTasks.refresh()

  shutdownServices = () => {
    scheduledTasks.stop()
    powerMonitor.removeListener('resume', onSystemResume)
    workspaceIpcHandler.closeAllWatchers()
    workspaceChanges.closeAllWatchers()
    codeContextIpc.dispose()
    void codeContext.dispose()
    return sessions.flush()
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      windowManager.createMainWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

let stoppingProcesses = false
let shutdownServices: (() => Promise<void>) | undefined
app.on('before-quit', (event) => {
  if (stoppingProcesses) return
  event.preventDefault()
  stoppingProcesses = true
  void Promise.allSettled([
    shutdownServices?.(),
    processManager.shutdown(),
    terminalSessionManager.shutdown()
  ]).finally(() => app.quit())
})
