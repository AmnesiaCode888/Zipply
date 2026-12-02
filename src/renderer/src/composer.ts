import type { AgentContextStatus, AgentHistoryMessage } from '../../shared/agentEvents'
import { addDemoTurn } from './chat-demo'
import { isLiveAgentAvailable, startLiveTurn, type ChatTurnHandle, type LiveTurnOptions } from './chat-live'
import { bindDemoChatSessions, type DemoChatSession } from './chat-sessions'
import { initChatStatusPill } from './chatStatusPill'
import { initComposerVoice } from './composer-voice'
import { createProjectsController } from './projects'
import { setActiveWorkspaceContext } from './services/workspaceContext'

const form = document.querySelector<HTMLFormElement>('#message-form')
const composer = form?.closest<HTMLElement>('.composer') ?? null
const input = form?.querySelector<HTMLTextAreaElement>('.composer-input')
const mic = form?.querySelector<HTMLButtonElement>('.composer-mic')
const send = form?.querySelector<HTMLButtonElement>('.composer-send')
const sendIcon = send?.querySelector<HTMLElement>('.ui-icon')
const field = form?.querySelector<HTMLElement>('.composer-field')
const contextValue = form?.querySelector<HTMLElement>('#composer-context')
const header = document.querySelector<HTMLElement>('.window-header')
const feed = document.querySelector<HTMLElement>('#chat-feed')
const list = feed?.querySelector<HTMLElement>('.chat-messages')
const newChatButton = document.querySelector<HTMLButtonElement>('.sidebar-new-chat')
const quickNewChatButton = document.querySelector<HTMLButtonElement>('#sidebar-quick-new-chat')
const chatList = document.querySelector<HTMLElement>('.sidebar-chat-list')
const contextPercent = new Intl.NumberFormat('ru', { style: 'percent', maximumFractionDigits: 1 })
const contextTokens = new Intl.NumberFormat('ru')

if (form && input && send && field && header && feed && list) {
  let fallbackTurn: ChatTurnHandle | undefined
  let fallbackHistory: AgentHistoryMessage[] = []
  let fallbackContext: AgentContextStatus | undefined
  let fallbackSessionId = ''
  let fallbackWorkspacePath: string | undefined
  const pendingWorkspaceCreates = new Map<string, Promise<string | undefined>>()
  const ensureWorkspaceFolder = (sessionId: string, title?: string): Promise<string | undefined> => {
    const createFn = typeof window !== 'undefined' ? window.api?.workspace?.create : undefined
    if (typeof createFn !== 'function') return Promise.resolve(undefined)
    let pending = pendingWorkspaceCreates.get(sessionId)
    if (!pending) {
      pending = Promise.resolve().then(() => createFn(sessionId, title))
        .then(res => (res?.success && typeof res.folderPath === 'string' && res.folderPath.trim() ? res.folderPath.trim() : undefined))
        .catch(() => undefined)
        .finally(() => {
          if (pendingWorkspaceCreates.get(sessionId) === pending) pendingWorkspaceCreates.delete(sessionId)
        })
      pendingWorkspaceCreates.set(sessionId, pending)
    }
    return pending
  }
  const idlePlaceholder = input.placeholder
  const idleInputLabel = input.ariaLabel
  const idleSendLabel = send.ariaLabel
  const projects = createProjectsController()
  if (composer && mic) {
    initComposerVoice({
      composer,
      field,
      input,
      micButton: mic
    })
  }

  const syncContext = (): void => {
    if (!contextValue) return
    const status = sessions ? sessions.getActiveChat().contextStatus : fallbackContext
    contextValue.classList.toggle('composer-meta-empty', !status)
    if (!status) {
      contextValue.textContent = '—'
      contextValue.ariaLabel = 'Нет данных о контексте'
      contextValue.removeAttribute('title')
      return
    }

    const estimated = status.promptTokens === undefined
    const used = status.promptTokens ?? status.estimatedTokens
    const ratio = used / status.limit
    const percent = ratio > 0 && ratio < 0.001 ? `<${contextPercent.format(0.001)}` : contextPercent.format(ratio)
    contextValue.textContent = estimated ? `≈${percent}` : percent
    const counts = `${contextTokens.format(used)} из ${contextTokens.format(status.limit)} токенов`
    const description = estimated ? `Оценка контекста последнего запроса: ${counts}` : `Контекст последнего запроса: ${counts}`
    contextValue.ariaLabel = description
    contextValue.title = description
  }

  const syncSendButton = (): void => {
    const activeTurn = sessions ? sessions.getActiveChat().activeTurn : fallbackTurn
    const busy = Boolean(activeTurn)
    const hasText = Boolean(input.value.trim())
    const stopMode = Boolean(busy && activeTurn?.cancel && !hasText)
    send.disabled = !hasText && !stopMode
    send.type = stopMode ? 'button' : 'submit'
    if (stopMode) {
      send.dataset.stop = 'true'
      send.ariaLabel = 'Остановить работу'
      send.title = 'Остановить работу (Esc)'
      if (sendIcon) sendIcon.className = 'ui-icon pack-icon icon-stop'
    } else {
      delete send.dataset.stop
      send.ariaLabel = busy ? 'Добавить в работу' : idleSendLabel
      send.removeAttribute('title')
      if (sendIcon) sendIcon.className = 'ui-icon pack-icon icon-send'
    }
  }

  const syncComposer = (): void => {
    const busy = Boolean(sessions ? sessions.getActiveChat().activeTurn : fallbackTurn)
    input.placeholder = busy ? 'Добавьте уточнение…' : idlePlaceholder
    input.ariaLabel = busy ? 'Дополнение к запросу' : idleInputLabel
    syncSendButton()
    syncContext()
  }

  let sessions: ReturnType<typeof bindDemoChatSessions> | undefined
  let requestScheduledTasks = (): void => {}
  const syncActiveWorkspace = (): void => {
    if (sessions) {
      const chat = sessions.getActiveChat()
      window.api?.agent?.setVisibleSession?.(chat.id)
      setActiveWorkspaceContext({
        sessionId: chat.id,
        folderPath: chat.folderPath,
        title: chat.title
      })
    } else {
      window.api?.agent?.setVisibleSession?.(fallbackSessionId)
      setActiveWorkspaceContext({
        sessionId: fallbackSessionId,
        folderPath: fallbackWorkspacePath
      })
    }
  }

  sessions = newChatButton && chatList
    ? bindDemoChatSessions({
        feed,
        feedList: list,
        chatList,
        newChatButton,
        extraNewChatButtons: quickNewChatButton ? [quickNewChatButton] : [],
        hasProjectFolder: projects.hasFolder,
        onSessionsChange: () => {
          projects.sync()
          syncActiveWorkspace()
          requestScheduledTasks()
        },
        onActiveChange: () => {
          syncComposer()
          projects.sync()
          syncActiveWorkspace()
        },
        onFocusInput: () => input.focus({ preventScroll: true })
      })
    : undefined
  if (sessions) projects.attachSessions(sessions)
  const liveTurnOptions = (chat: DemoChatSession, list: HTMLElement, workspacePath?: string) => ({
    list,
    sessionId: chat.id,
    workspacePath,
    history: chat.history,
    onSubagentChange: () => sessions?.saveChat(chat),
    onHistory: (messages: AgentHistoryMessage[]) => {
      chat.history = messages
      sessions?.saveChat(chat)
    },
    onContext: (status: AgentContextStatus) => {
      chat.contextStatus = status
      if (sessions?.getActiveChat() === chat) syncContext()
    }
  })
  const workspaceOptions = (
    workspacePath: string | undefined,
    sessionId: string,
    title: string | undefined,
    onCreated: (path: string) => void
  ): Pick<LiveTurnOptions, 'workspacePath' | 'prepareWorkspace'> => {
    if (workspacePath || typeof window.api?.workspace?.create !== 'function') return { workspacePath }
    return {
      prepareWorkspace: async () => {
        const path = await ensureWorkspaceFolder(sessionId, title)
        if (path) onCreated(path)
        return path
      }
    }
  }

  const trackChatTurn = (chat: DemoChatSession, turn: ChatTurnHandle): void => {
    sessions?.setActiveTurn(chat, turn)
    void turn.finished
      .catch(error => console.error('Ошибка переписки', error))
      .finally(() => {
        sessions?.setActiveTurn(chat, undefined)
        requestScheduledTasks()
      })
  }

  const agent = window.api?.agent
  if (sessions && agent?.nextDueTask && agent.onScheduledTasksChanged) {
    const chats = sessions
    let checking = false
    let recheck = false
    const check = async (): Promise<void> => {
      const persisted = chats.getPersistedChats()
      if (!persisted.length) return
      const task = await agent.nextDueTask({
        sessionIds: persisted.map(chat => chat.id),
        idleSessionIds: persisted.filter(chat => !chat.activeTurn).map(chat => chat.id)
      })
      if (!task) return
      const chat = chats.getPersistedChats().find(candidate => candidate.id === task.sessionId)
      if (!chat || chat.activeTurn) return
      const container = chats.getMessageContainer(chat)
      trackChatTurn(chat, startLiveTurn({ ...liveTurnOptions(chat, container, chat.folderPath), scheduledTaskId: task.id }))
    }
    requestScheduledTasks = () => {
      if (checking) {
        recheck = true
        return
      }
      checking = true
      void check().catch(error => console.error('Не удалось проверить отложенные задачи', error)).finally(() => {
        checking = false
        if (recheck) {
          recheck = false
          requestScheduledTasks()
        }
      })
    }
    agent.onScheduledTasksChanged(requestScheduledTasks)
    requestScheduledTasks()
  }
  syncActiveWorkspace()
  initChatStatusPill()
  syncContext()

  const resizeObserver = new ResizeObserver(entries => {
    for (const { target, borderBoxSize: [size] } of entries) {
      const inset = target === header ? '--chat-top-inset' : '--chat-bottom-inset'
      feed.style.setProperty(inset, `${size.blockSize}px`)
    }
  })
  resizeObserver.observe(header, { box: 'border-box' })
  resizeObserver.observe(field, { box: 'border-box' })

  input.addEventListener('input', () => { syncSendButton() })
  send.addEventListener('click', () => {
    if (send.dataset.stop !== 'true') return
    const activeTurn = sessions ? sessions.getActiveChat().activeTurn : fallbackTurn
    activeTurn?.cancel?.()
    syncComposer()
  })
  input.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !input.value.trim()) {
      const activeTurn = sessions ? sessions.getActiveChat().activeTurn : fallbackTurn
      if (activeTurn?.cancel) {
        event.preventDefault()
        activeTurn.cancel()
      }
      return
    }
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return
    event.preventDefault()
    form.requestSubmit()
  })
  form.addEventListener('submit', event => {
    event.preventDefault()
    const text = input.value.trim()
    if (!text) return

    input.value = ''
    send.disabled = true
    feed.scrollTop = 0

    if (sessions) {
      const chat = sessions.prepareActiveChatForMessage(text)
      if (chat.activeTurn) {
        chat.activeTurn.addToWork(text)
        sessions.saveChat(chat)
      } else {
        const container = sessions.getMessageContainer(chat)
        const turn = isLiveAgentAvailable()
          ? startLiveTurn({
              ...liveTurnOptions(chat, container),
              ...workspaceOptions(chat.folderPath, chat.id, chat.title, path => {
                if (chat.folderPath) return
                chat.folderPath = path
                sessions.saveChat(chat)
                syncActiveWorkspace()
              }),
              text
            })
          : addDemoTurn(container, text, chat.id)
        sessions.saveChat(chat)
        trackChatTurn(chat, turn)
      }
    } else if (fallbackTurn) {
      fallbackTurn.addToWork(text)
    } else {
      if (!fallbackSessionId) {
        fallbackSessionId = typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : `fallback_${Date.now()}`
      }
      fallbackTurn = isLiveAgentAvailable()
        ? startLiveTurn({
            list,
            text,
            sessionId: fallbackSessionId,
            ...workspaceOptions(fallbackWorkspacePath, fallbackSessionId, undefined, path => {
              if (fallbackWorkspacePath) return
              fallbackWorkspacePath = path
              syncActiveWorkspace()
            }),
            history: fallbackHistory,
            onHistory: messages => {
              fallbackHistory = messages
            },
            onContext: status => {
              fallbackContext = status
              syncContext()
            }
          })
        : addDemoTurn(list, text, fallbackSessionId)
      syncComposer()
      void fallbackTurn.finished
        .catch(error => console.error('Ошибка переписки', error))
        .finally(() => {
          fallbackTurn = undefined
          syncComposer()
        })
    }

    input.focus({ preventScroll: true })
  })
}

