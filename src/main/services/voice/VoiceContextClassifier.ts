import type { OpenAiMessage } from '../../agent/core/ContextCompactor'
import { ChatService, type ChatConfig } from '../../agent/services/ChatService'
import type {
  VoiceContextGateRequest,
  VoiceContextGateResult,
  VoiceHistoryTurn
} from '../../../shared/voiceAssistant'
import { isDeterministicFarewellCommand, isDeterministicStopCommand } from './VoiceIntentRouter'

const CONTEXT_GATE_SYSTEM_PROMPT = `You are an ultra-fast conversational gate classifier for the desktop voice assistant Zipply.
Given the recent conversation history and the user's latest voice transcript, decide STRICT JSON ONLY (no markdown, no explanation):
{
  "addressed": boolean,      // true if the user is talking to Zipply AND expects a reply/action (a question, command, or "хорошо"/"да"/"понятно" answering Zipply's question/offer); false if side-talk, or if it's just a closing acknowledgement ("понятно", "хорошо", "ясно", "окей") when Zipply didn't ask anything
  "complete": boolean,       // true if the thought/question is complete enough to answer now; false if the user clearly paused mid-sentence / hesitated and will continue
  "ignoreAsNoise": boolean,  // true ONLY if it is meaningless noise or hesitation ("эм", "аа", "хм"), NOT for real words like "понятно"/"хорошо"
  "concise": boolean,        // true if a brief 1-2 sentence reply is best (commands, quick facts, confirmations); false if the user wants a detailed explanation
  "confidence": number       // 0..1
}`

const TRAILING_HESITATION_RE =
  /(?:^|\s)(?:и|а|но|или|да|что|чтобы|чтоб|если|когда|где|куда|откуда|почему|зачем|как|который|которая|которое|которые|типа|короче|значит|эм+|ээ+|мм+|хм+|ну|вот|так|and|or|but|so|because|if|when|where|that|which|uh+|um+|well|like)\s*[,….-]*$/i

const SELF_TALK_FILLERS = new Set([
  'а', 'аа', 'ага', 'угу', 'мгм', 'эм', 'ээ', 'эээ', 'мм', 'ммм', 'хм', 'хмм',
  'ну', 'так', 'блин', 'черт', 'чёрт', 'секунду', 'погоди',
  'щас', 'сейчас', 'uh', 'um', 'hmm', 'hm'
])

const ACKNOWLEDGEMENT_WORDS = new Set([
  'понятно', 'понял', 'поняла', 'ясно', 'хорошо', 'ладно', 'окей', 'ок',
  'да', 'нет', 'давай', 'конечно', 'принял', 'принято', 'верно', 'точно',
  'ok', 'okay', 'yes', 'no', 'sure', 'got', 'it', 'understood', 'right'
])

function assistantExpectsConfirmation(text: string): boolean {
  const clean = text.trim()
  if (!clean) return false
  if (/[?？]\s*$/.test(clean)) return true
  return /(хотите|нужно ли|подсказать|продолжить|рассказать|объяснить|показать|сделать|помочь|уточните|выбрать|выберите|проверить|найти|открыть|подробнее|дальше|могу помочь|want me to|should i|would you like)/i.test(
    clean
  )
}

const CONCISE_HINT_RE =
  /(?:^|\s)(?:открой|запусти|включи|выключи|пауза|громче|тише|сколько|который час|погода|курс|переведи|кратко|коротко|быстро|одним словом|да или нет)(?:\s|$)/i

function normalizeText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function evaluateContextGateDeterministic(
  transcript: string,
  history: readonly VoiceHistoryTurn[] = [],
  inFollowUp = false
): VoiceContextGateResult {
  const clean = transcript.trim()
  const norm = normalizeText(clean)
  if (!norm) {
    return { addressed: false, complete: true, ignoreAsNoise: true, concise: true, confidence: 1, reason: 'empty' }
  }
  if (isDeterministicStopCommand(clean) || isDeterministicFarewellCommand(clean)) {
    return { addressed: true, complete: true, ignoreAsNoise: false, concise: true, confidence: 1, reason: 'stop_or_farewell' }
  }
  const tokens = norm.split(' ').filter(Boolean)
  if (tokens.length <= 2 && tokens.every((t) => SELF_TALK_FILLERS.has(t))) {
    return {
      addressed: false,
      complete: true,
      ignoreAsNoise: true,
      concise: true,
      confidence: 0.92,
      reason: 'filler_only'
    }
  }
  const nonFillerTokens = tokens.filter((t) => t !== 'ну' && t !== 'а' && t !== 'да')
  const ackTokens = nonFillerTokens.length > 0 ? nonFillerTokens : tokens
  if (tokens.length <= 2 && ackTokens.every((t) => ACKNOWLEDGEMENT_WORDS.has(t))) {
    const lastAssistant = [...history].reverse().find((t) => t.role === 'assistant')?.content ?? ''
    if (assistantExpectsConfirmation(lastAssistant)) {
      return {
        addressed: true,
        complete: true,
        ignoreAsNoise: false,
        concise: true,
        confidence: 0.88,
        reason: 'acknowledgement_answer'
      }
    }
    return {
      addressed: false,
      complete: true,
      ignoreAsNoise: false,
      concise: true,
      confidence: 0.9,
      reason: 'acknowledgement_only'
    }
  }
  const incomplete = TRAILING_HESITATION_RE.test(clean) || clean.endsWith('...') || clean.endsWith('…')
  const concise = CONCISE_HINT_RE.test(norm) || (tokens.length <= 5 && !/почему|зачем|объясни|расскажи|подробн/i.test(norm))
  const addressed = inFollowUp ? tokens.length >= 2 : true
  return {
    addressed,
    complete: !incomplete,
    ignoreAsNoise: false,
    concise,
    confidence: addressed ? 0.72 : 0.4,
    reason: 'deterministic_default'
  }
}

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim()
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)
  if (fence) return fence[1].trim()
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start >= 0 && end > start) return trimmed.slice(start, end + 1)
  return trimmed
}

export type ContextGateClassifyFn = (
  config: ChatConfig,
  messages: OpenAiMessage[],
  model?: string,
  abortSignal?: AbortSignal
) => Promise<string>

export class VoiceContextClassifier {
  private readonly classifyFn: ContextGateClassifyFn

  constructor(options: { classifyFn?: ContextGateClassifyFn } = {}) {
    this.classifyFn =
      options.classifyFn ??
      (async (config, messages, model, abortSignal) => {
        const response = await ChatService.classify(
          { ...config, classifierModel: model ?? config.classifierModel },
          messages,
          { maxTokens: 160, abortSignal }
        )
        return response.content
      })
  }

  async evaluate(
    request: VoiceContextGateRequest,
    config: ChatConfig,
    abortSignal?: AbortSignal
  ): Promise<VoiceContextGateResult> {
    const transcript = request.transcript.trim()
    const history = (request.history ?? []).slice(-4)
    const deterministic = evaluateContextGateDeterministic(transcript, history, Boolean(request.inFollowUp))
    if (deterministic.reason === 'empty' || deterministic.reason === 'stop_or_farewell' || deterministic.reason === 'filler_only') {
      return deterministic
    }

    const model =
      config.classifierModel?.trim() ||
      config.fastModel?.trim() ||
      config.model?.trim()
    if (!model) {
      return deterministic
    }

    const historyBlock = history
      .map((t) => `${t.role === 'user' ? 'User' : 'Zipply'}: ${t.content.slice(0, 180)}`)
      .join('\n')

    const userContent = [
      `Follow-up window (no wake word): ${request.inFollowUp ? 'yes' : 'no'}`,
      historyBlock ? `Recent context:\n${historyBlock}` : 'Recent context: none',
      `Latest transcript: ${transcript}`
    ].join('\n\n')

    const messages: OpenAiMessage[] = [
      { role: 'system', content: CONTEXT_GATE_SYSTEM_PROMPT },
      { role: 'user', content: userContent }
    ]

    const timeoutSignal = AbortSignal.timeout(1300)
    const signal = abortSignal ? AbortSignal.any([abortSignal, timeoutSignal]) : timeoutSignal

    try {
      const raw = await this.classifyFn({ ...config, classifierModel: model }, messages, model, signal)
      const parsed = JSON.parse(stripJsonFences(raw)) as Partial<VoiceContextGateResult>
      const confidence =
        typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence)
          ? Math.max(0, Math.min(1, parsed.confidence))
          : 0.8
      let addressed = typeof parsed.addressed === 'boolean' ? parsed.addressed : deterministic.addressed
      if (request.inFollowUp && addressed && confidence < 0.65) {
        addressed = false
      }
      const ignoreAsNoise = typeof parsed.ignoreAsNoise === 'boolean' ? parsed.ignoreAsNoise : deterministic.ignoreAsNoise
      const isAckOnly =
        !addressed &&
        !ignoreAsNoise &&
        deterministic.reason === 'acknowledgement_only'
      return {
        addressed,
        complete: typeof parsed.complete === 'boolean' ? parsed.complete : deterministic.complete,
        ignoreAsNoise,
        concise: typeof parsed.concise === 'boolean' ? parsed.concise : deterministic.concise,
        confidence,
        reason: isAckOnly ? 'acknowledgement_only' : 'llm_classifier'
      }
    } catch {
      return deterministic
    }
  }
}
