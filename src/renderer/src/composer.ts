import type { AgentContextStatus, AgentHistoryMessage } from '../../shared/agentEvents'
import { addDemoTurn } from './chat-demo'
import { isLiveAgentAvailable, startLiveTurn, type ChatTurnHandle, type LiveTurnOptions } from './chat-live'
import { bindDemoChatSessions, type DemoChatSession } from './chat-sessions'
import { initChatStatusPill } from './chatStatusPill'
import { initComposerVoice } from './composer-voice'
import { initMessageActions } from './message-actions'
import { createProjectsController } from './projects'
import { getActiveWorkspaceContext, requestOpenWorkspaceSmartSearch, setActiveWorkspaceContext } from './services/workspaceContext'

const form = document.querySelector<HTMLFormElement>('#message-form')
const composer = form?.closest<HTMLElement>('.composer') ?? null
const input = form?.querySelector<HTMLTextAreaElement>('.composer-input')
const mic = form?.querySelector<HTMLButtonElement>('.composer-mic')
const send = form?.querySelector<HTMLButtonElement>('.composer-send')
const sendIcon = send?.querySelector<HTMLElement>('.ui-icon')
const field = form?.querySelector<HTMLElement>('.composer-field')
const contextValue = form?.querySelector<HTMLElement>('#composer-context')
const contextWrap = form?.querySelector<HTMLElement>('#composer-context-wrap')
const contextTrigger = form?.querySelector<HTMLButtonElement>('#composer-context-trigger')
const contextDetails = form?.querySelector<HTMLElement>('#composer-context-details')
const contextWindowEl = form?.querySelector<HTMLElement>('#composer-context-window')
const contextIndexRow = form?.querySelector<HTMLElement>('#composer-context-index-row')
const contextIndexEl = form?.querySelector<HTMLElement>('#composer-context-index')
const contextSavingsRow = form?.querySelector<HTMLElement>('#composer-context-savings-row')
const contextSavingsEl = form?.querySelector<HTMLElement>('#composer-context-savings')
const contextCompressionRow = form?.querySelector<HTMLElement>('#composer-context-compression-row')
const contextCompressionGroup = form?.querySelector<HTMLElement>('#composer-context-compression')
const contextActionsRow = form?.querySelector<HTMLElement>('#composer-context-actions')
const contextSmartSearchBtn = form?.querySelector<HTMLButtonElement>('#composer-context-smart-search')
const contextReindexBtn = form?.querySelector<HTMLButtonElement>('#composer-context-reindex')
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
      if (contextWindowEl) contextWindowEl.textContent = 'Нет данных'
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
    contextValue.removeAttribute('title')
    if (contextWindowEl) contextWindowEl.textContent = counts
  }

  const syncCompressionButtons = (level: string): void => {
    if (!contextCompressionGroup) return
    for (const btn of contextCompressionGroup.querySelectorAll<HTMLButtonElement>('[data-level]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.level === level))
    }
  }

  const refreshContextIndexCard = async (): Promise<void> => {
    const api = window.api?.codeContext
    const ctx = getActiveWorkspaceContext()
    if (!api || !ctx.folderPath) {
      if (contextIndexRow) contextIndexRow.hidden = true
      if (contextSavingsRow) contextSavingsRow.hidden = true
      if (contextCompressionRow) contextCompressionRow.hidden = true
      if (contextActionsRow) contextActionsRow.hidden = true
      return
    }
    try {
      const [idxStatus, savings] = await Promise.all([
        api.getStatus(ctx.folderPath),
        api.getSavings(ctx.folderPath, ctx.sessionId || 'default')
      ])
      if (getActiveWorkspaceContext().folderPath !== ctx.folderPath) return
      const stateWord = idxStatus.state === 'ready'
        ? 'готов'
        : idxStatus.state === 'indexing'
          ? 'индексация…'
          : idxStatus.state === 'error'
            ? 'ошибка'
            : 'не проиндексирован'
      if (contextIndexRow && contextIndexEl) {
        contextIndexEl.textContent = `${stateWord} · ${idxStatus.fileCount} файлов, ${idxStatus.chunkCount} чанков`
        contextIndexRow.hidden = false
      }
      if (contextSavingsRow && contextSavingsEl) {
        if (savings.totalCalls > 0) {
          contextSavingsEl.textContent = `−${contextTokens.format(savings.savedTokens)} tok (${savings.savingsPercent}%)`
          contextSavingsRow.hidden = false
        } else {
          contextSavingsRow.hidden = true
        }
      }
      if (contextCompressionRow) {
        syncCompressionButtons(idxStatus.compression)
        contextCompressionRow.hidden = false
      }
      if (contextActionsRow) contextActionsRow.hidden = false
      if (contextReindexBtn) contextReindexBtn.disabled = idxStatus.state === 'indexing'
    } catch {
      if (contextIndexRow) contextIndexRow.hidden = true
      if (contextSavingsRow) contextSavingsRow.hidden = true
      if (contextCompressionRow) contextCompressionRow.hidden = true
      if (contextActionsRow) contextActionsRow.hidden = true
    }
  }

  if (contextWrap && contextTrigger && contextDetails) {
    let pinned = false
    let closeTimer: number | undefined
    const showContextDetails = (shown: boolean): void => {
      window.clearTimeout(closeTimer)
      contextTrigger.ariaExpanded = String(shown)
      contextDetails.inert = !shown
      if (shown) {
        void refreshContextIndexCard()
      } else {
        pinned = false
      }
    }
    contextWrap.addEventListener('pointerenter', event => {
      if (event.pointerType !== 'touch') showContextDetails(true)
    })
    contextWrap.addEventListener('pointerleave', () => {
      if (pinned || contextTrigger.ariaExpanded !== 'true' || contextDetails.contains(document.activeElement)) return
      closeTimer = window.setTimeout(() => showContextDetails(false), 320)
    })
    contextTrigger.addEventListener('click', () => {
      pinned = !pinned
      showContextDetails(pinned)
    })
    contextWrap.addEventListener('focusout', event => {
      const stays = event.relatedTarget instanceof Node && contextWrap.contains(event.relatedTarget)
      if (!stays && !contextWrap.matches(':hover')) showContextDetails(false)
    })
    document.addEventListener('pointerdown', event => {
      if (contextTrigger.ariaExpanded === 'true' && event.target instanceof Node && !contextWrap.contains(event.target)) {
        showContextDetails(false)
      }
    })
    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || contextTrigger.ariaExpanded !== 'true') return
      if (contextDetails.contains(document.activeElement)) contextTrigger.focus({ preventScroll: true })
      showContextDetails(false)
      event.preventDefault()
      event.stopPropagation()
    }, { capture: true })

    contextCompressionGroup?.addEventListener('click', async event => {
      const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-level]')
      const level = btn?.dataset.level as 'off' | 'lite' | 'standard' | 'max' | undefined
      if (!level || !window.api?.codeContext) return
      syncCompressionButtons(level)
      await window.api.codeContext.updateSettings({ compression: level })
    })

    contextSmartSearchBtn?.addEventListener('click', () => {
      showContextDetails(false)
      requestOpenWorkspaceSmartSearch()
    })

    contextReindexBtn?.addEventListener('click', async () => {
      const folder = getActiveWorkspaceContext().folderPath
      if (!folder || !window.api?.codeContext) return
      contextReindexBtn.disabled = true
      if (contextIndexEl) contextIndexEl.textContent = 'индексация…'
      try {
        await window.api.codeContext.reindex(folder, true)
      } finally {
        await refreshContextIndexCard()
      }
    })

    window.api?.codeContext?.onStatusChanged(status => {
      const folder = getActiveWorkspaceContext().folderPath
      if (contextTrigger.ariaExpanded === 'true' && folder && status.workspacePath.toLowerCase() === folder.toLowerCase()) {
        void refreshContextIndexCard()
      }
    })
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

  const sliceHistoryForRevert = (
    history: AgentHistoryMessage[],
    turn: HTMLElement,
    remainingUserCount: number,
    turnIndex: number
  ): AgentHistoryMessage[] => {
    if (turnIndex === 0) return []
    const rawLen = turn.dataset.historyLength
    if (rawLen !== undefined) {
      const parsed = Number(rawLen)
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= history.length) {
        return history.slice(0, parsed)
      }
    }
    let seenUsers = 0
    for (let i = 0; i < history.length; i++) {
      if (history[i].role === 'user') {
        if (seenUsers === remainingUserCount) {
          return history.slice(0, i)
        }
        seenUsers++
      }
    }
    return history
  }

  initMessageActions({
    feedList: list,
    getContext: () => {
      if (sessions) {
        const chat = sessions.getActiveChat()
        return {
          sessionId: chat.id,
          folderPath: chat.folderPath,
          hasActiveTurn: Boolean(chat.activeTurn)
        }
      }
      return {
        sessionId: fallbackSessionId,
        folderPath: fallbackWorkspacePath,
        hasActiveTurn: Boolean(fallbackTurn)
      }
    },
    onRevertChat: (turn, rawText) => {
      if (sessions) {
        const chat = sessions.getActiveChat()
        chat.activeTurn?.cancel?.()
        const turns = Array.from(list.querySelectorAll<HTMLElement>(':scope > .chat-turn'))
        const turnIndex = turns.indexOf(turn)
        if (turnIndex >= 0) {
          for (let i = turnIndex; i < turns.length; i++) turns[i].remove()
        } else {
          turn.remove()
        }
        const remainingUserCount = list.querySelectorAll('.chat-message-user').length
        chat.history = sliceHistoryForRevert(chat.history, turn, remainingUserCount, Math.max(0, turnIndex))
        if (turnIndex === 0) chat.contextStatus = undefined
        sessions.saveChat(chat)
      } else {
        fallbackTurn?.cancel?.()
        const turns = Array.from(list.querySelectorAll<HTMLElement>(':scope > .chat-turn'))
        const turnIndex = turns.indexOf(turn)
        if (turnIndex >= 0) {
          for (let i = turnIndex; i < turns.length; i++) turns[i].remove()
        } else {
          turn.remove()
        }
        const remainingUserCount = list.querySelectorAll('.chat-message-user').length
        fallbackHistory = sliceHistoryForRevert(fallbackHistory, turn, remainingUserCount, Math.max(0, turnIndex))
        if (turnIndex === 0) fallbackContext = undefined
      }

      input.value = rawText
      syncComposer()
      input.focus({ preventScroll: true })
    }
  })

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

