import type { ChatConfig } from '../../agent/services/ChatService'
import type {
  VoiceContextGateRequest,
  VoiceContextGateResult,
  VoiceIntentRoute,
  VoiceToolkitStatus,
  VoiceTtsChunkEvent,
  VoiceTurnEvent,
  VoiceTurnPhase,
  VoiceTurnStartRequest
} from '../../../shared/voiceAssistant'
import { FishAudioTtsService, type FishAudioConfig } from './FishAudioTtsService'
import { VoiceActionExecutor } from './VoiceActionExecutor'
import { VoiceAgent } from './VoiceAgent'
import { VoiceContextClassifier } from './VoiceContextClassifier'
import { VoiceTerminalService } from './VoiceTerminalService'
import {
  detectDeterministicToolkit,
  mightNeedToolkit,
  VoiceFastClassifier
} from './VoiceFastClassifier'
import {
  isDeterministicFarewellCommand,
  isDeterministicStopCommand,
  VoiceIntentRouter
} from './VoiceIntentRouter'
import { VoiceQaPipeline } from './VoiceQaPipeline'
import { VoiceScreenService } from './VoiceScreenService'
import { normalizeForSpeech, SentenceChunker } from './VoiceTextNormalizer'
import type { VoiceCodingBridge } from './VoiceCodingBridge'

export interface VoiceTurnCallbacks {
  onTurnEvent: (event: VoiceTurnEvent) => void
  onTtsChunk: (event: VoiceTtsChunkEvent) => void
}

export interface VoiceTurnOrchestratorDeps {
  getChatConfig: () => ChatConfig
  getFishAudioConfig?: () => FishAudioConfig
  directQaOnly?: boolean
  fastToolkits?: boolean
  fastClassifier?: VoiceFastClassifier
  screenService?: VoiceScreenService
  terminalService?: VoiceTerminalService
  voiceAgent?: VoiceAgent
  router?: VoiceIntentRouter
  actionExecutor?: VoiceActionExecutor
  qaPipeline?: VoiceQaPipeline
  ttsService?: FishAudioTtsService
  codingBridge?: VoiceCodingBridge
}

interface ActiveTurn {
  turnId: string
  controller: AbortController
}

interface TtsSlot {
  text: string
  state: 'pending' | 'running' | 'done'
  buffered: VoiceTtsChunkEvent[]
}

const MAX_PARALLEL_TTS = 2

function createTurnTtsQueue(params: {
  turnId: string
  route: () => VoiceIntentRoute
  enabled: boolean
  fishConfig: FishAudioConfig
  ttsService: FishAudioTtsService
  abortSignal: AbortSignal
  onSpeakingStart: () => void
  onTtsChunk: (event: VoiceTtsChunkEvent) => void
}) {
  let seq = 0
  let startedSpeaking = false
  let hasAttempted = false
  let hasError = false
  let configurationReported = false

  const slots: TtsSlot[] = []
  let emitCursor = 0
  let runningCount = 0
  let finishedWaiters: Array<() => void> = []

  const canSpeak = params.enabled && params.fishConfig.enabled !== false && Boolean(params.fishConfig.apiKey?.trim())

  const resolveIdleIfDone = (): void => {
    if (runningCount === 0 && emitCursor >= slots.length) {
      const waiters = finishedWaiters
      finishedWaiters = []
      for (const resolve of waiters) resolve()
    }
  }

  const flushOrdered = (): void => {
    while (emitCursor < slots.length) {
      const cur = slots[emitCursor]
      while (cur.buffered.length > 0 && !hasError && !params.abortSignal.aborted) {
        const nextChunk = cur.buffered.shift()!
        if (!startedSpeaking) {
          startedSpeaking = true
          params.onSpeakingStart()
        }
        params.onTtsChunk({ ...nextChunk, seq: seq++ })
      }
      if (cur.state === 'done') {
        emitCursor++
      } else {
        break
      }
    }
    resolveIdleIfDone()
  }

  const pump = (): void => {
    if (hasError || params.abortSignal.aborted) {
      for (const slot of slots) {
        if (slot.state === 'pending') slot.state = 'done'
      }
      flushOrdered()
      return
    }

    while (runningCount < MAX_PARALLEL_TTS) {
      const idx = slots.findIndex(s => s.state === 'pending')
      if (idx < 0) break
      const slot = slots[idx]
      slot.state = 'running'
      runningCount++
      hasAttempted = true

      void params.ttsService
        .synthesize({
          turnId: params.turnId,
          text: slot.text,
          config: params.fishConfig,
          onChunk: (chunk) => {
            if (params.abortSignal.aborted || hasError) return
            if (idx === emitCursor) {
              if (!startedSpeaking) {
                startedSpeaking = true
                params.onSpeakingStart()
              }
              params.onTtsChunk({ ...chunk, seq: seq++ })
            } else {
              slot.buffered.push(chunk)
            }
          },
          abortSignal: params.abortSignal,
          startSeq: 0,
          emitFinal: false
        })
        .then((res) => {
          if (res.error && !hasError) {
            hasError = true
            if (!params.abortSignal.aborted) {
              params.onTtsChunk({
                turnId: params.turnId,
                seq: seq++,
                mimeType: 'audio/pcm;rate=24000',
                final: true,
                error: res.error
              })
            }
          }
        })
        .catch((err) => {
          if (!hasError && !params.abortSignal.aborted) {
            hasError = true
            params.onTtsChunk({
              turnId: params.turnId,
              seq: seq++,
              mimeType: 'audio/pcm;rate=24000',
              final: true,
              error: err instanceof Error ? err.message : String(err)
            })
          }
        })
        .finally(() => {
          runningCount--
          slot.state = 'done'
          flushOrdered()
          pump()
        })
    }
  }

  const enqueue = (sentence: string): void => {
    const clean = sentence.trim()
    if (!clean || params.abortSignal.aborted || hasError) return
    if (!canSpeak) {
      if (params.enabled && !configurationReported) {
        configurationReported = true
        params.onTtsChunk({
          turnId: params.turnId,
          seq,
          mimeType: 'audio/pcm;rate=24000',
          final: true,
          error: params.fishConfig.enabled === false
            ? 'Озвучивание отключено в настройках Fish Audio.'
            : 'Укажите ключ Fish Audio в настройках, чтобы включить голосовой ответ.'
        })
      }
      return
    }

    slots.push({ text: clean, state: 'pending', buffered: [] })
    pump()
  }

  const finish = async (): Promise<void> => {
    if (runningCount > 0 || emitCursor < slots.length) {
      await new Promise<void>((resolve) => {
        finishedWaiters.push(resolve)
        pump()
      })
    }
    if (hasAttempted && !hasError && !params.abortSignal.aborted) {
      params.onTtsChunk({
        turnId: params.turnId,
        seq,
        mimeType: 'audio/pcm;rate=24000',
        final: true
      })
    }
  }

  return { enqueue, finish }
}

/**
 * Coordinates classification, OS action / Q&A / agent execution, and pipelined TTS per sender.
 */
export class VoiceTurnOrchestrator {
  private readonly getChatConfig: () => ChatConfig
  private readonly getFishAudioConfig: () => FishAudioConfig
  private readonly directQaOnly: boolean
  private readonly fastToolkits: boolean
  private readonly fastClassifier: VoiceFastClassifier
  private readonly screenService: VoiceScreenService
  private readonly terminalService: VoiceTerminalService
  private readonly router: VoiceIntentRouter
  private readonly voiceAgent?: VoiceAgent
  private readonly contextClassifier: VoiceContextClassifier
  private readonly actionExecutor: VoiceActionExecutor
  private readonly qaPipeline: VoiceQaPipeline
  private readonly ttsService: FishAudioTtsService
  private readonly codingBridge?: VoiceCodingBridge
  private readonly activeTurns = new Map<string, ActiveTurn>()

  constructor(deps: VoiceTurnOrchestratorDeps) {
    this.getChatConfig = deps.getChatConfig
    this.getFishAudioConfig = deps.getFishAudioConfig ?? (() => ({ apiKey: '', voiceId: '', enabled: false }))
    this.directQaOnly = deps.directQaOnly ?? true
    this.fastToolkits = deps.fastToolkits ?? false
    this.fastClassifier = deps.fastClassifier ?? new VoiceFastClassifier()
    this.screenService = deps.screenService ?? new VoiceScreenService()
    this.terminalService = deps.terminalService ?? new VoiceTerminalService()
    this.router = deps.router ?? new VoiceIntentRouter()
    this.voiceAgent = deps.voiceAgent
    this.contextClassifier = new VoiceContextClassifier()
    this.actionExecutor = deps.actionExecutor ?? new VoiceActionExecutor()
    this.qaPipeline = deps.qaPipeline ?? new VoiceQaPipeline()
    this.ttsService = deps.ttsService ?? new FishAudioTtsService()
    this.codingBridge = deps.codingBridge
  }

  cancel(senderKey: string, turnId?: string): boolean {
    const active = this.activeTurns.get(senderKey)
    if (!active) return false
    if (turnId && active.turnId !== turnId) return false
    active.controller.abort()
    return true
  }

  async evaluateContextGate(request: VoiceContextGateRequest): Promise<VoiceContextGateResult> {
    return this.contextClassifier.evaluate(request, this.getChatConfig())
  }

  async startTurn(
    senderKey: string,
    request: VoiceTurnStartRequest,
    callbacks: VoiceTurnCallbacks
  ): Promise<void> {
    const previous = this.activeTurns.get(senderKey)
    if (previous) {
      previous.controller.abort()
    }

    const controller = new AbortController()
    this.activeTurns.set(senderKey, { turnId: request.turnId, controller })

    const emitPhase = (phase: VoiceTurnPhase, route?: VoiceIntentRoute, label?: string): void => {
      callbacks.onTurnEvent({
        turnId: request.turnId,
        type: 'phase',
        phase,
        ...(route ? { route } : {}),
        ...(label ? { label } : {})
      })
    }

    let effectiveRoute: VoiceIntentRoute = 'quick_qa'
    let speakingEmitted = false

    const ttsQueue = createTurnTtsQueue({
      turnId: request.turnId,
      route: () => effectiveRoute,
      enabled: request.speakResponse !== false,
      fishConfig: this.getFishAudioConfig(),
      ttsService: this.ttsService,
      abortSignal: controller.signal,
      onSpeakingStart: () => {
        if (!speakingEmitted && !controller.signal.aborted) {
          speakingEmitted = true
          emitPhase('speaking', effectiveRoute)
        }
      },
      onTtsChunk: callbacks.onTtsChunk
    })

    try {
      const transcript = request.transcript.trim()
      if (isDeterministicStopCommand(transcript) || isDeterministicFarewellCommand(transcript)) {
        emitPhase('cancelled', 'stop')
        return
      }

      const baseConfig = this.getChatConfig()
      const voiceModel = baseConfig.fastModel?.trim() || baseConfig.model?.trim() || ''
      const config: ChatConfig = {
        ...baseConfig,
        model: voiceModel,
        fastModel: voiceModel,
        classifierModel: voiceModel
      }
      const qaTranscript = request.concise
        ? `${transcript}\n[Ответь максимально кратко и по делу, 1–2 предложения]`
        : transcript
      if (this.fastToolkits) {
        const emitToolkit = (toolkit: VoiceToolkitStatus): void => {
          if (!controller.signal.aborted) {
            callbacks.onTurnEvent({ turnId: request.turnId, type: 'toolkit', toolkit })
          }
        }
        if (mightNeedToolkit(transcript, request.history) && !detectDeterministicToolkit(transcript)) {
          emitPhase('classifying')
        }
        const toolkitDecision = await this.fastClassifier.classify({
          transcript,
          config: baseConfig,
          history: request.history,
          abortSignal: controller.signal
        })
        if (controller.signal.aborted) {
          emitPhase('cancelled')
          return
        }

        const agent = this.voiceAgent ?? new VoiceAgent()
        const onToken = (content: string) => {
          if (!controller.signal.aborted) {
            callbacks.onTurnEvent({ turnId: request.turnId, type: 'token', content })
          }
        }
        const onSpeechSentence = (sentence: string) => {
          ttsQueue.enqueue(sentence)
        }

        if (toolkitDecision.toolkit === 'screenshot') {
          effectiveRoute = 'os_action'
          emitPhase('acting', 'os_action', 'Делаю скриншот')
          emitToolkit({ kind: 'screenshot', state: 'running', label: 'Делаю скриншот' })
          try {
            const shot = await this.screenService.saveFastScreenshot()
            if (controller.signal.aborted) {
              emitPhase('cancelled')
              return
            }
            emitToolkit({
              kind: 'screenshot',
              state: 'done',
              label: 'Скриншот сохранён',
              detail: shot.fileName
            })
            callbacks.onTurnEvent({
              turnId: request.turnId,
              type: 'action',
              title: 'Скриншот сохранён',
              detail: shot.filePath,
              ok: true
            })
            const spoken = 'Готово, сэр. Скриншот сохранён и скопирован в буфер обмена.'
            ttsQueue.enqueue(spoken)
            await ttsQueue.finish()
            if (controller.signal.aborted) {
              emitPhase('cancelled')
              return
            }
            callbacks.onTurnEvent({
              turnId: request.turnId,
              type: 'final',
              text: spoken,
              route: 'os_action',
              spokenText: spoken
            })
            emitPhase('done', 'os_action')
            return
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err)
            emitToolkit({
              kind: 'screenshot',
              state: 'error',
              label: 'Не удалось сделать скриншот',
              detail: errMsg
            })
            throw err
          }
        }

        let webContext: string | undefined
        let imageDataUrl: string | undefined

        if (toolkitDecision.toolkit === 'coding_agents') {
          effectiveRoute = 'agent_task'
          emitPhase('acting', 'agent_task', 'Работаю с агентами')
          emitToolkit({
            kind: 'coding_agents',
            state: 'running',
            label: 'Обращаюсь к агентам',
            ...(toolkitDecision.codingAction?.targetQuery ? { detail: toolkitDecision.codingAction.targetQuery } : {})
          })

          if (!this.codingBridge) {
            const msg = 'Мост к кодинг-агентам сейчас недоступен.'
            emitToolkit({ kind: 'coding_agents', state: 'error', label: msg })
            webContext = msg
          } else {
            const bridgeRes = await this.codingBridge.execute(
              toolkitDecision.codingAction ?? { op: 'status' },
              {
                transcript,
                workspacePath: request.workspacePath,
                sessionId: request.sessionId
              }
            )
            if (controller.signal.aborted) {
              emitPhase('cancelled')
              return
            }
            emitToolkit({
              kind: 'coding_agents',
              state: bridgeRes.ok ? 'done' : 'error',
              label: bridgeRes.toolkitLabel,
              ...(bridgeRes.toolkitDetail ? { detail: bridgeRes.toolkitDetail } : {})
            })
            if (bridgeRes.actionCard) {
              callbacks.onTurnEvent({
                turnId: request.turnId,
                type: 'action',
                title: bridgeRes.actionCard.title,
                ...(bridgeRes.actionCard.detail ? { detail: bridgeRes.actionCard.detail } : {}),
                ok: bridgeRes.actionCard.ok
              })
            }
            if (bridgeRes.mode === 'direct_reply') {
              const replyText = (bridgeRes.spokenReply || bridgeRes.toolkitLabel).trim()
              const spoken = normalizeForSpeech(replyText)
              if (replyText) {
                callbacks.onTurnEvent({ turnId: request.turnId, type: 'token', content: replyText })
              }
              if (spoken) {
                this.enqueueTextChunks(spoken, ttsQueue.enqueue)
              }
              await ttsQueue.finish()
              if (controller.signal.aborted) {
                emitPhase('cancelled')
                return
              }
              callbacks.onTurnEvent({
                turnId: request.turnId,
                type: 'final',
                text: replyText,
                route: 'agent_task',
                ...(spoken ? { spokenText: spoken } : {})
              })
              emitPhase('done', 'agent_task')
              return
            }
            webContext = bridgeRes.contextText
          }
        } else if (toolkitDecision.toolkit === 'terminal') {
          const cmd = (toolkitDecision.command || qaTranscript).trim()
          effectiveRoute = 'os_action'
          emitPhase('acting', 'os_action', 'Выполняю команду')
          emitToolkit({
            kind: 'terminal',
            state: 'running',
            label: 'Выполняю в терминале',
            detail: cmd
          })
          const termRes = await this.terminalService.runCommand(cmd)
          if (controller.signal.aborted) {
            emitPhase('cancelled')
            return
          }
          if (termRes.ok) {
            emitToolkit({
              kind: 'terminal',
              state: 'done',
              label: 'Команда выполнена',
              detail: cmd
            })
            webContext = `Вывод команды в терминале (${termRes.command}):\n${termRes.stdout || '(пустой вывод)'}`
          } else {
            emitToolkit({
              kind: 'terminal',
              state: 'error',
              label: termRes.blocked ? 'Команда заблокирована' : 'Ошибка команды',
              detail: termRes.error || cmd
            })
            webContext = `Команда в терминале (${termRes.command}) завершилась ошибкой: ${termRes.error || termRes.stderr || 'неизвестная ошибка'}`
          }
        } else if (toolkitDecision.toolkit === 'web_search') {
          effectiveRoute = 'web_qa'
          const searchQuery = toolkitDecision.query || transcript
          emitPhase('searching', 'web_qa', 'Ищу в интернете')
          emitToolkit({
            kind: 'web_search',
            state: 'running',
            label: 'Ищу в интернете',
            detail: searchQuery
          })
          const searchRes = await this.qaPipeline.searchWeb(
            searchQuery,
            baseConfig,
            request.workspacePath,
            controller.signal
          )
          if (controller.signal.aborted) {
            emitPhase('cancelled')
            return
          }
          if (searchRes.context) {
            webContext = searchRes.context
            emitToolkit({
              kind: 'web_search',
              state: 'done',
              label: 'Найдено в сети',
              detail: searchQuery
            })
          } else {
            webContext = searchRes.note ? `Note: ${searchRes.note}` : undefined
            emitToolkit({
              kind: 'web_search',
              state: 'error',
              label: 'Поиск недоступен',
              detail: searchRes.note || searchQuery
            })
          }
        } else if (toolkitDecision.toolkit === 'see_screen') {
          effectiveRoute = 'quick_qa'
          emitPhase('acting', 'quick_qa', 'Смотрю экран')
          emitToolkit({
            kind: 'see_screen',
            state: 'running',
            label: 'Смотрю экран',
            ...(toolkitDecision.focus ? { detail: toolkitDecision.focus } : {})
          })
          try {
            const capture = await this.screenService.captureForVision()
            if (controller.signal.aborted) {
              emitPhase('cancelled')
              return
            }
            imageDataUrl = capture.dataUrl
            emitToolkit({
              kind: 'see_screen',
              state: 'done',
              label: 'Экран проанализирован'
            })
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err)
            emitToolkit({
              kind: 'see_screen',
              state: 'error',
              label: 'Экран недоступен',
              detail: errMsg
            })
            webContext = `Note: screen capture failed (${errMsg}). Explain briefly to the user.`
          }
        } else {
          effectiveRoute = 'quick_qa'
        }

        emitPhase('thinking', effectiveRoute)
        const qaRes = await agent.runTurn({
          transcript: qaTranscript,
          config,
          history: request.history,
          webContext,
          imageDataUrl,
          fallbackModel: baseConfig.model?.trim(),
          abortSignal: controller.signal,
          onToken,
          onSpeechSentence
        })

        if (qaRes.ignored) {
          emitPhase('cancelled', effectiveRoute)
          return
        }

        await ttsQueue.finish()
        if (controller.signal.aborted) {
          emitPhase('cancelled')
          return
        }

        callbacks.onTurnEvent({
          turnId: request.turnId,
          type: 'final',
          text: qaRes.text,
          route: effectiveRoute,
          ...(qaRes.spokenText ? { spokenText: qaRes.spokenText } : {})
        })
        emitPhase('done', effectiveRoute)
        return
      }

      if (this.directQaOnly) {
        effectiveRoute = 'quick_qa'
        emitPhase('thinking', 'quick_qa')
        const qaRes = this.voiceAgent
          ? await this.voiceAgent.runTurn({
              transcript: qaTranscript,
              config,
              history: request.history,
              abortSignal: controller.signal,
              onToken: (content) => {
                if (controller.signal.aborted) return
                callbacks.onTurnEvent({ turnId: request.turnId, type: 'token', content })
              },
              onSpeechSentence: (sentence) => {
                ttsQueue.enqueue(sentence)
              }
            })
          : await this.qaPipeline.runQa({
              mode: 'quick_qa',
              transcript: qaTranscript,
              config,
              history: request.history,
              workspacePath: request.workspacePath,
              isFollowUp: request.isFollowUp,
              abortSignal: controller.signal,
              onToken: (content) => {
                if (controller.signal.aborted) return
                callbacks.onTurnEvent({ turnId: request.turnId, type: 'token', content })
              },
              onSpeechSentence: (sentence) => {
                ttsQueue.enqueue(sentence)
              }
            })

        if (qaRes.ignored) {
          emitPhase('cancelled', 'quick_qa')
          return
        }

        await ttsQueue.finish()
        if (controller.signal.aborted) {
          emitPhase('cancelled')
          return
        }

        callbacks.onTurnEvent({
          turnId: request.turnId,
          type: 'final',
          text: qaRes.text,
          route: 'quick_qa',
          ...(qaRes.spokenText ? { spokenText: qaRes.spokenText } : {})
        })
        emitPhase('done', 'quick_qa')
        return
      }

      emitPhase('classifying')
      const decision = await this.router.classify({
        transcript,
        config,
        history: request.history,
        workspacePath: request.workspacePath,
        abortSignal: controller.signal
      })

      if (controller.signal.aborted) {
        emitPhase('cancelled')
        return
      }

      effectiveRoute = decision.route

      if (decision.route === 'stop') {
        emitPhase('cancelled', 'stop')
        return
      }

      let finalText = ''
      let finalSpokenText = ''

      if (decision.route === 'os_action' && decision.action) {
        emitPhase('acting', 'os_action')
        const actionRes = await this.actionExecutor.execute(decision.action)
        if (controller.signal.aborted) {
          emitPhase('cancelled')
          return
        }

        callbacks.onTurnEvent({
          turnId: request.turnId,
          type: 'action',
          title: actionRes.title,
          ...(actionRes.detail ? { detail: actionRes.detail } : {}),
          ok: actionRes.ok
        })

        if (actionRes.fallbackToAgent) {
          effectiveRoute = 'agent_task'
          emitPhase('thinking', 'agent_task')
          const agentRes = await this.runAgentRoute(request, config, controller.signal, callbacks, emitPhase)
          finalText = agentRes.text
          finalSpokenText = agentRes.spokenText
          this.enqueueTextChunks(finalSpokenText, ttsQueue.enqueue)
        } else {
          finalText = actionRes.spokenText || actionRes.title
          finalSpokenText = normalizeForSpeech(actionRes.spokenText || actionRes.title)
          if (finalSpokenText) {
            ttsQueue.enqueue(finalSpokenText)
          }
        }
      } else if (decision.route === 'quick_qa' || decision.route === 'web_qa') {
        emitPhase(decision.route === 'web_qa' ? 'searching' : 'thinking', decision.route)
        let transitionedToThinking = decision.route !== 'web_qa'

        const qaRes = await this.qaPipeline.runQa({
          mode: decision.route,
          transcript: qaTranscript,
          searchQuery: decision.searchQuery,
          config,
          history: request.history,
          workspacePath: request.workspacePath,
          isFollowUp: request.isFollowUp,
          abortSignal: controller.signal,
          onToken: (content) => {
            if (controller.signal.aborted) return
            if (!transitionedToThinking) {
              transitionedToThinking = true
              emitPhase('thinking', decision.route)
            }
            callbacks.onTurnEvent({ turnId: request.turnId, type: 'token', content })
          },
          onSpeechSentence: (sentence) => {
            ttsQueue.enqueue(sentence)
          }
        })

        if (qaRes.ignored) {
          emitPhase('cancelled', decision.route)
          return
        }

        finalText = qaRes.text
        finalSpokenText = qaRes.spokenText
      } else {
        effectiveRoute = 'agent_task'
        emitPhase('thinking', 'agent_task')
        const agentRes = await this.runAgentRoute(request, config, controller.signal, callbacks, emitPhase)
        finalText = agentRes.text
        finalSpokenText = agentRes.spokenText
        this.enqueueTextChunks(finalSpokenText, ttsQueue.enqueue)
      }

      await ttsQueue.finish()
      if (controller.signal.aborted) {
        emitPhase('cancelled')
        return
      }

      callbacks.onTurnEvent({
        turnId: request.turnId,
        type: 'final',
        text: finalText,
        route: effectiveRoute,
        ...(finalSpokenText ? { spokenText: finalSpokenText } : {})
      })
      emitPhase('done', effectiveRoute)
    } catch (error) {
      if (controller.signal.aborted || (error instanceof Error && error.message === 'Cancelled by user.')) {
        emitPhase('cancelled')
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      callbacks.onTurnEvent({
        turnId: request.turnId,
        type: 'error',
        message
      })
      emitPhase('error')
    } finally {
      if (this.activeTurns.get(senderKey)?.controller === controller) {
        this.activeTurns.delete(senderKey)
      }
    }
  }

  private async runAgentRoute(
    request: VoiceTurnStartRequest,
    config: ChatConfig,
    abortSignal: AbortSignal,
    callbacks: VoiceTurnCallbacks,
    emitPhase: (phase: VoiceTurnPhase, route?: VoiceIntentRoute, label?: string) => void
  ): Promise<{ text: string; spokenText: string }> {
    const res = await this.qaPipeline.runAgentTask(
      {
        prompt: request.transcript.trim(),
        history: request.history,
        workspacePath: request.workspacePath,
        sessionId: request.sessionId,
        abortSignal,
        onStage: (label) => {
          if (!abortSignal.aborted) {
            emitPhase('thinking', 'agent_task', label)
          }
        },
        onToken: (content) => {
          if (!abortSignal.aborted) {
            callbacks.onTurnEvent({ turnId: request.turnId, type: 'token', content })
          }
        }
      },
      config
    )
    const text = res.text.trim()
    const spokenText = normalizeForSpeech(res.spokenText || text)
    return { text, spokenText }
  }

  private enqueueTextChunks(text: string, enqueue: (sentence: string) => void): void {
    if (!text.trim()) return
    const chunker = new SentenceChunker()
    for (const chunk of chunker.push(text)) {
      enqueue(chunk)
    }
    for (const tail of chunker.flush()) {
      enqueue(tail)
    }
  }
}
