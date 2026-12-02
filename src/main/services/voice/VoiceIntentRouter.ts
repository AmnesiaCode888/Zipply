import type { OpenAiMessage } from '../../agent/core/ContextCompactor'
import { ChatService, type ChatConfig, type ChatResponse } from '../../agent/services/ChatService'
import type {
  VoiceActionCall,
  VoiceActionKind,
  VoiceHistoryTurn,
  VoiceIntentDecision,
  VoiceIntentRoute,
  VoiceMediaCommand,
  VoiceSystemCommand,
  VoiceTargetKind
} from '../../../shared/voiceAssistant'

export type VoiceClassifyFn = (
  config: ChatConfig,
  messages: OpenAiMessage[],
  options: { maxTokens?: number; abortSignal?: AbortSignal }
) => Promise<ChatResponse>

export interface VoiceIntentRouterOptions {
  classifyFn?: VoiceClassifyFn
  confidenceThreshold?: number
}

const VALID_ROUTES = new Set<VoiceIntentRoute>(['stop', 'os_action', 'quick_qa', 'web_qa', 'agent_task'])
const VALID_ACTION_KINDS = new Set<VoiceActionKind>([
  'open_target',
  'web_search_browser',
  'media_control',
  'system_action',
  'clipboard_write'
])
const VALID_TARGET_KINDS = new Set<VoiceTargetKind>(['browser', 'app', 'url', 'folder'])
const VALID_MEDIA_COMMANDS = new Set<VoiceMediaCommand>(['play_pause', 'next', 'prev', 'mute', 'vol_up', 'vol_down'])
const VALID_SYSTEM_COMMANDS = new Set<VoiceSystemCommand>(['screenshot', 'lock', 'minimize_all'])

const STOP_EXACT_PHRASES = new Set([
  'стоп',
  'хватит',
  'тих',
  'тихо',
  'тише',
  'тсс',
  'отмена',
  'замолчи',
  'заткнись',
  'прекрати',
  'остановись',
  'стой',
  'погоди',
  'подожди',
  'не надо',
  'stop',
  'cancel',
  'be quiet',
  'quiet',
  'shut up'
])

const FAREWELL_EXACT_PHRASES = new Set([
  'спасибо',
  'спасибо большое',
  'большое спасибо',
  'всё',
  'все',
  'достаточно',
  'пока',
  'пока пока',
  'до свидания',
  'до скорого',
  'до встречи',
  'увидимся',
  'бывай',
  'прощай',
  'спокойной ночи',
  'доброй ночи',
  'всего доброго',
  'всего хорошего',
  'счастливо',
  'отбой',
  'можешь идти',
  'можешь отдыхать',
  'иди отдыхай',
  'отдыхай',
  'свободен',
  'на этом все',
  'на сегодня все',
  'пока все',
  'не надо',
  'ничего не надо',
  'всё понятно',
  'все понятно',
  'thanks',
  'thank you',
  "that's all",
  'thats all',
  'bye',
  'bye bye',
  'goodbye',
  'see you',
  'see you later',
  'good night',
  'goodnight',
  'farewell',
  'never mind',
  'nothing else'
])

const FAREWELL_EDGE_FILLERS = new Set([
  'ну',
  'ладно',
  'ок',
  'окей',
  'все',
  'давай',
  'спасибо',
  'пожалуйста',
  'эй',
  'зипли',
  'зиппли',
  'zipply',
  'джарвис',
  'jarvis',
  'сэр',
  'sir',
  'please'
])

const WORKSPACE_INTENT_RE =
  /(файл|файлы|файлах|код|коде|баг|ошибк|проект|репозитор|коммит|тест|тесты|запусти|отредактируй|исправь|добавь\s+в|удали\s+из|переименуй|создай\s+файл|прочитай\s+файл|терминал|npm|git|typescript|python|src\/|tests\/|\bfile\b|\bcode\b|\bbug\b|\bfix\b|\brefactor\b|\bworkspace\b)/iu

const OS_ACTION_INTENT_RE =
  /(открой|открыть|запусти|запустить|включи|выключи|поставь на паузу|пауза|следующ|предыдущ|переключи трек|громч|тише|прибавь|убавь|уменьши|увеличь|звук|музык|скриншот|снимок экрана|заблокируй|сверни|скопируй|буфер|найди в браузере|поищи в браузере|гугл|браузер|ютуб|youtube|телеграм|telegram|vscode|spotify|discord|steam|калькулятор|блокнот|проводник|терминал|настройк|https?:\/\/|www\.|\.com\b|\.ru\b|\bopen\b|\blaunch\b|\bstart\b|\bpause\b|\bplay\b|\bnext\b|\bprev\b|\bmute\b|\bvolume\b|\bscreenshot\b|\block\b|\bminimize\b|\bcopy\b)/iu

const WEB_SEARCH_INTENT_RE =
  /(погод|курс|доллар|евро|биткоин|крипт|новост|сегодня|сейчас|вчера|завтра|последн|актуальн|цена|стоит|счёт|счет|матч|вышел|вышла|релиз|верси|найди|поищи|погугли|в интернете|в сети|weather|news|price|exchange rate|today|now|latest|current|score|search|google)/iu

const CLASSIFIER_SYSTEM_PROMPT = `You are a fast voice intent router for the desktop assistant Zipply.
Classify the user's voice transcript into STRICT JSON ONLY (no markdown, no explanation).

Allowed routes:
- "stop": user wants to interrupt/cancel/silence the assistant.
- "os_action": open browser/app/website/folder, search in browser, control media/volume, lock screen, minimize windows, screenshot, or copy text to clipboard.
- "quick_qa": general knowledge, explanations, translations, math, coding Q&A, conversation that does NOT need live web search or workspace file editing.
- "web_qa": fresh/live facts (weather, news, prices, exchange rates, scores, current events, release versions, today/now).
- "agent_task": work on files, code, workspace, terminal commands, multi-step computer/project tasks, editing, debugging, running tests.

JSON schema:
{
  "route": "stop" | "os_action" | "quick_qa" | "web_qa" | "agent_task",
  "confidence": number (0..1),
  "spokenAck": string (optional ultra-short Russian acknowledgment),
  "searchQuery": string (required when route is "web_qa"),
  "action": {
    "kind": "open_target" | "web_search_browser" | "media_control" | "system_action" | "clipboard_write",
    "targetKind": "browser" | "app" | "url" | "folder",
    "query": string,
    "url": string,
    "mediaCommand": "play_pause" | "next" | "prev" | "mute" | "vol_up" | "vol_down",
    "systemCommand": "screenshot" | "lock" | "minimize_all",
    "text": string
  }
}

Examples:
- "открой браузер" -> {"route":"os_action","confidence":0.97,"action":{"kind":"open_target","targetKind":"browser"}}
- "открой ютуб" -> {"route":"os_action","confidence":0.96,"action":{"kind":"open_target","targetKind":"url","query":"youtube","url":"https://www.youtube.com"}}
- "открой телеграм" -> {"route":"os_action","confidence":0.96,"action":{"kind":"open_target","targetKind":"app","query":"telegram"}}
- "найди в браузере билеты в сочи" -> {"route":"os_action","confidence":0.94,"action":{"kind":"web_search_browser","query":"билеты в сочи"}}
- "поставь на паузу" -> {"route":"os_action","confidence":0.97,"action":{"kind":"media_control","mediaCommand":"play_pause"}}
- "какая погода в Москве" -> {"route":"web_qa","confidence":0.95,"searchQuery":"погода в Москве сейчас"}
- "исправь баг в файле" -> {"route":"agent_task","confidence":0.95}
- "объясни что такое WebRTC" -> {"route":"quick_qa","confidence":0.95}
- "open vscode" -> {"route":"os_action","confidence":0.96,"action":{"kind":"open_target","targetKind":"app","query":"code"}}
- "what is the bitcoin price today" -> {"route":"web_qa","confidence":0.95,"searchQuery":"bitcoin price today"}`

function normalizeStopPhrase(text: string): string {
  return text
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const CONVERSATIONAL_SILENCE_RE =
  /(?:^|[\s,])(?:замолчи|помолчи|молчи|заткнись|не\s+говори(?:\s+мне)?|не\s+отвечай|хватит\s+(?:болтать|говорить)|вс[её],?\s*тихо|будь\s+тише|shut\s+up|be\s+quiet|stop\s+talking)(?:[\s,.!?…]*$|\b)/i

export function isDeterministicStopCommand(transcript: string): boolean {
  const norm = normalizeStopPhrase(transcript)
  if (!norm) return false
  if (STOP_EXACT_PHRASES.has(norm)) return true
  const strippedWake = norm.replace(/^(зиппли|zipply|джарвис|jarvis|эй|слушай|пожалуйста)\s+/i, '').replace(/\s+(пожалуйста|please)$/i, '').trim()
  if (STOP_EXACT_PHRASES.has(strippedWake)) return true
  const words = norm.split(' ').filter(Boolean)
  return words.length <= 9 && CONVERSATIONAL_SILENCE_RE.test(norm)
}

export function isDeterministicFarewellCommand(transcript: string): boolean {
  const norm = normalizeStopPhrase(transcript)
  if (!norm) return false
  if (FAREWELL_EXACT_PHRASES.has(norm)) return true
  const words = norm.split(' ').filter(Boolean)
  let start = 0
  let end = words.length
  while (start < end && FAREWELL_EDGE_FILLERS.has(words[start])) start++
  while (end > start && FAREWELL_EDGE_FILLERS.has(words[end - 1])) end--
  const stripped = words.slice(start, end).join(' ')
  return stripped.length > 0 && FAREWELL_EXACT_PHRASES.has(stripped)
}

export function needsIntentClassifier(transcript: string, workspacePath?: string): boolean {
  return (
    hasWorkspaceIntent(transcript, workspacePath) ||
    OS_ACTION_INTENT_RE.test(transcript) ||
    WEB_SEARCH_INTENT_RE.test(transcript)
  )
}

function stripJsonCodeFences(raw: string): string {
  const trimmed = raw.trim()
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)
  if (fenceMatch) return fenceMatch[1].trim()
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start >= 0 && end > start) {
    return trimmed.slice(start, end + 1)
  }
  return trimmed
}

function sanitizeAction(raw: unknown): VoiceActionCall | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  if (typeof obj.kind !== 'string' || !VALID_ACTION_KINDS.has(obj.kind as VoiceActionKind)) {
    return undefined
  }
  const kind = obj.kind as VoiceActionKind
  const action: VoiceActionCall = { kind }

  if (typeof obj.targetKind === 'string' && VALID_TARGET_KINDS.has(obj.targetKind as VoiceTargetKind)) {
    action.targetKind = obj.targetKind as VoiceTargetKind
  }
  if (typeof obj.query === 'string' && obj.query.trim()) {
    action.query = obj.query.trim()
  }
  if (typeof obj.url === 'string' && obj.url.trim()) {
    action.url = obj.url.trim()
  }
  if (typeof obj.mediaCommand === 'string' && VALID_MEDIA_COMMANDS.has(obj.mediaCommand as VoiceMediaCommand)) {
    action.mediaCommand = obj.mediaCommand as VoiceMediaCommand
  }
  if (typeof obj.systemCommand === 'string' && VALID_SYSTEM_COMMANDS.has(obj.systemCommand as VoiceSystemCommand)) {
    action.systemCommand = obj.systemCommand as VoiceSystemCommand
  }
  if (typeof obj.text === 'string' && obj.text.trim()) {
    action.text = obj.text.trim()
  }
  return action
}

function hasWorkspaceIntent(transcript: string, workspacePath?: string): boolean {
  if (WORKSPACE_INTENT_RE.test(transcript)) return true
  if (workspacePath && /(открой|посмотри|проверь|измени|создай)\s+(в\s+)?проект/iu.test(transcript)) return true
  return false
}

function fallbackDecision(transcript: string, workspacePath?: string, reason?: string): VoiceIntentDecision {
  const route: VoiceIntentRoute = hasWorkspaceIntent(transcript, workspacePath) ? 'agent_task' : 'quick_qa'
  return {
    route,
    confidence: 0.4,
    ...(reason ? { reasoning: reason } : {})
  }
}

/**
 * Routes voice transcripts via 0ms deterministic stop detection + LLM JSON classification.
 */
export class VoiceIntentRouter {
  private readonly classifyFn: VoiceClassifyFn
  private readonly confidenceThreshold: number

  constructor(options: VoiceIntentRouterOptions = {}) {
    this.classifyFn = options.classifyFn ?? ChatService.classify.bind(ChatService)
    this.confidenceThreshold = options.confidenceThreshold ?? 0.45
  }

  async classify(params: {
    transcript: string
    config: ChatConfig
    history?: VoiceHistoryTurn[]
    workspacePath?: string
    abortSignal?: AbortSignal
  }): Promise<VoiceIntentDecision> {
    const transcript = params.transcript.trim()
    if (!transcript) {
      return { route: 'quick_qa', confidence: 0 }
    }

    if (isDeterministicStopCommand(transcript) || isDeterministicFarewellCommand(transcript)) {
      return { route: 'stop', confidence: 1.0 }
    }

    if (!needsIntentClassifier(transcript, params.workspacePath)) {
      return { route: 'quick_qa', confidence: 0.92, reasoning: 'deterministic_conversational_fastpath' }
    }

    if (params.abortSignal?.aborted) {
      throw new Error('Cancelled by user.')
    }

    const classifierModel =
      params.config.classifierModel?.trim() ||
      params.config.fastModel?.trim() ||
      params.config.model?.trim()

    if (!classifierModel) {
      return fallbackDecision(transcript, params.workspacePath, 'no_classifier_model')
    }

    const recentHistory = (params.history ?? []).slice(-4)
    const contextLines = recentHistory.map(turn => `${turn.role}: ${turn.content.slice(0, 200)}`).join('\n')
    const userPayload = [
      params.workspacePath ? `Active workspace: ${params.workspacePath}` : 'Active workspace: none',
      contextLines ? `Recent turns:\n${contextLines}` : '',
      `Transcript: ${transcript}`
    ]
      .filter(Boolean)
      .join('\n\n')

    const messages: OpenAiMessage[] = [
      { role: 'system', content: CLASSIFIER_SYSTEM_PROMPT },
      { role: 'user', content: userPayload }
    ]

    try {
      const response = await this.classifyFn(
        { ...params.config, classifierModel },
        messages,
        { maxTokens: 220, abortSignal: params.abortSignal }
      )
      return this.parseClassifierOutput(response.content, transcript, params.workspacePath)
    } catch (error) {
      if (params.abortSignal?.aborted || (error instanceof Error && error.message === 'Cancelled by user.')) {
        throw error
      }
      return fallbackDecision(
        transcript,
        params.workspacePath,
        error instanceof Error ? error.message : 'classify_error'
      )
    }
  }

  private parseClassifierOutput(
    rawContent: string,
    transcript: string,
    workspacePath?: string
  ): VoiceIntentDecision {
    try {
      const cleaned = stripJsonCodeFences(rawContent)
      const parsed = JSON.parse(cleaned) as Record<string, unknown>
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return fallbackDecision(transcript, workspacePath, 'non_object_json')
      }

      const route = typeof parsed.route === 'string' && VALID_ROUTES.has(parsed.route as VoiceIntentRoute)
        ? (parsed.route as VoiceIntentRoute)
        : null

      const confidence = typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence)
        ? Math.max(0, Math.min(1, parsed.confidence))
        : 0.6

      if (!route || confidence < this.confidenceThreshold) {
        return fallbackDecision(transcript, workspacePath, 'low_confidence_or_invalid_route')
      }

      const action = sanitizeAction(parsed.action)
      if (route === 'os_action' && !action) {
        return fallbackDecision(transcript, workspacePath, 'missing_os_action_payload')
      }

      const spokenAck = typeof parsed.spokenAck === 'string' && parsed.spokenAck.trim()
        ? parsed.spokenAck.trim()
        : undefined
      const searchQuery = typeof parsed.searchQuery === 'string' && parsed.searchQuery.trim()
        ? parsed.searchQuery.trim()
        : route === 'web_qa'
          ? transcript
          : undefined

      return {
        route,
        confidence,
        ...(spokenAck ? { spokenAck } : {}),
        ...(action ? { action } : {}),
        ...(searchQuery ? { searchQuery } : {})
      }
    } catch {
      return fallbackDecision(transcript, workspacePath, 'json_parse_error')
    }
  }
}
