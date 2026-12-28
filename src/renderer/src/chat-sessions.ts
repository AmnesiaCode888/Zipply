import type { AgentContextStatus, AgentHistoryMessage } from '../../shared/agentEvents'
import { normalizeProjectFolderKey, resolveNewChatFolder } from '../../shared/chatProject'
import { chooseChatTitle, cleanGeneratedTitle } from '../../shared/chatTitle'
import { appendSeedTurn } from './chat-demo'
import { createDemoSeedChats } from './chat-demo-seeds'
import type { ChatTurnHandle } from './chat-live'
import { showContextMenu } from './context-menu'
import { clearHoverMarquee, syncHoverMarquee } from './hover-marquee'
import { animateListReorder } from './list-reorder'
import {
  deletePersistedSession,
  isSessionPersistenceAvailable,
  loadSessionSummaries,
  readPersistedSession,
  restoreMessagesToContainer,
  savePersistedSession,
  serializeContainerToMessages,
  type PersistedChatSession
} from './services/chatPersistence'
import type { ComposerDraftChat } from './services/composerDrafts'
import { createFeedSaves } from './services/feedSaves'
import { loadSettings } from './services/settingsService'
import { registerStartupTask } from './startup-loader'
import { rollText } from './text-reel'

export { resolveNewChatFolder }

export interface DemoChatSession {
  id: string
  title: string
  customTitle: boolean
  isDraft: boolean
  scrollTop: number
  createdAt?: number
  updatedAt?: number
  folderPath?: string
  history: AgentHistoryMessage[]
  contextStatus?: AgentContextStatus
  titleTimer?: number
  titleSeq?: number
  activeTurn?: ChatTurnHandle
  storage: HTMLElement
  unopenedMessages?: PersistedChatSession['messages']
  loadFromDisk?: boolean
  row?: HTMLLIElement
}

interface ChatSessionsOptions {
  feed: HTMLElement
  feedList: HTMLElement
  chatList: HTMLElement
  newChatButton: HTMLButtonElement
  extraNewChatButtons?: HTMLButtonElement[]
  standaloneNewChatButton?: HTMLButtonElement
  hasProjectFolder?: (folderPath: string) => boolean
  onCreateChatInProject?: (folderPath: string) => void
  onDeleteChat?: (chat: DemoChatSession) => void
  onSessionsChange?: () => void
  onActiveChange: () => void
  onFocusInput: () => void
  restoreUnsentDrafts?: () => ComposerDraftChat[]
  shouldRestorePreviousChat?: () => boolean
}

const temporaryTitle = 'Новый чат'
const titleDelayMs = 2_000
const maxTitleLength = 38
const greetingPattern = /^(привет|здравствуй(?:те)?|ку|хай|добр(?:ое|ый)\s+(?:утро|день|вечер)|hi|hello|hey)[!.,?…\s]*$/iu

const TITLE_FETCH_TIMEOUT_MS = 14_000

async function requestLightModelTitle(message: string): Promise<string | null> {
  const generateTitle = typeof window !== 'undefined' ? window.api?.agent?.generateTitle : undefined
  if (!generateTitle) return null
  let timeoutId: number | undefined
  try {
    const raw = await Promise.race([
      generateTitle(message),
      new Promise<null>(resolve => {
        timeoutId = window.setTimeout(() => resolve(null), TITLE_FETCH_TIMEOUT_MS)
      })
    ])
    return cleanGeneratedTitle(raw) || null
  } catch {
    return null
  } finally {
    if (timeoutId !== undefined) window.clearTimeout(timeoutId)
  }
}

function generatePermanentTitle(message: string): string {
  const normalized = message.trim().replace(/\s+/gu, ' ')
  if (!normalized) return 'Изображение'
  if (greetingPattern.test(normalized)) return 'Приветствие'

  const cleaned = cleanGeneratedTitle(normalized) ?? normalized
  const capitalized = cleaned[0].toUpperCase() + cleaned.slice(1)
  const shortened = capitalized.length <= maxTitleLength
    ? capitalized
    : `${capitalized.slice(0, maxTitleLength - 1).replace(/\s+\S*$/u, '').trimEnd() || capitalized.slice(0, maxTitleLength - 1).trimEnd()}…`

  return shortened === temporaryTitle ? 'Обсуждение темы' : shortened
}

function markSettled(container: Element): void {
  for (const node of container.querySelectorAll<HTMLElement>('.chat-entry, .activity-action')) {
    node.dataset.settled = ''
  }
}

function localMidnight(dayOffset = 0): number {
  const date = new Date()
  date.setDate(date.getDate() + dayOffset)
  return date.setHours(0, 0, 0, 0)
}

function createDateHeading(label: string): HTMLLIElement {
  const item = document.createElement('li')
  item.className = 'sidebar-chat-date'
  item.setAttribute('role', 'presentation')
  const heading = document.createElement('h3')
  heading.textContent = label
  item.append(heading)
  return item
}

export function bindDemoChatSessions({
  feed,
  feedList,
  chatList,
  newChatButton,
  extraNewChatButtons,
  standaloneNewChatButton,
  hasProjectFolder,
  onCreateChatInProject,
  onDeleteChat,
  onSessionsChange,
  onActiveChange,
  onFocusInput,
  restoreUnsentDrafts,
  shouldRestorePreviousChat
}: ChatSessionsOptions) {
  const chats: DemoChatSession[] = []
  const deleting = new Set<string>()
  let persistenceNotice: HTMLElement | undefined
  const showPersistenceError = (message: string, detail: unknown): void => {
    console.warn(message, detail)
    if (!persistenceNotice) {
      persistenceNotice = document.createElement('p')
      persistenceNotice.className = 'chat-persistence-notice'
      persistenceNotice.setAttribute('role', 'alert')
      feedList.before(persistenceNotice)
    }
    persistenceNotice.textContent = message
  }
  let activeChat: DemoChatSession = {
    id: crypto.randomUUID(),
    title: 'Новый чат',
    customTitle: false,
    isDraft: true,
    scrollTop: 0,
    history: [],
    storage: document.createElement('div')
  }

  const clearTitleTimer = (chat: DemoChatSession): void => {
    chat.titleSeq = (chat.titleSeq ?? 0) + 1
    if (chat.titleTimer === undefined) return
    window.clearTimeout(chat.titleTimer)
    chat.titleTimer = undefined
  }

  const syncRowState = (chat: DemoChatSession, animateTitle = false): void => {
    const { row } = chat
    if (!row) return
    const button = row.querySelector<HTMLButtonElement>('.sidebar-chat-button')
    const title = row.querySelector<HTMLElement>('.sidebar-chat-title')
    const isActive = chat === activeChat
    row.toggleAttribute('data-working', Boolean(chat.activeTurn))
    if (button) {
      button.ariaCurrent = isActive ? 'true' : 'false'
      button.title = chat.title
    }
    if (title) {
      const visible = title.isConnected && title.getClientRects().length > 0
      if (title.dataset.reelValue !== chat.title) {
        if (!animateTitle || !visible) delete title.dataset.reelValue
        rollText(title, chat.title, animateTitle && visible ? undefined : '')
      } else if (!visible && title.querySelector('.text-reel-track')) {
        delete title.dataset.reelValue
        rollText(title, chat.title, '')
      }
    }
  }

  const beginRename = (chat: DemoChatSession): void => {
    const row = chat.row
    const button = row?.querySelector<HTMLButtonElement>('.sidebar-chat-button')
    if (!row || !button || row.querySelector('.sidebar-chat-rename')) return

    const input = document.createElement('input')
    input.type = 'text'
    input.className = 'sidebar-chat-rename'
    input.value = chat.title
    input.ariaLabel = 'Название чата'
    button.hidden = true
    row.prepend(input)
    input.focus()
    input.select()

    let finished = false
    const finish = (commit: boolean): void => {
      if (finished) return
      finished = true
      const next = input.value.trim().replace(/\s+/gu, ' ')
      input.remove()
      button.hidden = false
      if (commit && next) {
        clearTitleTimer(chat)
        chat.title = next
        chat.customTitle = true
        touchChat(chat)
        syncRowState(chat)
        persistChat(chat)
        if (chat === activeChat) onActiveChange()
      }
    }

    input.addEventListener('keydown', event => {
      if (event.key === 'Enter') {
        event.preventDefault()
        finish(true)
        button.focus({ preventScroll: true })
      } else if (event.key === 'Escape') {
        event.preventDefault()
        finish(false)
        button.focus({ preventScroll: true })
      }
    })
    input.addEventListener('blur', () => finish(true))
  }

  const createRow = (chat: DemoChatSession): HTMLLIElement => {
    const row = document.createElement('li')
    row.className = 'sidebar-chat-item'
    row.dataset.chatId = chat.id

    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'sidebar-chat-button'

    const indicator = document.createElement('span')
    indicator.className = 'sidebar-chat-indicator'
    indicator.ariaHidden = 'true'

    const title = document.createElement('span')
    title.className = 'sidebar-chat-title text-reel'
    button.append(indicator, title)

    const openMenuAt = (anchor: MouseEvent | { x: number; y: number }): void => {
      showContextMenu(anchor, [
        {
          label: 'Переименовать',
          icon: 'icon-edit',
          action: () => beginRename(chat)
        },
        { kind: 'separator' },
        {
          label: 'Удалить',
          icon: 'icon-close',
          danger: true,
          action: () => { void removeChat(chat) }
        }
      ])
    }

    const syncMarquee = (): void => {
      if (row.querySelector('.sidebar-chat-rename') || title.querySelector('.text-reel-track')) return
      const textEl = title.querySelector<HTMLElement>('.text-reel-value') ?? title
      syncHoverMarquee(row, title, textEl)
    }
    const resetMarquee = (): void => {
      clearHoverMarquee(row, title.querySelector<HTMLElement>('.text-reel-value') ?? title)
    }

    button.addEventListener('mouseenter', syncMarquee)
    button.addEventListener('focusin', syncMarquee)
    button.addEventListener('mouseleave', resetMarquee)
    button.addEventListener('focusout', resetMarquee)
    button.addEventListener('click', () => selectChat(chat))
    button.addEventListener('contextmenu', event => {
      event.preventDefault()
      openMenuAt(event)
    })
    button.addEventListener('keydown', event => {
      if (event.key === 'F2') {
        event.preventDefault()
        beginRename(chat)
      } else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault()
        const rect = button.getBoundingClientRect()
        openMenuAt({ x: rect.left + rect.width / 2, y: rect.bottom })
      }
    })

    row.append(button)
    chat.row = row
    requestAnimationFrame(() => { row.dataset.mounted = '' })
    syncRowState(chat)
    return row
  }

  const dateHeadings = ['Сегодня', 'Вчера', 'Ранее'].map(createDateHeading)
  let today = localMidnight()

  const standaloneGroups = (): DemoChatSession[][] => {
    const yesterday = localMidnight(-1)
    const groups = dateHeadings.map((): DemoChatSession[] => [])
    for (const chat of chats) {
      if (chat.folderPath && hasProjectFolder?.(chat.folderPath)) continue
      const time = chat.updatedAt ?? chat.createdAt ?? today
      const group = time >= today ? 0 : time >= yesterday ? 1 : 2
      groups[group].push(chat)
    }
    return groups
  }

  const renderStandaloneChats = (): void => {
    today = localMidnight()
    const groups = standaloneGroups()
    const empty = groups.every(group => !group.length)
    chatList.toggleAttribute('data-empty', empty)
    if (empty) {
      if (!chatList.querySelector('.sidebar-chat-empty')) {
        const item = document.createElement('li')
        item.className = 'sidebar-chat-empty'
        item.textContent = 'Пока нет чатов'
        chatList.replaceChildren(item)
      }
    } else {
      const rows = groups.flatMap((group, i) =>
        group.length ? [dateHeadings[i], ...group.map(chat => chat.row ?? createRow(chat))] : []
      )
      const unchanged =
        chatList.childElementCount === rows.length &&
        rows.every((row, index) => chatList.children[index] === row)
      if (!unchanged) {
        animateListReorder(chatList, rows, () => {
          // Keep the focused row mounted when only the day headings change.
          const keep = new Set<Element>(rows)
          for (const child of Array.from(chatList.children)) {
            if (!keep.has(child)) child.remove()
          }
          rows.forEach((row, i) => {
            const current = chatList.children.item(i)
            if (row !== current) chatList.insertBefore(row, current)
          })
        })
      }
    }
  }

  const renderList = (): void => {
    renderStandaloneChats()
    chats.forEach(chat => syncRowState(chat))
    onSessionsChange?.()
  }

  const revealStandaloneChat = (chat: DemoChatSession): void => {
    const row = chat.row
    if (!row || row.parentElement !== chatList) return
    if (row === chatList.querySelector('.sidebar-chat-item')) chatList.scrollTop = 0
    else row.scrollIntoView({ block: 'nearest' })
  }

  const touchChat = (chat: DemoChatSession): void => {
    const previous = chat.updatedAt ?? chat.createdAt
    chat.updatedAt = Date.now()
    if (previous !== undefined && previous < today) renderStandaloneChats()
  }

  let rolloverTimer: number
  const refreshDates = (): void => {
    if (today !== localMidnight()) renderStandaloneChats()
    window.clearTimeout(rolloverTimer)
    rolloverTimer = window.setTimeout(refreshDates, localMidnight(1) - Date.now())
  }
  refreshDates()
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshDates()
  })

  // Keep the most recent two idle feeds warm. Never tear down interactive
  // controls whose closures cannot be recreated from a saved transcript.
  const detached = new Set<DemoChatSession>()
  const unsaved = new WeakSet<DemoChatSession>()
  const trimDetached = (): void => {
    if (detached.size <= 2) return
    for (const chat of detached) {
      if (detached.size <= 2) break
      if (chat.activeTurn || deleting.has(chat.id) || saves.busy(chat) || unsaved.has(chat)) continue
      detached.delete(chat)
      if (chat === activeChat || chat.unopenedMessages || !chat.storage.childElementCount) continue
      if (chat.storage.querySelector('.chat-restart-row, .zipply-topup, .approval-card')) continue
      try {
        const messages = serializeContainerToMessages(chat.storage, chat.history)
        if (!messages.length) continue
        chat.unopenedMessages = messages
        chat.storage.replaceChildren()
      } catch (error) {
        console.warn('Не удалось свернуть историю чата.', error)
      }
    }
  }

  const rememberDetached = (chat: DemoChatSession): void => {
    if (chat === activeChat || chat.isDraft || !chats.includes(chat) || !isSessionPersistenceAvailable()) return
    detached.delete(chat)
    detached.add(chat)
    trimDetached()
  }

  const pendingHistory = new WeakMap<DemoChatSession, Promise<void>>()
  const loadHistory = (chat: DemoChatSession): Promise<void> => {
    if (!chat.loadFromDisk) return Promise.resolve()
    const pending = pendingHistory.get(chat)
    if (pending) return pending
    const load = readPersistedSession(chat.id).then(record => {
      chat.unopenedMessages = record.messages
      chat.loadFromDisk = false
    }).finally(() => pendingHistory.delete(chat))
    pendingHistory.set(chat, load)
    return load
  }

  const getMessageContainer = (chat: DemoChatSession): HTMLElement => {
    if (chat.loadFromDisk) throw new Error('Переписку ещё нужно загрузить.')
    if (chat === activeChat) return feedList
    if (chat.unopenedMessages) {
      chat.history = restoreMessagesToContainer(chat.storage, chat.unopenedMessages, chat.folderPath)
      chat.unopenedMessages = undefined
    }
    return chat.storage
  }

  let switchVersion = 0
  const switchFeedTo = async (next: DemoChatSession): Promise<boolean> => {
    const version = ++switchVersion
    if (next === activeChat) return true
    if (next.loadFromDisk) {
      next.row?.setAttribute('aria-busy', 'true')
      try {
        await loadHistory(next)
      } catch (error) {
        if (version === switchVersion) showPersistenceError('Не удалось открыть историю чата. Попробуйте открыть его снова.', error)
        return false
      } finally {
        next.row?.removeAttribute('aria-busy')
      }
      if (version !== switchVersion || deleting.has(next.id) || !chats.includes(next)) return false
    }
    const previous = activeChat
    previous.scrollTop = feed.scrollTop
    markSettled(feedList)
    previous.storage.replaceChildren(...feedList.childNodes)

    const nextContainer = getMessageContainer(next)
    activeChat = next
    detached.delete(next)
    rememberDetached(previous)
    feedList.replaceChildren(...nextContainer.childNodes)
    feed.scrollTop = next.scrollTop
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const content = feedList.childElementCount ? feedList : feed.querySelector<HTMLElement>('.chat-welcome')
      if (content) {
        for (const motion of content.getAnimations()) {
          if (motion.id === 'chat-switch') motion.cancel()
        }
        content.animate(
          [{ opacity: .45, translate: '8px 0' }, { opacity: 1, translate: '0 0' }],
          { id: 'chat-switch', duration: 210, easing: 'cubic-bezier(.18,.8,.24,1)' }
        )
      }
    }
    renderList()
    onActiveChange()
    return true
  }

  const leaveSettingsIfOpen = (): void => {
    if (document.body.dataset.section === 'settings') {
      window.dispatchEvent(new CustomEvent('zipply:set-section', { detail: { section: 'workspace' } }))
    }
  }

  const notifyChatSelected = (): void => {
    window.dispatchEvent(new CustomEvent('zipply:chat-selected'))
  }

  const selectChat = async (chat: DemoChatSession): Promise<boolean> => {
    leaveSettingsIfOpen()
    notifyChatSelected()
    const switched = await switchFeedTo(chat)
    if (switched) onFocusInput()
    return switched
  }

  const toPersistedSession = (chat: DemoChatSession): PersistedChatSession => {
    const now = Date.now()
    const createdAt = chat.createdAt ?? now
    const updatedAt = chat.updatedAt ?? now
    chat.createdAt = createdAt
    chat.updatedAt = updatedAt
    const container = chat === activeChat ? feedList : chat.storage
    return {
      id: chat.id,
      title: chat.title || temporaryTitle,
      createdAt,
      updatedAt,
      ...(chat.folderPath ? { folderPath: chat.folderPath } : {}),
      contextStatus: chat.contextStatus,
      messages: chat.unopenedMessages ?? serializeContainerToMessages(container, chat.history)
    }
  }

  const saves = createFeedSaves<DemoChatSession>(
    async chat => {
      if (deleting.has(chat.id) || !chats.includes(chat)) return
      if (chat.loadFromDisk) await loadHistory(chat)
      if (deleting.has(chat.id) || !chats.includes(chat)) return
      await savePersistedSession(toPersistedSession(chat))
      unsaved.delete(chat)
    },
    (chat, error) => {
      unsaved.add(chat)
      if (!deleting.has(chat.id) && chats.includes(chat)) showPersistenceError('Не удалось сохранить чат.', error)
    },
    chat => rememberDetached(chat)
  )
  window.addEventListener('beforeunload', saves.flush)

  const persistChat = (chat: DemoChatSession, touchUpdated = false): void => {
    if (!isSessionPersistenceAvailable() || chat.isDraft || !chats.includes(chat) || deleting.has(chat.id)) return
    if (touchUpdated) touchChat(chat)
    saves.request(chat)
  }

  const standaloneNeighbor = (chat: DemoChatSession): DemoChatSession | undefined => {
    const ordered = standaloneGroups().flat()
    const index = ordered.indexOf(chat)
    if (index < 0) return undefined
    return ordered[index + 1] ?? ordered[index - 1]
  }

  const removeChat = async (chat: DemoChatSession): Promise<void> => {
    if (!chats.includes(chat) || deleting.has(chat.id)) return
    deleting.add(chat.id)
    const hadPendingSave = saves.cancelPending(chat)
    const activeTurn = chat.activeTurn
    activeTurn?.cancel?.()
    try {
      if (!chat.isDraft) await deletePersistedSession(chat.id)
    } catch (error) {
      deleting.delete(chat.id)
      if (hadPendingSave || unsaved.has(chat) || (activeTurn && !chat.activeTurn)) persistChat(chat, true)
      showPersistenceError('Не удалось удалить чат.', error)
      return
    }
    deleting.delete(chat.id)
    const neighbor = chat === activeChat ? standaloneNeighbor(chat) : undefined
    const index = chats.indexOf(chat)
    chats.splice(index, 1)
    detached.delete(chat)
    clearTitleTimer(chat)
    window.api?.agent?.discardSession?.(chat.id)
    onDeleteChat?.(chat)

    if (chat === activeChat) {
      const chatFolderKey = normalizeProjectFolderKey(chat.folderPath)
      const sameFolder = chatFolderKey
        ? chats.find(c => normalizeProjectFolderKey(c.folderPath) === chatFolderKey)
        : undefined
      const fallback = neighbor ?? sameFolder ?? chats[index] ?? chats[index - 1]
      if (!fallback || fallback.loadFromDisk) {
        const projectFolder = resolveNewChatFolder(chat.folderPath, hasProjectFolder)
        const fresh: DemoChatSession = {
          id: crypto.randomUUID(),
          title: 'Новый чат',
          customTitle: false,
          isDraft: true,
          scrollTop: 0,
          ...(projectFolder ? { folderPath: projectFolder } : {}),
          history: [],
          storage: document.createElement('div')
        }
        void switchFeedTo(fresh)
      }
      if (fallback) void switchFeedTo(fallback)
    } else {
      renderList()
    }
  }

  const createChatInFolder = (folderPath?: string): void => {
    ++switchVersion
    leaveSettingsIfOpen()
    notifyChatSelected()
    const cleanFolder = folderPath?.trim() || undefined
    const targetKey = normalizeProjectFolderKey(cleanFolder)
    const matchesFolder = (chat: DemoChatSession): boolean =>
      normalizeProjectFolderKey(chat.folderPath) === targetKey

    if (cleanFolder && hasProjectFolder?.(cleanFolder)) {
      onCreateChatInProject?.(cleanFolder)
    }

    if (activeChat.isDraft && feedList.childElementCount === 0 && matchesFolder(activeChat)) {
      if (!chats.includes(activeChat)) {
        activeChat.updatedAt = Date.now()
        chats.unshift(activeChat)
        renderList()
      }
      revealStandaloneChat(activeChat)
      onFocusInput()
      return
    }

    const existingDraft = chats.find(
      chat => chat.isDraft && chat.storage.childElementCount === 0 && matchesFolder(chat)
    )
    const draft: DemoChatSession = existingDraft ?? {
      id: crypto.randomUUID(),
      title: 'Новый чат',
      customTitle: false,
      isDraft: true,
      updatedAt: Date.now(),
      scrollTop: 0,
      ...(cleanFolder ? { folderPath: cleanFolder } : {}),
      history: [],
      storage: document.createElement('div')
    }
    if (!chats.includes(draft)) chats.unshift(draft)
    void switchFeedTo(draft)
    revealStandaloneChat(draft)
    onFocusInput()
  }

  const createNewChat = (): void => {
    createChatInFolder(resolveNewChatFolder(activeChat.folderPath, hasProjectFolder))
  }

  const schedulePermanentTitle = (chat: DemoChatSession, message: string): void => {
    clearTitleTimer(chat)
    const seq = chat.titleSeq ?? 0
    const initial = chat.title
    const fallbackTitle = generatePermanentTitle(message)
    const generatedPromise = requestLightModelTitle(message)
    const delayPromise = new Promise<void>(resolve => {
      chat.titleTimer = window.setTimeout(() => {
        chat.titleTimer = undefined
        resolve()
      }, titleDelayMs)
    })

    void Promise.all([delayPromise, generatedPromise]).then(([, generated]) => {
      if (chat.titleSeq !== seq || !chats.includes(chat) || chat.customTitle || !loadSettings().autoTitle) return
      const candidate = generated || fallbackTitle
      const resolved = chooseChatTitle(chat.title, candidate, initial)
      if (resolved === chat.title) return
      chat.title = resolved
      syncRowState(chat, true)
      persistChat(chat)
      if (chat === activeChat) onActiveChange()
    })
  }

  const prepareActiveChatForMessage = (text: string): DemoChatSession => {
    const chat = activeChat
    const wasDraft = chat.isDraft
    if (wasDraft) {
      switchVersion++
      chat.isDraft = false
      chat.createdAt = chat.createdAt ?? Date.now()
      if (!chat.customTitle) chat.title = temporaryTitle
    }
    chat.updatedAt = Date.now()
    const index = chats.indexOf(chat)
    if (index !== 0) {
      if (index > 0) chats.splice(index, 1)
      chats.unshift(chat)
    }
    renderList()
    if (index !== 0 || wasDraft) revealStandaloneChat(chat)
    if (wasDraft && !chat.customTitle && loadSettings().autoTitle) {
      schedulePermanentTitle(chat, text)
    }
    return chat
  }

  const setActiveTurn = (chat: DemoChatSession, turn: ChatTurnHandle | undefined): void => {
    chat.activeTurn = turn
    syncRowState(chat)
    if (!turn) persistChat(chat, true)
    if (chat === activeChat) onActiveChange()
  }

  if (isSessionPersistenceAvailable()) {
    const restoreTask = loadSessionSummaries().then(({ sessions: saved, errors }) => {
      const canSelectRestoredChat = activeChat.isDraft && !chats.includes(activeChat) &&
        (shouldRestorePreviousChat?.() ?? true)
      const seen = new Set([...saved.map(item => item.id), ...chats.map(chat => chat.id), activeChat.id])
      for (const draft of restoreUnsentDrafts?.() ?? []) {
        if (seen.has(draft.id)) continue
        chats.push({
          ...draft, title: temporaryTitle, customTitle: false, scrollTop: 0,
          history: [], storage: document.createElement('div')
        })
      }
      for (const item of saved) {
        chats.push({
          id: item.id,
          title: item.title,
          customTitle: item.title !== temporaryTitle,
          isDraft: false,
          scrollTop: 0,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
          ...(item.folderPath ? { folderPath: item.folderPath } : {}),
          history: [],
          contextStatus: item.contextStatus,
          storage: document.createElement('div'),
          ...('messages' in item ? { unopenedMessages: item.messages } : { loadFromDisk: true })
        })
      }
      renderList()
      if (canSelectRestoredChat && chats.length) void switchFeedTo(chats[0])
      if (errors.length) showPersistenceError('Часть истории чатов не удалось загрузить.', errors)
    }).catch(error => showPersistenceError('Не удалось загрузить историю чатов.', error))
    registerStartupTask(restoreTask)
  } else {
    for (const seed of createDemoSeedChats()) {
      const storage = document.createElement('div')
      for (const turn of seed.turns) appendSeedTurn(storage, turn)
      chats.push({
        id: seed.id,
        title: seed.title,
        updatedAt: seed.turns.at(-1)?.replyTimestamp?.getTime(),
        customTitle: true,
        isDraft: false,
        scrollTop: 0,
        history: [],
        storage
      })
    }
  }

  for (const button of [newChatButton, ...(extraNewChatButtons ?? [])]) {
    button.disabled = false
    button.addEventListener('click', createNewChat)
  }
  if (standaloneNewChatButton) {
    standaloneNewChatButton.disabled = false
    standaloneNewChatButton.addEventListener('click', () => createChatInFolder(undefined))
  }
  feedList.addEventListener('chat-poll-vote', () => persistChat(activeChat))
  renderList()

  return {
    getActiveChat: () => activeChat,
    getChats: () => chats,
    getPersistedChats: () => chats.filter(chat => !chat.isDraft && !deleting.has(chat.id)),
    getMessageContainer,
    loadHistory,
    getOrCreateRow: (chat: DemoChatSession) => chat.row ?? createRow(chat),
    selectChat,
    createChatInFolder,
    renderList,
    clearFolderFromChats: (folderPath: string) => {
      const targetKey = normalizeProjectFolderKey(folderPath)
      for (const chat of chats) {
        if (normalizeProjectFolderKey(chat.folderPath) === targetKey) {
          delete chat.folderPath
          if (!chat.isDraft) persistChat(chat)
        }
      }
      renderList()
    },
    prepareActiveChatForMessage,
    saveChat: (chat: DemoChatSession) => persistChat(chat, true),
    setActiveTurn
  }
}
