/// <reference types="electron-vite/node" />

declare const __APP_VERSION__: string | undefined
declare function zipplyBootFailure(error: unknown, stage: string): void

import { app, autoUpdater, BrowserWindow, dialog, ipcMain, Notification, powerMonitor, safeStorage, session, shell } from 'electron'
import { stageMacUpdate } from './services/macUpdate'
import * as fs from 'fs/promises'
import * as path from 'path'
import iconAsset from '../../resources/icon.png?asset'
import { electronApp, optimizer } from '@electron-toolkit/utils'
import { WindowManager, sanitizeExternalHttpUrl } from './services/WindowManager'
import { WindowIpcHandler } from './ipc/WindowIpcHandler'
import { AgentIpcHandler } from './ipc/AgentIpcHandler'
import { UpdateIpcHandler } from './ipc/UpdateIpcHandler'
import { WorkspaceIpcHandler } from './ipc/WorkspaceIpcHandler'
import { TerminalIpcHandler } from './ipc/TerminalIpcHandler'
import { WakeWordIpcHandler } from './ipc/WakeWordIpcHandler'
import { VoiceAssistantIpcHandler } from './ipc/VoiceAssistantIpcHandler'
import { TrayIpcHandler } from './ipc/TrayIpcHandler'
import { LocalSttService } from './services/LocalSttService'
import { SpeakerModelService } from './services/SpeakerModelService'
import { SpeechRecognitionService } from './services/SpeechRecognitionService'
import { VoiceQaPipeline } from './services/voice/VoiceQaPipeline'
import { VoiceAgent } from './services/voice/VoiceAgent'
import { VoiceCodingBridge } from './services/voice/VoiceCodingBridge'
import { VoiceFastClassifier } from './services/voice/VoiceFastClassifier'
import { VoiceScreenService } from './services/voice/VoiceScreenService'
import { VoiceTerminalService } from './services/voice/VoiceTerminalService'
import { VoiceTurnOrchestrator } from './services/voice/VoiceTurnOrchestrator'
import { isMainWindowBackgrounded, VoiceOverlayWindow } from './services/VoiceOverlayWindow'
import { TrayCoordinator } from './services/TrayCoordinator'
import { TrayManager } from './services/TrayManager'
import { ProviderSettings } from './services/ProviderSettings'
import { isApiPresetId } from '../shared/apiPresets'
import { ZipplyAuthService } from './services/ZipplyAuthService'
import { AuthIpcHandler } from './ipc/AuthIpcHandler'
import { TelemetryService } from './services/TelemetryService'
import { TelemetryIpcHandler } from './ipc/TelemetryIpcHandler'
import { isMainFrame, requireMainFrame } from './ipc/agentIpcTypes'
import { UpdateService } from './services/UpdateService'
import { AppStatusService } from './services/AppStatusService'
import { AppStatusIpcHandler } from './ipc/AppStatusIpcHandler'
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
import { UserPromptStore } from './services/UserPromptStore'
import { UserPromptIpcHandler } from './ipc/UserPromptIpcHandler'
import { McpConfigStore } from './services/mcp/McpConfigStore'
import { McpRuntimeService } from './services/mcp/McpRuntimeService'
import { McpTrustStore } from './services/mcp/McpTrustStore'
import { McpIpcHandler } from './ipc/McpIpcHandler'
import { TelegramConfigStore } from './services/telegram/TelegramConfigStore'
import { TelegramBotService } from './services/telegram/TelegramBotService'
import { TelegramIpcHandler } from './ipc/TelegramIpcHandler'
import { APPEARANCE_STORAGE_KEY, parseAppearanceSettings } from '../shared/appearanceSettings'
import { POWER_RESUME_CHANNEL, TRAY_COMMAND_CHANNEL, TRAY_SETTINGS_SYNC_CHANNEL } from '../shared/tray'

setupLinuxUserDataPath()

if (app?.commandLine?.appendSwitch) {
  app.commandLine.appendSwitch('enable-features', 'ChromeWideEchoCancellation')
  app.commandLine.appendSwitch('disable-renderer-backgrounding')
  app.commandLine.appendSwitch('disable-background-timer-throttling')
}

const windowManager = new WindowManager()
const windowIpcHandler = new WindowIpcHandler()
const isE2e = Boolean(process.env.ZIPPLY_E2E_ROOT)
const trayEnabled = !isE2e || process.env.ZIPPLY_ENABLE_TRAY_E2E === '1'
const startHiddenInTray = trayEnabled && process.argv.includes('--tray')
let activeTrayCoordinator: TrayCoordinator | undefined
let activeTrayManager: TrayManager | undefined

const extractDeepLink = (argv: readonly string[]): string | undefined =>
  argv.find(arg => typeof arg === 'string' && arg.startsWith('zipplycode://'))

const hasSingleInstanceLock =
  Boolean(process.env.ZIPPLY_E2E_ROOT) ||
  typeof app?.requestSingleInstanceLock !== 'function' ||
  app.requestSingleInstanceLock()

if (!hasSingleInstanceLock) {
  app.quit()
}

let pendingDeepLinkUrl = extractDeepLink(process.argv)
let activeAuthService: ZipplyAuthService | undefined

if (hasSingleInstanceLock) {
app.on('second-instance', (_event, argv) => {
  const url = extractDeepLink(argv)
  if (!argv.includes('--tray')) {
    windowManager.showMainWindow()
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
    try {
      if (process.defaultApp && process.argv.length >= 2) {
        app.setAsDefaultProtocolClient('zipplycode', process.execPath, [path.resolve(process.argv[1])])
      } else {
        app.setAsDefaultProtocolClient('zipplycode')
      }
    } catch (error) {
      console.warn('Не удалось зарегистрировать ссылки zipplycode', error)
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
  const safeOpenExternal = async (rawUrl: string): Promise<void> => {
    const safeUrl = sanitizeExternalHttpUrl(rawUrl)
    if (!safeUrl) throw new Error('Недопустимый URL для открытия во внешнем браузере.')
    await shell.openExternal(safeUrl)
  }

  ipcMain.on('storage:get', (event, key: string) => {
    if (!isMainFrame(event) || typeof key !== 'string') {
      event.returnValue = { error: true }
      return
    }
    try { event.returnValue = storage.get(key) } catch { event.returnValue = { error: true } }
  })
  ipcMain.on('storage:set', (event, key: string, value: string | null) => {
    if (!isMainFrame(event) || typeof key !== 'string') {
      event.returnValue = { error: true }
      return
    }
    try {
      storage.set(key, value)
      if (key === 'zipply_app_settings_v1') debugLogger.refreshFromStorage()
      event.returnValue = { ok: true }
    } catch { event.returnValue = { error: true } }
  })
  ipcMain.on('storage:keys', event => {
    if (!isMainFrame(event)) {
      event.returnValue = { error: true, keys: [] }
      return
    }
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
  const appVersion =
    app.isPackaged
      ? app.getVersion()
      : (typeof __APP_VERSION__ === 'string' && __APP_VERSION__.trim() ? __APP_VERSION__.trim() : app.getVersion())
  let activeTelemetry: TelemetryService | undefined
  const rawApiOrigin = process.env.ZIPPLY_API_ORIGIN?.trim().replace(/\/+$/, '')
  const envApiOrigin =
    rawApiOrigin && (/^https:\/\//i.test(rawApiOrigin) || /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(rawApiOrigin))
      ? rawApiOrigin
      : undefined
  const rawWebOrigin = process.env.ZIPPLY_WEB_ORIGIN?.trim().replace(/\/+$/, '') || envApiOrigin
  const envWebOrigin =
    rawWebOrigin && (/^https:\/\//i.test(rawWebOrigin) || /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(rawWebOrigin))
      ? rawWebOrigin
      : undefined
  const authService = new ZipplyAuthService({
    userDataDir: app.getPath('userData'),
    secrets,
    storage,
    appVersion,
    ...(envApiOrigin ? { apiBaseUrl: envApiOrigin } : {}),
    ...(envWebOrigin ? { authorizeUiUrl: `${envWebOrigin}/oauth/authorize` } : {}),
    onAuthRefreshFailure: () => activeTelemetry?.recordAuthRefreshFailure(),
    onHttpOutcome: (status, latencyMs) => activeTelemetry?.recordHttpOutcome(status, latencyMs),
    openExternal: safeOpenExternal,
    focusWindow: () => {
      windowManager.showMainWindow()
    }
  })
  activeAuthService = authService
  if (pendingDeepLinkUrl) {
    const url = pendingDeepLinkUrl
    pendingDeepLinkUrl = undefined
    void authService.handleCallbackUrl(url)
  }
  new AuthIpcHandler(authService, safeOpenExternal).register()

  const provider = new ProviderSettings(secrets, authService)
  ipcMain.handle('provider:quoteHistory', async (event, model: unknown, bytes: unknown) => {
    requireMainFrame(event)
    const cfg = provider.getChatConfig()
    if (cfg.authMode !== 'zipply' || !cfg.requestTransport || !cfg.baseUrl || typeof model !== 'string' || !model || model.length > 256 ||
        typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > 4000000) return null
    // Send only the history size. Do not disclose a draft or an unselected transcript.
    const response = await cfg.requestTransport(cfg.baseUrl.replace(/\/+$/, '') + '/quote', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({model, historyBytes:bytes, messages:[{role:'user',content:''}]}),
      signal:AbortSignal.timeout(8000)
    })
    if (!response.ok) return null
    const q = await response.json() as import('../shared/modelQuote').ModelQuote
    return q.model === model && typeof q.included === 'boolean' && typeof q.hasPlan === 'boolean' &&
      [q.plan,q.wallet,q.output,q.available,q.cash,q.minWallet,q.minimum,q.total,q.reference,q.allowance].every(n=>Number.isSafeInteger(n) && n>=0) ? q : null
  })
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
  ipcMain.handle('provider:importModels', async (event, payload: { baseUrl?: unknown; apiKey?: unknown; mode?: unknown; presetId?: unknown } = {}) => {
    requireMainFrame(event)
    const forceGuest =
      payload.mode === 'guest' ||
      (typeof payload.baseUrl === 'string' && payload.baseUrl.trim().length > 0) ||
      isApiPresetId(payload.presetId)
    if (!forceGuest && authService.getState().authMode === 'zipply') {
      await authService.refreshModels({ force: true })
      return provider.getStatus()
    }
    return provider.importGuestModels(
      typeof payload.baseUrl === 'string' ? payload.baseUrl : undefined,
      typeof payload.apiKey === 'string' ? payload.apiKey : undefined,
      isApiPresetId(payload.presetId) ? payload.presetId : undefined
    )
  })
  if (process.platform === 'darwin') {
    autoUpdater.on('error', () => {
      // The update service reports errors for the current attempt.
    })
  }
  const updateService = new UpdateService({
    currentVersion: appVersion,
    isPackaged: app.isPackaged,
    storage,
    userDataDir: app.getPath('userData'),
    executablePath: process.execPath,
    relaunchAppImage: execPath => app.relaunch({ execPath }),
    ...(process.platform === 'darwin' && app.isPackaged ? {
      stageMacUpdate: (file: string, version: string) => stageMacUpdate(autoUpdater, file, version),
      restartMacUpdate: () => {
        windowManager.markQuitting(true)
        autoUpdater.quitAndInstall()
      }
    } : {}),
    openExternal: safeOpenExternal,
    openPath: (target) => shell.openPath(target),
    showItemInFolder: (target) => shell.showItemInFolder(target),
    onQuitForInstall: () => {
      windowManager.markQuitting(true)
      app.quit()
    }
  })
  const appStatusService = new AppStatusService({
    currentVersion: appVersion,
    getChannel: () => updateService.getChannel(),
    onRelease: (version, updatedAt) => {
      const current = updateService.getState()
      if (!current.checkedAt || ['checking', 'downloading', 'installing'].includes(current.status)) return
      if (current.latestVersion !== version || current.publishedAt !== updatedAt) {
        void updateService.checkForUpdates()
      }
    }
  })
  new AppStatusIpcHandler(appStatusService).register()
  appStatusService.start()
  const telemetryService = new TelemetryService({
    appVersion,
    isPackaged: app.isPackaged,
    storage,
    authService,
    userDataDir: app.getPath('userData'),
    ...(envApiOrigin ? { apiBaseUrl: envApiOrigin } : {}),
    getUpdateStatus: () => updateService.getState().status,
    getLocale: () => app.getLocale?.() ?? null,
    onFatalCrash: () => {
      app.exit(1)
    }
  })
  activeTelemetry = telemetryService
  new TelemetryIpcHandler(telemetryService).register()
  telemetryService.installGlobalErrorHooks()
  telemetryService.start()
  let memorySample: { id: number; at: number; current: number; peak: number } | undefined
  app.on('render-process-gone', (_event, wc, details) => {
    const sample = memorySample?.id === wc.id ? memorySample : undefined
    if (sample) memorySample = undefined
    if (details.reason === 'clean-exit') return
    void telemetryService.reportError(
      'auto_crash',
      'critical',
      new Error(`Renderer process gone: ${details.reason} (exit ${details.exitCode})`),
      'Renderer process crashed',
      { stage: 'renderer', reason: details.reason, exitCode: details.exitCode,
        ...(sample && { rendererMiB: sample.current, peakRendererMiB: sample.peak, sampleAgeMs: Date.now() - sample.at }) }
    )
  })
  new UpdateIpcHandler(updateService).register()
  new DebugIpcHandler().register()
  updateService.start()

  const runJournal = new RunJournalStore(path.join(app.getPath('userData'), 'run-journals'))
  const workspaceChanges = new WorkspaceChangesService(app.getPath('userData'), (absPath) =>
    shell.trashItem(absPath).catch(() => fs.rm(absPath, { force: true }))
  )
  const scheduledTasks = new ScheduledTaskStore(path.join(app.getPath('userData'), 'scheduled-tasks'), () => {
    const contents = windowManager.getMainWindow()?.webContents
    if (contents && !contents.isDestroyed()) contents.send('agent:scheduledTasksChanged')
  })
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
  const notificationsEnabled =
    (!isE2e || process.env.ZIPPLY_ENABLE_TRAY_E2E === '1') &&
    typeof Notification?.isSupported === 'function' &&
    Notification.isSupported()

  const trayCoordinator = new TrayCoordinator({
    storage,
    isWindowBackgrounded: () => isMainWindowBackgrounded(windowManager.getMainWindow()),
    showMainWindow: () => {
      windowManager.showMainWindow()
    },
    hideMainWindow: () => {
      windowManager.hideMainWindow()
    },
    toggleMainWindow: () => {
      windowManager.toggleMainWindow()
    },
    sendCommand: (command) => {
      const win = windowManager.getMainWindow()
      if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return false
      win.webContents.send(TRAY_COMMAND_CHANNEL, command)
      return true
    },
    sendSettingsToRenderer: (settings) => {
      const win = windowManager.getMainWindow()
      if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
      win.webContents.send(TRAY_SETTINGS_SYNC_CHANNEL, settings)
    },
    applyLoginItemSettings: (launchAtStartup) => {
      if (isE2e || process.env.NODE_ENV === 'test' || typeof app.setLoginItemSettings !== 'function') return
      if (process.platform !== 'win32' && process.platform !== 'darwin') return
      if (process.defaultApp && process.argv.length >= 2) {
        app.setLoginItemSettings({
          openAtLogin: launchAtStartup,
          path: process.execPath,
          args: [path.resolve(process.argv[1]), '--tray']
        })
      } else {
        app.setLoginItemSettings({
          openAtLogin: launchAtStartup,
          args: ['--tray']
        })
      }
    },
    showDesktopNotification: (opts) => {
      if (!notificationsEnabled) return
      try {
        const note = new Notification({
          title: opts.title,
          body: opts.body,
          urgency: opts.urgency === 'critical' ? 'critical' : 'normal'
        })
        note.on('click', () => opts.onClick())
        note.show()
      } catch {
        /* ignore notification failures */
      }
    },
    requestQuit: () => {
      windowManager.markQuitting(true)
      app.quit()
    },
    notificationsEnabledInEnv: notificationsEnabled
  })
  activeTrayCoordinator = trayCoordinator

  const trayManager = new TrayManager(trayCoordinator, {
    isWindowVisible: () => {
      const win = windowManager.getMainWindow()
      return Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized())
    },
    isPackaged: app.isPackaged,
    enabled: trayEnabled,
    iconPath: iconAsset
  })
  activeTrayManager = trayManager

  windowManager.setLifecycleHooks({
    shouldHideOnClose: () => trayManager.isAvailable() && trayCoordinator.shouldHideOnClose(),
    shouldHideOnMinimize: () => trayManager.isAvailable() && trayCoordinator.shouldHideOnMinimize(),
    onHiddenToTray: () => {
      trayCoordinator.handleHiddenToTray()
      trayManager.refresh()
    },
    onWindowShown: () => {
      trayManager.refresh()
    }
  })
  new TrayIpcHandler(trayCoordinator).register()
  trayManager.start()

  new UserPromptIpcHandler(userPromptStore).register()
  const mcpStore = new McpConfigStore(app.getPath('userData'), secrets)
  const mcpTrustStore = new McpTrustStore(app.getPath('userData'))
  const mcpRuntime = new McpRuntimeService(mcpStore, {
    clientInfo: { name: 'zipply', version: app.getVersion() }
  })
  const mcpServices = { store: mcpStore, runtime: mcpRuntime, trustStore: mcpTrustStore }
  new McpIpcHandler(mcpStore, undefined, {
    onInvalidateServer: (serverId) => mcpRuntime.invalidateServer(serverId),
    onRevokeTrust: (serverId) => { mcpTrustStore.revokeServer(serverId) }
  }).register()
  const agentIpcHandler = new AgentIpcHandler(
    provider,
    runJournal,
    workspaceChanges,
    scheduledTasks,
    userPromptStore,
    {
      onRunStarted: (params) => trayCoordinator.onAgentRunStarted(params),
      onRunStage: (params) => trayCoordinator.onAgentRunStage(params),
      onRunFinished: (params) => {
        if (authService.getState().authMode === 'zipply') {
          void authService.refreshLimits({ force: true }).catch(() => {})
        }
        trayCoordinator.onAgentRunFinished(params)
      },
      onApprovalRequested: (params) => trayCoordinator.onApprovalRequested(params),
      onApprovalResolved: (approvalId) => trayCoordinator.onApprovalResolved(approvalId),
      onQuestionRequested: (params) => trayCoordinator.onQuestionRequested(params),
      onQuestionResolved: (questionId) => trayCoordinator.onQuestionResolved(questionId),
      onReminderTriggered: (task) => trayCoordinator.onReminderTriggered(task)
    },
    mcpServices
  )
  agentIpcHandler.register()
  const telegramConfig = new TelegramConfigStore(storage, secrets)
  const telegramBot = new TelegramBotService({
    config: telegramConfig,
    sessions,
    runs: agentIpcHandler.getRunService(),
    interactions: agentIpcHandler.getInteractionBroker(),
    getModelLabel: () => {
      try {
        return provider.getChatConfig().model || 'Zipply 1 Lite'
      } catch {
        return 'Не настроена'
      }
    },
    getProjects: () => trayCoordinator.getSnapshot().projects,
    getLiveWebContents: () => {
      const win = windowManager.getMainWindow()
      return win && !win.isDestroyed() ? win.webContents : undefined
    }
  })
  const telegramIpc = new TelegramIpcHandler(telegramBot, () => windowManager.getMainWindow())
  telegramIpc.register()
  void telegramBot.initialize().catch(() => {})
  const workspaceIpcHandler = new WorkspaceIpcHandler(sessions, workspaceChanges, scheduledTasks)
  workspaceIpcHandler.register()
  terminalSessionManager.setLogDirectory(path.join(app.getPath('userData'), 'terminal-logs'))
  new TerminalIpcHandler().register()
  const localStt = new LocalSttService({ userDataDir: app.getPath('userData') })
  const speakerModel = new SpeakerModelService({ userDataDir: app.getPath('userData') })
  const speechRecognition = new SpeechRecognitionService(() => provider.getSpeechConfig(), localStt)
  new WakeWordIpcHandler(speechRecognition, localStt, speakerModel).register(payload => {
    console.info(`[wake-word] "${payload.phrase}" score=${payload.score.toFixed(3)}`)
  })
  const voiceCodingBridge = new VoiceCodingBridge({
    getSnapshot: () => trayCoordinator.getSnapshot(),
    dispatchCommand: (cmd) => trayCoordinator.dispatchCodingCommand(cmd)
  })
  const voiceOrchestrator = new VoiceTurnOrchestrator({
    getChatConfig: () => {
      const cfg = provider.getChatConfig()
      if (cfg.authMode === 'zipply') cfg.askUser = async request => {
        if ('questions' in request) return null
        const result = await dialog.showMessageBox({
          type: 'question', message: request.question, buttons: request.options, defaultId: 0, cancelId: 0
        })
        return request.options[result.response] ?? null
      }
      return cfg
    },
    getFishAudioConfig: () => provider.getFishAudioConfig(),
    fastToolkits: true,
    fastClassifier: new VoiceFastClassifier(),
    screenService: new VoiceScreenService(),
    terminalService: new VoiceTerminalService(),
    voiceAgent: new VoiceAgent(),
    qaPipeline: new VoiceQaPipeline(),
    codingBridge: voiceCodingBridge
  })
  const voiceOverlay = new VoiceOverlayWindow(() => windowManager.getMainWindow(), {
    getMainSection: () => trayCoordinator.getActiveSection(),
    onOpenApp: (wasBackgrounded) => {
      if (!wasBackgrounded) {
        trayCoordinator.openVoiceSection()
      }
    }
  })
  trayCoordinator.subscribe(() => {
    voiceOverlay.syncSectionVisibility()
  })
  new VoiceAssistantIpcHandler(voiceOrchestrator, (payload) => voiceOverlay.update(payload)).register()
  const allowedPermissions = new Set(['media', 'clipboard-sanitized-write', 'clipboard-read'])
  const isTrustedPermissionTarget = (
    webContents: Electron.WebContents | null,
    origin: string,
    isMain = true
  ): boolean => {
    if (!webContents || !isMain) return false
    const main = windowManager.getMainWindow()
    if (!main || main.isDestroyed() || webContents !== main.webContents) return false
    const devUrl = !app.isPackaged ? process.env['ELECTRON_RENDERER_URL'] : undefined
    if (devUrl) {
      try {
        return new URL(origin).origin === new URL(devUrl).origin
      } catch {
        return false
      }
    }
    return origin.startsWith('file://')
  }
  session.defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) =>
    allowedPermissions.has(permission) &&
    isTrustedPermissionTarget(webContents, requestingOrigin, details?.isMainFrame !== false)
  )
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const requestingUrl = details?.requestingUrl || webContents.getURL()
    const isMain = !details || !('isMainFrame' in details) || (details as { isMainFrame?: boolean }).isMainFrame !== false
    callback(
      allowedPermissions.has(permission) &&
      isTrustedPermissionTarget(webContents, requestingUrl, isMain)
    )
  })
  const mainWindow = windowManager.createMainWindow({ startHidden: startHiddenInTray && trayManager.isAvailable() })
  const senderId = mainWindow.webContents.id
  // Keep one numeric sample locally. A dead renderer cannot report its own memory.
  const sampler = setInterval(() => {
    if (!telemetryService.getStatus().enabled || mainWindow.isDestroyed() || mainWindow.webContents.isCrashed()) {
      memorySample = undefined
      return
    }
    const pid = mainWindow.webContents.getOSProcessId()
    const metrics = app.getAppMetrics().find(item => item.pid === pid)
    if (!metrics) return
    const current = Math.round(metrics.memory.workingSetSize / 1024)
    memorySample = { id: senderId, at: Date.now(), current, peak: Math.max(current, memorySample?.peak ?? 0) }
  }, 15_000)
  sampler.unref()
  mainWindow.once('closed', () => clearInterval(sampler))
  mainWindow.webContents.on('render-process-gone', () => agentIpcHandler.getRunService().cancelSender(senderId))
  mainWindow.on('show', () => trayManager.refresh())
  mainWindow.on('hide', () => trayManager.refresh())
  let lastSync = 0
  const syncAccount = (force = false) => {
    if (!force && Date.now() - lastSync < 5000) return
    if (authService.getState().authMode !== 'zipply' || !authService.hasTokens()) return
    lastSync = Date.now()
    void authService.syncInBackground().catch(() => {})
  }
  syncAccount()
  mainWindow.on('focus', () => syncAccount())
  const accountTimer = setInterval(() => {
    if (!mainWindow.isDestroyed() && mainWindow.isVisible()) syncAccount()
  }, 120_000)
  accountTimer.unref()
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
  const onSystemResume = () => {
    syncAccount(true)
    void appStatusService.refresh()
    scheduledTasks.refresh()
    if (!mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send(POWER_RESUME_CHANNEL)
    }
  }
  powerMonitor.on('resume', onSystemResume)
  scheduledTasks.refresh()

  shutdownServices = async () => {
    clearInterval(accountTimer)
    authService.dispose()
    appStatusService.dispose()
    updateService.dispose()
    localStt.dispose()
    telemetryService.dispose()
    voiceOverlay.dispose()
    trayManager.dispose()
    trayCoordinator.dispose()
    scheduledTasks.stop()
    powerMonitor.removeListener('resume', onSystemResume)
    workspaceIpcHandler.closeAllWatchers()
    workspaceChanges.closeAllWatchers()
    telegramIpc.dispose()
    await Promise.allSettled([telegramBot.stop(), mcpRuntime.disposeAll(), sessions.flush()])
    await updateService.installOnQuitIfReady()
  }

  app.on('activate', () => {
    const existing = windowManager.getMainWindow()
    if (existing && !existing.isDestroyed()) {
      windowManager.showMainWindow()
    } else if (BrowserWindow.getAllWindows().length === 0) {
      windowManager.createMainWindow()
    }
  })
}).catch(error => {
  if (typeof zipplyBootFailure === 'function') zipplyBootFailure(error, 'initialize')
  console.error('[Zipply] Ошибка запуска', error)
  dialog.showErrorBox('Не удалось запустить Zipply', error instanceof Error ? error.message : String(error))
  app.quit()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

let stoppingProcesses = false
let shutdownServices: (() => Promise<void>) | undefined
app.on('before-quit', (event) => {
  windowManager.markQuitting(true)
  if (stoppingProcesses) return
  event.preventDefault()
  stoppingProcesses = true
  activeTrayManager?.dispose()
  activeTrayCoordinator?.dispose()
  void Promise.allSettled([
    shutdownServices?.(),
    processManager.shutdown(),
    terminalSessionManager.shutdown()
  ]).finally(() => app.quit())
})
}
