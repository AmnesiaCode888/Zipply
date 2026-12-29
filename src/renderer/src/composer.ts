import { subscribeAuthState } from './services/authService'
import { bindDraftInsert, revealChat } from './services/draftInsert'
import { askDecision } from './decision-dialog'
import { registerExitCheck, type ExitRisk } from './window-lifecycle'
import { expandsAccess, confirmAccess } from './settings/access'
import { modelAdvice, type ModelQuote } from '../../shared/modelQuote'
import { chooseHistory, registerHandoff, selectedModel, historyQuote, historySize, oversized } from './model-handoff'
import { allowsImages, imageWarning } from '../../shared/modelImages'
import type { AgentContextStatus, AgentHistoryMessage } from '../../shared/agentEvents'
import { normalizeProjectFolderKey } from '../../shared/chatProject'
import { openMediaLightbox, type LightboxItem } from './attachment-viewer'
import { buildLocalPreviewFromBytes, readLocalArchiveEntryFromBytes } from './viewers/browser-preview-decoder'
import { openUniversalPreviewModal } from './viewers/universal-preview-modal'
import { addDemoTurn } from './chat-demo'
import { isLiveAgentAvailable, startLiveTurn, type ChatTurnHandle, type LiveTurnOptions, type UserTurnPayloadOptions } from './chat-live'
import { bindDemoChatSessions, type DemoChatSession } from './chat-sessions'
import { bindTaskNavigation } from './task-navigation'
import { revokeFolderPreviewCache } from './chat-timeline'
import { createComposerEditor, type ComposerAttachmentItem } from './composer-editor'
import {
  buildContextualModelParts,
  buildRestoredComposerDraft,
  createComposerDraftStore,
  inferClientAttachmentKind,
  resolveSessionUploadTarget,
  revokeDraftBlobUrls,
  syncDraftSessionTransition
} from './composer-segments'
import { initComposerVoice } from './composer-voice'
import { initSttOnboarding } from './voice/stt-onboarding'
import { initChatStatusPill } from './chatStatusPill'
import { initMessageActions } from './message-actions'
import { createProjectsController } from './projects'
import { chunkedDraftAttachmentPaths, createPersistedComposerDrafts, markMissingDraftAttachments } from './services/composerDrafts'
import { appStorage } from './services/appStorage'
import { setActiveWorkspaceContext } from './services/workspaceContext'
import { getChatLiveStatus, subscribeChatStatus } from './services/chatStatusStore'
import { loadSettings, saveSettings, SETTINGS_CHANGED_EVENT, type AccessMode } from './services/settingsService'
import { rollText } from './text-reel'
import { registerTrayCodingHandler, scheduleTrayStateSync } from './tray-bridge'

const MAX_SINGLE_SEND_BYTES = 10 * 1024 * 1024
const MAX_TOTAL_SEND_BYTES = 25 * 1024 * 1024
const attachmentSizeError = 'Лимит файла — 10 МБ'

const ACCESS_MODE_LABELS: Record<AccessMode, string> = {
  'read-only': 'Только чтение',
  confirm: 'С подтверждением',
  automatic: 'Автоматически',
  unrestricted: 'Без ограничений'
}

const form = document.querySelector<HTMLFormElement>('#message-form')
const composer = form?.closest<HTMLElement>('.composer') ?? null
const workspace = composer?.closest<HTMLElement>('.chat-workspace') ?? null
const input = form?.querySelector<HTMLElement>('.composer-input')
const tray = form?.querySelector<HTMLElement>('.composer-attachments')
const mic = form?.querySelector<HTMLButtonElement>('.composer-mic')
const send = form?.querySelector<HTMLButtonElement>('.composer-send')
const sendIcon = send?.querySelector<HTMLElement>('.ui-icon')
const stopExtra = form?.querySelector<HTMLButtonElement>('.composer-stop-extra')
const stack = form?.querySelector<HTMLElement>('.composer-stack')
const field = form?.querySelector<HTMLElement>('.composer-field')
const contextValue = form?.querySelector<HTMLElement>('#composer-context')
const contextWrap = form?.querySelector<HTMLElement>('#composer-context-wrap')
const contextTrigger = form?.querySelector<HTMLButtonElement>('#composer-context-trigger')
const contextDetails = form?.querySelector<HTMLElement>('#composer-context-details')
const contextWindowEl = form?.querySelector<HTMLElement>('#composer-context-window')
const accessWrap = form?.querySelector<HTMLElement>('#composer-access-wrap')
const accessTrigger = form?.querySelector<HTMLButtonElement>('#composer-access-trigger')
const accessLabel = form?.querySelector<HTMLElement>('#composer-access-label')
const accessMenu = form?.querySelector<HTMLElement>('#composer-access-menu')
const header = document.querySelector<HTMLElement>('.window-header')
const feed = document.querySelector<HTMLElement>('#chat-feed')
const list = feed?.querySelector<HTMLElement>('.chat-messages')
const newChatButton = document.querySelector<HTMLButtonElement>('.sidebar-new-chat')
const quickNewChatButton = document.querySelector<HTMLButtonElement>('#sidebar-quick-new-chat')
const standaloneNewChatButton = document.querySelector<HTMLButtonElement>('#sidebar-new-standalone-chat')
const chatList = document.querySelector<HTMLElement>('.sidebar-chat-list')
const contextPercent = new Intl.NumberFormat('ru', { style: 'percent', maximumFractionDigits: 1 })
const contextTokens = new Intl.NumberFormat('ru')

function compactModelAdvice(quote: ModelQuote): string {
  if (quote.minWallet > quote.cash) return 'Недостаточно лимитов для этой задачи'
  if (quote.wallet > quote.cash) return 'На эту задачу может не хватить лимита'
  if (!quote.included) return 'Модель вне тарифа. Оплата из кошелька'
  if (quote.minWallet > 0) return 'Для ответа нужна доплата из кошелька'
  if (quote.wallet > 0) return 'Может потребоваться доплата из кошелька'
  if (quote.allowance > 0 && quote.reference >= quote.allowance / 5) return 'Высокая стоимость ответа для вашего тарифа'
  return 'На эту задачу может не хватить лимита'
}

if (form && input && tray && send && stack && field && header && feed && list) {
  let fallbackTurn: ChatTurnHandle | undefined
  let fallbackHistory: AgentHistoryMessage[] = []
  let fallbackContext: AgentContextStatus | undefined
  let fallbackSessionId = ''
  let fallbackWorkspacePath: string | undefined
  const draftStore = createComposerDraftStore<ComposerAttachmentItem>()
  const persistedDrafts = createPersistedComposerDrafts(appStorage)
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
  let syncModelHint = (): void => {}
  let draftRevision = 0
  let refreshNavigation = (): void => {}
  let markDraft = (): void => {}
  let getActiveFolderPath = (): string | undefined => fallbackWorkspacePath
  const composerEditor = createComposerEditor({
    inputEl: input,
    trayEl: tray,
    onChange: () => {
      syncSendButton()
      draftRevision++
      syncModelHint()
      scheduleDraftSave()
      markDraft()
    },
    onOpenImage: itemId => {
      const media = composerEditor.getItems().filter(item => (item.kind === 'image' || item.kind === 'video') && item.previewUrl)
      if (!media.length) return
      const lightboxItems: LightboxItem[] = media.map(item => ({
        id: item.id,
        name: item.name,
        src: item.previewUrl!,
        kind: item.kind === 'video' ? 'video' : 'image'
      }))
      const idx = Math.max(0, media.findIndex(item => item.id === itemId))
      const originEl = tray?.querySelector<HTMLElement>(`.composer-file[data-attachment-id="${CSS.escape(itemId)}"]`) ?? undefined
      openMediaLightbox(lightboxItems, idx, originEl)
    },
    onOpenAttachment: itemId => {
      const item = composerEditor.getItem(itemId)
      if (!item) return
      const folderPath = getActiveFolderPath()
      const relPath = item.attachment?.path
      const readPreview = window.api?.workspace?.readPreview
      if (folderPath && relPath && readPreview) {
        openUniversalPreviewModal({
          title: item.name,
          filePath: item.name,
          folderPath,
          loadPreview: () => readPreview(folderPath, relPath),
          ...(window.api?.workspace?.querySpreadsheet ? {
            querySpreadsheet: req => window.api!.workspace.querySpreadsheet!(folderPath, relPath, req)
          } : {}),
          ...(window.api?.workspace?.querySqlite ? {
            querySqlite: req => window.api!.workspace.querySqlite!(folderPath, relPath, req)
          } : {}),
          ...(window.api?.workspace?.readArchiveEntry ? {
            readArchiveEntry: entryPath => window.api!.workspace.readArchiveEntry!(folderPath, relPath, entryPath)
          } : {}),
          ...(window.api?.workspace?.openAttachment ? {
            onOpenExternal: () => void window.api!.workspace.openAttachment!(folderPath, relPath, 'open'),
            onReveal: () => void window.api!.workspace.openAttachment!(folderPath, relPath, 'reveal')
          } : {})
        })
        return
      }
      openUniversalPreviewModal({
        title: item.name,
        filePath: item.name,
        loadPreview: async () => {
          const bytes = item.rawBytes
            ? item.rawBytes
            : item.file
              ? new Uint8Array(await item.file.arrayBuffer())
              : undefined
          if (!bytes) return { error: 'Содержимое файла недоступно для предпросмотра.' }
          return { data: await buildLocalPreviewFromBytes(item.name, bytes, item.mime) }
        },
        readArchiveEntry: async entryPath => {
          const bytes = item.rawBytes
            ? item.rawBytes
            : item.file
              ? new Uint8Array(await item.file.arrayBuffer())
              : undefined
          if (!bytes) return { error: 'Архив недоступен.' }
          return { data: await readLocalArchiveEntryFromBytes(bytes, entryPath) }
        }
      })
    },
    onDeleteAttachment: item => {
      const folderPath = getActiveFolderPath()
      const relPath = item.attachment?.path
      if (folderPath && relPath && window.api?.workspace?.deleteAttachment) {
        void window.api.workspace.deleteAttachment(folderPath, relPath).catch(() => {})
      }
    }
  })

  let cancelVoice: (() => void) | undefined
  let cancelRevert: (() => void) | undefined
  let steerPrompt: AbortController | undefined
  if (composer && mic) {
    cancelVoice = initComposerVoice({
      composer,
      field,
      input,
      micButton: mic,
      adapter: {
        draftKey: () => draftKey(),
        getDisplayText: () => composerEditor.getPlainText(),
        captureSelection: () => composerEditor.captureSelectionSegments(),
        applyDictation: (prefix, suffix, text) => composerEditor.applyVoiceDictation(prefix, suffix, text),
        revision: () => draftRevision,
        focus: () => input.focus({ preventScroll: true })
      }
    })
  }
  initSttOnboarding()

  const contextPctEl = document.querySelector<HTMLElement>('#composer-context-pct')
  const contextBarFillEl = document.querySelector<HTMLElement>('#composer-context-bar-fill')
  const syncMenu = (details: HTMLElement, visible: boolean): void => { details.inert = !visible }

  const syncContext = (): void => {
    if (!contextValue) return
    const status = sessions ? sessions.getActiveChat().contextStatus : fallbackContext
    contextValue.classList.toggle('composer-meta-empty', !status)
    if (!status || !Number.isFinite(status.limit) || status.limit <= 0 ||
        !Number.isFinite(status.promptTokens ?? status.estimatedTokens)) {
      const blank = (status || (sessions?.getActiveChat().history ?? fallbackHistory).length) ? '—' : '0%'
      rollText(contextValue, blank)
      contextValue.ariaLabel = 'Память диалога: ' + (blank === '—' ? 'нет данных' : blank)
      contextValue.removeAttribute('title')
      if (contextPctEl) contextPctEl.textContent = blank
      if (contextBarFillEl) contextBarFillEl.style.width = '0%'
      if (contextWindowEl) contextWindowEl.textContent = blank === '—' ? 'Нет данных' : 'Пока пусто'
      return
    }

    const estimated = status.promptTokens === undefined
    const used = status.promptTokens ?? status.estimatedTokens
    const ratio = Math.max(0, Math.min(1, used / status.limit))
    const percent = ratio > 0 && ratio < 0.001 ? `<${contextPercent.format(0.001)}` : contextPercent.format(ratio)
    rollText(contextValue, estimated ? `≈${percent}` : percent)
    const counts = `${contextTokens.format(used)} из ${contextTokens.format(status.limit)} токенов`
    const description = `Занято ${percent} памяти (${counts})`
    contextValue.ariaLabel = description
    contextValue.removeAttribute('title')
    if (contextPctEl) contextPctEl.textContent = estimated ? `≈${percent}` : percent
    if (contextBarFillEl) contextBarFillEl.style.width = `${Math.max(2, Math.round(ratio * 100))}%`
    if (contextWindowEl) contextWindowEl.textContent = counts
  }

  let closeContextDetails: () => void = () => {}
  let closeAccessMenu: () => void = () => {}

  if (contextWrap && contextTrigger && contextDetails) {
    let pinned = false
    let closeTimer: number | undefined
    const showContextDetails = (shown: boolean): void => {
      window.clearTimeout(closeTimer)
      contextTrigger.ariaExpanded = String(shown)
      syncMenu(contextDetails, shown)
      if (shown) {
        closeAccessMenu()
      } else {
        pinned = false
      }
    }
    closeContextDetails = () => showContextDetails(false)
    contextWrap.addEventListener('pointerenter', event => {
      if (event.pointerType !== 'touch' && accessTrigger?.ariaExpanded !== 'true' &&
          !document.querySelector('.model-menu:popover-open, .composer-actions:popover-open, dialog[open]')) showContextDetails(true)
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
  }

  if (accessWrap && accessTrigger && accessMenu) {
    const accessOptions = Array.from(accessMenu.querySelectorAll<HTMLButtonElement>('[data-access-mode]'))
    const syncAccessMode = (mode = loadSettings().accessMode): void => {
      const label = ACCESS_MODE_LABELS[mode] ?? ACCESS_MODE_LABELS.confirm
      accessTrigger.dataset.accessMode = mode
      accessTrigger.ariaLabel = `Режим безопасности: ${label}`
      accessTrigger.title = `Режим безопасности: ${label}`
      if (accessLabel) accessLabel.textContent = label
      for (const option of accessOptions) {
        option.setAttribute('aria-checked', String(option.dataset.accessMode === mode))
      }
    }
    const showAccessMenu = (shown: boolean): void => {
      accessTrigger.ariaExpanded = String(shown)
      syncMenu(accessMenu, shown)
      if (shown) {
        closeContextDetails()
        syncAccessMode()
      }
    }
    closeAccessMenu = () => showAccessMenu(false)

    accessTrigger.addEventListener('click', () => {
      const nextOpen = accessTrigger.ariaExpanded !== 'true'
      showAccessMenu(nextOpen)
      if (nextOpen) {
        const activeOption = accessOptions.find(opt => opt.getAttribute('aria-checked') === 'true') ?? accessOptions[0]
        activeOption?.focus({ preventScroll: true })
        activeOption?.scrollIntoView({ block: 'nearest' })
      }
    })

    const applyAccessMode = async (nextMode: AccessMode, focusTarget: 'input' | 'trigger' = 'input'): Promise<void> => {
      const current = loadSettings().accessMode
      showAccessMenu(false)
      if (current !== nextMode) {
        if (expandsAccess(current, nextMode)) {
          accessTrigger.focus({ preventScroll: true })
          const accepted = await confirmAccess(nextMode)
          if (!accepted || loadSettings().accessMode !== current) return
        }
        if (!saveSettings({ ...loadSettings(), accessMode: nextMode })) {
          syncAccessMode()
          showWarning('Не удалось сохранить режим доступа. Повторите попытку.')
          accessTrigger.focus({ preventScroll: true })
          return
        }
      }
      syncAccessMode(nextMode)
      if (focusTarget === 'trigger') accessTrigger.focus({ preventScroll: true })
      else input.focus({ preventScroll: true })
    }

    for (const option of accessOptions) {
      option.addEventListener('click', () => {
        const mode = option.dataset.accessMode as AccessMode | undefined
        if (mode && mode in ACCESS_MODE_LABELS) void applyAccessMode(mode)
      })
    }

    accessMenu.addEventListener('keydown', event => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return
      const currentIndex = accessOptions.indexOf(document.activeElement as HTMLButtonElement)
      if (accessOptions.length === 0) return
      event.preventDefault()
      const nextIndex = event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? accessOptions.length - 1
          : event.key === 'ArrowDown'
            ? (currentIndex + 1) % accessOptions.length
            : (currentIndex <= 0 ? accessOptions.length : currentIndex) - 1
      accessOptions[nextIndex]?.focus({ preventScroll: true })
      accessOptions[nextIndex]?.scrollIntoView({ block: 'nearest' })
    })

    accessWrap.addEventListener('focusout', event => {
      const stays = event.relatedTarget instanceof Node && accessWrap.contains(event.relatedTarget)
      if (!stays) showAccessMenu(false)
    })

    document.addEventListener('pointerdown', event => {
      if (accessTrigger.ariaExpanded === 'true' && event.target instanceof Node && !accessWrap.contains(event.target)) {
        showAccessMenu(false)
      }
    })

    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || accessTrigger.ariaExpanded !== 'true') return
      const returnToTrigger = accessMenu.contains(document.activeElement)
      showAccessMenu(false)
      if (returnToTrigger) accessTrigger.focus({ preventScroll: true })
      event.preventDefault()
      event.stopPropagation()
    }, { capture: true })

    window.addEventListener(SETTINGS_CHANGED_EVENT, () => syncAccessMode())
    syncAccessMode()
  }

  const planButtons = document.querySelectorAll<HTMLButtonElement>('#composer-plan, #starter-plan')
  const planChip = document.querySelector<HTMLButtonElement>('#composer-plan-chip')
  const planningChats = new Set<string>()
  const draftKey = (): string => sessions?.getActiveChat().id ?? fallbackSessionId ?? ''
  const syncPlan = (busy: boolean): void => {
    const enabled = planningChats.has(draftKey()) && !busy
    for (const planButton of planButtons) {
      planButton.disabled = busy || !isLiveAgentAvailable()
      planButton.setAttribute('aria-pressed', String(enabled))
    }
    if (planChip) planChip.hidden = !enabled
  }
  const togglePlanning = (): void => {
    const key = draftKey()
    if (planningChats.has(key)) planningChats.delete(key)
    else planningChats.add(key)
    syncPlan(false)
    const menu = document.querySelector<HTMLElement>('#composer-actions')
    if (menu?.matches(':popover-open')) menu.hidePopover()
    input.focus({ preventScroll: true })
  }
  for (const button of planButtons) button.addEventListener('click', togglePlanning)
  planChip?.addEventListener('click', togglePlanning)

  const unsent = new WeakMap<HTMLElement, () => ChatTurnHandle>()
  const stoppedTurn = () => {
    const turn = list.lastElementChild
    return turn instanceof HTMLElement && turn.dataset.stoppedRequestId ? turn : null
  }
  syncSendButton = (): void => {
    const activeTurn = sessions ? sessions.getActiveChat().activeTurn : fallbackTurn
    const busy = Boolean(activeTurn)
    syncPlan(busy)
    const items = composerEditor.getItems()
    const hasSendable = (
      Boolean(composerEditor.getPlainText().trim())
      || items.length > 0
    ) && items.every(item => item.status === 'ready')
    const stopMode = Boolean(busy && activeTurn?.cancel && !hasSendable)
    const paused = !busy && items.every(item => item.status === 'ready') ? stoppedTurn() : null
    const resumeMode = Boolean(paused && !hasSendable)
    if (stopExtra) {
      stopExtra.hidden = !hasSendable || !(activeTurn?.cancel || paused)
      stopExtra.disabled = Boolean(paused?.dataset.resuming)
      stopExtra.ariaLabel = paused ? 'Продолжить' : 'Остановить работу'
      stopExtra.title = paused ? 'Продолжить' : 'Остановить работу (Esc)'
      stopExtra.toggleAttribute('data-resume', Boolean(paused))
    }
    send.disabled = resumeMode ? Boolean(paused?.dataset.resuming) : !hasSendable && !stopMode
    if (!busy && document.getElementById('composer-model')?.hasAttribute('data-saving')) send.disabled = true
    send.type = stopMode || resumeMode ? 'button' : 'submit'
    delete send.dataset.stop
    delete send.dataset.resume
    if (resumeMode) {
      send.dataset.resume = 'true'
      send.ariaLabel = send.title = 'Продолжить'
      if (sendIcon) sendIcon.className = 'ui-icon'
    } else if (stopMode) {
      send.dataset.stop = 'true'
      send.ariaLabel = 'Остановить работу'
      send.title = 'Остановить работу (Esc)'
      if (sendIcon) sendIcon.className = 'ui-icon pack-icon icon-stop'
    } else {
      send.ariaLabel = busy ? 'Добавить в работу' : idleSendLabel
      if (busy) send.title = 'Добавить в работу (Enter)'
      else send.removeAttribute('title')
      if (sendIcon) sendIcon.className = 'ui-icon pack-icon icon-send'
    }
  }

  const syncComposer = (): void => {
    syncModelHint()
    const busy = Boolean(sessions ? sessions.getActiveChat().activeTurn : fallbackTurn)
    input.setAttribute('placeholder', busy ? 'Добавьте уточнение…' : idlePlaceholder)
    input.ariaLabel = busy ? 'Дополнение к запросу' : idleInputLabel
    syncSendButton()
    syncContext()
  }

  let sessions: ReturnType<typeof bindDemoChatSessions> | undefined
  let currentDraftSessionId = ''
  let currentDraftChat: DemoChatSession | undefined
  let draftSaveTimer: number | undefined
  let switchingDraft = false
  const flushDraft = (): void => {
    window.clearTimeout(draftSaveTimer)
    draftSaveTimer = undefined
    if (currentDraftChat) persistedDrafts.save(currentDraftChat, composerEditor.snapshotDraft())
  }
  function scheduleDraftSave(): void {
    if (switchingDraft || !currentDraftChat) return
    window.clearTimeout(draftSaveTimer)
    draftSaveTimer = window.setTimeout(flushDraft, 350)
  }
  window.addEventListener('beforeunload', flushDraft)
  registerExitCheck({
    prepare: flushDraft,
    risks: () => {
      const risks: ExitRisk[] = []
      if (persistedDrafts.hasUnstoredData()) risks.push('draft')
      if (fallbackTurn || sessions?.getChats().some(chat => chat.activeTurn)) risks.push('request')
      return risks
    }
  })
  let requestScheduledTasks = (): void => {}
  getActiveFolderPath = () => (sessions ? sessions.getActiveChat().folderPath : fallbackWorkspacePath)
  const syncActiveWorkspace = (): void => {
    if (sessions) {
      const chat = sessions.getActiveChat()
      const isProject = Boolean(chat.folderPath && projects.hasFolder(chat.folderPath))
      window.api?.agent?.setVisibleSession?.(chat.id)
      setActiveWorkspaceContext({
        sessionId: chat.id,
        folderPath: chat.folderPath,
        title: chat.title,
        isProject
      })
    } else {
      window.api?.agent?.setVisibleSession?.(fallbackSessionId)
      setActiveWorkspaceContext({
        sessionId: fallbackSessionId,
        folderPath: fallbackWorkspacePath,
        isProject: Boolean(fallbackWorkspacePath && projects.hasFolder(fallbackWorkspacePath))
      })
    }
    const projectName = projects.getProjectName(getActiveFolderPath())
    refreshNavigation()
    if (newChatButton) {
      if (projectName) newChatButton.title = `Новый чат в проекте «${projectName}»`
      else newChatButton.removeAttribute('title')
    }
    if (quickNewChatButton) {
      quickNewChatButton.title = projectName ? `Новый чат в проекте «${projectName}»` : 'Новый чат'
    }
  }

  const syncDraftForActiveSession = (): void => {
    const next = sessions?.getActiveChat()
    const nextId = next?.id ?? fallbackSessionId
    if (nextId === currentDraftSessionId) return
    cancelRevert?.()
    steerPrompt?.abort()
    cancelVoice?.()
    flushDraft()
    const persisted = draftStore.peek(nextId) ?? persistedDrafts.get(nextId)
    if (persisted) draftStore.set(nextId, persisted)
    switchingDraft = true
    try {
      currentDraftSessionId = syncDraftSessionTransition({
        mode: 'switch',
        currentSessionId: currentDraftSessionId,
        nextSessionId: nextId,
        draftStore,
        snapshotActiveDraft: () => composerEditor.snapshotDraft(),
        clearEditor: () => composerEditor.clear(false),
        restoreEditor: draft => composerEditor.restoreDraft(draft, false)
      })
      currentDraftChat = next
    } finally { switchingDraft = false }

    if (!persisted?.items.length || !next) return
    const candidates = persisted.items.filter(item => item.attachment && !item.rawBytes && !item.file)
    const check = window.api?.workspace?.availableDraftAttachments
    if (!candidates.length || !check) return
    const folder = next.folderPath
    const verify = folder
      ? Promise.all(chunkedDraftAttachmentPaths(candidates).map(paths => check(folder, paths))).then(results => results.flat())
      : Promise.resolve([])
    void verify.catch(() => []).then(available => {
      if (currentDraftChat !== next || next.folderPath !== folder) return
      for (const item of markMissingDraftAttachments(candidates, available)) {
        const original = candidates.find(candidate => candidate.id === item.id)
        if (composerEditor.getItem(item.id) === original) composerEditor.upsertAttachmentItem(item)
      }
    })
  }

  sessions = newChatButton && chatList
    ? bindDemoChatSessions({
        feed,
        feedList: list,
        chatList,
        newChatButton,
        extraNewChatButtons: quickNewChatButton ? [quickNewChatButton] : [],
        standaloneNewChatButton: standaloneNewChatButton ?? undefined,
        hasProjectFolder: projects.hasFolder,
        hasStoredDraft: id => Boolean(persistedDrafts.get(id)),
        onCreateChatInProject: folderPath => projects.expandFolder(folderPath),
        restoreUnsentDrafts: persistedDrafts.unsentChats,
        shouldRestorePreviousChat: () => !composerEditor.snapshotDraft().segments.length && !composerEditor.getItems().length,
        onDeleteChat: deletedChat => {
          persistedDrafts.remove(deletedChat.id)
          if (currentDraftChat?.id === deletedChat.id) {
            window.clearTimeout(draftSaveTimer)
            currentDraftChat = undefined
          }
          currentDraftSessionId = syncDraftSessionTransition({
            mode: 'delete-active',
            deletedSessionId: deletedChat.id,
            currentSessionId: currentDraftSessionId,
            nextSessionId: currentDraftSessionId,
            draftStore,
            snapshotActiveDraft: () => composerEditor.snapshotDraft(),
            clearEditor: () => composerEditor.clear(false),
            restoreEditor: draft => composerEditor.restoreDraft(draft, false)
          })
          const deletedKey = normalizeProjectFolderKey(deletedChat.folderPath)
          if (deletedKey && !sessions?.getChats().some(c => normalizeProjectFolderKey(c.folderPath) === deletedKey)) {
            revokeFolderPreviewCache(deletedChat.folderPath)
          }
        },
        onSessionsChange: () => {
          projects.sync()
          syncActiveWorkspace()
          requestScheduledTasks()
          scheduleTrayStateSync()
        },
        onActiveChange: () => {
          queueMicrotask(() => void offerRestoredRun().catch(() => {}))
          syncDraftForActiveSession()
          syncComposer()
          projects.sync()
          syncActiveWorkspace()
          scheduleTrayStateSync()
        },
        onFocusInput: () => input.focus({ preventScroll: true })
      })
    : undefined
  currentDraftChat = sessions?.getActiveChat()
  currentDraftSessionId = currentDraftChat?.id ?? fallbackSessionId
  if (sessions) projects.attachSessions(sessions)
  if (sessions) {
    refreshNavigation = bindTaskNavigation(sessions, projects)
    markDraft = () => {
      if (!switchingDraft) sessions?.markDraft(!!composerEditor.getPlainText().trim() || composerEditor.getItems().length > 0)
    }
  }
  const liveTurnOptions = (chat: DemoChatSession, list: HTMLElement, workspacePath?: string) => ({
    list,
    sessionId: chat.id,
    workspacePath,
    history: chat.history,
    onRestart: (start: () => ChatTurnHandle) => {
      if (chat.activeTurn || sessions?.getActiveChat() !== chat) return
      trackChatTurn(chat, start())
      syncComposer()
    },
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
    if (turn.turn && turn.requestId) turn.turn.dataset.latestRequestId = turn.requestId
    sessions?.setActiveTurn(chat, turn)
    void turn.finished
      .catch(error => console.error('Ошибка переписки', error))
      .finally(() => {
        if (chat.activeTurn !== turn) return
        if (turn.turn && turn.startUnsent) unsent.set(turn.turn, turn.startUnsent)
        sessions?.setActiveTurn(chat, undefined)
        requestScheduledTasks()
      })
  }

  function setResumeNotice(turn: HTMLElement, message: string): void {
    let notice = turn.querySelector<HTMLElement>('.resume-warning')
    if (!notice) {
      notice = document.createElement('div')
      notice.className = 'composer-image-warning resume-warning'
      notice.role = 'status'
      turn.append(notice)
    }
    notice.textContent = message
  }

  async function continueStopped(): Promise<void> {
    const chat = sessions?.getActiveChat()
    const turn = stoppedTurn()
    const requestId = turn?.dataset.stoppedRequestId
    if (!chat || chat.activeTurn || !turn || !requestId || turn.dataset.resuming) return
    const current = () => sessions?.getActiveChat() === chat && !chat.activeTurn &&
      stoppedTurn() === turn && turn.dataset.stoppedRequestId === requestId
    turn.dataset.resuming = 'true'
    turn.querySelector('.resume-warning')?.remove()
    syncSendButton()
    try {
      const start = unsent.get(turn)
      if (start) {
        unsent.delete(turn)
        trackChatTurn(chat, start())
        return
      }
      const api = window.api?.agent
      if (!api?.getJournal || !api.resume) throw new Error('Resume unavailable')
      const record = await readJournal(chat, turn, {
        requestId,
        isCurrent: current,
        onWaiting: () => setResumeNotice(turn, 'Сохраняем остановленный запрос…')
      })
      if (!current()) return
      if (record?.requestId === requestId && record.active) {
        setResumeNotice(turn, 'Сохранение ещё идёт. Нажмите «Продолжить» чуть позже.')
        return
      }
      if (record?.requestId !== requestId || !record.canResume || !record.runId) {
        setResumeNotice(turn, 'Сохранённое состояние этой задачи недоступно. Можно написать новый запрос.')
        return
      }
      turn.querySelector('.resume-warning')?.remove()
      trackChatTurn(chat, startLiveTurn({
        ...liveTurnOptions(chat, turn.parentElement!, chat.folderPath),
        retryTurn: turn, resumeRunId: record.runId, planMode: record.planMode,
        continueStopped: true, partialText: record.partialText
      }))
    } catch {
      if (current()) setResumeNotice(turn, 'Не удалось прочитать состояние задачи. Попробуйте продолжить ещё раз.')
    } finally {
      delete turn.dataset.resuming
      syncSendButton()
    }
  }

  async function readJournal(chat: DemoChatSession, turn: HTMLElement, options?: {
    requestId: string
    isCurrent: () => boolean
    onWaiting: () => void
  }) {
    const getJournal = window.api?.agent?.getJournal
    if (!getJournal) return
    const isCurrent = () => !chat.activeTurn && turn.isConnected && (options?.isCurrent() ?? true)
    let record = await getJournal(chat.id)
    for (let i = 0; i < 10 && record?.active && isCurrent(); i++) {
      if (options && record.requestId !== options.requestId) break
      if (i === 0) options?.onWaiting()
      await new Promise(resolve => window.setTimeout(resolve, 300))
      if (!isCurrent()) return
      record = await getJournal(chat.id)
    }
    return record
  }

  async function offerRestoredRun(): Promise<void> {
    const chat = sessions?.getActiveChat()
    const api = window.api?.agent
    if (!chat || chat.isDraft || chat.activeTurn || !api?.getJournal || !api.resume) return
    const container = sessions!.getMessageContainer(chat)
    const turn = container.querySelector<HTMLElement>('.chat-turn:last-child')
    if (!turn || turn.dataset.stoppedRequestId || turn.querySelector('.chat-restart-row')) return
    const record = await readJournal(chat, turn)
    if (!record?.canResume || !record.runId || record.active || chat.activeTurn || sessions?.getActiveChat() !== chat ||
        !turn.isConnected || turn.nextElementSibling || turn.querySelector('.chat-restart-row')) return
    if (turn.dataset.latestRequestId && turn.dataset.latestRequestId !== record.requestId) return
    if (record.manualStop) {
      if (record.requestId && (record.checkpointId ?? record.requestId) === turn.dataset.checkpointId) {
        turn.dataset.stoppedRequestId = record.requestId
        syncSendButton()
      }
      return
    }
    const row = document.createElement('div')
    row.className = 'chat-restart-row'
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = record.pending ? 'Проверить запрос и продолжить' : 'Продолжить'
    button.onclick = () => {
      if (chat.activeTurn || sessions?.getActiveChat() !== chat || !turn.isConnected || turn.nextElementSibling) return
      row.remove()
      trackChatTurn(chat, startLiveTurn({
        ...liveTurnOptions(chat, container, chat.folderPath),
        retryTurn: turn, resumeRunId: record.runId, planMode: record.planMode, partialText: record.partialText
      }))
      syncComposer()
    }
    row.append(button)
    turn.append(row)
  }

  const startOrSteerChatTurn = (
    chat: DemoChatSession,
    rawText: string,
    turnPayload?: UserTurnPayloadOptions,
    planMode = false,
    history?: readonly AgentHistoryMessage[]
  ): 'started' | 'steered' => {
    if (chat.activeTurn) {
      if (chat.activeTurn.addToWork(rawText, turnPayload ? { ...turnPayload, folderPath: chat.folderPath } : undefined)) {
        sessions?.saveChat(chat)
        return 'steered'
      }
      sessions?.setActiveTurn(chat, undefined)
    }
    const container = sessions!.getMessageContainer(chat)
    const turn = isLiveAgentAvailable()
      ? startLiveTurn({
          ...liveTurnOptions(chat, container, chat.folderPath),
          history: history ?? chat.history,
          planMode,
          ...workspaceOptions(chat.folderPath, chat.id, chat.title, path => {
            if (chat.folderPath) return
            chat.folderPath = path
            sessions?.saveChat(chat)
            syncActiveWorkspace()
          }),
          text: rawText,
          ...(turnPayload ?? {})
        })
      : addDemoTurn(container, rawText, chat.id, turnPayload ? { ...turnPayload, folderPath: chat.folderPath } : undefined)
    sessions?.saveChat(chat)
    trackChatTurn(chat, turn)
    return 'started'
  }

  if (sessions) {
    subscribeChatStatus(() => scheduleTrayStateSync())
    registerTrayCodingHandler({
      getChatsSnapshot: () => ({
        chats: sessions!.getChats()
          .filter(c => !c.isDraft || Boolean(c.activeTurn))
          .map(c => ({
            sessionId: c.id,
            title: c.title,
            ...(c.folderPath ? { folderPath: c.folderPath } : {}),
            active: Boolean(c.activeTurn),
            statusLabel: c.activeTurn ? getChatLiveStatus(c.id).text : undefined,
            updatedAt: c.updatedAt
          })),
        projects: projects.listProjects(),
        activeSessionId: sessions!.getActiveChat().id
      }),
      openChat: (sessionId) => {
        const target = sessions!.getChats().find(c => c.id === sessionId)
        if (target) sessions!.selectChat(target)
      },
      cancelChat: (sessionId) => {
        const target = sessions!.getChats().find(c => c.id === sessionId)
        target?.activeTurn?.cancel?.('stop')
        syncComposer()
        scheduleTrayStateSync()
      },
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
      if (chat.loadFromDisk) await chats.loadHistory(chat)
      if (chat.activeTurn || !chats.getPersistedChats().includes(chat)) return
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

  cancelRevert = initMessageActions({
    feedList: list,
    getContext: () => {
      if (sessions) {
        const chat = sessions.getActiveChat()
        return {
          sessionId: chat.id,
          folderPath: chat.folderPath,
          draftRevision,
          hasActiveTurn: Boolean(chat.activeTurn)
        }
      }
      return {
        sessionId: fallbackSessionId,
        folderPath: fallbackWorkspacePath,
        draftRevision,
        hasActiveTurn: Boolean(fallbackTurn)
      }
    },
    onRevertChat: (sessionId, turn, reverted) => {
      if (sessionId !== draftKey() || turn.parentElement !== list) return
      cancelVoice?.()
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
    file?: File
    rawBytes?: Uint8Array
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
      const chat = sessions?.getChats().find(candidate => candidate.id === sessionId)
      if (chat) persistedDrafts.save(chat, stored)
    }
  }

  const ensureUploadFolderForSession = async (targetSessionId: string): Promise<{ sessionId: string; folderPath?: string; exists: boolean }> => {
    const resolved = await resolveSessionUploadTarget({
      targetSessionId,
      sessions,
      fallbackSessionId: fallbackSessionId || currentDraftSessionId,
      fallbackWorkspacePath,
      ensureWorkspaceFolder,
      onFallbackFolder: created => {
        if (!fallbackWorkspacePath) {
          fallbackWorkspacePath = created
          syncActiveWorkspace()
        }
      }
    })
    if (resolved.isActive && sessions && resolved.folderPath) {
      syncActiveWorkspace()
    }
    return { sessionId: resolved.sessionId, folderPath: resolved.folderPath, exists: resolved.exists }
  }

  const modelLabel = document.getElementById('composer-model')
  const modelHint = stack.querySelector<HTMLElement>('.model-cost-hint')!
  const previousModels = new Map<string, string>()
  let prepared: {
    key: string
    model: string
    source: readonly AgentHistoryMessage[]
    size: number
    chosen: readonly AgentHistoryMessage[]
  } | undefined
  function preparedHistory(history: readonly AgentHistoryMessage[]): readonly AgentHistoryMessage[] | undefined {
    return prepared && prepared.source === history && prepared.size === history.length &&
      prepared.key === draftKey() && prepared.model === selectedModel() ? prepared.chosen : undefined
  }
  registerHandoff(async target => {
    const current = sessions?.getActiveChat()
    const history = current ? current.history : fallbackHistory
    const status = current ? current.contextStatus : fallbackContext
    const key = draftKey()
    const old = selectedModel()
    const sourceModel = status?.modelId || previousModels.get(key) || old
    if (!history.length || sourceModel === target.id || (current ? current.activeTurn : fallbackTurn)) {
      return () => { prepared = undefined }
    }
    const size = history.length
    const chosen = await chooseHistory(history, status, false, composerEditor.getPlainText(), target)
    if (!chosen || key !== draftKey() || old !== selectedModel() || history.length !== size ||
        history !== (current ? current.history : fallbackHistory) || current?.activeTurn) return false
    return () => {
      if (key !== draftKey() || selectedModel() !== target.id) return
      prepared = { key, model: target.id, source: history, size, chosen }
      hintKey = ''
      syncModelHint()
    }
  })
  window.addEventListener('zipply:model-saving', () => syncSendButton())
  const changedModel = (): boolean => {
    const chat = sessions?.getActiveChat()
    const history = chat ? chat.history : fallbackHistory
    const status = chat ? chat.contextStatus : fallbackContext
    const prev = status?.modelId || previousModels.get(draftKey())
    return !!(history.length && prev && selectedModel() && prev !== selectedModel() && !(chat ? chat.activeTurn : fallbackTurn))
  }
  let hintKey = ''
  let fundingKey = ''
  let nextQuoteAt = 0
  let hintTimer: number | undefined
  let revision = 0
  syncModelHint = () => {
    const chat = sessions?.getActiveChat()
    const history = chat ? chat.history : fallbackHistory
    const model = selectedModel()
    const changed = changedModel()
    const busy = !!(chat ? chat.activeTurn : fallbackTurn)
    const key = draftKey()
    const next = JSON.stringify([key, model, changed, busy, history.length, draftRevision, fundingKey])
    if (hintKey === next) return
    hintKey = next
    const current = ++revision
    window.clearTimeout(hintTimer)
    modelHint.removeAttribute('data-alert')
    modelHint.removeAttribute('title')
    const choice = preparedHistory(history)
    if (choice) modelHint.textContent = choice === history
      ? 'Со следующим запросом передадим всю историю.' : 'Со следующим запросом передадим краткую сводку.'
    else modelHint.textContent = changed ? 'Новой модели может потребоваться заново прочитать переписку. Перед отправкой можно выбрать объём истории.' : ''
    const quote = historyQuote()
    if (!quote || !model || busy) return
    hintTimer = window.setTimeout(async () => {
      const bytes = historySize(choice ?? history, composerEditor.serialize().plainText)
      // Leave room under the 60/minute quote limit for model handoff requests.
      if (bytes <= 4000000) nextQuoteAt = Date.now() + 1250
      const result = bytes > 4000000 ? null : await quote(model, bytes).catch(() => null)
      if (current !== revision || key !== draftKey() || model !== selectedModel()) return
      const advice = result ? modelAdvice(result, changed) : changed && bytes > 4000000 ? oversized : ''
      if (advice) {
        modelHint.dataset.alert = 'true'
        modelHint.textContent = result ? compactModelAdvice(result) : advice
        if (result) modelHint.title = advice
      }
    }, Math.max(500, nextQuoteAt - Date.now()))
  }
  subscribeAuthState(state => {
    const next = JSON.stringify([state.authMode, state.sessionStatus, state.profile?.id,
      state.limitsFetchedAt, state.limitsStale, state.limits])
    if (next === fundingKey) return
    fundingKey = next
    syncModelHint()
  })
  syncModelHint()
  const warning = document.createElement('div')
  warning.className = 'composer-image-warning'
  warning.setAttribute('role', 'status')
  form.prepend(warning)
  let warningTimer: number | undefined
  function showWarning(text: string): void {
    warning.textContent = text
    window.clearTimeout(warningTimer)
    warningTimer = window.setTimeout(() => { warning.textContent = '' }, 6000)
  }
  function blockImage(): boolean {
    if (allowsImages(modelLabel?.dataset.modelId)) return false
    showWarning(imageWarning)
    return true
  }
  if (modelLabel) new MutationObserver(records => {
    const prev = records.find(r => r.oldValue)?.oldValue
    if (prev && !previousModels.has(draftKey())) previousModels.set(draftKey(), prev)
    syncModelHint()
    warning.textContent = ''
    if (composerEditor.serialize().attachments.some(a => a.kind === 'image')) blockImage()
  }).observe(modelLabel, { attributes: true, attributeOldValue: true, attributeFilter: ['data-model-id'] })

  const attachRawEntries = async (entries: readonly RawAttachmentInput[], insertInline: boolean): Promise<void> => {
    if (!entries.length) return
    const saveApi = window.api?.workspace?.saveAttachment
    if (!sessions && !fallbackSessionId) {
      fallbackSessionId = typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `fallback_${Date.now()}`
      currentDraftSessionId = fallbackSessionId
    }
    const targetSessionId = sessions ? sessions.getActiveChat().id : fallbackSessionId

    const staged: Array<{ item: ComposerAttachmentItem; entry: RawAttachmentInput }> = []
    for (const entry of entries) {
      const id = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `att_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
      const kind = inferClientAttachmentKind(entry.name, entry.mime)
      if (kind === 'image' && blockImage()) continue
      // The upload service can shrink images before returning their final size.
      if (entry.size > MAX_SINGLE_SEND_BYTES && !(kind === 'image' && saveApi)) {
        composerEditor.upsertAttachmentItem({
          id, kind, name: entry.name, size: entry.size, status: 'error', error: attachmentSizeError
        })
        continue
      }
      const previewUrl = (kind === 'image' || kind === 'video') && entry.previewBlob ? URL.createObjectURL(entry.previewBlob) : undefined
      const item: ComposerAttachmentItem = {
        id,
        name: entry.name,
        kind,
        ...(entry.mime ? { mime: entry.mime } : {}),
        size: entry.size,
        ...(previewUrl ? { previewUrl } : {}),
        ...(entry.file ? { file: entry.file } : {}),
        ...(entry.rawBytes ? { rawBytes: entry.rawBytes } : {}),
        status: saveApi ? 'uploading' : 'ready'
      }
      composerEditor.upsertAttachmentItem(item)
      if (insertInline) composerEditor.insertChipAtCaret(id)
      staged.push({ item, entry })
    }

    if (!staged.length) return
    if (!saveApi) {
      syncSendButton()
      return
    }

    const { sessionId, folderPath, exists } = await ensureUploadFolderForSession(targetSessionId)
    if (!exists) {
      revokeDraftBlobUrls({ segments: [], items: staged.map(s => s.item) })
      return
    }
    const resolvedSessionId = sessionId || targetSessionId
    const isSessionPresent = (): boolean =>
      !sessions
      || sessions.getChats().some(c => c.id === resolvedSessionId)
      || sessions.getActiveChat().id === resolvedSessionId
    for (const { item, entry } of staged) {
      try {
        if (!folderPath) throw new Error('Рабочая папка недоступна.')
        const bytes = await entry.readBytes()
        if (!isSessionPresent()) {
          revokeDraftBlobUrls({ segments: [], items: [item] })
          continue
        }
        const res = await saveApi(folderPath, entry.name, bytes)
        if (!isSessionPresent()) {
          revokeDraftBlobUrls({ segments: [], items: [item] })
          if (res.attachment?.path) {
            void window.api?.workspace?.deleteAttachment?.(folderPath, res.attachment.path).catch(() => {})
          }
          continue
        }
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
          warning: res.warning,
          status: 'ready'
        })
      } catch (err) {
        if (!isSessionPresent()) {
          revokeDraftBlobUrls({ segments: [], items: [item] })
          continue
        }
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
      file,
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
        rawBytes: copy,
        readBytes: async () => copy
      }
    })
    return attachRawEntries(entries, insertInline)
  }

  // A native picker, clipboard read or drag payload may finish after a switch.
  let fileOwner: string | undefined
  document.getElementById('composer-file-input')?.addEventListener('click', () => { fileOwner = draftKey() })
  document.addEventListener('zipply:composer-add-files', event => {
    const files = (event as CustomEvent<{ files?: File[] }>).detail?.files
    const owner = fileOwner
    fileOwner = undefined
    if ((!owner || owner === draftKey()) && files?.length && !input.inert) void attachFiles(files, false)
  })

  bindDraftInsert((owner, text) => {
    const current = (): boolean => owner === draftKey() && !switchingDraft && !input.inert && !steerPrompt &&
      !document.querySelector('.decision-dialog[open], .model-handoff[open], .revert-confirm-dialog[open]')
    if (!current()) return false
    revealChat()
    if (!current() || input.closest('[inert], [hidden]')) return false
    composerEditor.appendText(text)
    return true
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
      const owner = draftKey()
      void window.api.workspace.readClipboardFiles().then(res => {
        if (owner === draftKey() && !input.inert && res?.files?.length) void attachRawByteFiles(res.files, true)
      }).catch(() => {})
    }
  })

  if (workspace) {
    let dragDepth = 0
    const WORKSPACE_FILE_MIME = 'application/x-zipply-workspace-file'
    const hasFiles = (dt: DataTransfer | null): boolean => Boolean(
      dt && (Array.from(dt.types).includes('Files') || Array.from(dt.types).includes(WORKSPACE_FILE_MIME))
    )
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
      const rawWs = event.dataTransfer?.getData(WORKSPACE_FILE_MIME)
      if (rawWs) {
        event.preventDefault()
        try {
          const parsed = JSON.parse(rawWs) as { folderPath?: string; relativePath?: string; name?: string }
          if (parsed.folderPath && parsed.relativePath && window.api?.workspace?.readAttachmentBytes) {
            const targetDraft = draftKey()
            void window.api.workspace.readAttachmentBytes(parsed.folderPath, parsed.relativePath).then(res => {
              if (!res?.bytes || draftKey() !== targetDraft) return
              const fileName = parsed.name || parsed.relativePath!.split('/').pop() || 'file'
              void attachRawByteFiles([{ name: fileName, bytes: res.bytes, mime: res.mime }], false)
            }).catch(() => {})
          }
        } catch {
          // Ignore malformed workspace drag payload
        }
        return
      }
      if (!event.dataTransfer?.files?.length) return
      event.preventDefault()
      void attachFiles(Array.from(event.dataTransfer.files), false)
    })
  }

  const measuredElements = new Map<Element | null | undefined, string>([
    [header, '--chat-top-inset'],
    [stack, '--chat-bottom-inset'],
    [field, '--chat-field-inset'],
    [contextDetails, '--context-menu-height'],
    [accessMenu, '--access-menu-height']
  ])
  const resizeObserver = new ResizeObserver(entries => {
    for (const { target, borderBoxSize: [size] } of entries) {
      const property = measuredElements.get(target)
      if (property) (workspace ?? feed).style.setProperty(property, `${size.blockSize}px`)
      if (target === field) field?.toggleAttribute('data-multiline', size.blockSize > 49)
    }
  })
  for (const element of measuredElements.keys()) {
    if (element) resizeObserver.observe(element, { box: 'border-box' })
  }

  const stopActiveTurn = (): void => {
    const activeTurn = sessions ? sessions.getActiveChat().activeTurn : fallbackTurn
    activeTurn?.cancel?.('stop')
    syncComposer()
  }
  stopExtra?.addEventListener('click', () => {
    if (stoppedTurn()) void continueStopped()
    else stopActiveTurn()
  })
  send.addEventListener('click', event => {
    if (send.dataset.resume === 'true') {
      event.preventDefault()
      void continueStopped()
      return
    }
    if (send.dataset.stop !== 'true') return
    event.preventDefault()
    stopActiveTurn()
  })
  field.addEventListener('pointerdown', event => {
    const target = event.target as HTMLElement | null
    if (!target || target === input || input.contains(target)) return
    if (input.inert || target.closest('button, .composer-attachments, .composer-dune')) return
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
    if (input.inert || event.defaultPrevented) return
    if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing) {
      const activeTurn = sessions ? sessions.getActiveChat().activeTurn : fallbackTurn
      if (activeTurn?.cancel) {
        event.preventDefault()
        stopActiveTurn()
      }
      return
    }
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return
    event.preventDefault()
    form.requestSubmit()
  })
  form.addEventListener('submit', async event => {
    event.preventDefault()
    if (input.inert || steerPrompt || document.querySelector('.decision-dialog[open], .model-handoff[open], .revert-confirm-dialog[open]')) return
    if (modelLabel?.hasAttribute('data-saving')) return
    if (composerEditor.getItems().some(item => item.status !== 'ready')) return
    const serialized = composerEditor.serialize()
    const readyAttachments = serialized.attachments.filter(att => {
      const item = composerEditor.getItem(att.id)
      return !item || item.status === 'ready'
    })

    if (readyAttachments.some(a => a.kind === 'image') && blockImage()) return
    warning.textContent = ''

    let totalAttachmentBytes = 0
    for (const att of readyAttachments) {
      const item = composerEditor.getItem(att.id)
      const size = att.size ?? item?.size ?? 0
      totalAttachmentBytes += size
      if (size > MAX_SINGLE_SEND_BYTES && item) {
        composerEditor.upsertAttachmentItem({
          ...item,
          status: 'error',
          error: attachmentSizeError
        })
        return
      }
    }
    if (totalAttachmentBytes > MAX_TOTAL_SEND_BYTES) {
      showWarning('Суммарный размер вложений превышает 25 МБ. Удалите лишние файлы.')
      return
    }

    const readyIds = new Set(readyAttachments.map(att => att.id))
    const filteredSegments = serialized.segments.filter(seg => seg.type === 'text' || readyIds.has(seg.attachmentId))
    const rawText = serialized.plainText
    const hasReadyAttachments = readyAttachments.length > 0
    if (!rawText.trim() && !hasReadyAttachments) return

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

    const key = draftKey()
    const submissionRevision = draftRevision
    const model = selectedModel()
    const active = (): ChatTurnHandle | undefined => sessions ? sessions.getActiveChat().activeTurn : fallbackTurn
    const turn = active()
    if (turn?.decision) {
      if (turn.answering) {
        showWarning('Дождитесь отправки ответа.')
        return
      }
      const pending = turn.decisionKey
      const controller = new AbortController()
      steerPrompt = controller
      const isCurrent = (): boolean => active() === turn && turn.decisionKey === pending && key === draftKey()
      window.addEventListener('zipply:turn-decision', () => {
        if (!isCurrent()) controller.abort()
      }, { signal: controller.signal })
      try {
        const accepted = await askDecision({
          title: 'Добавить в работу?',
          detail: 'Уточнение отменит все ожидающие подтверждения и вопросы этой задачи. Введённые в них ответы не отправятся.',
          confirm: 'Добавить в работу',
          signal: controller.signal
        })
        if (!accepted || !isCurrent() || turn.answering ||
            submissionRevision !== draftRevision || model !== selectedModel()) return
      } finally {
        controller.abort()
        steerPrompt = undefined
      }
    }
    let chosen: readonly AgentHistoryMessage[] | undefined
    if (changedModel()) {
      const current = sessions?.getActiveChat()
      const history = current ? current.history : fallbackHistory
      chosen = preparedHistory(history) ?? await chooseHistory(history, current ? current.contextStatus : fallbackContext, false, rawText)
      if (!chosen || submissionRevision !== draftRevision || key !== draftKey() || model !== selectedModel() || current?.activeTurn ||
        history !== (current ? current.history : fallbackHistory)) return
    }
    prepared = undefined
    if (model && !(sessions?.getActiveChat().activeTurn || fallbackTurn)) previousModels.set(key, model)
    const planMode = planningChats.delete(draftKey())
    syncPlan(false)
    composerEditor.clear(false)
    persistedDrafts.remove(key)
    send.disabled = true
    feed.scrollTop = 0

    if (sessions) {
      const chat = sessions.prepareActiveChatForMessage(titleHint)
      startOrSteerChatTurn(chat, rawText, turnPayload, planMode, chosen)
    } else if (fallbackTurn && fallbackTurn.addToWork(rawText, turnPayload ? { ...turnPayload, folderPath: fallbackWorkspacePath } : undefined)) {
      // Steered into live fallback turn.
    } else {
      fallbackTurn = undefined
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
            planMode,
            ...workspaceOptions(fallbackWorkspacePath, fallbackSessionId, undefined, path => {
              if (fallbackWorkspacePath) return
              fallbackWorkspacePath = path
              syncActiveWorkspace()
            }),
            history: chosen ?? fallbackHistory,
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

    syncComposer()
    input.focus({ preventScroll: true })
  })
}

