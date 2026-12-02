import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { runAgent } from '../../agent/index'
import type { OpenAiMessage } from '../../agent/core/ContextCompactor'
import { ChatService, type ChatConfig, type ChatResponse } from '../../agent/services/ChatService'
import type { AgentEvent } from '../../../shared/agentEvents'
import type { VoiceHistoryTurn } from '../../../shared/voiceAssistant'
import { normalizeForSpeech, SentenceChunker } from './VoiceTextNormalizer'

export type VoiceChatFn = (
  config: ChatConfig,
  messages: OpenAiMessage[],
  tools: undefined,
  onContentChunk?: (chunk: string) => void,
  onReasoningChunk?: (chunk: string) => void,
  onToolCallChunk?: (callId: string, name: string, argsDelta: string, fullArgs: string) => void,
  abortSignal?: AbortSignal
) => Promise<ChatResponse>

export interface VoiceAgentTaskParams {
  prompt: string
  history?: VoiceHistoryTurn[]
  workspacePath?: string
  sessionId?: string
  abortSignal: AbortSignal
  onStage?: (label: string) => void
  onToken?: (chunk: string) => void
}

export interface VoiceAgentTaskResult {
  text: string
  spokenText?: string
}

export type VoiceAgentTaskRunner = (params: VoiceAgentTaskParams) => Promise<VoiceAgentTaskResult>

export interface VoiceQaPipelineOptions {
  chatFn?: VoiceChatFn
  fetchImpl?: typeof fetch
  agentTaskRunner?: VoiceAgentTaskRunner
}

export interface VoiceQaRunParams {
  mode: 'quick_qa' | 'web_qa'
  transcript: string
  searchQuery?: string
  config: ChatConfig
  history?: VoiceHistoryTurn[]
  workspacePath?: string
  isFollowUp?: boolean
  abortSignal: AbortSignal
  onToken?: (chunk: string) => void
  onSpeechSentence?: (sentence: string) => void
}

export interface VoiceQaRunResult {
  text: string
  spokenText: string
  searchUsed: boolean
  ignored?: boolean
}

const TAVILY_SEARCH_URL = 'https://api.tavily.com/search'
const TAVILY_TIMEOUT_MS = 12_000
const SPEECH_SENTENCE_IDLE_MS = 220

const FOLLOWUP_IGNORE_ADDENDUM = `
- This turn arrived during hands-free follow-up listening without a wake word.
- Reply ONLY with the exact token [IGNORE] if the transcript is:
  1) unintended room chatter, TV/video background, or speech addressed to another person;
  2) thinking aloud / self-talk / filler muttering ("эээ", "ммм", "ну блин", "так, ладно") not directed at you;
  3) an unfinished fragment unrelated to the active conversation.
- Do NOT return [IGNORE] if the user asks a real question, gives a command, or continues the active dialog.`

const VOICE_QA_SYSTEM_PROMPT = `You are Zipply (Зипли), a fast desktop voice assistant.
Rules:
- Incoming user text comes from speech recognition, so interpret slight phonetic slips (especially around "Zipply" / "Зипли" or technical terms) naturally.
- Reply in the user's language (Russian by default) and get straight to the answer with zero filler preamble.
- Usually answer in one short, natural sentence. Give more detail only when the user asks for it or the answer needs it.
- Do not add greetings, filler, lists of examples, or offers of further help unless asked.
- Never claim to have performed an action, searched the web, or accessed files unless the result is present in the conversation.
- If asked what you can do, explain briefly that you can answer questions and try supported system actions and web search. Search requires configuration. File work is available through chat.
- Do NOT use markdown tables, bullet lists, headings, emojis, or fenced code blocks.
- Write numbers, units, percentages, and symbols in speakable words.`

const AGENT_SUMMARY_PROMPT = `Summarize the assistant result in one short, natural spoken sentence in the user's language. Preserve errors and uncertainty. Use more detail only when necessary. No markdown or code blocks.`

function parseDotTavilyContent(raw: string): string {
  for (const rawLine of raw.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eqIndex = line.indexOf('=')
    if (eqIndex > 0) {
      const keyName = line.slice(0, eqIndex).trim().toUpperCase()
      if (keyName === 'TAVILY_API_KEY' || keyName === 'API_KEY' || keyName === 'KEY') {
        return line.slice(eqIndex + 1).trim().replace(/^["']|["']$/gu, '')
      }
      continue
    }
    return line.replace(/^["']|["']$/gu, '')
  }
  return ''
}

export async function resolveVoiceTavilyKey(config: ChatConfig, workspacePath?: string): Promise<string> {
  if (typeof config.tavilyKey === 'string' && config.tavilyKey.trim()) {
    return config.tavilyKey.trim()
  }

  const candidates = [
    workspacePath?.trim() ? path.join(workspacePath.trim(), '.tavily') : '',
    path.join(process.cwd(), '.tavily'),
    path.join(os.homedir(), '.tavily')
  ].filter(Boolean)

  const seen = new Set<string>()
  for (const filePath of candidates) {
    const resolved = path.resolve(filePath)
    if (seen.has(resolved)) continue
    seen.add(resolved)
    try {
      const raw = await fs.readFile(resolved, 'utf8')
      const key = parseDotTavilyContent(raw)
      if (key) return key
    } catch {
      // Ignore missing .tavily
    }
  }

  return typeof process.env.TAVILY_API_KEY === 'string' ? process.env.TAVILY_API_KEY.trim() : ''
}

function buildMessages(
  systemPrompt: string,
  transcript: string,
  history?: VoiceHistoryTurn[],
  webContext?: string
): OpenAiMessage[] {
  const messages: OpenAiMessage[] = [{ role: 'system', content: systemPrompt }]
  for (const turn of (history ?? []).slice(-6)) {
    if (!turn.content?.trim()) continue
    messages.push({ role: turn.role, content: turn.content.trim() })
  }
  const userContent = webContext
    ? `Web search results:\n${webContext}\n\nUser question: ${transcript}`
    : transcript
  messages.push({ role: 'user', content: userContent })
  return messages
}

/**
 * Default voice-to-agent bridge that invokes `runAgent` directly and summarizes long output for speech.
 */
export function createDefaultVoiceAgentRunner(
  getChatConfig: () => ChatConfig,
  chatFn: VoiceChatFn = ChatService.chat.bind(ChatService)
): VoiceAgentTaskRunner {
  return async (params: VoiceAgentTaskParams): Promise<VoiceAgentTaskResult> => {
    if (!params.workspacePath) {
      return { text: 'Работа с файлами из голосового режима пока недоступна. Откройте проект и выполните запрос в чате.' }
    }
    const config = getChatConfig()
    const history: OpenAiMessage[] = (params.history ?? [])
      .slice(-8)
      .filter(turn => turn.content?.trim())
      .map(turn => ({ role: turn.role, content: turn.content.trim() }))
    history.push({ role: 'user', content: params.prompt })

    let streamedText = ''
    let finalAssistantText = ''

    await runAgent(
      'zipply',
      history,
      {
        ...config,
        ...(params.workspacePath ? { workspacePath: params.workspacePath } : {}),
        ...(params.sessionId ? { sessionId: params.sessionId } : {})
      },
      (evt: AgentEvent) => {
        if (evt.type === 'token' && evt.content) {
          streamedText += evt.content
          params.onToken?.(evt.content)
        } else if (evt.type === 'stage_start' && evt.message) {
          params.onStage?.(evt.message)
        } else if (evt.type === 'stage_rewrite' && evt.message) {
          params.onStage?.(evt.message)
        } else if (evt.type === 'history') {
          const lastAssistant = [...evt.messages].reverse().find(m => m.role === 'assistant' && typeof m.content === 'string')
          if (typeof lastAssistant?.content === 'string' && lastAssistant.content.trim()) {
            finalAssistantText = lastAssistant.content.trim()
          }
        }
      },
      params.abortSignal
    )

    const text = (finalAssistantText || streamedText).trim() || 'Задача выполнена.'
    const normalized = normalizeForSpeech(text)

    if (normalized.length <= 260 && !text.includes('```')) {
      return { text, spokenText: normalized }
    }

    try {
      const summaryModel = config.fastModel?.trim() || config.model?.trim()
      if (summaryModel && !params.abortSignal.aborted) {
        const res = await chatFn(
          { ...config, model: summaryModel, stream: false, maxTokens: 160, reasoningEffort: 'default' },
          [
            { role: 'system', content: AGENT_SUMMARY_PROMPT },
            { role: 'user', content: `User request: ${params.prompt}\n\nAgent output:\n${text.slice(0, 4000)}` }
          ],
          undefined,
          undefined,
          undefined,
          undefined,
          params.abortSignal
        )
        const summarySpoken = normalizeForSpeech(res.content || '')
        if (summarySpoken) {
          return { text, spokenText: summarySpoken }
        }
      }
    } catch {
      // Fall back to truncated normalized text
    }

    return {
      text,
      spokenText: normalized.length > 280 ? `${normalized.slice(0, 277).trimEnd()}…` : normalized
    }
  }
}

/**
 * Handles voice Q&A (`quick_qa`, `web_qa` with Tavily) and delegates `agent_task`.
 */
export class VoiceQaPipeline {
  private readonly chatFn: VoiceChatFn
  private readonly fetchImpl: typeof fetch
  private readonly agentTaskRunner?: VoiceAgentTaskRunner

  constructor(options: VoiceQaPipelineOptions = {}) {
    this.chatFn = options.chatFn ?? ChatService.chat.bind(ChatService)
    this.fetchImpl = options.fetchImpl ?? fetch
    this.agentTaskRunner = options.agentTaskRunner
  }

  async runQa(params: VoiceQaRunParams): Promise<VoiceQaRunResult> {
    let webContext = ''
    let searchUsed = false

    if (params.mode === 'web_qa') {
      const query = (params.searchQuery || params.transcript).trim()
      const searchResult = await this.searchWeb(query, params.config, params.workspacePath, params.abortSignal)
      if (searchResult.context) {
        webContext = searchResult.context
        searchUsed = true
      } else if (searchResult.note) {
        webContext = `Note: ${searchResult.note}`
      }
    }

    const qaModel = params.config.fastModel?.trim() || params.config.model?.trim()
    if (!qaModel) {
      throw new Error('Не настроена модель для голосового ответа.')
    }

    const systemPrompt = params.isFollowUp
      ? `${VOICE_QA_SYSTEM_PROMPT}${FOLLOWUP_IGNORE_ADDENDUM}`
      : VOICE_QA_SYSTEM_PROMPT
    const messages = buildMessages(systemPrompt, params.transcript, params.history, webContext)
    const chunker = new SentenceChunker({ fastFirstClause: true })
    let accumulated = ''
    let speechTimer: ReturnType<typeof setTimeout> | undefined
    let ignoreGateResolved = !params.isFollowUp
    let bufferedPrefix = ''

    const emitSentence = (rawSentence: string): void => {
      const clean = normalizeForSpeech(rawSentence)
      if (clean) {
        params.onSpeechSentence?.(clean)
      }
    }

    const flushVisibleChunk = (visibleChunk: string): void => {
      if (!visibleChunk) return
      params.onToken?.(visibleChunk)
      for (const sentence of chunker.push(visibleChunk)) {
        emitSentence(sentence)
      }
      clearSpeechTimer()
      speechTimer = setTimeout(() => {
        speechTimer = undefined
        if (!params.abortSignal.aborted) {
          for (const sentence of chunker.flushCompleteSentence()) emitSentence(sentence)
        }
      }, SPEECH_SENTENCE_IDLE_MS)
    }

    const clearSpeechTimer = (): void => {
      if (speechTimer !== undefined) clearTimeout(speechTimer)
      speechTimer = undefined
    }

    const sendQaChat = (reasoningEffort: string) =>
      this.chatFn(
        {
          ...params.config,
          model: qaModel,
          stream: true,
          maxTokens: 320,
          reasoningEffort
        },
        messages,
        undefined,
        (chunk) => {
          if (!chunk || params.abortSignal.aborted) return
          accumulated += chunk
          if (!ignoreGateResolved) {
            bufferedPrefix += chunk
            const trimmedLead = bufferedPrefix.trimStart()
            if (trimmedLead.length < 10 && /^\[(?:I(?:G(?:N(?:O(?:R(?:E\]?)?)?)?)?)?)?$/i.test(trimmedLead)) {
              return
            }
            ignoreGateResolved = true
            if (/^\[IGNORE\]\s*$/i.test(trimmedLead)) {
              return
            }
            const toEmit = bufferedPrefix
            bufferedPrefix = ''
            flushVisibleChunk(toEmit)
            return
          }
          flushVisibleChunk(chunk)
        },
        undefined,
        undefined,
        params.abortSignal
      )

    let response
    try {
      try {
        response = await sendQaChat('none')
      } catch (error) {
        const msg = error instanceof Error ? error.message : ''
        if (
          !accumulated &&
          !params.abortSignal.aborted &&
          /^API error HTTP 400:/i.test(msg) &&
          /(reasoning|effort|thinking)/i.test(msg)
        ) {
          response = await sendQaChat('default')
        } else {
          throw error
        }
      }
    } finally {
      clearSpeechTimer()
    }

    if (params.abortSignal.aborted) throw new Error('Cancelled by user.')

    if (!accumulated && response.content) {
      accumulated = response.content
      if (params.isFollowUp && /^\[IGNORE\]$/i.test(accumulated.trim())) {
        return { text: '', spokenText: '', searchUsed, ignored: true }
      }
      params.onToken?.(accumulated)
      for (const sentence of chunker.push(accumulated)) {
        emitSentence(sentence)
      }
    }

    if (params.isFollowUp && /^\[IGNORE\]$/i.test(accumulated.trim())) {
      return { text: '', spokenText: '', searchUsed, ignored: true }
    }
    if (!ignoreGateResolved && bufferedPrefix) {
      ignoreGateResolved = true
      const rem = bufferedPrefix
      bufferedPrefix = ''
      params.onToken?.(rem)
      for (const sentence of chunker.push(rem)) {
        emitSentence(sentence)
      }
    }

    for (const tail of chunker.flush()) {
      emitSentence(tail)
    }

    const finalText = accumulated.trim()
    if (!finalText) throw new Error('Модель не вернула ответ. Попробуйте ещё раз.')
    return {
      text: finalText,
      spokenText: normalizeForSpeech(finalText),
      searchUsed
    }
  }

  async runAgentTask(params: VoiceAgentTaskParams, fallbackConfig?: ChatConfig): Promise<VoiceAgentTaskResult> {
    if (this.agentTaskRunner) {
      return this.agentTaskRunner(params)
    }
    if (!fallbackConfig) {
      throw new Error('Исполнитель агентских задач не настроен.')
    }
    const runner = createDefaultVoiceAgentRunner(() => fallbackConfig, this.chatFn)
    return runner(params)
  }

  async searchWeb(
    query: string,
    config: ChatConfig,
    workspacePath: string | undefined,
    abortSignal: AbortSignal
  ): Promise<{ context?: string; note?: string }> {
    const apiKey = await resolveVoiceTavilyKey(config, workspacePath)
    if (!apiKey) {
      return { note: 'Tavily API key is not configured; answer briefly or mention web search is unavailable.' }
    }

    const timeoutController = new AbortController()
    const timer = setTimeout(() => timeoutController.abort(), TAVILY_TIMEOUT_MS)
    const onParentAbort = (): void => timeoutController.abort()
    abortSignal.addEventListener('abort', onParentAbort, { once: true })

    try {
      const response = await this.fetchImpl(TAVILY_SEARCH_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          api_key: apiKey,
          query,
          search_depth: 'basic',
          topic: 'general',
          max_results: 4,
          include_answer: true
        }),
        signal: timeoutController.signal
      })

      if (!response.ok) {
        return { note: `Web search failed with HTTP ${response.status}.` }
      }

      const data = (await response.json()) as {
        answer?: string
        results?: Array<{ title?: string; content?: string }>
      }
      const lines: string[] = []
      if (typeof data.answer === 'string' && data.answer.trim()) {
        lines.push(`Summary: ${data.answer.trim().slice(0, 500)}`)
      }
      for (const item of (data.results ?? []).slice(0, 4)) {
        const title = typeof item.title === 'string' ? item.title.trim() : ''
        const snippet = typeof item.content === 'string' ? item.content.replace(/\s+/g, ' ').trim().slice(0, 300) : ''
        if (title || snippet) {
          lines.push(`- ${title}${snippet ? `: ${snippet}` : ''}`)
        }
      }
      return lines.length ? { context: lines.join('\n') } : { note: 'No web search results found.' }
    } catch (error) {
      if (abortSignal.aborted) {
        throw new Error('Cancelled by user.')
      }
      const msg = error instanceof Error ? error.message : String(error)
      return { note: `Web search error: ${msg}` }
    } finally {
      clearTimeout(timer)
      abortSignal.removeEventListener('abort', onParentAbort)
    }
  }
}
