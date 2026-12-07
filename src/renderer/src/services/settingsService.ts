import { appStorage } from './appStorage'
import { isValidChatSessions } from '../../../shared/chatValidation'
import { formatByteSize } from '../../../shared/codeContext'
import {
  DEFAULT_TRAY_SETTINGS,
  normalizeTraySettings,
  type TrayBehaviorSettings
} from '../../../shared/tray'
import {
  normalizeTerminalCursorStyle,
  normalizeTerminalCwdMode,
  normalizeTerminalFontPreset,
  normalizeTerminalFontSize,
  normalizeTerminalLineHeight,
  normalizeTerminalScrollback,
  normalizeTerminalShell,
  type TerminalCursorStyle,
  type TerminalCwdMode,
  type TerminalFontPreset,
  type TerminalShellPreference
} from '../../../shared/terminal'
import { ChatSession } from '../types/chat'

import {
  getApiPreset,
  isApiPresetId,
  matchApiPresetByBaseUrl,
  type ApiPresetId
} from '../../../shared/apiPresets'
import type { AuthMode } from '../../../shared/auth'
import type {
  ApiMode,
  CustomPresetProfile,
  ProviderSettingsInput,
  ProviderStatus
} from '../../../shared/provider'
import { DEFAULT_GUEST_MODELS } from '../../../shared/models'
import {
  LEGACY_DEFAULT_SYSTEM_PROMPTS,
  MAX_USER_PROMPT_BYTES,
  USER_PROMPT_FILENAME,
  countUtf8Bytes,
  type UserPromptState
} from '../../../shared/userPrompt'

export type AccessMode = 'read-only' | 'confirm' | 'automatic' | 'unrestricted'
export type { TerminalShellPreference }

export interface AppSettings extends TrayBehaviorSettings {
  systemPrompt: string
  accessMode: AccessMode
  trustedFolders: string[]
  terminalShell: TerminalShellPreference
  terminalCustomShellPath: string
  terminalShellArgs: string
  terminalLoadProfile: boolean
  terminalCwdMode: TerminalCwdMode
  terminalFontPreset: TerminalFontPreset
  terminalFontSize: number
  terminalLineHeight: number
  terminalCursorStyle: TerminalCursorStyle
  terminalCursorBlink: boolean
  terminalScrollback: number
  terminalCopyOnSelect: boolean
  autoTitle: boolean
  developerMode: boolean
}

export const SETTINGS_CHANGED_EVENT = 'zipply:settings-changed'
export const PROVIDER_CHANGED_EVENT = 'zipply:provider-changed'
const ROUTER_FALLBACK_KEY = 'zipply_router_settings_v2'
const LOCAL_SECRET_PREFIX = 'zipply_router_local_key_'

const SETTINGS_KEY = 'zipply_app_settings_v1'

export const DEFAULT_AGENT_INSTRUCTION = ''

function normalizeTrustedFolders(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      result.push(trimmed)
    }
  }
  return result
}

const DEFAULT_SETTINGS: AppSettings = {
  systemPrompt: DEFAULT_AGENT_INSTRUCTION,
  accessMode: 'confirm',
  trustedFolders: [],
  terminalShell: 'auto',
  terminalCustomShellPath: '',
  terminalShellArgs: '',
  terminalLoadProfile: true,
  terminalCwdMode: 'workspace',
  terminalFontPreset: 'cascadia',
  terminalFontSize: 12,
  terminalLineHeight: 1.35,
  terminalCursorStyle: 'bar',
  terminalCursorBlink: true,
  terminalScrollback: 3000,
  terminalCopyOnSelect: false,
  autoTitle: true,
  developerMode: false,
  ...DEFAULT_TRAY_SETTINGS
}

export function loadSettings(): AppSettings {
  try {
    const raw = appStorage.getItem(SETTINGS_KEY)
    const parsed = raw ? JSON.parse(raw) : {}
    return {
      systemPrompt: typeof parsed.systemPrompt === 'string' && !LEGACY_DEFAULT_SYSTEM_PROMPTS.has(parsed.systemPrompt)
        ? parsed.systemPrompt : DEFAULT_SETTINGS.systemPrompt,
      accessMode: ['read-only', 'confirm', 'automatic', 'unrestricted'].includes(parsed.accessMode) ? parsed.accessMode : 'confirm',
      trustedFolders: normalizeTrustedFolders(parsed.trustedFolders),
      terminalShell: normalizeTerminalShell(parsed.terminalShell),
      terminalCustomShellPath: typeof parsed.terminalCustomShellPath === 'string' ? parsed.terminalCustomShellPath.trim() : '',
      terminalShellArgs: typeof parsed.terminalShellArgs === 'string' ? parsed.terminalShellArgs : '',
      terminalLoadProfile: typeof parsed.terminalLoadProfile === 'boolean' ? parsed.terminalLoadProfile : DEFAULT_SETTINGS.terminalLoadProfile,
      terminalCwdMode: normalizeTerminalCwdMode(parsed.terminalCwdMode),
      terminalFontPreset: normalizeTerminalFontPreset(parsed.terminalFontPreset),
      terminalFontSize: normalizeTerminalFontSize(parsed.terminalFontSize),
      terminalLineHeight: normalizeTerminalLineHeight(parsed.terminalLineHeight),
      terminalCursorStyle: normalizeTerminalCursorStyle(parsed.terminalCursorStyle),
      terminalCursorBlink: typeof parsed.terminalCursorBlink === 'boolean' ? parsed.terminalCursorBlink : DEFAULT_SETTINGS.terminalCursorBlink,
      terminalScrollback: normalizeTerminalScrollback(parsed.terminalScrollback),
      terminalCopyOnSelect: parsed.terminalCopyOnSelect === true,
      autoTitle: typeof parsed.autoTitle === 'boolean' ? parsed.autoTitle : DEFAULT_SETTINGS.autoTitle,
      developerMode: parsed.developerMode === true,
      ...normalizeTraySettings(parsed)
    }
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

export function toChatConfig(settings: AppSettings, workspacePath?: string) {
  return {
    systemPrompt: settings.systemPrompt,
    accessMode: settings.accessMode,
    trustedFolders: normalizeTrustedFolders(settings.trustedFolders),
    terminalShell: normalizeTerminalShell(settings.terminalShell),
    workspacePath: (workspacePath || '').trim(),
    stream: true
  }
}

export function addTrustedFolder(folder: string): string[] {
  const trimmed = folder.trim()
  if (!trimmed) return loadSettings().trustedFolders
  const current = loadSettings()
  const next = normalizeTrustedFolders([...current.trustedFolders, trimmed])
  saveSettings({ ...current, trustedFolders: next })
  return next
}

export function removeTrustedFolder(folder: string): string[] {
  const key = folder.trim().toLowerCase()
  const current = loadSettings()
  const next = current.trustedFolders.filter(item => item.trim().toLowerCase() !== key)
  saveSettings({ ...current, trustedFolders: next })
  return next
}

export function saveSettings(settings: AppSettings): boolean {
  try {
    const cleanSettings: AppSettings = {
      systemPrompt: settings.systemPrompt,
      accessMode: ['read-only', 'confirm', 'automatic', 'unrestricted'].includes(settings.accessMode) ? settings.accessMode : 'confirm',
      trustedFolders: normalizeTrustedFolders(settings.trustedFolders),
      terminalShell: normalizeTerminalShell(settings.terminalShell),
      terminalCustomShellPath: typeof settings.terminalCustomShellPath === 'string' ? settings.terminalCustomShellPath.trim() : '',
      terminalShellArgs: typeof settings.terminalShellArgs === 'string' ? settings.terminalShellArgs : '',
      terminalLoadProfile: settings.terminalLoadProfile !== false,
      terminalCwdMode: normalizeTerminalCwdMode(settings.terminalCwdMode),
      terminalFontPreset: normalizeTerminalFontPreset(settings.terminalFontPreset),
      terminalFontSize: normalizeTerminalFontSize(settings.terminalFontSize),
      terminalLineHeight: normalizeTerminalLineHeight(settings.terminalLineHeight),
      terminalCursorStyle: normalizeTerminalCursorStyle(settings.terminalCursorStyle),
      terminalCursorBlink: settings.terminalCursorBlink !== false,
      terminalScrollback: normalizeTerminalScrollback(settings.terminalScrollback),
      terminalCopyOnSelect: settings.terminalCopyOnSelect === true,
      autoTitle: settings.autoTitle !== false,
      developerMode: settings.developerMode === true,
      ...normalizeTraySettings(settings)
    }
    appStorage.setItem(SETTINGS_KEY, JSON.stringify(cleanSettings))
    if (typeof window !== 'undefined') {
      window.api?.agent?.setAccessMode?.(cleanSettings.accessMode)
      void window.api?.debug?.setEnabled?.(cleanSettings.developerMode).catch(() => {})
      window.api?.tray?.syncSettings?.({
        closeToTray: cleanSettings.closeToTray,
        minimizeToTray: cleanSettings.minimizeToTray,
        backgroundVoiceEnabled: cleanSettings.backgroundVoiceEnabled,
        agentTrayNotifications: cleanSettings.agentTrayNotifications,
        launchAtStartup: cleanSettings.launchAtStartup
      })
    }
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(SETTINGS_CHANGED_EVENT, { detail: cleanSettings }))
    }
    return true
  } catch (error) {
    console.error('Failed to save settings:', error)
    return false
  }
}

export function resetAppSettings(): AppSettings {
  const defaults: AppSettings = { ...DEFAULT_SETTINGS }
  saveSettings(defaults)
  return defaults
}

let cachedUserPromptPath = ''

function normalizeComparablePath(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  return /^[a-zA-Z]:\//.test(trimmed) ? trimmed.toLowerCase() : trimmed
}

export function cacheUserPromptPath(filePath?: string): void {
  if (typeof filePath === 'string' && filePath.trim()) {
    cachedUserPromptPath = filePath.trim()
  }
}

export function getCachedUserPromptPath(): string {
  return cachedUserPromptPath
}

export function isUserPromptFilePath(rawPath: string): boolean {
  if (!rawPath || !cachedUserPromptPath) return false
  return normalizeComparablePath(rawPath) === normalizeComparablePath(cachedUserPromptPath)
}

export async function ensureUserPromptPathLoaded(): Promise<string> {
  if (cachedUserPromptPath) return cachedUserPromptPath
  const api = typeof window !== 'undefined' ? window.api?.userPrompt : undefined
  if (!api?.get) return ''
  try {
    const state = await api.get()
    cacheUserPromptPath(state.filePath)
    return cachedUserPromptPath
  } catch {
    return ''
  }
}

export function looksLikeUserPromptFilePath(rawPath: string): boolean {
  const norm = rawPath.trim().replace(/\\/g, '/')
  return norm.toLowerCase().endsWith(`/${USER_PROMPT_FILENAME}`)
}

export async function loadUserPromptState(): Promise<UserPromptState> {
  const api = typeof window !== 'undefined' ? window.api?.userPrompt : undefined
  if (api?.get) {
    const state = await api.get()
    cacheUserPromptPath(state.filePath)
    return state
  }
  const content = loadSettings().systemPrompt
  return {
    content,
    filePath: '',
    bytes: countUtf8Bytes(content),
    maxBytes: MAX_USER_PROMPT_BYTES
  }
}

export async function saveUserPromptState(content: string): Promise<UserPromptState> {
  const api = typeof window !== 'undefined' ? window.api?.userPrompt : undefined
  if (api?.save) {
    const state = await api.save(content)
    cacheUserPromptPath(state.filePath)
    return state
  }
  const normalized = content.replace(/\r\n/g, '\n')
  const bytes = countUtf8Bytes(normalized)
  if (bytes > MAX_USER_PROMPT_BYTES) {
    throw new Error(`Личный промпт превышает лимит (${bytes} из ${MAX_USER_PROMPT_BYTES} байт). Сократите текст.`)
  }
  const current = loadSettings()
  saveSettings({ ...current, systemPrompt: normalized })
  return {
    content: normalized,
    filePath: '',
    bytes,
    maxBytes: MAX_USER_PROMPT_BYTES
  }
}

function defaultRouterStatus(): ProviderStatus {
  return {
    authMode: 'guest',
    presetId: 'custom',
    baseUrl: '',
    apiMode: 'chat_completions',
    model: DEFAULT_GUEST_MODELS.model,
    reasoningEffort: 'medium',
    reasoningByModel: {},
    fastModel: DEFAULT_GUEST_MODELS.fastModel,
    classifierModel: DEFAULT_GUEST_MODELS.classifierModel,
    embeddingModel: DEFAULT_GUEST_MODELS.embeddingModel,
    voiceModel: DEFAULT_GUEST_MODELS.voiceModel,
    hasKey: false,
    hasTavilyKey: false,
    hasFishAudioKey: false,
    fishAudioVoiceId: '',
    fishAudioEnabled: true,
    customApi: {
      presetId: 'custom',
      baseUrl: '',
      apiMode: 'chat_completions',
      model: DEFAULT_GUEST_MODELS.model,
      fastModel: DEFAULT_GUEST_MODELS.fastModel,
      classifierModel: DEFAULT_GUEST_MODELS.classifierModel,
      embeddingModel: DEFAULT_GUEST_MODELS.embeddingModel,
      hasKey: false,
      models: [],
      presetProfiles: {}
    }
  }
}

function normalizeAuthMode(value: unknown): AuthMode {
  return value === 'zipply' || value === 'unselected' ? value : 'guest'
}

function normalizeApiMode(value: unknown, presetId: ApiPresetId = 'custom'): ApiMode {
  const preset = getApiPreset(presetId)
  const candidate: ApiMode = value === 'responses'
    ? 'responses'
    : value === 'anthropic_messages'
      ? 'anthropic_messages'
      : value === 'chat_completions'
        ? 'chat_completions'
        : preset.defaultApiMode
  return preset.supportedApiModes.includes(candidate) ? candidate : preset.defaultApiMode
}

function normalizeModelField(value: unknown, fallback: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return trimmed || fallback
}

export function normalizeBaseUrl(rawUrl: unknown): string {
  const candidate = typeof rawUrl === 'string' ? rawUrl.trim().replace(/\/+$/, '') : ''
  if (!candidate) throw new Error('Укажите Base URL для OpenAI-совместимого сервера.')
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new Error('Некорректный Base URL сервера.')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Base URL должен начинаться с http:// или https://.')
  }
  return parsed.toString().replace(/\/+$/, '')
}

export function loadLocalRouterStatus(): ProviderStatus {
  const defaults = defaultRouterStatus()
  try {
    const raw = appStorage.getItem(ROUTER_FALLBACK_KEY)
    const parsed = raw ? (JSON.parse(raw) as Partial<ProviderStatus>) : {}
    const authMode = normalizeAuthMode(parsed.authMode)
    const baseUrl = typeof parsed.baseUrl === 'string' && parsed.baseUrl.trim() ? parsed.baseUrl.trim().replace(/\/+$/, '') : ''
    const presetId: ApiPresetId = isApiPresetId(parsed.presetId) ? parsed.presetId : matchApiPresetByBaseUrl(baseUrl)
    const preset = getApiPreset(presetId)
    const hasStoredSecret = Boolean(appStorage.getItem(`${LOCAL_SECRET_PREFIX}${presetId}`) || (presetId === 'custom' && appStorage.getItem(`${LOCAL_SECRET_PREFIX}guest`)))
    const hasTavily = Boolean(appStorage.getItem(`${LOCAL_SECRET_PREFIX}tavily`))
    const hasFishAudio = Boolean(appStorage.getItem(`${LOCAL_SECRET_PREFIX}fish_audio`))
    const model = normalizeModelField(parsed.model, preset.defaultModels.model)
    const reasoningByModel = parsed.reasoningByModel && typeof parsed.reasoningByModel === 'object' ? parsed.reasoningByModel : {}
    const presetProfiles: Partial<Record<ApiPresetId, CustomPresetProfile>> =
      parsed.customApi?.presetProfiles && typeof parsed.customApi.presetProfiles === 'object'
        ? { ...parsed.customApi.presetProfiles }
        : {}
    const apiMode = normalizeApiMode(parsed.apiMode, presetId)
    const fastModel = normalizeModelField(parsed.fastModel, preset.defaultModels.fastModel)
    const classifierModel = normalizeModelField(parsed.classifierModel, preset.defaultModels.classifierModel)
    const embeddingModel = preset.supportsEmbeddings
      ? normalizeModelField(parsed.embeddingModel, preset.defaultModels.embeddingModel)
      : (typeof parsed.embeddingModel === 'string' ? parsed.embeddingModel.trim() : '')
    const hasKey = hasStoredSecret || Boolean(parsed.hasKey)
    if (!presetProfiles[presetId] && (baseUrl || hasKey)) {
      presetProfiles[presetId] = {
        baseUrl: baseUrl || preset.baseUrl,
        apiMode,
        model,
        fastModel,
        classifierModel,
        embeddingModel,
        hasKey,
        models: []
      }
    }
    return {
      authMode,
      presetId,
      baseUrl: baseUrl || preset.baseUrl,
      apiMode,
      model,
      reasoningEffort: reasoningByModel[model] || parsed.reasoningEffort || 'medium',
      reasoningByModel,
      fastModel,
      classifierModel,
      embeddingModel,
      voiceModel: normalizeModelField(parsed.voiceModel, defaults.voiceModel),
      hasKey,
      hasTavilyKey: hasTavily || Boolean(parsed.hasTavilyKey),
      hasFishAudioKey: hasFishAudio || Boolean(parsed.hasFishAudioKey),
      fishAudioVoiceId: typeof parsed.fishAudioVoiceId === 'string' ? parsed.fishAudioVoiceId.trim() : '',
      fishAudioEnabled: parsed.fishAudioEnabled !== false,
      customApi: {
        presetId,
        baseUrl: baseUrl || preset.baseUrl,
        apiMode,
        model,
        fastModel,
        classifierModel,
        embeddingModel,
        hasKey,
        models: [],
        presetProfiles
      }
    }
  } catch {
    return defaults
  }
}

export async function loadRouterStatus(): Promise<ProviderStatus> {
  const api = typeof window !== 'undefined' ? window.api?.provider : undefined
  if (api?.getStatus) return api.getStatus()
  return loadLocalRouterStatus()
}

function emitProviderChanged(status: ProviderStatus): ProviderStatus {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent(PROVIDER_CHANGED_EVENT, { detail: status }))
  }
  return status
}

export async function saveRouterSettings(input: ProviderSettingsInput): Promise<ProviderStatus> {
  const api = typeof window !== 'undefined' ? window.api?.provider : undefined
  if (api?.save) {
    return emitProviderChanged(await api.save(input))
  }

  const authMode = normalizeAuthMode(input.authMode)
  const prevLocal = loadLocalRouterStatus()
  const candidatePreset: ApiPresetId = isApiPresetId(input.presetId)
    ? input.presetId
    : (input.baseUrl?.trim() ? matchApiPresetByBaseUrl(input.baseUrl) : (prevLocal.presetId ?? 'custom'))
  const candidateDef = getApiPreset(candidatePreset)
  const rawBaseUrl = input.baseUrl !== undefined
    ? input.baseUrl
    : (candidatePreset !== 'custom' ? candidateDef.baseUrl : prevLocal.baseUrl)
  const baseUrl = rawBaseUrl?.trim() ? normalizeBaseUrl(rawBaseUrl) : ''
  const presetId: ApiPresetId = candidatePreset !== 'custom' && baseUrl && matchApiPresetByBaseUrl(baseUrl) !== candidatePreset
    ? matchApiPresetByBaseUrl(baseUrl)
    : candidatePreset
  const preset = getApiPreset(presetId)
  const prevProfile = prevLocal.customApi?.presetProfiles?.[presetId]
  const apiMode = normalizeApiMode(input.apiMode ?? prevProfile?.apiMode, presetId)
  const model = normalizeModelField(input.model, '')
  const fastModel = normalizeModelField(input.fastModel, prevProfile?.fastModel || preset.defaultModels.fastModel)
  const classifierModel = normalizeModelField(input.classifierModel, prevProfile?.classifierModel || preset.defaultModels.classifierModel)
  const embeddingModel = preset.supportsEmbeddings
    ? normalizeModelField(input.embeddingModel, prevProfile?.embeddingModel || preset.defaultModels.embeddingModel)
    : (typeof input.embeddingModel === 'string' ? input.embeddingModel.trim() : '')
  const voiceModel = normalizeModelField(input.voiceModel, prevLocal.voiceModel)

  if (!model) throw new Error('Укажите ID основной текстовой модели.')
  for (const id of [model, fastModel, classifierModel, ...(embeddingModel ? [embeddingModel] : []), voiceModel]) {
    if (!/^[!-~]{1,256}$/.test(id)) {
      throw new Error(`Некорректный ID модели: ${id}`)
    }
  }

  const trimmedKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
  if (trimmedKey) appStorage.setItem(`${LOCAL_SECRET_PREFIX}${presetId}`, 'configured')
  const trimmedTavily = typeof input.tavilyApiKey === 'string' ? input.tavilyApiKey.trim() : ''
  if (trimmedTavily) appStorage.setItem(`${LOCAL_SECRET_PREFIX}tavily`, 'configured')
  const trimmedFishAudio = typeof input.fishAudioApiKey === 'string' ? input.fishAudioApiKey.trim() : ''
  if (trimmedFishAudio) appStorage.setItem(`${LOCAL_SECRET_PREFIX}fish_audio`, 'configured')

  const reasoningByModel = { ...prevLocal.reasoningByModel }
  const nextEffort = typeof input.reasoningEffort === 'string' && input.reasoningEffort.trim()
    ? input.reasoningEffort.trim()
    : (reasoningByModel[model] || 'medium')
  reasoningByModel[model] = nextEffort

  const hasKey = Boolean(
    trimmedKey ||
    appStorage.getItem(`${LOCAL_SECRET_PREFIX}${presetId}`) ||
    (presetId === 'custom' && appStorage.getItem(`${LOCAL_SECRET_PREFIX}guest`))
  )
  const nextProfiles: Partial<Record<ApiPresetId, CustomPresetProfile>> = {
    ...(prevLocal.customApi?.presetProfiles ?? {}),
    [presetId]: {
      baseUrl,
      apiMode,
      model,
      fastModel,
      classifierModel,
      embeddingModel,
      hasKey,
      models: prevProfile?.models ?? []
    }
  }

  const next: ProviderStatus = {
    authMode,
    presetId,
    baseUrl,
    apiMode,
    model,
    reasoningEffort: nextEffort,
    reasoningByModel,
    fastModel,
    classifierModel,
    embeddingModel,
    voiceModel,
    hasKey,
    hasTavilyKey: Boolean(trimmedTavily || appStorage.getItem(`${LOCAL_SECRET_PREFIX}tavily`)),
    hasFishAudioKey: Boolean(trimmedFishAudio || appStorage.getItem(`${LOCAL_SECRET_PREFIX}fish_audio`)),
    fishAudioVoiceId: typeof input.fishAudioVoiceId === 'string' ? input.fishAudioVoiceId.trim() : (prevLocal.fishAudioVoiceId ?? ''),
    fishAudioEnabled: typeof input.fishAudioEnabled === 'boolean' ? input.fishAudioEnabled : (prevLocal.fishAudioEnabled !== false),
    customApi: {
      presetId,
      baseUrl,
      apiMode,
      model,
      fastModel,
      classifierModel,
      embeddingModel,
      hasKey,
      models: prevProfile?.models ?? [],
      presetProfiles: nextProfiles
    }
  }
  appStorage.setItem(ROUTER_FALLBACK_KEY, JSON.stringify(next))
  return emitProviderChanged(next)
}

export async function saveActiveModel(model: string, reasoningEffort?: string): Promise<ProviderStatus> {
  const api = typeof window !== 'undefined' ? window.api?.provider : undefined
  if (api?.setActiveModel) {
    return emitProviderChanged(await api.setActiveModel(model, reasoningEffort))
  }
  const prev = loadLocalRouterStatus()
  return saveRouterSettings({
    ...prev,
    model,
    ...(reasoningEffort ? { reasoningEffort } : {})
  })
}

export async function saveVoiceModel(voiceModel: string): Promise<ProviderStatus> {
  const api = typeof window !== 'undefined' ? window.api?.provider : undefined
  if (api?.setVoiceModel) {
    return emitProviderChanged(await api.setVoiceModel(voiceModel))
  }
  const prev = loadLocalRouterStatus()
  return saveRouterSettings({ ...prev, voiceModel })
}

export async function importRouterModels(
  baseUrl?: string,
  apiKey?: string,
  mode?: AuthMode,
  presetId?: ApiPresetId
): Promise<ProviderStatus> {
  const api = typeof window !== 'undefined' ? window.api?.provider : undefined
  if (api?.importModels) {
    return emitProviderChanged(await api.importModels(baseUrl, apiKey, mode, presetId))
  }
  return loadLocalRouterStatus()
}

export function calculateAppStorageBytes(): number {
  try {
    let totalBytes = 0
    for (const key of appStorage.keys()) {
      totalBytes += ((appStorage.getItem(key)?.length || 0) + key.length) * 2
    }
    return totalBytes
  } catch {
    return 0
  }
}

export function calculateStorageSize(extraBytes = 0): string {
  return formatByteSize(calculateAppStorageBytes() + Math.max(0, extraBytes))
}

export function exportChatsToJson(sessions: ChatSession[]): void {
  const data = JSON.stringify(sessions, null, 2)
  const blob = new Blob([data], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `zipply-chats-${new Date().toISOString().slice(0, 10)}.json`
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

export function importChatsFromJson(file: File): Promise<ChatSession[]> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = (e) => {
      try {
        const parsed = JSON.parse(e.target?.result as string)
        const valid = isValidChatSessions(parsed)
        if (valid) {
          resolve(parsed as ChatSession[])
        } else {
          reject(new Error('Неверный формат чатов или идентификаторов. Существующая история не изменена.'))
        }
      } catch (err) {
        reject(err)
      }
    }
    reader.onerror = () => reject(new Error('Ошибка чтения файла'))
    reader.readAsText(file)
  })
}
