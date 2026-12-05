import type { AgentContextStatus, AgentHistoryMessage } from '../../shared/agentEvents'
import { openMediaLightbox, type LightboxItem } from './attachment-viewer'
import { addDemoTurn } from './chat-demo'
import { isLiveAgentAvailable, startLiveTurn, type ChatTurnHandle, type LiveTurnOptions, type UserTurnPayloadOptions } from './chat-live'
import { bindDemoChatSessions, type DemoChatSession } from './chat-sessions'
import { createComposerEditor, type ComposerAttachmentItem } from './composer-editor'
import {
  buildContextualModelParts,
  buildRestoredComposerDraft,
  createComposerDraftStore,
  inferClientAttachmentKind
} from './composer-segments'
import { initComposerVoice } from './composer-voice'
import { initChatStatusPill } from './chatStatusPill'
import { initMessageActions } from './message-actions'
import { createProjectsController } from './projects'
import { formatVectorStatusSummary, initCodeContextStore } from './services/codeContextStore'
import { getActiveWorkspaceContext, requestOpenWorkspaceSmartSearch, setActiveWorkspaceContext } from './services/workspaceContext'

const form = document.querySelector<HTMLFormElement>('#message-form')
const composer = form?.closest<HTMLElement>('.composer') ?? null
const workspace = composer?.closest<HTMLElement>('.chat-workspace') ?? null
const input = form?.querySelector<HTMLElement>('.composer-input')
const tray = form?.querySelector<HTMLElement>('.composer-attachments')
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
const contextVectorsRow = form?.querySelector<HTMLElement>('#composer-context-vectors-row')
const contextVectorsEl = form?.querySelector<HTMLElement>('#composer-context-vectors')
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

if (form && input && tray && send && field && header && feed && list) {
  let fallbackTurn: ChatTurnHandle | undefined
  let fallbackHistory: AgentHistoryMessage[] = []
  let fallbackContext: AgentContextStatus | undefined
  let fallbackSessionId = ''
  let fallbackWorkspacePath: string | undefined
  const draftStore = createComposerDraftStore<ComposerAttachmentItem>()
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
  const idlePlaceholder = input.getAttribute('placeholder') || 'Напишите сообщение'
  const idleInputLabel = input.ariaLabel || 'Сообщение'
  const idleSendLabel = send.ariaLabel
  const projects = createProjectsController()

  let syncSendButton = (): void => {}
  let getActiveFolderPath = (): string | undefined => fallbackWorkspacePath
  const composerEditor = createComposerEditor({
    inputEl: input,
    trayEl: tray,
    onChange: () => { syncSendButton() },
    onOpenImage: itemId => {
      const images = composerEditor.getItems().filter(item => item.kind === 'image' && item.previewUrl)
      if (!images.length) return
      const lightboxItems: LightboxItem[] = images.map(item => ({
        id: item.id,
        name: item.name,
        src: item.previewUrl!
      }))
      const idx = Math.max(0, images.findIndex(item => item.id === itemId))
      openMediaLightbox(lightboxItems, idx)
    },
    onDeleteAttachment: item => {
      const folderPath = getActiveFolderPath()
      const relPath = item.attachment?.path
      if (folderPath && relPath && window.api?.workspace?.deleteAttachment) {
        void window.api.workspace.deleteAttachment(folderPath, relPath).catch(() => {})
      }
    }
  })

  if (composer && mic) {
    initComposerVoice({
      composer,
      field,
      input,
      micButton: mic,
      adapter: {
        getDisplayText: () => composerEditor.getPlainText(),
        captureSelection: () => composerEditor.captureSelectionSegments(),
        applyDictation: (prefix, suffix, text) => composerEditor.applyVoiceDictation(prefix, suffix, text),
        restoreCaptured: (prefix, suffix) => composerEditor.applySegments([...prefix, ...suffix]),
        focus: () => input.focus({ preventScroll: true })
      }
    })
  }

  const contextPctEl = document.querySelector<HTMLElement>('#composer-context-pct')
  const contextBarFillEl = document.querySelector<HTMLElement>('#composer-context-bar-fill')

  const syncContext = (): void => {
    if (!contextValue) return
    const status = sessions ? sessions.getActiveChat().contextStatus : fallbackContext
    contextValue.classList.toggle('composer-meta-empty', !status)
    if (!status) {
      contextValue.textContent = 'свободен'
      contextValue.ariaLabel = 'Память диалога пока пуста'
      contextValue.removeAttribute('title')
      if (contextPctEl) contextPctEl.textContent = '0%'
      if (contextBarFillEl) contextBarFillEl.style.width = '0%'
      if (contextWindowEl) contextWindowEl.textContent = 'Пока пусто'
      return
    }

    const estimated = status.promptTokens === undefined
    const used = status.promptTokens ?? status.estimatedTokens
    const ratio = Math.max(0, Math.min(1, used / status.limit))
    const percent = ratio > 0 && ratio < 0.001 ? `<${contextPercent.format(0.001)}` : contextPercent.format(ratio)
    contextValue.textContent = estimated ? `≈${percent}` : percent
    const counts = `${contextTokens.format(used)} из ${contextTokens.format(status.limit)} токенов`
    const description = `Занято ${percent} памяти (${counts})`
    contextValue.ariaLabel = description
    contextValue.removeAttribute('title')
    if (contextPctEl) contextPctEl.textContent = estimated ? `≈${percent}` : percent
    if (contextBarFillEl) contextBarFillEl.style.width = `${Math.max(2, Math.round(ratio * 100))}%`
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
      if (contextVectorsRow) contextVectorsRow.hidden = true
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
        ? 'Готов'
        : idxStatus.state === 'indexing'
          ? 'Обновляется…'
          : idxStatus.state === 'error'
            ? 'Ошибка'
            : 'Не проиндексирован'
      if (contextIndexRow && contextIndexEl) {
        contextIndexEl.textContent = idxStatus.fileCount > 0
          ? `${stateWord} · ${idxStatus.fileCount} файлов`
          : stateWord
        contextIndexRow.hidden = false
      }
      if (contextVectorsRow && contextVectorsEl) {
        contextVectorsEl.textContent = formatVectorStatusSummary(idxStatus)
        contextVectorsRow.hidden = false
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
      if (contextVectorsRow) contextVectorsRow.hidden = true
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

  syncSendButton = (): void => {
    const activeTurn = sessions ? sessions.getActiveChat().activeTurn : fallbackTurn
    const busy = Boolean(activeTurn)
    const hasSendable = (
      Boolean(composerEditor.getPlainText().trim())
      || composerEditor.getItems().some(item => item.status === 'ready')
    ) && !composerEditor.hasUploading()
    const stopMode = Boolean(busy && activeTurn?.cancel && !hasSendable)
    send.disabled = !hasSendable && !stopMode
    send.type = stopMode ? 'button' : 'submit'
    if (stopMode) {
      send.dataset.stop = 'true'
      send.ariaLabel = 'Остановить работу'
      send.title = 'Остановить работу (Esc)'
      if (sendIcon) sendIcon.className = 'ui-icon pack-icon icon-stop'
    } else {
      delete send.dataset.stop
      send.ariaLabel = busy ? 'Добавить в работу' : idleSendLabel
      if (busy) send.title = 'Добавить в работу (Enter)'
      else send.removeAttribute('title')
      if (sendIcon) sendIcon.className = 'ui-icon pack-icon icon-send'
    }
  }

  const syncComposer = (): void => {
    const busy = Boolean(sessions ? sessions.getActiveChat().activeTurn : fallbackTurn)
    input.setAttribute('placeholder', busy ? 'Добавьте уточнение…' : idlePlaceholder)
    input.ariaLabel = busy ? 'Дополнение к запросу' : idleInputLabel
    syncSendButton()
    syncContext()
  }

  let sessions: ReturnType<typeof bindDemoChatSessions> | undefined
  let currentDraftSessionId = ''
  let requestScheduledTasks = (): void => {}
  getActiveFolderPath = () => (sessions ? sessions.getActiveChat().folderPath : fallbackWorkspacePath)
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

  const syncDraftForActiveSession = (): void => {
    const nextId = sessions ? sessions.getActiveChat().id : fallbackSessionId
    if (currentDraftSessionId && currentDraftSessionId !== nextId) {
      draftStore.save(currentDraftSessionId, composerEditor.snapshotDraft())
      const nextDraft = nextId ? draftStore.take(nextId) : undefined
      if (nextDraft) composerEditor.restoreDraft(nextDraft, false)
      else composerEditor.clear(false)
    }
    currentDraftSessionId = nextId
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
          syncDraftForActiveSession()
          syncComposer()
          projects.sync()
          syncActiveWorkspace()
        },
        onFocusInput: () => input.focus({ preventScroll: true })
      })
    : undefined
  currentDraftSessionId = sessions ? sessions.getActiveChat().id : fallbackSessionId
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
  initCodeContextStore()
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
    onRevertChat: (turn, reverted) => {
      const countRemainingUsers = (): number => Array.from(list.querySelectorAll<HTMLElement>('.chat-entry'))
        .filter(entry => Boolean(entry.querySelector('.chat-user-group, .chat-message-user')))
        .length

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
        chat.history = sliceHistoryForRevert(chat.history, turn, countRemainingUsers(), Math.max(0, turnIndex))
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
        fallbackHistory = sliceHistoryForRevert(fallbackHistory, turn, countRemainingUsers(), Math.max(0, turnIndex))
        if (turnIndex === 0) fallbackContext = undefined
      }

      if (reverted.attachments.length > 0 || reverted.segments.length > 0) {
        composerEditor.restoreDraft(buildRestoredComposerDraft({
          rawText: reverted.rawText,
          attachments: reverted.attachments,
          segments: reverted.segments,
          previewUrls: reverted.previewUrls
        }), false)
      } else {
        composerEditor.setPlainText(reverted.rawText)
      }
      syncComposer()
      input.focus({ preventScroll: true })
    }
  })

  type RawAttachmentInput = {
    name: string
    mime?: string
    size: number
    previewBlob?: Blob
    readBytes: () => Promise<Uint8Array>
  }

  const updateAttachmentTarget = (sessionId: string, updated: ComposerAttachmentItem): void => {
    const activeId = sessions ? sessions.getActiveChat().id : fallbackSessionId
    if (sessionId === activeId) {
      if (composerEditor.getItem(updated.id)) composerEditor.upsertAttachmentItem(updated)
      return
    }
    const stored = draftStore.peek(sessionId)
    if (!stored) return
    const idx = stored.items.findIndex(item => item.id === updated.id)
    if (idx !== -1) {
      stored.items[idx] = updated
      draftStore.set(sessionId, stored)
    }
  }

  const ensureUploadFolderForActiveChat = async (): Promise<{ sessionId: string; folderPath?: string }> => {
    if (sessions) {
      const chat = sessions.getActiveChat()
      let folderPath = chat.folderPath
      if (!folderPath) {
        folderPath = await ensureWorkspaceFolder(chat.id, chat.title)
        if (folderPath && !chat.folderPath) {
          chat.folderPath = folderPath
          sessions.saveChat(chat)
          if (sessions.getActiveChat() === chat) syncActiveWorkspace()
        }
      }
      return { sessionId: chat.id, folderPath }
    }
    if (!fallbackSessionId) {
      fallbackSessionId = typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `fallback_${Date.now()}`
      currentDraftSessionId = fallbackSessionId
    }
    if (!fallbackWorkspacePath) {
      const created = await ensureWorkspaceFolder(fallbackSessionId, undefined)
      if (created && !fallbackWorkspacePath) {
        fallbackWorkspacePath = created
        syncActiveWorkspace()
      }
    }
    return { sessionId: fallbackSessionId, folderPath: fallbackWorkspacePath }
  }

  const attachRawEntries = async (entries: readonly RawAttachmentInput[], insertInline: boolean): Promise<void> => {
    if (!entries.length) return
    const saveApi = window.api?.workspace?.saveAttachment
    const targetSessionId = sessions ? sessions.getActiveChat().id : fallbackSessionId

    const staged: Array<{ item: ComposerAttachmentItem; entry: RawAttachmentInput }> = []
    for (const entry of entries) {
      const id = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `att_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
      const kind = inferClientAttachmentKind(entry.name, entry.mime)
      const previewUrl = kind === 'image' && entry.previewBlob ? URL.createObjectURL(entry.previewBlob) : undefined
      const item: ComposerAttachmentItem = {
        id,
        name: entry.name,
        kind,
        ...(entry.mime ? { mime: entry.mime } : {}),
        size: entry.size,
        ...(previewUrl ? { previewUrl } : {}),
        status: saveApi ? 'uploading' : 'ready'
      }
      composerEditor.upsertAttachmentItem(item)
      if (insertInline) composerEditor.insertChipAtCaret(id)
      staged.push({ item, entry })
    }

    if (!saveApi) {
      syncSendButton()
      return
    }

    const { sessionId, folderPath } = await ensureUploadFolderForActiveChat()
    const resolvedSessionId = sessionId || targetSessionId
    for (const { item, entry } of staged) {
      try {
        if (!folderPath) throw new Error('Рабочая папка недоступна.')
        const bytes = await entry.readBytes()
        const res = await saveApi(folderPath, entry.name, bytes)
        if (res.error || !res.attachment) {
          throw new Error(res.error || 'Не удалось сохранить файл.')
        }
        const savedAttachment = { ...res.attachment, id: item.id }
        updateAttachmentTarget(resolvedSessionId, {
          ...item,
          kind: savedAttachment.kind,
          mime: savedAttachment.mime,
          size: savedAttachment.size ?? item.size,
          attachment: savedAttachment,
          status: 'ready'
        })
      } catch (err) {
        updateAttachmentTarget(resolvedSessionId, {
          ...item,
          status: 'error',
          error: err instanceof Error ? err.message : 'Ошибка загрузки'
        })
      }
    }
    syncSendButton()
  }

  const attachFiles = (files: readonly File[], insertInline: boolean): Promise<void> => {
    const entries: RawAttachmentInput[] = files.map(file => ({
      name: file.name || 'file',
      mime: file.type,
      size: file.size,
      previewBlob: file,
      readBytes: async () => new Uint8Array(await file.arrayBuffer())
    }))
    return attachRawEntries(entries, insertInline)
  }

  const attachRawByteFiles = (
    files: ReadonlyArray<{ name: string; bytes: Uint8Array; mime?: string }>,
    insertInline: boolean
  ): Promise<void> => {
    const entries: RawAttachmentInput[] = files.map(file => {
      const mime = file.mime
      const copy = new Uint8Array(file.bytes)
      return {
        name: file.name || 'file',
        mime,
        size: copy.byteLength,
        previewBlob: new Blob([copy], mime ? { type: mime } : undefined),
        readBytes: async () => copy
      }
    })
    return attachRawEntries(entries, insertInline)
  }

  document.addEventListener('zipply:composer-add-files', event => {
    const files = (event as CustomEvent<{ files?: File[] }>).detail?.files
    if (files?.length) void attachFiles(files, false)
  })

  document.addEventListener('zipply:composer-add-terminal-output', event => {
    const detail = (event as CustomEvent<{ text?: string; title?: string }>).detail
    const raw = detail?.text?.replace(/\r\n/g, '\n').trimEnd()
    if (!raw?.trim()) return
    const fence = raw.includes('```') ? '````' : '```'
    const header = detail?.title?.trim() ? `# ${detail.title.trim()}\n` : ''
    composerEditor.appendText(`${fence}\n${header}${raw}\n${fence}`)
  })

  input.addEventListener('paste', event => {
    const dt = event.clipboardData
    const directFiles = dt?.files?.length ? Array.from(dt.files) : []
    if (directFiles.length > 0) {
      event.preventDefault()
      void attachFiles(directFiles, true)
      return
    }
    const itemFiles: File[] = []
    if (dt?.items) {
      for (const item of Array.from(dt.items)) {
        if (item.kind === 'file') {
          const f = item.getAsFile()
          if (f) itemFiles.push(f)
        }
      }
    }
    if (itemFiles.length > 0) {
      event.preventDefault()
      void attachFiles(itemFiles, true)
      return
    }
    const plain = dt?.getData('text/plain') ?? ''
    if (!plain && window.api?.workspace?.readClipboardFiles) {
      event.preventDefault()
      void window.api.workspace.readClipboardFiles().then(res => {
        if (res?.files?.length) void attachRawByteFiles(res.files, true)
      }).catch(() => {})
    }
  })

  if (workspace) {
    let dragDepth = 0
    const hasFiles = (dt: DataTransfer | null): boolean => Boolean(dt && Array.from(dt.types).includes('Files'))
    workspace.addEventListener('dragenter', event => {
      if (!hasFiles(event.dataTransfer)) return
      dragDepth++
      workspace.dataset.dropActive = 'true'
    })
    workspace.addEventListener('dragover', event => {
      if (!hasFiles(event.dataTransfer)) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    })
    workspace.addEventListener('dragleave', () => {
      if (dragDepth === 0) return
      dragDepth = Math.max(0, dragDepth - 1)
      if (dragDepth === 0) delete workspace.dataset.dropActive
    })
    workspace.addEventListener('drop', event => {
      dragDepth = 0
      delete workspace.dataset.dropActive
      if (!event.dataTransfer?.files?.length) return
      event.preventDefault()
      void attachFiles(Array.from(event.dataTransfer.files), false)
    })
  }

  const resizeObserver = new ResizeObserver(entries => {
    for (const { target, borderBoxSize: [size] } of entries) {
      const inset = target === header ? '--chat-top-inset' : '--chat-bottom-inset'
      feed.style.setProperty(inset, `${size.blockSize}px`)
    }
  })
  resizeObserver.observe(header, { box: 'border-box' })
  resizeObserver.observe(field, { box: 'border-box' })

  send.addEventListener('click', () => {
    if (send.dataset.stop !== 'true') return
    const activeTurn = sessions ? sessions.getActiveChat().activeTurn : fallbackTurn
    activeTurn?.cancel?.()
    syncComposer()
  })
  field.addEventListener('pointerdown', event => {
    const target = event.target as HTMLElement | null
    if (!target || target === input || input.contains(target)) return
    if (target.closest('button, .composer-attachments, .composer-dune')) return
    event.preventDefault()
    input.focus({ preventScroll: true })
    const sel = window.getSelection()
    if (sel) {
      const range = document.createRange()
      range.selectNodeContents(input)
      range.collapse(false)
      sel.removeAllRanges()
      sel.addRange(range)
    }
  })

  input.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !composerEditor.hasContent()) {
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
    if (composerEditor.hasUploading()) return
    const serialized = composerEditor.serialize()
    const readyAttachments = serialized.attachments.filter(att => {
      const item = composerEditor.getItem(att.id)
      return !item || item.status === 'ready'
    })
    const readyIds = new Set(readyAttachments.map(att => att.id))
    const filteredSegments = serialized.segments.filter(seg => seg.type === 'text' || readyIds.has(seg.attachmentId))
    const rawText = serialized.plainText
    const hasReadyAttachments = readyAttachments.length > 0
    if (!rawText && !hasReadyAttachments) return

    const contentParts = hasReadyAttachments
      ? buildContextualModelParts(filteredSegments, readyAttachments)
      : undefined
    const titleHint = serialized.promptText || rawText
    const turnPayload: UserTurnPayloadOptions | undefined = hasReadyAttachments
      ? {
          attachments: readyAttachments,
          segments: filteredSegments,
          contentParts,
          previewUrls: serialized.previewUrls
        }
      : undefined

    composerEditor.clear(false)
    send.disabled = true
    feed.scrollTop = 0

    if (sessions) {
      const chat = sessions.prepareActiveChatForMessage(titleHint)
      if (chat.activeTurn) {
        chat.activeTurn.addToWork(rawText, turnPayload ? { ...turnPayload, folderPath: chat.folderPath } : undefined)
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
              text: rawText,
              ...(turnPayload ?? {})
            })
          : addDemoTurn(container, rawText, chat.id, turnPayload ? { ...turnPayload, folderPath: chat.folderPath } : undefined)
        sessions.saveChat(chat)
        trackChatTurn(chat, turn)
      }
    } else if (fallbackTurn) {
      fallbackTurn.addToWork(rawText, turnPayload ? { ...turnPayload, folderPath: fallbackWorkspacePath } : undefined)
    } else {
      if (!fallbackSessionId) {
        fallbackSessionId = typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : `fallback_${Date.now()}`
        currentDraftSessionId = fallbackSessionId
      }
      fallbackTurn = isLiveAgentAvailable()
        ? startLiveTurn({
            list,
            text: rawText,
            ...(turnPayload ?? {}),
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
        : addDemoTurn(list, rawText, fallbackSessionId, turnPayload ? { ...turnPayload, folderPath: fallbackWorkspacePath } : undefined)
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

