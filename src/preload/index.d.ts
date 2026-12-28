import type { ChatSessionSummary, PersistedChatSession } from '../shared/chatSession'
import type { TelegramBotState, TelegramSettingsActionResult } from '../shared/telegram'
import type { AgentEvent, AgentHistoryMessage, AgentSteerPayload, QuestionAnswer } from '../shared/agentEvents'
import type { ChatAttachment } from '../shared/attachments'
import type { ApiPresetId } from '../shared/apiPresets'
import type { ProviderSettingsInput, ProviderStatus } from '../shared/provider'
import type { AuthMode, ZipplyAuthState, ZipplyAvatarPayload } from '../shared/auth'
import type { UserPromptState } from '../shared/userPrompt'
import type { UpdatePreferences, UpdateState } from '../shared/updates'
import type { AppStatusSnapshot } from '../shared/appStatus'
import type { BugReportInput, TelemetryStatus } from '../shared/telemetry'
import type {
  DetectedShellInfo,
  TerminalEvent,
  TerminalLaunchOptions,
  TerminalSessionSnapshot,
  TerminalSessionSummary,
  TerminalShellPreference
} from '../shared/terminal'
import type { ChangeScope, ChangeStatus, CheckpointPreview, CheckpointRestoreResult, WorkspaceChangesResult, WorkspaceChangesSummary, WorkspaceFileDiff } from '../shared/workspaceChanges'
import type { InterfaceScale } from '../shared/appearanceSettings'
import type { ScheduledTask, ScheduledTaskCheck } from '../shared/scheduledTasks'
import type { NotificationSound } from '../shared/notificationSounds'
import type { LocalSttDownloadProgress, LocalSttModelStatus } from '../shared/localSttModels'
import type {
  SpeakerModelDownloadProgress,
  SpeakerModelStatus,
  VoiceTranscribeRequest,
  VoiceTranscribeResult,
  WakeWordDetectionEvent
} from '../shared/wakeWord'
import type {
  VoiceContextGateRequest,
  VoiceContextGateResult,
  VoiceOverlayStatePayload,
  VoiceTtsChunkEvent,
  VoiceTurnEvent,
  VoiceTurnStartRequest
} from '../shared/voiceAssistant'
import type {
  McpImportResult,
  McpServerPublicView,
  McpServerUpsertInput,
  McpStateSnapshot
} from '../shared/mcp'
import type {
  TrayBehaviorSettings,
  TrayCodingCommandResult,
  TrayCommand,
  TrayRendererStatePayload,
  TrayStateSnapshot
} from '../shared/tray'

export interface WindowApi {
  platform?: NodeJS.Platform
  isE2e?: boolean
  auth?: {
    getState: () => Promise<ZipplyAuthState>
    getAvatar: () => Promise<ZipplyAvatarPayload | null>
    signIn: () => Promise<ZipplyAuthState>
    signInDevice?: () => Promise<ZipplyAuthState>
    cancelSignIn: () => void
    signOut: () => Promise<ZipplyAuthState>
    refreshProfileAndLimits: () => Promise<ZipplyAuthState>
    refreshModels: () => Promise<ZipplyAuthState>
    enterGuestMode: () => Promise<ZipplyAuthState>
    openTopUp: () => Promise<void>
    openSessionsWeb: () => Promise<void>
    onStateChanged: (callback: (state: ZipplyAuthState) => void) => () => void
  }
  provider: {
    quoteHistory?: (model: string, bytes: number) => Promise<import('../shared/modelQuote').ModelQuote | null>
    getStatus: () => Promise<ProviderStatus>
    save: (settings: ProviderSettingsInput) => Promise<ProviderStatus>
    setActiveModel?: (model: string, reasoningEffort?: string) => Promise<ProviderStatus>
    setVoiceModel?: (voiceModel: string) => Promise<ProviderStatus>
    importModels?: (baseUrl?: string, apiKey?: string, mode?: AuthMode, presetId?: ApiPresetId) => Promise<ProviderStatus>
  }
  userPrompt?: {
    get: () => Promise<UserPromptState>
    save: (content: string) => Promise<UserPromptState>
    reveal?: () => Promise<boolean>
    onChanged: (callback: (state: UserPromptState) => void) => () => void
  }
  updates?: {
    getState: () => Promise<UpdateState>
    check: () => Promise<UpdateState>
    download?: () => Promise<UpdateState>
    pause?: () => Promise<UpdateState>
    installAndRestart?: () => Promise<{ ok: boolean; error?: string }>
    setPreferences?: (patch: Partial<UpdatePreferences>) => Promise<UpdateState>
    openDownload: () => Promise<void>
    onStateChanged: (callback: (state: UpdateState) => void) => () => void
  }
  status?: {
    getState: () => Promise<AppStatusSnapshot>
    refresh: () => Promise<AppStatusSnapshot>
    onStateChanged: (callback: (state: AppStatusSnapshot) => void) => () => void
  }
  telemetry?: {
    paint?: (ms: number, fresh: boolean, approvalMs?: number) => void
    getStatus: () => Promise<TelemetryStatus>
    setEnabled: (enabled: boolean) => Promise<TelemetryStatus>
    sendBugReport: (input: BugReportInput) => Promise<{ ok: boolean; error?: string }>
  }
  debug?: {
    getStatus: () => Promise<{
      enabled: boolean
      forcedByFlag: boolean
      logDir: string
      currentLogFile: string
      totalBytes: number
      fileCount: number
    }>
    setEnabled: (enabled: boolean) => Promise<{
      enabled: boolean
      forcedByFlag: boolean
      logDir: string
      currentLogFile: string
      totalBytes: number
      fileCount: number
    }>
    openFolder: () => Promise<boolean>
    clearLogs: () => Promise<{ ok: boolean; error?: string }>
    openDevTools: () => Promise<void>
    log: (event: string, data?: unknown, level?: 'debug' | 'info' | 'warn' | 'error') => void
  }
  storage: {
    get: (key: string) => { value?: string | null; exists?: boolean; error?: boolean }
    set: (key: string, value: string | null) => { ok?: boolean; error?: boolean }
    keys: () => { keys?: string[]; error?: boolean }
  }
  secrets: {
    get: (key: string) => { value?: string; error?: string }
    set: (key: string, value: string) => { ok?: boolean; error?: string }
  }
  minimize: () => void
  maximize: () => void
  close: () => void
  setInterfaceScale?: (scale: InterfaceScale) => void
  zoomIn?: () => void
  zoomOut?: () => void
  resetZoom?: () => void
  getZoom?: () => number
  agent: {
    chat: (history: any[], settings: any, requestId: string, agentId?: string, sessionId?: string, scheduledTaskId?: string) => void
    nextDueTask: (check: ScheduledTaskCheck) => Promise<ScheduledTask | null>
    setVisibleSession: (sessionId: string) => void
    onNotificationSound: (callback: (sound: NotificationSound) => void) => () => void
    onScheduledTasksChanged: (callback: () => void) => () => void
    steer?: (requestId: string, sessionId: string, payload: AgentSteerPayload) => void
    resume?: (sessionId: string, settings: any, requestId: string, agentId?: string, fallbackHistory?: AgentHistoryMessage[], expectedRunId?: string) => void
    getJournal?: (sessionId: string) => Promise<any>
    discardSession: (sessionId: string) => void
    cancel: (requestId: string, source?: 'stop') => void
    setAccessMode?: (accessMode: 'read-only' | 'confirm' | 'automatic' | 'unrestricted') => void
    cancelSubagent?: (requestId: string, agentId: string) => void
    approve: (requestId: string, approvalId: string, approved: boolean, trustFolder?: string, remember?: boolean) => void
    answer: (requestId: string, questionId: string, answer: QuestionAnswer) => void
    generateTitle: (userMessage: string, settings?: any) => Promise<string | null>
    polishVoiceText?: (rawText: string) => Promise<string | null>
    onEvent: (callback: (event: AgentEvent) => void) => () => void
    removeListeners: () => void
  }
  workspace: {
    listFiles: (folderPath: string, relativePath: string) => Promise<import('../shared/workspaceFiles').WorkspaceFilesResult<import('../shared/workspaceFiles').WorkspaceFileEntry[]>>
    readText: (folderPath: string, relativePath: string) => Promise<import('../shared/workspaceFiles').WorkspaceFilesResult<string>>
    readPreview?: (folderPath: string, relativePath: string) => Promise<import('../shared/workspaceFiles').WorkspaceFilesResult<import('../shared/workspaceFiles').WorkspaceFilePreview>>
    querySqlite?: (
      folderPath: string,
      relativePath: string,
      query: import('../shared/workspaceFiles').SqliteQueryRequest
    ) => Promise<import('../shared/workspaceFiles').WorkspaceFilesResult<import('../shared/workspaceFiles').SqliteQueryResult>>
    querySpreadsheet?: (
      folderPath: string,
      relativePath: string,
      query: import('../shared/workspaceFiles').SpreadsheetQueryRequest
    ) => Promise<import('../shared/workspaceFiles').WorkspaceFilesResult<import('../shared/workspaceFiles').SpreadsheetPageData>>
    readArchiveEntry?: (
      folderPath: string,
      relativePath: string,
      entryPath: string
    ) => Promise<import('../shared/workspaceFiles').WorkspaceFilesResult<import('../shared/workspaceFiles').WorkspaceFilePreview>>
    readTextChunk?: (
      folderPath: string,
      relativePath: string,
      query: import('../shared/workspaceFiles').TextChunkQueryRequest
    ) => Promise<import('../shared/workspaceFiles').WorkspaceFilesResult<import('../shared/workspaceFiles').TextChunkQueryResult>>
    pickAndOpenExternalFile?: () => Promise<{ data?: import('../shared/workspaceFiles').ExternalFileTarget; canceled?: boolean; error?: string }>
    readExternalPreview?: (
      token: string
    ) => Promise<import('../shared/workspaceFiles').WorkspaceFilesResult<import('../shared/workspaceFiles').WorkspaceFilePreview>>
    queryExternalSpreadsheet?: (
      token: string,
      query: import('../shared/workspaceFiles').SpreadsheetQueryRequest
    ) => Promise<import('../shared/workspaceFiles').WorkspaceFilesResult<import('../shared/workspaceFiles').SpreadsheetPageData>>
    queryExternalSqlite?: (
      token: string,
      query: import('../shared/workspaceFiles').SqliteQueryRequest
    ) => Promise<import('../shared/workspaceFiles').WorkspaceFilesResult<import('../shared/workspaceFiles').SqliteQueryResult>>
    readExternalArchiveEntry?: (
      token: string,
      entryPath: string
    ) => Promise<import('../shared/workspaceFiles').WorkspaceFilesResult<import('../shared/workspaceFiles').WorkspaceFilePreview>>
    readExternalTextChunk?: (
      token: string,
      query: import('../shared/workspaceFiles').TextChunkQueryRequest
    ) => Promise<import('../shared/workspaceFiles').WorkspaceFilesResult<import('../shared/workspaceFiles').TextChunkQueryResult>>
    openExternalToken?: (
      token: string
    ) => Promise<import('../shared/workspaceFiles').WorkspaceFilesResult<{ opened: boolean; revealed?: boolean }>>
    revealExternalToken?: (
      token: string
    ) => Promise<import('../shared/workspaceFiles').WorkspaceFilesResult<boolean>>
    revealFile?: (folderPath: string, relativePath: string) => Promise<import('../shared/workspaceFiles').WorkspaceFilesResult<boolean>>
    writeText: (folderPath: string, relativePath: string, expected: string, content: string, sessionId?: string) => Promise<import('../shared/workspaceFiles').WorkspaceTextWriteResult>
    createFile?: (folderPath: string, relativePath: string, content?: string) => Promise<import('../shared/workspaceFiles').WorkspaceFilesResult<string>>
    createDir?: (folderPath: string, relativePath: string) => Promise<import('../shared/workspaceFiles').WorkspaceFilesResult<string>>
    renameEntry?: (folderPath: string, oldRelativePath: string, newRelativePath: string) => Promise<import('../shared/workspaceFiles').WorkspaceFilesResult<string>>
    deleteEntry?: (folderPath: string, relativePath: string) => Promise<import('../shared/workspaceFiles').WorkspaceFilesResult<boolean>>
    diagnostics: (folderPath: string, relativePath: string, runServer?: boolean, sourceText?: string) => Promise<import('../shared/workspaceFiles').WorkspaceFilesResult<import('../shared/workspaceFiles').WorkspaceDiagnostics>>
    cancelDiagnostics: () => void
    exportArchive: (sessions: any[]) => Promise<{ bytes?: Uint8Array; error?: string }>
    importArchive: (bytes: Uint8Array) => Promise<{ sessions?: any[]; error?: string }>
    saveDocument: (folderPath: string, name: string, bytes: Uint8Array) => Promise<{ attachment?: { name: string; path: string }; error?: string }>
    saveImage: (folderPath: string, name: string, bytes: Uint8Array) => Promise<{ attachment?: { name: string; path: string }; error?: string }>
    readImage: (folderPath: string, imagePath: string) => Promise<{ dataUrl?: string; error?: string }>
    availableDraftAttachments?: (folderPath: string, paths: string[]) => Promise<string[]>
    recognizePdfPage?: (bytes: Uint8Array, language: string) => Promise<import('../shared/workspaceFiles').WorkspaceFilesResult<string>>
    saveAttachment?: (folderPath: string, name: string, bytes: Uint8Array) => Promise<{ attachment?: ChatAttachment; error?: string; warning?: string }>
    deleteAttachment?: (folderPath: string, relativePath: string) => Promise<{ deleted?: boolean; error?: string }>
    readAttachmentBytes?: (folderPath: string, relativePath: string) => Promise<{ bytes?: Uint8Array; mime?: string; error?: string }>
    openAttachment?: (folderPath: string, relativePath: string, mode?: 'open' | 'reveal') => Promise<{ opened?: boolean; revealed?: boolean; error?: string }>
    writeClipboardText?: (text: string) => Promise<{ ok: boolean; error?: string }>
    readClipboardText?: () => Promise<{ text: string; error?: string }>
    readClipboardFiles?: () => Promise<{ files?: Array<{ name: string; bytes: Uint8Array; mime?: string }>; error?: string }>
    initializeSessions?: (legacy?: string | null) => Promise<{ sessions: PersistedChatSession[]; errors: string[] }>
    initializeSessionSummaries?: (legacy?: string | null) => Promise<{ sessions: ChatSessionSummary[]; errors: string[] }>
    readSession?: (id: string) => Promise<PersistedChatSession | null>
    loadSessions?: () => { sessions: PersistedChatSession[]; errors: string[] }
    defaultDir: string
    defaultProjectsDir?: string
    create: (
      sessionId: string,
      title?: string,
      customPath?: string
    ) => Promise<{ success: boolean; folderPath?: string; error?: string }>
    createProject?: (
      name: string,
      parentPath?: string
    ) => Promise<{ success: boolean; folderPath?: string; name?: string; error?: string }>
    saveSession: (session: PersistedChatSession) => Promise<{ success: boolean; error?: string }>
    deleteSession: (sessionId: string) => Promise<{ success: boolean; error?: string }>
    selectFolder: () => Promise<string | null>
    openFolder: (folderPath: string) => Promise<{ success: boolean; error?: string }>
    getDefaultDir: () => Promise<string>
    watch?: (folderPath: string) => void
    unwatch?: (folderPath: string) => void
    onUpdated?: (callback: (payload: { folderPath: string; mode?: 'live' | 'polling' | 'offline' }) => void) => () => void
  }
  terminal?: {
    detectShells?: (refresh?: boolean) => Promise<DetectedShellInfo[]>
    list: (sessionId: string, workspace?: string) => Promise<TerminalSessionSummary[]>
    getAiLog?: (sessionId: string, workspace?: string) => Promise<string>
    create: (
      sessionId: string,
      workspace?: string,
      cols?: number,
      rows?: number,
      shell?: TerminalShellPreference,
      launchOptions?: TerminalLaunchOptions
    ) => Promise<TerminalSessionSnapshot>
    attach: (sessionId: string, terminalId: string, workspace?: string) => Promise<TerminalSessionSnapshot>
    write: (sessionId: string, terminalId: string, chars: string, workspace?: string) => void
    resize: (sessionId: string, terminalId: string, cols: number, rows: number, workspace?: string) => void
    signal: (sessionId: string, terminalId: string, signal: 'SIGINT' | 'SIGKILL', workspace?: string) => Promise<{ ok: boolean }>
    close: (sessionId: string, terminalId: string, workspace?: string) => Promise<{ ok: boolean }>
    onEvent: (callback: (payload: { sessionId: string; workspace: string; event: TerminalEvent }) => void) => () => void
  }
  changes?: {
    getSummary: (sessionId: string, folderPath: string, includeNoise?: boolean) => Promise<WorkspaceChangesResult<WorkspaceChangesSummary>>
    getFileDiff: (
      sessionId: string,
      folderPath: string,
      filePath: string,
      scope: ChangeScope,
      status: ChangeStatus
    ) => Promise<WorkspaceChangesResult<WorkspaceFileDiff>>
    stage: (folderPath: string, paths: string[]) => Promise<WorkspaceChangesResult<boolean>>
    unstage: (folderPath: string, paths: string[]) => Promise<WorkspaceChangesResult<boolean>>
    discard: (
      sessionId: string,
      folderPath: string,
      filePath: string,
      scope: ChangeScope,
      status: ChangeStatus
    ) => Promise<WorkspaceChangesResult<boolean>>
    discardAll?: (
      sessionId: string,
      folderPath: string,
      onlyChatTouched?: boolean
    ) => Promise<WorkspaceChangesResult<{ discarded: number }>>
    revertHunk: (
      sessionId: string,
      folderPath: string,
      filePath: string,
      scope: ChangeScope,
      hunkIndex: number
    ) => Promise<WorkspaceChangesResult<boolean>>
    commit: (folderPath: string, message: string) => Promise<WorkspaceChangesResult<{ sha: string }>>
    initRepo: (folderPath: string) => Promise<WorkspaceChangesResult<boolean>>
    previewCheckpoint?: (
      sessionId: string,
      folderPath: string,
      checkpointId: string
    ) => Promise<WorkspaceChangesResult<CheckpointPreview>>
    restoreCheckpoint?: (
      sessionId: string,
      folderPath: string,
      checkpointId: string,
      token: string
    ) => Promise<WorkspaceChangesResult<CheckpointRestoreResult>>
    watch: (folderPath: string) => void
    unwatch: (folderPath: string) => void
    onUpdated: (callback: (payload: { folderPath: string }) => void) => () => void
  }
  voice?: {
    sendWakeWord: (payload: WakeWordDetectionEvent) => void
    warmup?: () => Promise<{ ready: boolean; installed?: boolean }>
    listSttModels?: () => Promise<LocalSttModelStatus[]>
    downloadSttModel?: (modelId: string) => Promise<LocalSttModelStatus[]>
    deleteSttModel?: (modelId: string) => Promise<LocalSttModelStatus[]>
    onSttDownloadProgress?: (callback: (progress: LocalSttDownloadProgress) => void) => () => void
    transcribe?: (payload: VoiceTranscribeRequest) => Promise<VoiceTranscribeResult>
    startTurn?: (payload: VoiceTurnStartRequest) => Promise<{ ok: true; turnId: string }>
    cancelTurn?: (turnId: string) => void
    onTurnEvent?: (callback: (event: VoiceTurnEvent) => void) => () => void
    onTtsChunk?: (callback: (chunk: VoiceTtsChunkEvent) => void) => () => void
    sendOverlayState?: (payload: VoiceOverlayStatePayload) => void
    getSpeakerModelStatus?: () => Promise<SpeakerModelStatus>
    downloadSpeakerModel?: () => Promise<SpeakerModelStatus>
    onSpeakerDownloadProgress?: (callback: (progress: SpeakerModelDownloadProgress) => void) => () => void
    readSpeakerModelBytes?: () => Promise<Uint8Array | null>
    checkContextGate?: (payload: VoiceContextGateRequest) => Promise<VoiceContextGateResult>
  }
  tray?: {
    getSettings: () => Promise<TrayBehaviorSettings>
    syncSettings: (settings: TrayBehaviorSettings) => void
    getState: () => Promise<TrayStateSnapshot>
    syncState: (payload: TrayRendererStatePayload) => void
    sendCommandResult: (result: TrayCodingCommandResult) => void
    showWindow: () => void
    hideWindow: () => void
    quitApp: () => void
    onCommand: (callback: (command: TrayCommand) => void) => () => void
    onSettingsChanged: (callback: (settings: TrayBehaviorSettings) => void) => () => void
    onPowerResume: (callback: () => void) => () => void
  }
  mcp?: {
    list: () => Promise<McpStateSnapshot>
    saveServer: (input: McpServerUpsertInput) => Promise<McpServerPublicView>
    toggleServer: (id: string, enabled: boolean) => Promise<McpServerPublicView>
    deleteServer: (id: string) => Promise<{ ok: boolean }>
    importJson: (rawJson: string) => Promise<McpImportResult>
    testServer: (id: string) => Promise<McpServerPublicView>
  }
  telegram?: {
    getState: () => Promise<TelegramBotState>
    saveToken: (token: string) => Promise<TelegramSettingsActionResult>
    clearToken: () => Promise<TelegramSettingsActionResult>
    setEnabled: (enabled: boolean) => Promise<TelegramSettingsActionResult>
    generatePairCode: () => Promise<TelegramSettingsActionResult>
    unlinkUser: (userId: number) => Promise<TelegramSettingsActionResult>
    onStateChanged: (callback: (state: TelegramBotState) => void) => () => void
  }
}

declare global {
  interface Window {
    api: WindowApi
  }
}
