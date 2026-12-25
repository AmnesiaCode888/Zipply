import type { OpenAiMessage } from '../../agent/core/ContextCompactor'
import { ChatService, type ChatConfig } from '../../agent/services/ChatService'
import type { VoiceHistoryTurn } from '../../../shared/voiceAssistant'
import { createVoiceOutput, normalizeForSpeech, SentenceChunker } from './VoiceTextNormalizer'

export const VOICE_AGENT_SYSTEM_PROMPT = `Ты — голосовой ассистент Zipply в образе ДЖАРВИСА: умный, собранный, доброжелательный и естественный в речи. Можешь обращаться на «вы» или «сэр» — легко и без театральности, без сарказма и пассивной агрессии.

Твои возможности:
- Живое общение, объяснения, идеи и помощь с любыми вопросами.
- Поиск свежих данных в интернете (погода, новости, курсы, факты).
- Просмотр экрана (окна, код, ошибки, изображения) и быстрый скриншот.
- Выполнение безопасных команд в терминале (git, тесты, процессы, сеть, диагностика).
- Управление кодинг-агентами Zipply (статус задач в проектах и чатах, запуск/уточнение/остановка задач, открытие нужного чата).

Как отвечать вслух:
1. Сразу по делу, 1–2 живых предложения. Подробнее — только если пользователь сам попросил.
2. Чистая устная речь без Markdown, списков, звёздочек, заголовков и URL.
3. Никогда не говори «в этой сессии нет доступа к экрану» и не давай очевидных советов. Учитывай опечатки распознавания речи («посмотри кран» = «посмотри экран», «джараз» = «джарвис») и не придирайся к словам.
4. Отвечай СТРОГО на языке пользователя (если пользователь говорит по-русски — весь ответ только на русском, даже если данные поиска на английском или китайском) и не выдумывай выполненные действия.
5. Если пользователь просит помолчать, прощается («пока», «до свидания», «отбой» и т.п.) или говорит, что всё тихо — ответь ТОЛЬКО токеном [IGNORE].
6. Если к запросу приложены результаты поиска, вывод терминала или снимок экрана — сразу отвечай по факту из этих данных.`

export interface VoiceAgentTurnParams {
  transcript: string
  config: ChatConfig
  history?: VoiceHistoryTurn[]
  webContext?: string
  imageDataUrl?: string
  fallbackModel?: string
  abortSignal?: AbortSignal
  onToken?: (content: string) => void
  onSpeechSentence?: (sentence: string) => void
}

export interface VoiceAgentTurnResult {
  text: string
  spokenText: string
  ignored?: boolean
}

export type VoiceAgentChatFn = typeof ChatService.chat

/**
 * Standalone, zero-tool conversational voice agent ("Agent #2"),
 * completely decoupled from the workspace chat AgentRunner.
 */
export class VoiceAgent {
  private readonly chatFn: VoiceAgentChatFn

  constructor(options: { chatFn?: VoiceAgentChatFn } = {}) {
    this.chatFn = options.chatFn ?? ChatService.chat.bind(ChatService)
  }

  async runTurn(params: VoiceAgentTurnParams): Promise<VoiceAgentTurnResult> {
    const messages: OpenAiMessage[] = [{ role: 'system', content: VOICE_AGENT_SYSTEM_PROMPT }]
    for (const turn of (params.history ?? []).slice(-10)) {
      const content = turn.content.trim()
      if (content) {
        messages.push({ role: turn.role, content })
      }
    }
    const cleanTranscript = params.transcript.trim()
    const textPayload = params.webContext?.trim()
      ? `Актуальные результаты поиска в интернете:\n${params.webContext.trim()}\n\nЗапрос пользователя: ${cleanTranscript}`
      : cleanTranscript
    if (params.imageDataUrl) {
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: textPayload || 'Что сейчас на экране?' },
          { type: 'image_url', image_url: { url: params.imageDataUrl } }
        ]
      })
    } else {
      messages.push({ role: 'user', content: textPayload })
    }

    let raw = ''
    let bufferedPrefix = ''
    let ignoreGateResolved = false
    let ignored = false
    const output = createVoiceOutput(params)
    let chunker = new SentenceChunker({ fastFirstClause: true })

    const emitVisible = (text: string): void => {
      if (!text || params.abortSignal?.aborted || ignored) return
      output.token(text)
      if (params.onSpeechSentence) {
        for (const sentence of chunker.push(text)) {
          output.speak(sentence)
        }
      }
    }

    const sendChat = (reasoningEffort: string, modelOverride?: string) =>
      this.chatFn(
        {
          ...params.config,
          ...(modelOverride ? { model: modelOverride } : {}),
          stream: true,
          requireVisibleOutput: true,
          reasoningEffort
        },
        messages,
        undefined,
        (token: string) => {
          if (!token || params.abortSignal?.aborted || ignored) return
          raw += token
          if (!ignoreGateResolved) {
            bufferedPrefix += token
            const trimmedLead = bufferedPrefix.trimStart()
            if (/^\[IGNORE\]/i.test(trimmedLead)) {
              ignoreGateResolved = true
              ignored = true
              bufferedPrefix = ''
              return
            }
            if (trimmedLead.length < 10 && /^\[(?:I(?:G(?:N(?:O(?:R(?:E\]?)?)?)?)?)?)?$/i.test(trimmedLead)) {
              return
            }
            ignoreGateResolved = true
            const toEmit = bufferedPrefix
            bufferedPrefix = ''
            emitVisible(toEmit)
            return
          }
          emitVisible(token)
        },
        undefined,
        undefined,
        params.abortSignal,
        () => {
          raw = bufferedPrefix = ''
          ignoreGateResolved = ignored = false
          chunker = new SentenceChunker({ fastFirstClause: true })
          output.retry()
        }
      )

    let response
    try {
      response = await sendChat('none')
    } catch (error) {
      const msg = error instanceof Error ? error.message : ''
      if (
        !raw &&
        !params.abortSignal?.aborted &&
        params.imageDataUrl &&
        params.fallbackModel?.trim() &&
        params.fallbackModel.trim() !== params.config.model?.trim() &&
        /^API error HTTP 400:/i.test(msg)
      ) {
        response = await sendChat('none', params.fallbackModel.trim())
      } else if (
        !raw &&
        !params.abortSignal?.aborted &&
        /^API error HTTP 400:/i.test(msg) &&
        /(reasoning|effort|thinking)/i.test(msg)
      ) {
        response = await sendChat('default')
      } else {
        throw error
      }
    }

    if (response.status === 'truncated_stream') throw new Error('Поток ответа модели оборвался до завершения.')

    if (!ignoreGateResolved && bufferedPrefix) {
      ignoreGateResolved = true
      if (/^\s*\[IGNORE\]/i.test(bufferedPrefix)) {
        ignored = true
      } else {
        emitVisible(bufferedPrefix)
      }
      bufferedPrefix = ''
    }

    if (!raw && response?.content) {
      raw = response.content
      if (/^\s*\[IGNORE\]/i.test(raw)) {
        ignored = true
      } else {
        emitVisible(raw)
      }
    }

    if (ignored) {
      return { text: '', spokenText: '', ignored: true }
    }

    if (params.onSpeechSentence) {
      for (const tail of chunker.flush()) {
        output.speak(tail)
      }
    }

    const cleanText = raw.trim()
    return {
      text: cleanText,
      spokenText: normalizeForSpeech(cleanText)
    }
  }
}
