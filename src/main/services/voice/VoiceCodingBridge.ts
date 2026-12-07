import type { TrayAgentChatItem, TrayCodingCommandResult, TrayStateSnapshot } from '../../../shared/tray'
import type { VoiceCodingAgentAction } from '../../../shared/voiceAssistant'

export interface VoiceCodingBridgeDeps {
  getSnapshot: () => TrayStateSnapshot
  dispatchCommand: (params: {
    op: 'dispatch' | 'steer' | 'stop' | 'open_chat'
    prompt?: string
    targetQuery?: string
    sessionId?: string
    folderPath?: string
    newChat?: boolean
  }) => Promise<TrayCodingCommandResult>
}

export interface VoiceCodingExecutionResult {
  ok: boolean
  mode: 'context' | 'direct_reply'
  toolkitLabel: string
  toolkitDetail?: string
  contextText?: string
  spokenReply?: string
  actionCard?: { title: string; detail?: string; ok: boolean }
}

function formatAgentLine(agent: TrayAgentChatItem): string {
  const statusRu =
    agent.status === 'waiting_approval'
      ? 'ЖДЁТ ПОДТВЕРЖДЕНИЯ'
      : agent.status === 'waiting_question'
        ? 'ЖДЁТ ОТВЕТА НА ВОПРОС'
        : agent.status === 'working'
          ? 'работает'
          : agent.status === 'error'
            ? 'завершился с ошибкой'
            : 'завершил задачу'
  const detail = agent.detail ? ` — ${agent.detail}` : agent.statusLabel ? ` — ${agent.statusLabel}` : ''
  const folder = agent.folderPath ? ` [папка: ${agent.folderPath}]` : ''
  return `- «${agent.title}» (${statusRu}${detail})${folder}`
}

export function buildCodingAgentsStatusContext(snapshot: TrayStateSnapshot, targetQuery?: string): string {
  const query = (targetQuery || '').trim().toLowerCase()
  const filtered = query
    ? snapshot.agents.filter(
        (a) => a.title.toLowerCase().includes(query) || (a.folderPath || '').toLowerCase().includes(query)
      )
    : snapshot.agents

  const active = filtered.filter((a) => a.status === 'working')
  const waiting = filtered.filter((a) => a.status === 'waiting_approval' || a.status === 'waiting_question')
  const recent = filtered.filter((a) => a.status === 'completed' || a.status === 'error')

  const lines: string[] = []
  lines.push(`Текущий активный чат ID: ${snapshot.activeSessionId || 'не выбран'}`)
  if (snapshot.projects.length > 0) {
    lines.push(
      `Проекты пользователя: ${snapshot.projects.map((p) => `${p.name} (${p.folderPath})`).join(', ')}`
    )
  }

  if (!filtered.length) {
    lines.push(
      query
        ? `По фильтру «${targetQuery}» сейчас нет активных или недавних кодинг-агентов.`
        : 'Сейчас нет активных или недавних запусков кодинг-агентов. Все кодинг-агенты свободны.'
    )
    return lines.join('\n')
  }

  if (waiting.length > 0) {
    lines.push('Ожидают действий пользователя:')
    for (const item of waiting) lines.push(formatAgentLine(item))
  }
  if (active.length > 0) {
    lines.push('Сейчас работают:')
    for (const item of active) lines.push(formatAgentLine(item))
  }
  if (recent.length > 0) {
    lines.push('Недавно завершённые:')
    for (const item of recent.slice(0, 5)) lines.push(formatAgentLine(item))
  }
  return lines.join('\n')
}

export class VoiceCodingBridge {
  constructor(private readonly deps: VoiceCodingBridgeDeps) {}

  public async execute(
    action: VoiceCodingAgentAction,
    context: { transcript: string; workspacePath?: string; sessionId?: string }
  ): Promise<VoiceCodingExecutionResult> {
    if (action.op === 'status') {
      const snapshot = this.deps.getSnapshot()
      const statusContext = buildCodingAgentsStatusContext(snapshot, action.targetQuery)
      const activeCount = snapshot.agents.filter((a) => a.status === 'working').length
      const waitingCount = snapshot.agents.filter(
        (a) => a.status === 'waiting_approval' || a.status === 'waiting_question'
      ).length
      const summaryLabel =
        waitingCount > 0
          ? `Ждут ответа: ${waitingCount}`
          : activeCount > 0
            ? `В работе: ${activeCount}`
            : 'Агенты свободны'
      return {
        ok: true,
        mode: 'context',
        toolkitLabel: summaryLabel,
        contextText:
          `Актуальное состояние кодинг-агентов Zipply:\n${statusContext}\n\n` +
          `Ответь пользователю кратко и естественно по этим фактам.`
      }
    }

    if (action.op === 'dispatch' || action.op === 'steer') {
      const prompt = (action.prompt || '').trim()
      if (!prompt) {
        return {
          ok: false,
          mode: 'direct_reply',
          toolkitLabel: 'Нужна формулировка задачи',
          spokenReply: 'Уточните, пожалуйста, какую именно задачу передать кодинг-агенту.'
        }
      }

      const res = await this.deps.dispatchCommand({
        op: action.op,
        prompt,
        targetQuery: action.targetQuery,
        sessionId: context.sessionId,
        folderPath: context.workspacePath,
        newChat: action.newChat
      })

      if (!res.ok) {
        return {
          ok: false,
          mode: 'direct_reply',
          toolkitLabel: 'Не удалось передать задачу',
          toolkitDetail: res.message,
          spokenReply: res.message || 'Не удалось передать задачу кодинг-агенту.',
          actionCard: { title: 'Кодинг-агент не запущен', detail: res.message, ok: false }
        }
      }

      const chatName = res.chatTitle ? `«${res.chatTitle}»` : 'рабочем чате'
      const spokenReply =
        res.op === 'steer'
          ? `Добавил уточнение для агента в чате ${chatName}, сэр.`
          : `Задачу передал кодинг-агенту в чате ${chatName}, сэр. Сообщу, когда закончит или понадобится подтверждение.`

      return {
        ok: true,
        mode: 'direct_reply',
        toolkitLabel: res.op === 'steer' ? 'Уточнение передано' : 'Задача запущена',
        toolkitDetail: res.chatTitle,
        spokenReply,
        actionCard: {
          title: res.op === 'steer' ? `Уточнение в «${res.chatTitle || 'чат'}»` : `Запуск в «${res.chatTitle || 'чат'}»`,
          detail: prompt.slice(0, 140),
          ok: true
        }
      }
    }

    if (action.op === 'stop') {
      const res = await this.deps.dispatchCommand({
        op: 'stop',
        targetQuery: action.targetQuery,
        sessionId: context.sessionId
      })
      return {
        ok: res.ok,
        mode: 'direct_reply',
        toolkitLabel: res.ok ? 'Агент остановлен' : 'Агент не найден',
        toolkitDetail: res.chatTitle || res.message,
        spokenReply: res.message || (res.ok ? 'Остановил кодинг-агента, сэр.' : 'Активный кодинг-агент не найден.'),
        actionCard: {
          title: res.ok ? 'Кодинг-агент остановлен' : 'Остановка не выполнена',
          detail: res.chatTitle || res.message,
          ok: res.ok
        }
      }
    }

    // op === 'open_chat'
    const res = await this.deps.dispatchCommand({
      op: 'open_chat',
      targetQuery: action.targetQuery,
      sessionId: context.sessionId
    })
    return {
      ok: res.ok,
      mode: 'direct_reply',
      toolkitLabel: res.ok ? 'Открыл чат агента' : 'Чат не найден',
      toolkitDetail: res.chatTitle || res.message,
      spokenReply: res.message || (res.ok ? `Открыл чат ${res.chatTitle || ''}, сэр.` : 'Подходящий чат не найден.'),
      actionCard: {
        title: res.ok ? `Открыт чат «${res.chatTitle || 'Чат'}»` : 'Чат не найден',
        detail: res.message,
        ok: res.ok
      }
    }
  }
}
