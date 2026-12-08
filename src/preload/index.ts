import type { PersistedChatSession } from '../shared/chatSession'
import { contextBridge, ipcRenderer, webFrame } from 'electron'
import { TELEGRAM_CHANNELS, type TelegramBotState, type TelegramSettingsActionResult } from '../shared/telegram'
import type { AgentHistoryMessage, AgentSteerPayload, QuestionAnswer } from '../shared/agentEvents'
import type { ChatAttachment } from '../shared/attachments'
import type { ApiPresetId } from '../shared/apiPresets'
import type { ProviderSettingsInput, ProviderStatus } from '../shared/provider'
import type { ZipplyAuthState, ZipplyAvatarPayload } from '../shared/auth'
import type { UserPromptState } from '../shared/userPrompt'
import type { UpdateState } from '../shared/updates'
import type {
  DetectedShellInfo,
  TerminalEvent,
  TerminalLaunchOptions,
  TerminalSessionSnapshot,
  TerminalSessionSummary,
  TerminalShellPreference
} from '../shared/terminal'
import type { ChangeScope, ChangeStatus, CheckpointPreview, CheckpointRestoreResult, WorkspaceChangesResult, WorkspaceChangesSummary, WorkspaceFileDiff } from '../shared/workspaceChanges'
import type {
  ExternalFileTarget,
  SpreadsheetPageData,
  SpreadsheetQueryRequest,
  SqliteQueryRequest,
  SqliteQueryResult,
  TextChunkQueryRequest,
  TextChunkQueryResult,
  WorkspaceFilePreview,
  WorkspaceFilesResult
} from '../shared/workspaceFiles'
import type { InterfaceScale } from '../shared/appearanceSettings'
import type { ScheduledTask, ScheduledTaskCheck } from '../shared/scheduledTasks'
import type { NotificationSound } from '../shared/notificationSounds'
import type { LocalSttDownloadProgress, LocalSttModelStatus } from '../shared/localSttModels'
import {
  VOICE_SPEAKER_DOWNLOAD_CHANNEL,
  VOICE_SPEAKER_MODEL_BYTES_CHANNEL,
  VOICE_SPEAKER_PROGRESS_CHANNEL,
  VOICE_SPEAKER_STATUS_CHANNEL,
  VOICE_STT_DELETE_CHANNEL,
  VOICE_STT_DOWNLOAD_CHANNEL,
  VOICE_STT_MODELS_CHANNEL,
  VOICE_STT_PROGRESS_CHANNEL,
  VOICE_TRANSCRIBE_CHANNEL,
  VOICE_WARMUP_CHANNEL,
  WAKE_WORD_CHANNEL,
  type SpeakerModelDownloadProgress,
  type SpeakerModelStatus,
  type VoiceTranscribeRequest,
  type VoiceTranscribeResult,
  type WakeWordDetectionEvent
} from '../shared/wakeWord'
import type {
  CodeContextClearResult,
  CodeContextIndexStatus,
  CodeContextMemorySnapshot,
  CodeContextSearchResponse,
  CodeContextSettings,
  CodeContextStorageStats,
  TokenSavingsSummary
} from '../shared/codeContext'
import {
  VOICE_CONTEXT_GATE_CHANNEL,
  VOICE_OVERLAY_STATE_CHANNEL,
  VOICE_TTS_CHUNK_CHANNEL,
  VOICE_TURN_CANCEL_CHANNEL,
  VOICE_TURN_EVENT_CHANNEL,
  VOICE_TURN_START_CHANNEL,
  type VoiceContextGateRequest,
  type VoiceContextGateResult,
  type VoiceOverlayStatePayload,
  type VoiceTtsChunkEvent,
  type VoiceTurnEvent,
  type VoiceTurnStartRequest
} from '../shared/voiceAssistant'
import type {
  McpImportResult,
  McpServerPublicView,
  McpServerUpsertInput,
  McpStateSnapshot
} from '../shared/mcp'
import {
  POWER_RESUME_CHANNEL,
  TRAY_COMMAND_CHANNEL,
  TRAY_COMMAND_RESULT_CHANNEL,
  TRAY_GET_SETTINGS_CHANNEL,
  TRAY_GET_STATE_CHANNEL,
  TRAY_HIDE_WINDOW_CHANNEL,
  TRAY_QUIT_APP_CHANNEL,
  TRAY_SETTINGS_SYNC_CHANNEL,
  TRAY_SHOW_WINDOW_CHANNEL,
  TRAY_STATE_SYNC_CHANNEL,
  type TrayBehaviorSettings,
  type TrayCodingCommandResult,
  type TrayCommand,
  type TrayRendererStatePayload,
  type TrayStateSnapshot
} from '../shared/tray'

const api = {
  platform: process.platform,
  isE2e: Boolean(process.env.ZIPPLY_E2E_ROOT) && process.env.ZIPPLY_ENABLE_STT_ONBOARDING !== '1',
  auth: {
    getState: (): Promise<ZipplyAuthState> => ipcRenderer.invoke('auth:getState'),
    getAvatar: (): Promise<ZipplyAvatarPayload | null> => ipcRenderer.invoke('auth:getAvatar'),
    signIn: (): Promise<ZipplyAuthState> => ipcRenderer.invoke('auth:signIn'),
    cancelSignIn: (): void => ipcRenderer.send('auth:cancelSignIn'),
    signOut: (): Promise<ZipplyAuthState> => ipcRenderer.invoke('auth:signOut'),
    refreshProfileAndLimits: (): Promise<ZipplyAuthState> => ipcRenderer.invoke('auth:refreshProfileAndLimits'),
    refreshModels: (): Promise<ZipplyAuthState> => ipcRenderer.invoke('auth:refreshModels'),
    enterGuestMode: (): Promise<ZipplyAuthState> => ipcRenderer.invoke('auth:enterGuestMode'),
    openSessionsWeb: (): Promise<void> => ipcRenderer.invoke('auth:openSessionsWeb'),
    onStateChanged: (callback: (state: ZipplyAuthState) => void): (() => void) => {
      const listener = (_: unknown, state: ZipplyAuthState) => callback(state)
      ipcRenderer.on('auth:stateChanged', listener)
      return () => ipcRenderer.removeListener('auth:stateChanged', listener)
    }
  },
  provider: {
    getStatus: (): Promise<ProviderStatus> => ipcRenderer.invoke('provider:getStatus'),
    save: (settings: ProviderSettingsInput): Promise<ProviderStatus> => ipcRenderer.invoke('provider:save', settings),
    setActiveModel: (model: string, reasoningEffort?: string): Promise<ProviderStatus> =>
      ipcRenderer.invoke('provider:setActiveModel', { model, reasoningEffort }),
    setVoiceModel: (voiceModel: string): Promise<ProviderStatus> =>
      ipcRenderer.invoke('provider:setVoiceModel', { voiceModel }),
    importModels: (baseUrl?: string, apiKey?: string, mode?: 'zipply' | 'guest', presetId?: ApiPresetId): Promise<ProviderStatus> =>
      ipcRenderer.invoke('provider:importModels', { baseUrl, apiKey, mode, presetId })
  },
  userPrompt: {
    get: (): Promise<UserPromptState> => ipcRenderer.invoke('userPrompt:get'),
    save: (content: string): Promise<UserPromptState> => ipcRenderer.invoke('userPrompt:save', content),
    reveal: (): Promise<boolean> => ipcRenderer.invoke('userPrompt:reveal'),
    onChanged: (callback: (state: UserPromptState) => void): (() => void) => {
      const listener = (_: unknown, state: UserPromptState) => callback(state)
      ipcRenderer.on('userPrompt:changed', listener)
      return () => ipcRenderer.removeListener('userPrompt:changed', listener)
    }
  },
  updates: {
    getState: (): Promise<UpdateState> => ipcRenderer.invoke('updates:getState'),
    check: (): Promise<UpdateState> => ipcRenderer.invoke('updates:check'),
    openDownload: (): Promise<void> => ipcRenderer.invoke('updates:openDownload'),
    onStateChanged: (callback: (state: UpdateState) => void): (() => void) => {
      const listener = (_: unknown, state: UpdateState) => callback(state)
      ipcRenderer.on('updates:stateChanged', listener)
      return () => ipcRenderer.removeListener('updates:stateChanged', listener)
    }
  },
  debug: {
    getStatus: () => ipcRenderer.invoke('debug:getStatus'),
    setEnabled: (enabled: boolean) => ipcRenderer.invoke('debug:setEnabled', enabled),
    openFolder: (): Promise<boolean> => ipcRenderer.invoke('debug:openFolder'),
    clearLogs: (): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('debug:clearLogs'),
    openDevTools: (): Promise<void> => ipcRenderer.invoke('debug:openDevTools'),
    log: (event: string, data?: unknown, level: 'debug' | 'info' | 'warn' | 'error' = 'info'): void =>
      ipcRenderer.send('debug:log', { event, data, level })
  },
  storage: {
    get: (key: string): { value?: string | null; exists?: boolean; error?: boolean } => ipcRenderer.sendSync('storage:get', key),
    set: (key: string, value: string | null): { ok?: boolean; error?: boolean } => ipcRenderer.sendSync('storage:set', key, value),
    keys: (): { keys?: string[]; error?: boolean } => ipcRenderer.sendSync('storage:keys')
  },
  secrets: {
    get: (key: string): { value?: string; error?: string } => ipcRenderer.sendSync('secrets:get', key),
    set: (key: string, value: string): { ok?: boolean; error?: string } => ipcRenderer.sendSync('secrets:set', { key, value })
  },
  minimize: (): void => ipcRenderer.send('window:minimize'),
  maximize: (): void => ipcRenderer.send('window:maximize'),
  close: (): void => ipcRenderer.send('window:close'),
  setInterfaceScale: (scale: InterfaceScale): void => ipcRenderer.send('window:setInterfaceScale', scale),
  zoomIn: (): void => webFrame.setZoomFactor(Number((webFrame.getZoomFactor() + 0.1).toFixed(2))),
  zoomOut: (): void => webFrame.setZoomFactor(Math.max(0.6, Number((webFrame.getZoomFactor() - 0.1).toFixed(2)))),
  resetZoom: (): void => webFrame.setZoomFactor(1),
  getZoom: (): number => webFrame.getZoomFactor(),
  agent: {
    chat: (history: any[], settings: any, requestId: string, agentId?: string, sessionId?: string, scheduledTaskId?: string): void =>
      ipcRenderer.send('agent:chat', { history, settings, requestId, agentId, sessionId, scheduledTaskId }),
    nextDueTask: (check: ScheduledTaskCheck): Promise<ScheduledTask | null> => ipcRenderer.invoke('agent:nextDueTask', check),
    setVisibleSession: (sessionId: string): void => ipcRenderer.send('agent:visibleSession', sessionId),
    onNotificationSound: (callback: (sound: NotificationSound) => void): (() => void) => {
      const listener = (_: unknown, sound: unknown) => {
        if (sound === 'reminder' || sound === 'reply-ready') callback(sound)
      }
      ipcRenderer.on('agent:notificationSound', listener)
      return () => ipcRenderer.removeListener('agent:notificationSound', listener)
    },
    onScheduledTasksChanged: (callback: () => void): (() => void) => {
      const listener = () => callback()
      ipcRenderer.on('agent:scheduledTasksChanged', listener)
      return () => ipcRenderer.removeListener('agent:scheduledTasksChanged', listener)
    },
    steer: (requestId: string, sessionId: string, payload: AgentSteerPayload): void =>
      ipcRenderer.send('agent:steer', {
        requestId,
        sessionId,
        payload,
        text: typeof payload === 'string' ? payload : payload.text
      }),
    cancelSubagent: (requestId: string, agentId: string): void => ipcRenderer.send('agent:cancelSubagent', { requestId, agentId }),
    resume: (sessionId: string, settings: any, requestId: string, agentId?: string, fallbackHistory?: AgentHistoryMessage[]): void =>
      ipcRenderer.send('agent:resume', { sessionId, settings, requestId, agentId, fallbackHistory }),
    getJournal: (sessionId: string): Promise<any> =>
      ipcRenderer.invoke('agent:getJournal', { sessionId }),
    discardSession: (sessionId: string): void => ipcRenderer.send('agent:discardSession', { sessionId }),
    cancel: (requestId: string): void => ipcRenderer.send('agent:cancel', { requestId }),
    setAccessMode: (accessMode: 'read-only' | 'confirm' | 'automatic' | 'unrestricted'): void =>
      ipcRenderer.send('agent:setAccessMode', { accessMode }),
    approve: (requestId: string, approvalId: string, approved: boolean, trustFolder?: string, remember?: boolean): void =>
      ipcRenderer.send('agent:approval', {
        requestId,
        approvalId,
        approved,
        ...(trustFolder ? { trustFolder } : {}),
        ...(remember ? { remember: true } : {})
      }),
    answer: (requestId: string, questionId: string, answer: QuestionAnswer): void => ipcRenderer.send('agent:answer', { requestId, questionId, answer }),
    generateTitle: (userMessage: string, settings?: any): Promise<string | null> =>
      ipcRenderer.invoke('agent:generateTitle', { userMessage, settings }),
    polishVoiceText: (rawText: string): Promise<string | null> =>
      ipcRenderer.invoke('agent:polishVoiceText', { rawText }),
    onEvent: (callback: (event: any) => void): (() => void) => {
      const listener = (_: any, event: any) => callback(event)
      ipcRenderer.on('agent:event', listener)
      return () => {
        ipcRenderer.removeListener('agent:event', listener)
      }
    },
    removeListeners: (): void => {
      ipcRenderer.removeAllListeners('agent:event')
    }
  },
  workspace: {
    listFiles: (folderPath: string, relativePath: string) => ipcRenderer.invoke('workspace:listFiles', { folderPath, relativePath }),
    readText: (folderPath: string, relativePath: string) => ipcRenderer.invoke('workspace:readText', { folderPath, relativePath }),
    readPreview: (folderPath: string, relativePath: string) => ipcRenderer.invoke('workspace:readPreview', { folderPath, relativePath }),
    querySqlite: (folderPath: string, relativePath: string, query: SqliteQueryRequest) =>
      ipcRenderer.invoke('workspace:querySqlite', { folderPath, relativePath, query }),
    querySpreadsheet: (folderPath: string, relativePath: string, query: SpreadsheetQueryRequest): Promise<WorkspaceFilesResult<SpreadsheetPageData>> =>
      ipcRenderer.invoke('workspace:querySpreadsheet', { folderPath, relativePath, query }),
    readArchiveEntry: (folderPath: string, relativePath: string, entryPath: string): Promise<WorkspaceFilesResult<WorkspaceFilePreview>> =>
      ipcRenderer.invoke('workspace:readArchiveEntry', { folderPath, relativePath, entryPath }),
    readTextChunk: (folderPath: string, relativePath: string, query: TextChunkQueryRequest): Promise<WorkspaceFilesResult<TextChunkQueryResult>> =>
      ipcRenderer.invoke('workspace:readTextChunk', { folderPath, relativePath, query }),
    pickAndOpenExternalFile: (): Promise<{ data?: ExternalFileTarget; canceled?: boolean; error?: string }> =>
      ipcRenderer.invoke('workspace:pickAndOpenExternalFile'),
    readExternalPreview: (token: string): Promise<WorkspaceFilesResult<WorkspaceFilePreview>> =>
      ipcRenderer.invoke('workspace:readExternalPreview', { token }),
    queryExternalSpreadsheet: (token: string, query: SpreadsheetQueryRequest): Promise<WorkspaceFilesResult<SpreadsheetPageData>> =>
      ipcRenderer.invoke('workspace:queryExternalSpreadsheet', { token, query }),
    queryExternalSqlite: (token: string, query: SqliteQueryRequest): Promise<WorkspaceFilesResult<SqliteQueryResult>> =>
      ipcRenderer.invoke('workspace:queryExternalSqlite', { token, query }),
    readExternalArchiveEntry: (token: string, entryPath: string): Promise<WorkspaceFilesResult<WorkspaceFilePreview>> =>
      ipcRenderer.invoke('workspace:readExternalArchiveEntry', { token, entryPath }),
    readExternalTextChunk: (token: string, query: TextChunkQueryRequest): Promise<WorkspaceFilesResult<TextChunkQueryResult>> =>
      ipcRenderer.invoke('workspace:readExternalTextChunk', { token, query }),
    openExternalToken: (token: string): Promise<WorkspaceFilesResult<{ opened: boolean; revealed?: boolean }>> =>
      ipcRenderer.invoke('workspace:openExternalToken', { token }),
    revealExternalToken: (token: string): Promise<WorkspaceFilesResult<boolean>> =>
      ipcRenderer.invoke('workspace:revealExternalToken', { token }),
    revealFile: (folderPath: string, relativePath: string) => ipcRenderer.invoke('workspace:revealFile', { folderPath, relativePath }),
    writeText: (folderPath: string, relativePath: string, expected: string, content: string, sessionId?: string) => ipcRenderer.invoke('workspace:writeText', { folderPath, relativePath, expected, content, sessionId }),
    createFile: (folderPath: string, relativePath: string, content = '') => ipcRenderer.invoke('workspace:createFile', { folderPath, relativePath, content }),
    createDir: (folderPath: string, relativePath: string) => ipcRenderer.invoke('workspace:createDir', { folderPath, relativePath }),
    renameEntry: (folderPath: string, oldRelativePath: string, newRelativePath: string) => ipcRenderer.invoke('workspace:renameEntry', { folderPath, oldRelativePath, newRelativePath }),
    deleteEntry: (folderPath: string, relativePath: string) => ipcRenderer.invoke('workspace:deleteEntry', { folderPath, relativePath }),
    diagnostics: (folderPath: string, relativePath: string, runServer = false, sourceText?: string) => ipcRenderer.invoke('workspace:diagnostics', { folderPath, relativePath, runServer, sourceText }),
    cancelDiagnostics: () => ipcRenderer.send('workspace:cancelDiagnostics'),
    exportArchive: (sessions: any[]): Promise<{ bytes?: Uint8Array; error?: string }> => ipcRenderer.invoke('workspace:exportArchive', sessions),
    importArchive: (bytes: Uint8Array): Promise<{ sessions?: any[]; error?: string }> => ipcRenderer.invoke('workspace:importArchive', bytes),
    saveDocument: (folderPath: string, name: string, bytes: Uint8Array): Promise<{ attachment?: { name: string; path: string }; error?: string }> =>
      ipcRenderer.invoke('workspace:saveDocument', { folderPath, name, bytes }),
    saveImage: (folderPath: string, name: string, bytes: Uint8Array): Promise<{ attachment?: { name: string; path: string }; error?: string }> =>
      ipcRenderer.invoke('workspace:saveImage', { folderPath, name, bytes }),
    readImage: (folderPath: string, imagePath: string): Promise<{ dataUrl?: string; error?: string }> =>
      ipcRenderer.invoke('workspace:readImage', { folderPath, imagePath }),
    saveAttachment: (folderPath: string, name: string, bytes: Uint8Array): Promise<{ attachment?: ChatAttachment; error?: string }> =>
      ipcRenderer.invoke('workspace:saveAttachment', { folderPath, name, bytes }),
    deleteAttachment: (folderPath: string, relativePath: string): Promise<{ deleted?: boolean; error?: string }> =>
      ipcRenderer.invoke('workspace:deleteAttachment', { folderPath, relativePath }),
    readAttachmentBytes: (folderPath: string, relativePath: string): Promise<{ bytes?: Uint8Array; mime?: string; error?: string }> =>
      ipcRenderer.invoke('workspace:readAttachmentBytes', { folderPath, relativePath }),
    openAttachment: (folderPath: string, relativePath: string, mode?: 'open' | 'reveal'): Promise<{ opened?: boolean; revealed?: boolean; error?: string }> =>
      ipcRenderer.invoke('workspace:openAttachment', { folderPath, relativePath, mode }),
    writeClipboardText: (text: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('workspace:writeClipboardText', text),
    readClipboardText: (): Promise<{ text: string; error?: string }> =>
      ipcRenderer.invoke('workspace:readClipboardText'),
    readClipboardFiles: (): Promise<{ files?: Array<{ name: string; bytes: Uint8Array; mime?: string }>; error?: string }> =>
      ipcRenderer.invoke('workspace:readClipboardFiles'),
    initializeSessions: (legacy?: string | null): Promise<{ sessions: PersistedChatSession[]; errors: string[] }> =>
      ipcRenderer.invoke('workspace:initializeSessions', legacy),
    defaultDir: ipcRenderer.sendSync('workspace:defaultDir') as string,
    defaultProjectsDir: ipcRenderer.sendSync('workspace:defaultProjectsDir') as string,
    create: (sessionId: string, title?: string, customPath?: string): Promise<{ success: boolean; folderPath?: string; error?: string }> =>
      ipcRenderer.invoke('workspace:create', { sessionId, title, customPath }),
    createProject: (name: string, parentPath?: string): Promise<{ success: boolean; folderPath?: string; name?: string; error?: string }> =>
      ipcRenderer.invoke('workspace:createProject', { name, parentPath }),
    saveSession: (session: PersistedChatSession): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('workspace:saveSession', { session }),
    deleteSession: (sessionId: string): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('workspace:deleteSession', { sessionId }),
    selectFolder: (): Promise<string | null> =>
      ipcRenderer.invoke('workspace:selectFolder'),
    openFolder: (folderPath: string): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('workspace:openFolder', { folderPath }),
    getDefaultDir: (): Promise<string> =>
      ipcRenderer.invoke('workspace:getDefaultDir'),
    watch: (folderPath: string): void => ipcRenderer.send('workspace:watch', { folderPath }),
    unwatch: (folderPath: string): void => ipcRenderer.send('workspace:unwatch', { folderPath }),
    onUpdated: (callback: (payload: { folderPath: string }) => void): (() => void) => {
      const listener = (_: unknown, payload: { folderPath: string }) => callback(payload)
      ipcRenderer.on('workspace:updated', listener)
      return () => ipcRenderer.removeListener('workspace:updated', listener)
    }
  },
  terminal: {
    detectShells: (refresh?: boolean): Promise<DetectedShellInfo[]> =>
      ipcRenderer.invoke('terminal:detectShells', { refresh }),
    list: (sessionId: string, workspace?: string): Promise<TerminalSessionSummary[]> =>
      ipcRenderer.invoke('terminal:list', { sessionId, workspace }),
    getAiLog: (sessionId: string, workspace?: string): Promise<string> =>
      ipcRenderer.invoke('terminal:getAiLog', { sessionId, workspace }),
    create: (
      sessionId: string,
      workspace?: string,
      cols?: number,
      rows?: number,
      shell?: TerminalShellPreference,
      launchOptions?: TerminalLaunchOptions
    ): Promise<TerminalSessionSnapshot> =>
      ipcRenderer.invoke('terminal:create', { sessionId, workspace, cols, rows, shell, launchOptions }),
    attach: (sessionId: string, terminalId: string, workspace?: string): Promise<TerminalSessionSnapshot> =>
      ipcRenderer.invoke('terminal:attach', { sessionId, workspace, terminalId }),
    write: (sessionId: string, terminalId: string, chars: string, workspace?: string): void =>
      ipcRenderer.send('terminal:write', { sessionId, workspace, terminalId, chars }),
    resize: (sessionId: string, terminalId: string, cols: number, rows: number, workspace?: string): void =>
      ipcRenderer.send('terminal:resize', { sessionId, workspace, terminalId, cols, rows }),
    signal: (sessionId: string, terminalId: string, signal: 'SIGINT' | 'SIGKILL', workspace?: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('terminal:signal', { sessionId, workspace, terminalId, signal }),
    close: (sessionId: string, terminalId: string, workspace?: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('terminal:close', { sessionId, workspace, terminalId }),
    onEvent: (callback: (payload: { sessionId: string; workspace: string; event: TerminalEvent }) => void): (() => void) => {
      const listener = (_: unknown, payload: { sessionId: string; workspace: string; event: TerminalEvent }) => callback(payload)
      ipcRenderer.on('terminal:event', listener)
      return () => ipcRenderer.removeListener('terminal:event', listener)
    }
  },
  changes: {
    getSummary: (sessionId: string, folderPath: string, includeNoise = false): Promise<WorkspaceChangesResult<WorkspaceChangesSummary>> =>
      ipcRenderer.invoke('changes:getSummary', { sessionId, folderPath, includeNoise }),
    getFileDiff: (
      sessionId: string,
      folderPath: string,
      filePath: string,
      scope: ChangeScope,
      status: ChangeStatus
    ): Promise<WorkspaceChangesResult<WorkspaceFileDiff>> =>
      ipcRenderer.invoke('changes:getFileDiff', { sessionId, folderPath, filePath, scope, status }),
    stage: (folderPath: string, paths: string[]): Promise<WorkspaceChangesResult<boolean>> =>
      ipcRenderer.invoke('changes:stage', { folderPath, paths }),
    unstage: (folderPath: string, paths: string[]): Promise<WorkspaceChangesResult<boolean>> =>
      ipcRenderer.invoke('changes:unstage', { folderPath, paths }),
    discard: (
      sessionId: string,
      folderPath: string,
      filePath: string,
      scope: ChangeScope,
      status: ChangeStatus
    ): Promise<WorkspaceChangesResult<boolean>> =>
      ipcRenderer.invoke('changes:discard', { sessionId, folderPath, filePath, scope, status }),
    discardAll: (
      sessionId: string,
      folderPath: string,
      onlyChatTouched = false
    ): Promise<WorkspaceChangesResult<{ discarded: number }>> =>
      ipcRenderer.invoke('changes:discardAll', { sessionId, folderPath, onlyChatTouched }),
    revertHunk: (
      sessionId: string,
      folderPath: string,
      filePath: string,
      scope: ChangeScope,
      hunkIndex: number
    ): Promise<WorkspaceChangesResult<boolean>> =>
      ipcRenderer.invoke('changes:revertHunk', { sessionId, folderPath, filePath, scope, hunkIndex }),
    commit: (folderPath: string, message: string): Promise<WorkspaceChangesResult<{ sha: string }>> =>
      ipcRenderer.invoke('changes:commit', { folderPath, message }),
    initRepo: (folderPath: string): Promise<WorkspaceChangesResult<boolean>> =>
      ipcRenderer.invoke('changes:initRepo', { folderPath }),
    previewCheckpoint: (
      sessionId: string,
      folderPath: string,
      checkpointId: string
    ): Promise<WorkspaceChangesResult<CheckpointPreview>> =>
      ipcRenderer.invoke('changes:previewCheckpoint', { sessionId, folderPath, checkpointId }),
    restoreCheckpoint: (
      sessionId: string,
      folderPath: string,
      checkpointId: string
    ): Promise<WorkspaceChangesResult<CheckpointRestoreResult>> =>
      ipcRenderer.invoke('changes:restoreCheckpoint', { sessionId, folderPath, checkpointId }),
    watch: (folderPath: string): void => ipcRenderer.send('changes:watch', { folderPath }),
    unwatch: (folderPath: string): void => ipcRenderer.send('changes:unwatch', { folderPath }),
    onUpdated: (callback: (payload: { folderPath: string }) => void): (() => void) => {
      const listener = (_: unknown, payload: { folderPath: string }) => callback(payload)
      ipcRenderer.on('changes:updated', listener)
      return () => ipcRenderer.removeListener('changes:updated', listener)
    }
  },
  voice: {
    sendWakeWord: (payload: WakeWordDetectionEvent): void => ipcRenderer.send(WAKE_WORD_CHANNEL, payload),
    warmup: (): Promise<{ ready: boolean; installed?: boolean }> => ipcRenderer.invoke(VOICE_WARMUP_CHANNEL),
    listSttModels: (): Promise<LocalSttModelStatus[]> => ipcRenderer.invoke(VOICE_STT_MODELS_CHANNEL),
    downloadSttModel: (modelId: string): Promise<LocalSttModelStatus[]> =>
      ipcRenderer.invoke(VOICE_STT_DOWNLOAD_CHANNEL, modelId),
    deleteSttModel: (modelId: string): Promise<LocalSttModelStatus[]> =>
      ipcRenderer.invoke(VOICE_STT_DELETE_CHANNEL, modelId),
    onSttDownloadProgress: (callback: (progress: LocalSttDownloadProgress) => void): (() => void) => {
      const listener = (_: unknown, payload: LocalSttDownloadProgress) => callback(payload)
      ipcRenderer.on(VOICE_STT_PROGRESS_CHANNEL, listener)
      return () => ipcRenderer.removeListener(VOICE_STT_PROGRESS_CHANNEL, listener)
    },
    transcribe: (payload: VoiceTranscribeRequest): Promise<VoiceTranscribeResult> =>
      ipcRenderer.invoke(VOICE_TRANSCRIBE_CHANNEL, payload),
    startTurn: (payload: VoiceTurnStartRequest): Promise<{ ok: true; turnId: string }> =>
      ipcRenderer.invoke(VOICE_TURN_START_CHANNEL, payload),
    cancelTurn: (turnId: string): void => ipcRenderer.send(VOICE_TURN_CANCEL_CHANNEL, turnId),
    onTurnEvent: (callback: (event: VoiceTurnEvent) => void): (() => void) => {
      const listener = (_: unknown, payload: VoiceTurnEvent) => callback(payload)
      ipcRenderer.on(VOICE_TURN_EVENT_CHANNEL, listener)
      return () => ipcRenderer.removeListener(VOICE_TURN_EVENT_CHANNEL, listener)
    },
    onTtsChunk: (callback: (chunk: VoiceTtsChunkEvent) => void): (() => void) => {
      const listener = (_: unknown, payload: VoiceTtsChunkEvent) => callback(payload)
      ipcRenderer.on(VOICE_TTS_CHUNK_CHANNEL, listener)
      return () => ipcRenderer.removeListener(VOICE_TTS_CHUNK_CHANNEL, listener)
    },
    sendOverlayState: (payload: VoiceOverlayStatePayload): void => {
      ipcRenderer.send(VOICE_OVERLAY_STATE_CHANNEL, payload)
    },
    getSpeakerModelStatus: (): Promise<SpeakerModelStatus> =>
      ipcRenderer.invoke(VOICE_SPEAKER_STATUS_CHANNEL),
    downloadSpeakerModel: (): Promise<SpeakerModelStatus> =>
      ipcRenderer.invoke(VOICE_SPEAKER_DOWNLOAD_CHANNEL),
    onSpeakerDownloadProgress: (callback: (progress: SpeakerModelDownloadProgress) => void): (() => void) => {
      const listener = (_: unknown, payload: SpeakerModelDownloadProgress) => callback(payload)
      ipcRenderer.on(VOICE_SPEAKER_PROGRESS_CHANNEL, listener)
      return () => ipcRenderer.removeListener(VOICE_SPEAKER_PROGRESS_CHANNEL, listener)
    },
    readSpeakerModelBytes: (): Promise<Uint8Array | null> =>
      ipcRenderer.invoke(VOICE_SPEAKER_MODEL_BYTES_CHANNEL),
    checkContextGate: (payload: VoiceContextGateRequest): Promise<VoiceContextGateResult> =>
      ipcRenderer.invoke(VOICE_CONTEXT_GATE_CHANNEL, payload)
  },
  codeContext: {
    getStatus: (workspacePath: string): Promise<CodeContextIndexStatus> =>
      ipcRenderer.invoke('codeContext:getStatus', workspacePath),
    activateWorkspace: (workspacePath: string): Promise<CodeContextIndexStatus> =>
      ipcRenderer.invoke('codeContext:activateWorkspace', workspacePath),
    getStorageStats: (): Promise<CodeContextStorageStats> =>
      ipcRenderer.invoke('codeContext:getStorageStats'),
    reindex: (workspacePath: string, force?: boolean): Promise<CodeContextIndexStatus> =>
      ipcRenderer.invoke('codeContext:reindex', workspacePath, force),
    getSavings: (workspacePath: string, sessionId?: string): Promise<TokenSavingsSummary> =>
      ipcRenderer.invoke('codeContext:getSavings', workspacePath, sessionId),
    getSettings: (): Promise<CodeContextSettings> =>
      ipcRenderer.invoke('codeContext:getSettings'),
    updateSettings: (patch: Partial<CodeContextSettings>): Promise<CodeContextSettings> =>
      ipcRenderer.invoke('codeContext:updateSettings', patch),
    clearCache: (workspacePath?: string, dbFileName?: string): Promise<CodeContextClearResult> =>
      ipcRenderer.invoke('codeContext:clearCache', workspacePath, dbFileName),
    search: (workspacePath: string, query: string, options?: { limit?: number; includeGraph?: boolean }): Promise<CodeContextSearchResponse> =>
      ipcRenderer.invoke('codeContext:search', workspacePath, query, options),
    expandChunk: (workspacePath: string, chunkId: string): Promise<string> =>
      ipcRenderer.invoke('codeContext:expandChunk', workspacePath, chunkId),
    getMemory: (workspacePath: string, query?: string): Promise<CodeContextMemorySnapshot> =>
      ipcRenderer.invoke('codeContext:getMemory', workspacePath, query),
    recordDecision: (workspacePath: string, title: string, rationale: string, tags?: string[]) =>
      ipcRenderer.invoke('codeContext:recordDecision', workspacePath, title, rationale, tags),
    deleteMemoryItem: (workspacePath: string, kind: 'decision' | 'code_area', id: string): Promise<boolean> =>
      ipcRenderer.invoke('codeContext:deleteMemoryItem', workspacePath, kind, id),
    onStatusChanged: (callback: (status: CodeContextIndexStatus) => void): (() => void) => {
      const listener = (_: unknown, payload: CodeContextIndexStatus) => callback(payload)
      ipcRenderer.on('codeContext:statusChanged', listener)
      return () => ipcRenderer.removeListener('codeContext:statusChanged', listener)
    }
  },
  tray: {
    getSettings: (): Promise<TrayBehaviorSettings> => ipcRenderer.invoke(TRAY_GET_SETTINGS_CHANNEL),
    syncSettings: (settings: TrayBehaviorSettings): void => ipcRenderer.send(TRAY_SETTINGS_SYNC_CHANNEL, settings),
    getState: (): Promise<TrayStateSnapshot> => ipcRenderer.invoke(TRAY_GET_STATE_CHANNEL),
    syncState: (payload: TrayRendererStatePayload): void => ipcRenderer.send(TRAY_STATE_SYNC_CHANNEL, payload),
    sendCommandResult: (result: TrayCodingCommandResult): void => ipcRenderer.send(TRAY_COMMAND_RESULT_CHANNEL, result),
    showWindow: (): void => ipcRenderer.send(TRAY_SHOW_WINDOW_CHANNEL),
    hideWindow: (): void => ipcRenderer.send(TRAY_HIDE_WINDOW_CHANNEL),
    quitApp: (): void => ipcRenderer.send(TRAY_QUIT_APP_CHANNEL),
    onCommand: (callback: (command: TrayCommand) => void): (() => void) => {
      const listener = (_: unknown, command: TrayCommand) => callback(command)
      ipcRenderer.on(TRAY_COMMAND_CHANNEL, listener)
      return () => ipcRenderer.removeListener(TRAY_COMMAND_CHANNEL, listener)
    },
    onSettingsChanged: (callback: (settings: TrayBehaviorSettings) => void): (() => void) => {
      const listener = (_: unknown, settings: TrayBehaviorSettings) => callback(settings)
      ipcRenderer.on(TRAY_SETTINGS_SYNC_CHANNEL, listener)
      return () => ipcRenderer.removeListener(TRAY_SETTINGS_SYNC_CHANNEL, listener)
    },
    onPowerResume: (callback: () => void): (() => void) => {
      const listener = () => callback()
      ipcRenderer.on(POWER_RESUME_CHANNEL, listener)
      return () => ipcRenderer.removeListener(POWER_RESUME_CHANNEL, listener)
    }
  },
  mcp: {
    list: (): Promise<McpStateSnapshot> => ipcRenderer.invoke('mcp:list'),
    saveServer: (input: McpServerUpsertInput): Promise<McpServerPublicView> =>
      ipcRenderer.invoke('mcp:saveServer', input),
    toggleServer: (id: string, enabled: boolean): Promise<McpServerPublicView> =>
      ipcRenderer.invoke('mcp:toggleServer', { id, enabled }),
    deleteServer: (id: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('mcp:deleteServer', { id }),
    importJson: (rawJson: string): Promise<McpImportResult> =>
      ipcRenderer.invoke('mcp:importJson', { rawJson }),
    testServer: (id: string): Promise<McpServerPublicView> =>
      ipcRenderer.invoke('mcp:testServer', { id })
  },
  telegram: {
    getState: (): Promise<TelegramBotState> => ipcRenderer.invoke(TELEGRAM_CHANNELS.getState),
    saveToken: (token: string): Promise<TelegramSettingsActionResult> =>
      ipcRenderer.invoke(TELEGRAM_CHANNELS.saveToken, { token }),
    clearToken: (): Promise<TelegramSettingsActionResult> =>
      ipcRenderer.invoke(TELEGRAM_CHANNELS.clearToken),
    setEnabled: (enabled: boolean): Promise<TelegramSettingsActionResult> =>
      ipcRenderer.invoke(TELEGRAM_CHANNELS.setEnabled, { enabled }),
    generatePairCode: (): Promise<TelegramSettingsActionResult> =>
      ipcRenderer.invoke(TELEGRAM_CHANNELS.generatePairCode),
    unlinkUser: (userId: number): Promise<TelegramSettingsActionResult> =>
      ipcRenderer.invoke(TELEGRAM_CHANNELS.unlinkUser, { userId }),
    onStateChanged: (callback: (state: TelegramBotState) => void): (() => void) => {
      const listener = (_: unknown, state: TelegramBotState) => callback(state)
      ipcRenderer.on(TELEGRAM_CHANNELS.stateChanged, listener)
      return () => ipcRenderer.removeListener(TELEGRAM_CHANNELS.stateChanged, listener)
    }
  }
}

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore
  window.api = api
}
