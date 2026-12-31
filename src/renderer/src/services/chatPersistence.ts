import { readPlanSnapshot, showPlanSnapshot } from '../agent-plan'
import { decisionBlock, readDecision } from './interactionReply'
import { actionFor, blockFor, rememberBlock, rememberMessage, restoreAction, saveBlock, saveMessage, storedIcon,
  type ActivityRecord } from './timelineRecords'
import type { AgentHistoryMessage } from '../../../shared/agentEvents'
import { isValidChatSessions } from '../../../shared/chatValidation'
import { CHAT_STORAGE_KEY } from '../../../shared/chatSession'
import type { ChatSessionSummary, PersistedBlock, PersistedChatMessage, PersistedChatSession, PersistedToolBlock, PersistedToolType } from '../../../shared/chatSession'
export type { PersistedChatMessage, PersistedChatSession } from '../../../shared/chatSession'
import type { ChatAttachment } from '../../../shared/attachments'
import {
  appendChatEntry,
  bubble,
  createAssistantAttachmentsReply,
  createStageView,
  createUserMessageView,
  currentStreamText,
  markTurnTime,
  setReplyAttachments,
  USER_ENTRY_SELECTOR
} from '../chat-timeline'
import { normalizeAttachmentList, normalizeUserEntryPayload, toPersistedUserFields } from '../composer-segments'
import { createSubagentView, getSubagentSnapshot } from '../subagent-view'
import { normalizeSubagentSnapshot, type SubagentSnapshot } from '../../../shared/subagents'

const VALID_TOOL_TYPES = new Set(['file_edit', 'terminal', 'file_read', 'search', 'thinking', 'folder'])

export function isSessionPersistenceAvailable(): boolean {
  return typeof window !== 'undefined' && Boolean(window.api?.workspace)
}

function normalizeToolType(rawIcon: string | undefined, label?: string): PersistedToolType {
  const cleaned = (rawIcon || '').replace(/^icon-/, '')
  if (VALID_TOOL_TYPES.has(cleaned)) return cleaned as PersistedToolType
  if (cleaned === 'close' && label) {
    if (label.includes('Читаю')) return 'file_read'
    if (label.includes('Ищу')) return 'search'
    if (label.includes('Просматриваю')) return 'folder'
    if (label.includes('Терминал') || label.includes('Команда')) return 'terminal'
  }
  if (cleaned.includes('search') || cleaned.includes('web')) return 'search'
  if (cleaned.includes('terminal') || cleaned.includes('command')) return 'terminal'
  if (cleaned === 'close' || cleaned.includes('edit') || cleaned.includes('write') || cleaned.includes('patch') || cleaned.includes('diff')) return 'file_edit'
  if (cleaned.includes('document') || cleaned.includes('image') || cleaned.includes('read') || cleaned.includes('file')) return 'file_read'
  if (cleaned.includes('folder') || cleaned.includes('dir')) return 'folder'
  return 'thinking'
}

function restoreToolIconClass(type: PersistedToolType, label?: string, status?: PersistedToolBlock['tool']['status']): string {
  if (status === 'error' || label?.startsWith('Ошибка:') || label?.startsWith('Удаляю')) {
    return 'icon-close'
  }
  switch (type) {
    case 'file_read': return 'icon-document'
    case 'file_edit': return label?.startsWith('Записываю') ? 'icon-edit' : 'icon-patch'
    case 'search': return 'icon-search'
    case 'folder': return 'icon-folder'
    case 'terminal': return 'icon-terminal'
    default: return 'icon-thinking'
  }
}

export function serializeContainerToMessages(
  container: HTMLElement,
  history?: AgentHistoryMessage[]
): PersistedChatMessage[] {
  const messages: PersistedChatMessage[] = []
  const nextId = (prefix: string) => prefix + '_' + crypto.randomUUID()

  const turns = Array.from(container.querySelectorAll<HTMLElement>('.chat-turn'))
  for (const turn of turns) {
    let assistantBlocks: PersistedBlock[] = []
    let assistantContent = ''
    let assistantAttachments: ChatAttachment[] = []
    let assistantVotes: (number | null)[] = []
    let assistantOwner: Element | undefined

    const flushAssistant = (): void => {
      if (!assistantBlocks.length && !assistantContent && !assistantAttachments.length) return
      messages.push(saveMessage(assistantOwner ?? turn, {
        id: nextId('msg'),
        role: 'assistant',
        content: assistantContent,
        ...(assistantAttachments.length ? { attachments: assistantAttachments } : {}),
        ...(assistantBlocks.length ? { blocks: assistantBlocks } : {}),
        ...(assistantVotes.some(vote => vote !== null) ? { pollVotes: assistantVotes } : {})
      }))
      assistantOwner = undefined
      assistantBlocks = []
      assistantContent = ''
      assistantAttachments = []
      assistantVotes = []
    }

    const entries = Array.from(turn.children).filter((el): el is HTMLElement => el.classList.contains('chat-entry'))
    for (const entry of entries) {
      if (!entry.querySelector(USER_ENTRY_SELECTOR)) assistantOwner ??= entry
      const decision = entry.querySelector<HTMLElement>('.approval-card, .decision-history')
      if (decision) {
        const saved = decisionBlock(decision, nextId('blk'))
        if (saved) assistantBlocks.push(saved)
        continue
      }
      const subagent = entry.querySelector<HTMLElement>('.subagent-card')
      if (subagent) {
        const snapshot = getSubagentSnapshot(subagent)
        if (snapshot) {
          assistantBlocks.push(saveBlock(subagent, { type: 'subagent', id: subagent.dataset.blockId ?? nextId('blk'), agent: snapshot }))
        } else if (subagent.dataset.subagent) {
          try { assistantBlocks.push(saveBlock(subagent, { type: 'subagent', id: nextId('blk'), agent: JSON.parse(subagent.dataset.subagent) as SubagentSnapshot })) } catch { /* ignore malformed local UI state */ }
        }
        continue
      }
      const userEl = entry.querySelector<HTMLElement>('.chat-user-group')
        ?? entry.querySelector<HTMLElement>('.chat-message-user')
      if (userEl) {
        flushAssistant()
        const payload = normalizeUserEntryPayload({
          content: userEl.dataset.rawText ?? userEl.textContent ?? '',
          rawAttachmentsJson: userEl.dataset.attachments,
          rawSegmentsJson: userEl.dataset.segments
        })
        if (payload.hasContentOrAttachments) {
          const firstUserEl = turn.querySelector(USER_ENTRY_SELECTOR)
          const isFirstUserInTurn = !firstUserEl || firstUserEl === userEl || firstUserEl.contains(userEl)
          const checkpointId = isFirstUserInTurn ? turn.dataset.checkpointId?.trim() : undefined
          const rawHistoryLen = isFirstUserInTurn && turn.dataset.historyLength !== undefined
            ? Number(turn.dataset.historyLength)
            : undefined
          const historyLength = typeof rawHistoryLen === 'number' && Number.isInteger(rawHistoryLen) && rawHistoryLen >= 0
            ? rawHistoryLen
            : undefined
          messages.push(saveMessage(entry, {
            id: nextId('msg'),
            role: 'user',
            ...toPersistedUserFields(payload),
            ...(isFirstUserInTurn && turn.dataset.startedAt ? { startedAt: Number(turn.dataset.startedAt) } : {}),
            ...(checkpointId ? { checkpointId } : {}),
            ...(historyLength !== undefined ? { historyLength } : {})
          }))
        }
        continue
      }

      const stage = entry.querySelector<HTMLElement>('.activity-stage')
      if (stage) {
        const saved = blockFor(stage)
        const roundId = saved && 'roundId' in saved && saved.roundId || stage.dataset.roundId || nextId('stage')
        stage.dataset.roundId = roundId
        const stageTitle = (
          stage.dataset.stageTitle
          || stage.querySelector('.stage-message .activity-message-copy')?.textContent
          || ''
        ).trim()
        const stageAttachments = normalizeAttachmentList(undefined, stage.dataset.attachments)
        const plan = readPlanSnapshot(stage)
        if (stageTitle || stageAttachments.length || plan) {
          assistantBlocks.push(saveBlock(stage, {
            type: 'text',
            id: stage.dataset.blockId ?? nextId('blk'),
            content: stageTitle || 'Файлы этапа',
            ...(stage.dataset.autoStage ? { autoStage: true } : {}),
            ...plan,
            isActivity: true,
            roundId,
            ...(stageAttachments.length ? { attachments: stageAttachments } : {})
          }))
        }
        const items = Array.from(stage.querySelectorAll<HTMLElement>('.activity-actions > li'))
        for (const itemEl of items) {
          if (itemEl.classList.contains('activity-commentary')) {
            const note = (currentStreamText(itemEl) ?? itemEl.dataset.commentary ?? itemEl.textContent ?? '').trim()
            if (note) {
              assistantBlocks.push(saveBlock(itemEl, {
                type: 'thinking',
                id: nextId('blk'),
                content: note,
                isActivity: true,
                roundId
              }))
            }
            continue
          }
          if (!itemEl.classList.contains('activity-action')) continue
          const model = actionFor(itemEl)
          if (model) {
            assistantBlocks.push(saveBlock(itemEl, { type: 'tool', id: nextId('blk'), roundId, tool: { ...model } }))
            continue
          }
          // Compatibility with old, already-mounted action views.
          const actionEl = itemEl
          const toolId = nextId('tool')
          const label = (actionEl.dataset.toolLabel || actionEl.querySelector('.activity-action-message .activity-message-copy')?.textContent || actionEl.textContent || 'Действие').trim()
          const targetName = actionEl.dataset.toolTarget?.trim()
          const toolType = normalizeToolType(actionEl.dataset.toolIcon, label)
          const icon = actionEl.dataset.toolIcon?.replace(/^icon-/, '')
          const added = actionEl.dataset.diffAdded !== undefined ? Number(actionEl.dataset.diffAdded) : undefined
          const removed = actionEl.dataset.diffRemoved !== undefined ? Number(actionEl.dataset.diffRemoved) : undefined
          const hasDiff = (Number.isFinite(added) && (added ?? 0) > 0) || (Number.isFinite(removed) && (removed ?? 0) > 0)
          const status = actionEl.dataset.toolStatus === 'error' ? 'error' : 'completed'
          assistantBlocks.push(saveBlock(itemEl, {
            type: 'tool',
            id: nextId('blk'),
            roundId,
            tool: {
              id: toolId,
              type: toolType,
              ...(icon === 'plan' || icon === 'code' || icon === 'branch' || icon === 'plugins' ? { icon } : {}),
              ...(actionEl.dataset.imagePaths ? { imagePaths: JSON.parse(actionEl.dataset.imagePaths) } : {}),
              ...(actionEl.dataset.terminalSessionId ? { terminalSessionId: actionEl.dataset.terminalSessionId } : {}),
              label,
              ...(targetName ? { targetName } : {}),
              status,
              ...(hasDiff ? {
                diff: {
                  ...(Number.isFinite(added) ? { added } : {}),
                  ...(Number.isFinite(removed) ? { removed } : {})
                }
              } : {})
            }
          }))
        }
        continue
      }

      const replyEl = entry.querySelector<HTMLElement>('.chat-reply')
      const replyBubble = replyEl?.querySelector<HTMLElement>('.chat-message-assistant')
      if (replyEl) {
        const replyAtts = normalizeAttachmentList(
          undefined,
          replyEl.dataset.attachments ?? replyEl.querySelector<HTMLElement>('.chat-assistant-group')?.dataset.attachments
        )
        if (replyAtts.length) {
          assistantAttachments.push(...replyAtts)
        }
        const markdown = (currentStreamText(replyBubble) ?? replyBubble?.dataset.markdown ?? replyBubble?.textContent ?? '').trim()
        if (markdown) {
          assistantContent = assistantContent ? `${assistantContent}\n\n${markdown}` : markdown
          for (const poll of replyBubble!.querySelectorAll<HTMLElement>('zipply-visual[data-visual-type="poll"]')) {
            const vote = Number(poll.dataset.vote)
            assistantVotes.push(Number.isInteger(vote) && vote >= 0 && vote <= 7 ? vote : null)
          }
        }
        if (markdown || replyAtts.length) {
          assistantBlocks.push(saveBlock(replyEl, {
            type: 'text',
            id: nextId('blk'),
            content: markdown,
            isActivity: false,
            ...(replyAtts.length ? { attachments: replyAtts } : {})
          }))
        }
      }
    }

    flushAssistant()
  }

  if (history?.length && messages.length > 0) {
    const lastAssistant = [...messages].reverse().find(m => m.role === 'assistant') ?? messages[messages.length - 1]
    lastAssistant.agentHistory = history.slice()
  }

  return messages
}

export function restoreMessagesToContainer(
  container: HTMLElement,
  messages: PersistedChatMessage[],
  folderPath?: string,
  sessionCreatedAt?: number
): AgentHistoryMessage[] {
  container.replaceChildren()
  let currentTurn: HTMLElement | undefined
  let latestHistory: AgentHistoryMessage[] | undefined

  const ensureTurn = (): HTMLElement => {
    if (!currentTurn) {
      currentTurn = document.createElement('article')
      currentTurn.className = 'chat-turn'
      currentTurn.dataset.settled = ''
      container.append(currentTurn)
    }
    return currentTurn
  }

  for (const msg of messages) {
    if (Array.isArray(msg.agentHistory) && msg.agentHistory.length > 0) {
      latestHistory = msg.agentHistory.slice()
    }

    if (msg.role === 'user') {
      currentTurn = document.createElement('article')
      currentTurn.className = 'chat-turn'
      currentTurn.dataset.settled = ''
      const started = (msg as PersistedChatMessage & { startedAt?: number }).startedAt
      markTurnTime(currentTurn, started ?? (container.firstElementChild ? undefined : sessionCreatedAt), container.lastElementChild)
      if (msg.checkpointId) currentTurn.dataset.checkpointId = msg.checkpointId
      if (typeof msg.historyLength === 'number') currentTurn.dataset.historyLength = String(msg.historyLength)
      const payload = normalizeUserEntryPayload({
        content: msg.content,
        attachments: msg.attachments,
        segments: msg.segments
      })
      if (payload.hasContentOrAttachments) {
        const entry = appendChatEntry(currentTurn, createUserMessageView(payload.text, {
          attachments: payload.attachments,
          segments: payload.segments,
          folderPath
        }))
        rememberMessage(entry, msg)
      }
      container.append(currentTurn)
      continue
    }

    const turn = ensureTurn()
    const previousTail = turn.lastElementChild
    const blocks = Array.isArray(msg.blocks) ? msg.blocks : []
    const stageViews = new Map<string, ReturnType<typeof createStageView>>()
    let orphanStage: ReturnType<typeof createStageView> | undefined
    let renderedSeparateText = 0
    let pollOffset = 0

    const msgAttachments = normalizeAttachmentList(msg.attachments)
    const hasPerReplyBlockAttachments = blocks.some(
      block => block.type === 'text' && !block.isActivity && Array.isArray(block.attachments) && block.attachments.length > 0
    )
    let attachedToReply = false
    const appendReplyBubble = (text: string, replyAttachments?: ChatAttachment[]): void => {
      const explicitAtts = replyAttachments?.length ? replyAttachments : undefined
      const resolvedAtts = explicitAtts
        ?? (!hasPerReplyBlockAttachments && !attachedToReply && msgAttachments.length > 0 ? msgAttachments : undefined)
      if (resolvedAtts && resolvedAtts === msgAttachments) attachedToReply = true

      if (!text) {
        if (resolvedAtts?.length) createAssistantAttachmentsReply(turn, resolvedAtts, folderPath)
        return
      }

      const reply = document.createElement('div')
      reply.className = 'chat-reply'
      const message = bubble(text, 'assistant')
      if (msg.pollVotes) {
        message.querySelectorAll<HTMLElement>('zipply-visual[data-visual-type="poll"]').forEach(poll => {
          const vote = msg.pollVotes?.[pollOffset++]
          if (typeof vote === 'number') poll.dataset.vote = String(vote)
        })
      }
      reply.append(message)
      if (resolvedAtts?.length) {
        setReplyAttachments(reply, resolvedAtts, folderPath)
      }
      appendChatEntry(turn, reply)
    }

    for (const block of blocks) {
      const decision = readDecision(block)
      if (decision) {
        appendChatEntry(turn, decision)
        continue
      }
      if (block.type === 'subagent') {
        const normalized = normalizeSubagentSnapshot(block.agent, { interrupted: true })
        const subView = createSubagentView(normalized, undefined, true)
        subView.element.dataset.blockId = block.id
        appendChatEntry(turn, subView.element, subView.stamp)
        rememberBlock(subView.element, block)
      } else if (block.type === 'text' && block.isActivity) {
        const view = createStageView(block.content, 'done')
        view.stageItem.dataset.blockId = block.id
        rememberBlock(view.stageItem, block)
        if (block.autoStage) view.stageItem.dataset.autoStage = 'true'
        if (block.plan) showPlanSnapshot(view.stageItem, block.plan, block.planTotals)
        if (block.attachments?.length) {
          view.addAttachments(normalizeAttachmentList(block.attachments), folderPath)
        }
        view.entry = appendChatEntry(turn, view.stageItem, view.stamp)
        if (block.roundId) stageViews.set(block.roundId, view)
        orphanStage = view
      } else if (block.type === 'thinking') {
        let view = (block.roundId ? stageViews.get(block.roundId) : undefined) ?? orphanStage
        if (!view) {
          view = createStageView('Действия', 'done')
          view.entry = appendChatEntry(turn, view.stageItem, view.stamp)
          if (block.roundId) stageViews.set(block.roundId, view)
          orphanStage = view
        }
        view.addCommentary(block.content)
        if (view.actions.lastElementChild) rememberBlock(view.actions.lastElementChild, block)
      } else if (block.type === 'tool') {
        const view = (block.roundId ? stageViews.get(block.roundId) : undefined) ?? orphanStage
        const tool: ActivityRecord = block.tool
        const actionInput = restoreAction(tool)
        const iconClass = storedIcon(tool) ?? restoreToolIconClass(tool.type, tool.label, tool.status)
        let row
        if (view) {
          row = view.addAction(actionInput, iconClass)
        } else {
          const fallbackView = createStageView('Действия', 'done')
          row = fallbackView.addAction(actionInput, iconClass)
          fallbackView.entry = appendChatEntry(turn, fallbackView.stageItem, fallbackView.stamp)
          orphanStage = fallbackView
        }
        rememberBlock(row.element, block)
        if (tool.status === 'running') {
          row.element.dataset.interrupted = 'true'
          const stopped = document.createElement('span')
          stopped.className = 'activity-interruption'
          stopped.textContent = 'Выполнение прервано'
          row.element.append(stopped)
        }
        if (typeof tool.diagnosticsCount === 'number' && Number.isSafeInteger(tool.diagnosticsCount) && tool.diagnosticsCount > 0) {
          row.setResultDetails({ diagnosticsCount: tool.diagnosticsCount })
        }
        if (block.tool.imagePaths?.length) row.setResultDetails({ imagePaths: block.tool.imagePaths, folderPath, iconClass: 'icon-image' })
        if (block.tool.terminalSessionId) row.setResultDetails({ terminalSessionId: block.tool.terminalSessionId })
        if (block.tool.diff) {
          row.setResultDetails({
            diff: {
              additions: block.tool.diff.added ?? 0,
              deletions: block.tool.diff.removed ?? 0
            }, animateDiff: false
          })
        }
      } else if (block.type === 'text' && !block.isActivity) {
        const part = block.content.trim()
        const blockAtts = normalizeAttachmentList(block.attachments)
        if (part || blockAtts.length > 0) {
          renderedSeparateText++
          appendReplyBubble(part, blockAtts)
          const reply = turn.lastElementChild?.querySelector('.chat-reply')
          if (reply) rememberBlock(reply, block)
        }
      }
    }

    if (renderedSeparateText === 0) {
      const replyText = (msg.content ?? '').trim()
      if (replyText) {
        appendReplyBubble(replyText)
      } else if (!hasPerReplyBlockAttachments && !attachedToReply && msgAttachments.length > 0) {
        createAssistantAttachmentsReply(turn, msgAttachments, folderPath)
        attachedToReply = true
      }
    } else if (!hasPerReplyBlockAttachments && !attachedToReply && msgAttachments.length > 0) {
      const lastReply = turn.querySelector<HTMLElement>('.chat-entry:last-child .chat-reply')
      if (lastReply) {
        setReplyAttachments(lastReply, msgAttachments, folderPath)
      } else {
        createAssistantAttachmentsReply(turn, msgAttachments, folderPath)
      }
      attachedToReply = true
    }

    const first = previousTail ? previousTail.nextElementSibling : turn.firstElementChild
    if (first) rememberMessage(first, msg)
    currentTurn = undefined
  }

  if (latestHistory) return latestHistory

  return messages
    .filter(m => typeof m.content === 'string' && m.content.trim().length > 0)
    .map(m => ({ role: m.role, content: m.content!.trim() }))
}

export function loadPersistedSessions(): Promise<{ sessions: PersistedChatSession[]; errors: string[] }> {
  const workspace = window.api?.workspace
  if (workspace?.initializeSessions) {
    let legacy: string | null | undefined
    try { legacy = localStorage.getItem(CHAT_STORAGE_KEY) }
    catch (error) { console.warn('[chatPersistence] Failed to read legacy browser history:', error) }
    return workspace.initializeSessions(legacy)
  }
  // Browser fixtures may supply the old bridge without Electron's session service.
  const result = workspace?.loadSessions?.()
  return Promise.resolve({ sessions: result?.sessions ?? [], errors: result?.errors ?? [] })
}

export function loadSessionSummaries(): Promise<{ sessions: Array<ChatSessionSummary | PersistedChatSession>; errors: string[] }> {
  const workspace = window.api?.workspace
  if (!workspace?.initializeSessionSummaries || !workspace.readSession) return loadPersistedSessions()
  let legacy: string | null | undefined
  try { legacy = localStorage.getItem(CHAT_STORAGE_KEY) }
  catch (error) { console.warn('[chatPersistence] Failed to read legacy browser history:', error) }
  return workspace.initializeSessionSummaries(legacy)
}

export async function readPersistedSession(id: string): Promise<PersistedChatSession> {
  const record = await window.api?.workspace?.readSession?.(id)
  if (!record || record.id !== id || !isValidChatSessions([record])) {
    throw new Error('Не удалось прочитать сохранённый чат.')
  }
  return record
}

export async function savePersistedSession(session: PersistedChatSession): Promise<void> {
  if (!isValidChatSessions([session])) throw new Error('Не удалось проверить данные чата.')
  const result = await window.api?.workspace?.saveSession?.(session)
  if (result?.success === false) throw new Error(result.error || 'Не удалось сохранить чат.')
}

export async function deletePersistedSession(sessionId: string): Promise<void> {
  const result = await window.api?.workspace?.deleteSession?.(sessionId)
  if (result?.success === false) throw new Error(result.error || 'Не удалось удалить чат.')
}
