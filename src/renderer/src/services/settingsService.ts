import { appStorage } from './appStorage'
import { isValidChatSessions } from '../../../shared/chatValidation'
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

import type {
  ApiMode,
  ProviderSettingsInput,
  ProviderStatus,
  RouterKind,
  VoiceProviderKind
} from '../../../shared/provider'
import { DEFAULT_ROUTER_MODELS } from '../../../shared/models'

export type AccessMode = 'read-only' | 'confirm' | 'automatic' | 'unrestricted'
export type { TerminalShellPreference }

export interface AppSettings {
  systemPrompt: string
  accessMode: AccessMode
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
export const OPENROUTER_DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1'
const ROUTER_FALLBACK_KEY = 'zipply_router_settings_v1'
const LOCAL_SECRET_PREFIX = 'zipply_router_local_key_'

const SETTINGS_KEY = 'zipply_app_settings_v1'

export const DEFAULT_AGENT_INSTRUCTION = 'Отвечай сверхкратко и строго по делу — без приветствий, воды и лишних вступлений.'

const DEFAULT_SETTINGS: AppSettings = {
  systemPrompt: DEFAULT_AGENT_INSTRUCTION,
  accessMode: 'confirm',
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
  developerMode: false
}

export function loadSettings(): AppSettings {
  try {
    const raw = appStorage.getItem(SETTINGS_KEY)
    const parsed = raw ? JSON.parse(raw) : {}
    const legacyPrompts = new Set([
      'Ты первоклассный ИИ-разработчик и ассистент. Отвечай предельно кратко, емко и по существу, без лишней воды и пустых вступлений. В задачах с кодом действуй напрямую через инструменты.',
      'Помогай с вопросами, исследованиями и разработкой. Подбирай глубину ответа под задачу и честно сообщай о проверках и ограничениях.'
    ])
    return {
      systemPrompt: typeof parsed.systemPrompt === 'string' && !legacyPrompts.has(parsed.systemPrompt)
        ? parsed.systemPrompt : DEFAULT_SETTINGS.systemPrompt,
      accessMode: ['read-only', 'confirm', 'automatic', 'unrestricted'].includes(parsed.accessMode) ? parsed.accessMode : 'confirm',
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
      developerMode: parsed.developerMode === true
    }
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

export function toChatConfig(settings: AppSettings, workspacePath?: string) {
  return {
    systemPrompt: settings.systemPrompt,
    accessMode: settings.accessMode,
    terminalShell: normalizeTerminalShell(settings.terminalShell),
    workspacePath: (workspacePath || '').trim(),
    stream: true
  }
}

export function saveSettings(settings: AppSettings): boolean {
  try {
    const cleanSettings: AppSettings = {
      systemPrompt: settings.systemPrompt,
      accessMode: ['read-only', 'confirm', 'automatic', 'unrestricted'].includes(settings.accessMode) ? settings.accessMode : 'confirm',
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
      developerMode: settings.developerMode === true
    }
    appStorage.setItem(SETTINGS_KEY, JSON.stringify(cleanSettings))
    if (typeof window !== 'undefined') {
      void window.api?.debug?.setEnabled?.(cleanSettings.developerMode).catch(() => {})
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

function defaultRouterStatus(): ProviderStatus {
  return {
    router: 'openrouter',
    baseUrl: OPENROUTER_DEFAULT_BASE_URL,
    apiMode: 'chat_completions',
    model: DEFAULT_ROUTER_MODELS.model,
    fastModel: DEFAULT_ROUTER_MODELS.fastModel,
    classifierModel: DEFAULT_ROUTER_MODELS.classifierModel,
    embeddingModel: DEFAULT_ROUTER_MODELS.embeddingModel,
    voiceProvider: 'local',
    voiceModel: DEFAULT_ROUTER_MODELS.voiceModel,
    hasKey: false,
    hasTavilyKey: false,
    hasFishAudioKey: false,
    fishAudioVoiceId: '',
    fishAudioEnabled: true
  }
}

function normalizeRouterKind(value: unknown): RouterKind {
  return value === 'custom' ? 'custom' : 'openrouter'
}

function normalizeApiMode(value: unknown): ApiMode {
  return value === 'responses' ? 'responses' : 'chat_completions'
}

function normalizeModelField(value: unknown, fallback: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return trimmed || fallback
}

export function normalizeBaseUrl(router: RouterKind, rawUrl: unknown): string {
  if (router === 'openrouter') return OPENROUTER_DEFAULT_BASE_URL
  const candidate = typeof rawUrl === 'string' ? rawUrl.trim().replace(/\/+$/, '') : ''
  if (!candidate) throw new Error('Укажите Base URL для OpenAI-совместимого роутера.')
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new Error('Некорректный Base URL роутера.')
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
    const router = normalizeRouterKind(parsed.router)
    const baseUrl = router === 'openrouter'
      ? OPENROUTER_DEFAULT_BASE_URL
      : (typeof parsed.baseUrl === 'string' && parsed.baseUrl.trim() ? parsed.baseUrl.trim().replace(/\/+$/, '') : '')
    const hasStoredSecret = Boolean(appStorage.getItem(`${LOCAL_SECRET_PREFIX}${router}`))
    const hasTavily = Boolean(appStorage.getItem(`${LOCAL_SECRET_PREFIX}tavily`))
    const hasFishAudio = Boolean(appStorage.getItem(`${LOCAL_SECRET_PREFIX}fish_audio`))
    return {
      router,
      baseUrl,
      apiMode: normalizeApiMode(parsed.apiMode),
      model: normalizeModelField(parsed.model, defaults.model),
      fastModel: normalizeModelField(parsed.fastModel, defaults.fastModel),
      classifierModel: normalizeModelField(parsed.classifierModel, defaults.classifierModel),
      embeddingModel: normalizeModelField(parsed.embeddingModel, defaults.embeddingModel),
      voiceProvider: parsed.voiceProvider === 'router' ? 'router' : 'local',
      voiceModel: normalizeModelField(parsed.voiceModel, defaults.voiceModel),
      hasKey: hasStoredSecret || Boolean(parsed.hasKey),
      hasTavilyKey: hasTavily || Boolean(parsed.hasTavilyKey),
      hasFishAudioKey: hasFishAudio || Boolean(parsed.hasFishAudioKey),
      fishAudioVoiceId: typeof parsed.fishAudioVoiceId === 'string' ? parsed.fishAudioVoiceId.trim() : '',
      fishAudioEnabled: parsed.fishAudioEnabled !== false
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

export async function saveRouterSettings(input: ProviderSettingsInput): Promise<ProviderStatus> {
  const api = typeof window !== 'undefined' ? window.api?.provider : undefined
  if (api?.save) return api.save(input)

  const router = normalizeRouterKind(input.router)
  const baseUrl = normalizeBaseUrl(router, input.baseUrl)
  const apiMode = normalizeApiMode(input.apiMode)
  const defaults = defaultRouterStatus()
  const prevLocal = loadLocalRouterStatus()
  const model = normalizeModelField(input.model, '')
  const fastModel = normalizeModelField(input.fastModel, defaults.fastModel)
  const classifierModel = normalizeModelField(input.classifierModel, defaults.classifierModel)
  const embeddingModel = normalizeModelField(input.embeddingModel, defaults.embeddingModel)
  const voiceProvider: VoiceProviderKind = input.voiceProvider === 'router' ? 'router' : 'local'
  const voiceModel = normalizeModelField(input.voiceModel, defaults.voiceModel)

  if (!model) throw new Error('Укажите ID основной текстовой модели.')
  for (const id of [model, fastModel, classifierModel, embeddingModel, voiceModel]) {
    if (!/^[!-~]{1,256}$/.test(id)) {
      throw new Error(`Некорректный ID модели: ${id}`)
    }
  }

  const trimmedKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
  if (trimmedKey) appStorage.setItem(`${LOCAL_SECRET_PREFIX}${router}`, 'configured')
  const trimmedTavily = typeof input.tavilyApiKey === 'string' ? input.tavilyApiKey.trim() : ''
  if (trimmedTavily) appStorage.setItem(`${LOCAL_SECRET_PREFIX}tavily`, 'configured')
  const trimmedFishAudio = typeof input.fishAudioApiKey === 'string' ? input.fishAudioApiKey.trim() : ''
  if (trimmedFishAudio) appStorage.setItem(`${LOCAL_SECRET_PREFIX}fish_audio`, 'configured')

  const hasStoredSecret = Boolean(trimmedKey || appStorage.getItem(`${LOCAL_SECRET_PREFIX}${router}`))
  const hasTavily = Boolean(trimmedTavily || appStorage.getItem(`${LOCAL_SECRET_PREFIX}tavily`))
  const hasFishAudio = Boolean(trimmedFishAudio || appStorage.getItem(`${LOCAL_SECRET_PREFIX}fish_audio`))
  const fishAudioVoiceId =
    typeof input.fishAudioVoiceId === 'string'
      ? input.fishAudioVoiceId.trim()
      : (prevLocal.fishAudioVoiceId ?? '')
  const fishAudioEnabled =
    typeof input.fishAudioEnabled === 'boolean'
      ? input.fishAudioEnabled
      : (prevLocal.fishAudioEnabled !== false)

  const next: ProviderStatus = {
    router,
    baseUrl,
    apiMode,
    model,
    fastModel,
    classifierModel,
    embeddingModel,
    voiceProvider,
    voiceModel,
    hasKey: hasStoredSecret,
    hasTavilyKey: hasTavily,
    hasFishAudioKey: hasFishAudio,
    fishAudioVoiceId,
    fishAudioEnabled
  }
  appStorage.setItem(ROUTER_FALLBACK_KEY, JSON.stringify(next))
  return next
}

export function calculateStorageSize(): string {
  try {
    let totalBytes = 0
    for (const key of appStorage.keys()) {
      totalBytes += ((appStorage.getItem(key)?.length || 0) + key.length) * 2
    }
    if (totalBytes < 1024) return `${totalBytes} Б`
    if (totalBytes < 1024 * 1024) return `${(totalBytes / 1024).toFixed(1)} КБ`
    return `${(totalBytes / (1024 * 1024)).toFixed(2)} МБ`
  } catch {
    return '0 КБ'
  }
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
