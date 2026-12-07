import type { OpenAiMessage } from '../../agent/core/ContextCompactor'
import { ChatService, type ChatConfig, type ChatResponse } from '../../agent/services/ChatService'
import type {
  VoiceCodingAgentAction,
  VoiceCodingAgentOp,
  VoiceHistoryTurn,
  VoiceToolkitKind
} from '../../../shared/voiceAssistant'

export type VoiceFastToolkitChoice = 'none' | VoiceToolkitKind

export interface VoiceFastToolkitDecision {
  toolkit: VoiceFastToolkitChoice
  query?: string
  focus?: string
  command?: string
  codingAction?: VoiceCodingAgentAction
  confidence: number
  reason?: string
}

export type VoiceFastClassifyFn = (
  config: ChatConfig,
  messages: OpenAiMessage[],
  options: { maxTokens?: number; abortSignal?: AbortSignal }
) => Promise<ChatResponse>

const WEB_SEARCH_SIGNAL_RE =
  /(погод|курс|доллар|евро|биткоин|крипт|новост|сегодня|сейчас|вчера|завтра|последн|актуальн|цена|стоит|сч[её]т|матч|вышел|вышла|релиз|верси|найди|поищи|погугли|загугли|в интернете|в сети|weather|news|price|exchange rate|search|google|latest|today)/iu

const SEE_SCREEN_SIGNAL_RE =
  /(экран|на экране|монитор|окн[оеа]|видишь|посмотри|глянь|взгляни|что тут|что здесь|что это|что взять|что выбрать|куда (?:нажать|жать|кликнуть)|ошибк|код тут|покажи что|прочитай с экрана|\bscreen\b|look at|what do you see|on my screen)/iu

const SCREENSHOT_SIGNAL_RE =
  /(скрин|скриншот|снимок экрана|сфоткай экран|заскринь|сохрани экран|\bscreenshot\b|capture screen|snap screen)/iu

const TERMINAL_SIGNAL_RE =
  /(терминал|консол|командн|выполни\s+команд|запусти\s+команд|проверь\s+порт|пинг|\bping\b|\bgit\s+(?:status|log|diff|branch)\b|\bnpm\s+(?:test|run|install)\b|\bipconfig\b|\btasklist\b|\bpowershell\b|\bcmd\b|\bbash\b|в\s+терминале|через\s+консоль)/iu

const CODING_AGENTS_SIGNAL_RE =
  /(кодинг[\s-]*агент|агент(?:ы|а|у|ам|ов|ом)?(?=$|[\s,.!?…])|что\s+(?:делает|делают|там\s+с)\s+агент|статус\s+(?:агент|задач|чат)|кто\s+жд[её]т\s+подтвержден|отправ[ьи]\s+(?:задачу|агенту)|передай\s+(?:задачу|агенту)|попроси\s+агента|скажи\s+агенту|запусти\s+(?:задачу|чат|агента)|останови\s+(?:кодинг[\s-]*)?агент|открой\s+чат)/iu

const OBVIOUS_CHITCHAT_RE =
  /^(?:(?:эй|ну|ладно|слушай|джарвис|зипли)[,!.\s]+)*(?:(?:привет|здравствуй(?:те)?|доброе\s+утро|добрый\s+(?:день|вечер)|hello|hi|hey)(?:[,!\s]+(?:как\s+дела|как\s+ты|how\s+are\s+you))?|как\s+дела|как\s+ты|кто\s+ты|что\s+ты\s+умеешь|спасибо(?:\s+большое)?|пока|до\s+свидания|увидимся|да|нет|ок|окей|ага|угу|хорошо|понял|ясно|отлично|круто|thanks|thank\s+you|bye|yes|no|ok|okay)[.!?,…\s]*$/iu

const DIRECT_SCREENSHOT_CMD_RE =
  /^(?:(?:ну|ладно|пожалуйста|давай|эй|джарвис|зипли)[,!.\s]+)*(?:сделай|сохрани|сними|сфоткай|заскринь)?\s*(?:мне\s+)?(?:быстрый\s+)?(?:скрин|скриншот|снимок(?:\s+экрана)?|экран|screenshot|capture\s+screen)(?:\s+(?:пожалуйста|please|быстро))?[.!?,…\s]*$/iu

const FAST_CLASSIFIER_SYSTEM_PROMPT = `You are the fast toolkit router for Zipply voice assistant.
Analyze the recent conversation and the user's latest voice transcript, then output STRICT JSON ONLY (no markdown, no commentary):
{
  "toolkit": "none" | "web_search" | "see_screen" | "screenshot" | "terminal" | "coding_agents",
  "query": "concise search query (only when web_search)",
  "focus": "what to inspect on screen (only when see_screen)",
  "command": "safe PowerShell/CLI command (only when terminal)",
  "codingAction": {
    "op": "status" | "dispatch" | "steer" | "stop" | "open_chat",
    "targetQuery": "optional project or chat name if mentioned",
    "prompt": "clean coding task or follow-up text (only for dispatch or steer)",
    "newChat": false
  },
  "confidence": 0.0
}

Toolkits:
- "none": general chat, explanations, advice, coding concepts, greetings, conversational corrections, or anything answerable without live tools.
- "web_search": ONLY for external real-world live facts (weather, exchange rates, prices, news, recent releases, sports, or follow-ups like "а евро?" after a rate query). NEVER use "web_search" for comments about the user's screen or UI ("у меня курсора нет", "не вижу кнопку").
- "see_screen": user asks about what is on their screen, corrects what you saw on their screen, OR asks a short deictic question with no named subject ("что на экране", "посмотри кран", "что это", "что здесь", "что взять", "что выбрать", "куда нажать", "у меня курсора нет", "почему ошибка").
- "screenshot": user explicitly asks to take/save a screenshot.
- "terminal": user asks to run a command or check system/project/network state via terminal (git, npm, ports, processes, ping, ipconfig, files).
- "coding_agents": user asks about Zipply coding agents/chats status ("что делают агенты", "кто ждёт подтверждения"), wants to send/dispatch a coding task to a chat/project ("отправь агенту задачу...", "создай чат в проекте Zipply и сделай..."), steer a running coding agent ("скажи агенту ещё..."), stop a coding agent ("останови кодинг-агента"), or open a coding agent's chat ("открой чат с подтверждением").

Examples:
- "Привет, как дела?" -> {"toolkit":"none","confidence":0.99}
- "Объясни что такое Docker" -> {"toolkit":"none","confidence":0.95}
- "Сколько сейчас стоит биткоин?" -> {"toolkit":"web_search","query":"курс биткоина сейчас","confidence":0.96}
- (after weather in Moscow) "А в Питере?" -> {"toolkit":"web_search","query":"погода в Санкт-Петербурге сейчас","confidence":0.94}
- "Глянь что за ошибка вылезла" -> {"toolkit":"see_screen","focus":"error message on screen","confidence":0.95}
- "Посмотри кран" -> {"toolkit":"see_screen","focus":"active screen contents","confidence":0.95}
- (after see_screen) "У меня курсора нет" -> {"toolkit":"see_screen","focus":"re-check active window on screen","confidence":0.91}
- "Что взять?" -> {"toolkit":"see_screen","focus":"choices visible on screen","confidence":0.92}
- "Что выбрать?" -> {"toolkit":"see_screen","focus":"options visible on screen","confidence":0.93}
- "Сделай скриншот" -> {"toolkit":"screenshot","confidence":0.99}
- "Проверь гит статус" -> {"toolkit":"terminal","command":"git status","confidence":0.96}
- "Что сейчас делают кодинг-агенты?" -> {"toolkit":"coding_agents","codingAction":{"op":"status"},"confidence":0.97}
- "Отправь агенту в проект Zipply задачу: поправь тесты" -> {"toolkit":"coding_agents","codingAction":{"op":"dispatch","targetQuery":"Zipply","prompt":"поправь тесты","newChat":false},"confidence":0.96}
- "Останови кодинг-агента" -> {"toolkit":"coding_agents","codingAction":{"op":"stop"},"confidence":0.96}
- "Открой чат где агент ждёт подтверждения" -> {"toolkit":"coding_agents","codingAction":{"op":"open_chat","targetQuery":"подтверждение"},"confidence":0.95}`

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim()
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)
  if (fence) return fence[1].trim()
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start >= 0 && end > start) return trimmed.slice(start, end + 1)
  return trimmed
}

/**
 * Fast 0 ms pre-filter: returns false only for empty text or obvious greetings/acknowledgements.
 * All real questions and requests are routed through the LLM classifier.
 */
export function mightNeedToolkit(
  transcript: string,
  _history: readonly VoiceHistoryTurn[] = []
): boolean {
  const clean = transcript.trim()
  if (!clean) return false
  if (OBVIOUS_CHITCHAT_RE.test(clean)) return false
  return true
}

/**
 * 0 ms deterministic detector for direct screenshot commands that do not ask a question.
 */
export function detectDeterministicToolkit(transcript: string): VoiceFastToolkitDecision | null {
  const clean = transcript.trim()
  if (!clean) return null
  if (DIRECT_SCREENSHOT_CMD_RE.test(clean) && !/[?？]/u.test(clean)) {
    return {
      toolkit: 'screenshot',
      confidence: 0.98,
      reason: 'deterministic_screenshot'
    }
  }
  return null
}

const VALID_CODING_OPS = new Set<VoiceCodingAgentOp>(['status', 'dispatch', 'steer', 'stop', 'open_chat'])

function sanitizeCodingAction(raw: unknown, transcript: string): VoiceCodingAgentAction {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return inferCodingActionFallback(transcript)
  }
  const obj = raw as Record<string, unknown>
  const op: VoiceCodingAgentOp =
    typeof obj.op === 'string' && VALID_CODING_OPS.has(obj.op as VoiceCodingAgentOp)
      ? (obj.op as VoiceCodingAgentOp)
      : inferCodingActionFallback(transcript).op
  return {
    op,
    ...(typeof obj.targetQuery === 'string' && obj.targetQuery.trim()
      ? { targetQuery: obj.targetQuery.trim().slice(0, 120) }
      : {}),
    ...(typeof obj.prompt === 'string' && obj.prompt.trim()
      ? { prompt: obj.prompt.trim().slice(0, 1000) }
      : {}),
    ...(typeof obj.newChat === 'boolean' ? { newChat: obj.newChat } : {})
  }
}

function inferCodingActionFallback(transcript: string): VoiceCodingAgentAction {
  const clean = transcript.trim()
  if (/(?:останов[а-яё]*|прерв[а-яё]*|стоп|отмен[а-яё]*|\bstop\b|\bcancel\b)\s+.*(?:агент|задач|чат|agent|task)/iu.test(clean)) {
    return { op: 'stop' }
  }
  if (/(?:откр[а-яё]*|покаж[а-яё]*|перейд[а-яё]*|\bopen\b|\bshow\b)\s+.*(?:чат|подтвержден|вопрос|агент|chat)/iu.test(clean)) {
    return { op: 'open_chat' }
  }
  const dispatchMatch =
    /(?:отправ[а-яё]*|переда[а-яё]*|попрос[а-яё]*|скаж[а-яё]*|запуст[а-яё]*|созда[а-яё]*\s+чат\s+и)\s+(?:кодинг[\s-]*)?(?:агенту|в\s+чат|задачу)?[:\s,-]*(.+)$/iu.exec(
      clean
    )
  if (dispatchMatch && dispatchMatch[1]?.trim()) {
    const prompt = dispatchMatch[1].trim()
    const op: VoiceCodingAgentOp = /скаж[а-яё]*\s+агенту|уточн[а-яё]*|добав[а-яё]*/iu.test(clean) ? 'steer' : 'dispatch'
    return { op, prompt, newChat: /созда[а-яё]*\s+чат|новый\s+чат/iu.test(clean) }
  }
  return { op: 'status' }
}

function heuristicToolkitFallback(
  transcript: string,
  reason: string
): VoiceFastToolkitDecision {
  const clean = transcript.trim()
  if (SCREENSHOT_SIGNAL_RE.test(clean) && !/(что|почему|объясни|посмотри)/iu.test(clean)) {
    return { toolkit: 'screenshot', confidence: 0.72, reason }
  }
  if (CODING_AGENTS_SIGNAL_RE.test(clean)) {
    return {
      toolkit: 'coding_agents',
      codingAction: inferCodingActionFallback(clean),
      confidence: 0.74,
      reason
    }
  }
  if (TERMINAL_SIGNAL_RE.test(clean)) {
    return { toolkit: 'terminal', command: clean.slice(0, 200), confidence: 0.72, reason }
  }
  if (SEE_SCREEN_SIGNAL_RE.test(clean)) {
    return { toolkit: 'see_screen', focus: clean.slice(0, 120), confidence: 0.72, reason }
  }
  if (WEB_SEARCH_SIGNAL_RE.test(clean)) {
    return { toolkit: 'web_search', query: clean.slice(0, 160), confidence: 0.72, reason }
  }
  return { toolkit: 'none', confidence: 0.6, reason }
}

export class VoiceFastClassifier {
  private readonly classifyFn: VoiceFastClassifyFn

  constructor(options: { classifyFn?: VoiceFastClassifyFn } = {}) {
    this.classifyFn = options.classifyFn ?? ChatService.classify.bind(ChatService)
  }

  async classify(params: {
    transcript: string
    config: ChatConfig
    history?: readonly VoiceHistoryTurn[]
    abortSignal?: AbortSignal
  }): Promise<VoiceFastToolkitDecision> {
    const transcript = params.transcript.trim()
    if (!transcript) {
      return { toolkit: 'none', confidence: 1, reason: 'empty' }
    }

    const deterministic = detectDeterministicToolkit(transcript)
    if (deterministic) return deterministic

    const history = params.history ?? []
    if (!mightNeedToolkit(transcript, history)) {
      return { toolkit: 'none', confidence: 0.96, reason: 'chitchat_fastpath' }
    }

    if (params.abortSignal?.aborted) {
      throw new Error('Cancelled by user.')
    }

    const model =
      params.config.classifierModel?.trim() ||
      params.config.fastModel?.trim() ||
      params.config.model?.trim()
    if (!model) {
      return heuristicToolkitFallback(transcript, 'no_classifier_model')
    }

    const recentHistory = history
      .slice(-6)
      .filter((t) => t.content?.trim())
      .map((t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${t.content.trim().slice(0, 220)}`)
      .join('\n')

    const userContent = [
      recentHistory ? `Recent context:\n${recentHistory}` : 'Recent context: none',
      `Latest transcript: ${transcript}`
    ].join('\n\n')

    const messages: OpenAiMessage[] = [
      { role: 'system', content: FAST_CLASSIFIER_SYSTEM_PROMPT },
      { role: 'user', content: userContent }
    ]

    const timeoutSignal = AbortSignal.timeout(3500)
    const signal = params.abortSignal ? AbortSignal.any([params.abortSignal, timeoutSignal]) : timeoutSignal

    try {
      const response = await this.classifyFn(
        { ...params.config, classifierModel: model },
        messages,
        { maxTokens: 256, abortSignal: signal }
      )
      const parsed = JSON.parse(stripJsonFences(response.content || '')) as Partial<VoiceFastToolkitDecision>
      const toolkit: VoiceFastToolkitChoice =
        parsed.toolkit === 'web_search' ||
        parsed.toolkit === 'see_screen' ||
        parsed.toolkit === 'screenshot' ||
        parsed.toolkit === 'terminal' ||
        parsed.toolkit === 'coding_agents' ||
        parsed.toolkit === 'none'
          ? parsed.toolkit
          : 'none'
      const confidence =
        typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence)
          ? Math.max(0, Math.min(1, parsed.confidence))
          : 0.85
      return {
        toolkit,
        ...(toolkit === 'web_search' && typeof parsed.query === 'string' && parsed.query.trim()
          ? { query: parsed.query.trim().slice(0, 200) }
          : {}),
        ...(toolkit === 'see_screen' && typeof parsed.focus === 'string' && parsed.focus.trim()
          ? { focus: parsed.focus.trim().slice(0, 140) }
          : {}),
        ...(toolkit === 'terminal' && typeof parsed.command === 'string' && parsed.command.trim()
          ? { command: parsed.command.trim().slice(0, 240) }
          : {}),
        ...(toolkit === 'coding_agents'
          ? { codingAction: sanitizeCodingAction((parsed as { codingAction?: unknown }).codingAction, transcript) }
          : {}),
        confidence,
        reason: 'llm'
      }
    } catch (error) {
      if (params.abortSignal?.aborted) {
        throw error
      }
      return heuristicToolkitFallback(transcript, 'classifier_fallback')
    }
  }
}
