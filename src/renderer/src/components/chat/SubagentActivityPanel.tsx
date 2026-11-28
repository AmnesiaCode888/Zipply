import React from 'react'
import { ArrowDown, ArrowLeft, Bot, ChevronRight, Pause, Play, StopCircle } from 'lucide-react'
import type { AgentEvent } from '../../../../shared/agentEvents'
import type { SubagentSnapshot, SubagentStatus } from '../../../../shared/subagents'
import type { Message } from '../../types/chat'
import { ActivityLabel } from '../ActivityLabel'
import { ChatMessageItem, type MessageUIState } from '../ChatMessageItem'
import {
  applySubagentLiveEvent,
  buildSubagentAssistantMessage,
  createSubagentTaskMessage,
  isSubagentActive,
  syncSubagentMessageWithSnapshot
} from '../../services/subagentFeed'

interface SubagentActivityPanelProps {
  sessionId?: string
  folderPath?: string
  onActiveCountChange?: (count: number) => void
}

const STATUS_LABEL: Record<SubagentStatus, string> = {
  queued: 'в очереди',
  running: 'работает',
  stopping: 'останавливается',
  interrupted: 'приостановлен',
  completed: 'готово',
  failed: 'ошибка',
  cancelled: 'остановлен'
}

const ROLE_LABEL: Record<SubagentSnapshot['role'], string> = {
  explorer: 'Исследователь',
  reviewer: 'Ревьюер',
  worker: 'Исполнитель'
}

function mergeSnapshots(current: SubagentSnapshot[], incoming: SubagentSnapshot[]): SubagentSnapshot[] {
  const byId = new Map(current.map((item) => [item.id, item]))
  for (const item of incoming) {
    const old = byId.get(item.id)
    if (!old || item.updatedAt >= old.updatedAt) byId.set(item.id, item)
  }
  return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt)
}

function formatRunStats(item: SubagentSnapshot): string {
  const parts: string[] = []
  if (typeof item.rounds === 'number' && item.rounds > 0) parts.push(`${item.rounds} раунд.`)
  if (item.toolCallsCount > 0) parts.push(`${item.toolCallsCount} инстр.`)
  if (item.usage?.totalTokens) parts.push(`${item.usage.totalTokens} ток.`)
  return parts.join(' · ')
}

function getCommonTaskPrefixLength(tasks: string[]): number {
  if (tasks.length < 2) return 0
  let prefix = tasks[0]
  for (let i = 1; i < tasks.length; i++) {
    const task = tasks[i]
    let j = 0
    while (j < prefix.length && j < task.length && prefix[j] === task[j]) j++
    prefix = prefix.slice(0, j)
    if (!prefix) return 0
  }
  if (prefix.length < 12) return 0
  const lastSpace = prefix.lastIndexOf(' ')
  return lastSpace > 8 ? lastSpace + 1 : 0
}

function formatSwitchChipLabel(task: string, index: number, commonPrefixLength: number): string {
  const tail = commonPrefixLength > 0 ? task.slice(commonPrefixLength).trim() : task.trim()
  const label = tail || task.trim()
  return `${index + 1}. ${label}`
}

function getOrCreateUiState(store: Map<string, MessageUIState>, key: string): MessageUIState {
  let state = store.get(key)
  if (!state) {
    state = { manualToggles: {}, groupToggles: {}, thoughtToggles: {} }
    store.set(key, state)
  }
  return state
}

export const SubagentActivityPanel: React.FC<SubagentActivityPanelProps> = ({
  sessionId,
  folderPath,
  onActiveCountChange
}) => {
  const [items, setItems] = React.useState<SubagentSnapshot[]>([])
  const [busyIds, setBusyIds] = React.useState<Set<string>>(() => new Set())
  const [selectedId, setSelectedId] = React.useState<string | null>(null)
  const [messagesById, setMessagesById] = React.useState<Record<string, Message>>({})
  const [loadingEventsId, setLoadingEventsId] = React.useState<string | null>(null)
  const [followingScroll, setFollowingScroll] = React.useState(true)

  const itemsRef = React.useRef<SubagentSnapshot[]>([])
  itemsRef.current = items
  const hydratedIdsRef = React.useRef<Set<string>>(new Set())
  const uiStatesRef = React.useRef<Map<string, MessageUIState>>(new Map())
  const feedRef = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    setItems([])
    setSelectedId(null)
    setMessagesById({})
    setLoadingEventsId(null)
    hydratedIdsRef.current.clear()
    uiStatesRef.current.clear()
    if (!sessionId || !window.api?.agent?.listSubagents) return

    let current = true
    void window.api.agent.listSubagents(sessionId)
      .then((result) => {
        if (current) setItems((previous) => mergeSnapshots(previous, result))
      })
      .catch(() => {})

    const unsubscribe = window.api.agent.onSubagentEvent?.((event) => {
      if (!current) return
      if (event.type === 'update') {
        if (event.subagent.sessionId !== sessionId) return
        setItems((previous) => mergeSnapshots(previous, [event.subagent]))
        if (hydratedIdsRef.current.has(event.subagent.id)) {
          setMessagesById((previous) => {
            const existing = previous[event.subagent.id]
            if (!existing) return previous
            return {
              ...previous,
              [event.subagent.id]: syncSubagentMessageWithSnapshot(existing, event.subagent)
            }
          })
        }
        return
      }

      if (event.type === 'agent_event') {
        if (event.sessionId && event.sessionId !== sessionId) return
        if (!hydratedIdsRef.current.has(event.subagentId)) return
        const snapshot = itemsRef.current.find((item) => item.id === event.subagentId)
        if (!snapshot) return
        setMessagesById((previous) => ({
          ...previous,
          [event.subagentId]: applySubagentLiveEvent(previous[event.subagentId], snapshot, event.event)
        }))
      }
    })

    return () => {
      current = false
      unsubscribe?.()
    }
  }, [sessionId])

  React.useEffect(() => {
    if (!sessionId || !selectedId) return
    const snapshot = itemsRef.current.find((item) => item.id === selectedId)
    if (!snapshot) return

    setFollowingScroll(true)
    if (hydratedIdsRef.current.has(selectedId)) return

    let active = true
    const fetchEvents = window.api?.agent?.getSubagentEvents
    if (!fetchEvents) {
      hydratedIdsRef.current.add(selectedId)
      setMessagesById((previous) => ({
        ...previous,
        [selectedId]: buildSubagentAssistantMessage(snapshot, [])
      }))
      return
    }

    setLoadingEventsId(selectedId)
    void fetchEvents(sessionId, selectedId)
      .then((events: AgentEvent[]) => {
        if (!active) return
        const latestSnapshot = itemsRef.current.find((item) => item.id === selectedId) ?? snapshot
        hydratedIdsRef.current.add(selectedId)
        setMessagesById((previous) => ({
          ...previous,
          [selectedId]: buildSubagentAssistantMessage(latestSnapshot, Array.isArray(events) ? events : [])
        }))
      })
      .catch(() => {
        if (!active) return
        const latestSnapshot = itemsRef.current.find((item) => item.id === selectedId) ?? snapshot
        hydratedIdsRef.current.add(selectedId)
        setMessagesById((previous) => ({
          ...previous,
          [selectedId]: buildSubagentAssistantMessage(latestSnapshot, [])
        }))
      })
      .finally(() => {
        if (active) setLoadingEventsId((current) => (current === selectedId ? null : current))
      })

    return () => {
      active = false
    }
  }, [sessionId, selectedId])

  const activeCount = items.filter((item) => isSubagentActive(item.status)).length
  React.useEffect(() => {
    onActiveCountChange?.(activeCount)
  }, [activeCount, onActiveCountChange])

  const control = React.useCallback(async (item: SubagentSnapshot, action: 'stop' | 'interrupt' | 'resume') => {
    if (!sessionId || !window.api?.agent?.controlSubagent) return
    setBusyIds((previous) => new Set(previous).add(item.id))
    try {
      const updated = await window.api.agent.controlSubagent(sessionId, item.id, action)
      setItems((previous) => mergeSnapshots(previous, [updated]))
      if (hydratedIdsRef.current.has(updated.id)) {
        setMessagesById((previous) => {
          const existing = previous[updated.id]
          if (!existing) return previous
          return {
            ...previous,
            [updated.id]: syncSubagentMessageWithSnapshot(existing, updated)
          }
        })
      }
    } catch {
      // The stream event or a later list refresh remains the source of truth.
    } finally {
      setBusyIds((previous) => {
        const next = new Set(previous)
        next.delete(item.id)
        return next
      })
    }
  }, [sessionId])

  const selected = items.find((item) => item.id === selectedId)
  const activeItems = items.filter((item) => isSubagentActive(item.status))
  const recentItems = items.filter((item) => !isSubagentActive(item.status))
  const visibleItems = [...activeItems, ...recentItems]
  const commonPrefixLength = React.useMemo(
    () => getCommonTaskPrefixLength(visibleItems.map((item) => item.task)),
    [visibleItems]
  )

  const selectedAssistantMessage = selected ? messagesById[selected.id] : undefined

  React.useEffect(() => {
    if (!selected || !followingScroll) return
    const node = feedRef.current
    if (!node) return
    const frame = requestAnimationFrame(() => {
      node.scrollTop = node.scrollHeight
    })
    return () => cancelAnimationFrame(frame)
  }, [selected?.id, selected?.status, selected?.updatedAt, selectedAssistantMessage, followingScroll])

  const handleFeedScroll = React.useCallback(() => {
    const node = feedRef.current
    if (!node) return
    const distanceFromBottom = node.scrollHeight - node.scrollTop - node.clientHeight
    setFollowingScroll(distanceFromBottom < 80)
  }, [])

  const scrollToBottom = React.useCallback(() => {
    const node = feedRef.current
    if (!node) return
    setFollowingScroll(true)
    node.scrollTo({ top: node.scrollHeight, behavior: 'smooth' })
  }, [])

  const controls = (item: SubagentSnapshot): React.ReactElement => {
    const busy = busyIds.has(item.id)
    const canStop = ['queued', 'running', 'stopping', 'interrupted'].includes(item.status)
    return (
      <div className="flex shrink-0 items-center gap-1" onClick={(event) => event.stopPropagation()}>
        {item.status === 'running' && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void control(item, 'interrupt')}
            aria-label={`Приостановить: ${item.task}`}
            title="Приостановить"
            className="flex h-[34px] w-[34px] items-center justify-center rounded-full bg-control text-secondary hover:bg-control-hover hover:text-primary disabled:opacity-40 active:scale-95 border-none shadow-none focus-visible:outline-none cursor-pointer transition-colors"
          >
            <Pause size={15} />
          </button>
        )}
        {item.status === 'interrupted' && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void control(item, 'resume')}
            aria-label={`Продолжить: ${item.task}`}
            title="Продолжить"
            className="flex h-[34px] w-[34px] items-center justify-center rounded-full bg-control text-secondary hover:bg-control-hover hover:text-primary disabled:opacity-40 active:scale-95 border-none shadow-none focus-visible:outline-none cursor-pointer transition-colors"
          >
            <Play size={15} />
          </button>
        )}
        {canStop && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void control(item, 'stop')}
            aria-label={`Остановить: ${item.task}`}
            title="Остановить"
            className="flex h-[34px] w-[34px] items-center justify-center rounded-full bg-control text-secondary hover:bg-control-hover hover:text-primary disabled:opacity-40 active:scale-95 border-none shadow-none focus-visible:outline-none cursor-pointer transition-colors"
          >
            <StopCircle size={15} />
          </button>
        )}
      </div>
    )
  }

  if (!sessionId || visibleItems.length === 0) {
    return (
      <div className="m-2 mt-0 flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center rounded-[20px] bg-canvas px-6 text-center">
        <span className="mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-surface text-secondary">
          <Bot size={19} strokeWidth={1.7} />
        </span>
        <p className="text-[16px] font-medium leading-[23px] text-primary">Субагентов пока нет</p>
        <p className="mt-1.5 max-w-[300px] text-[14px] leading-[20px] text-secondary">
          Активные и недавние запуски появятся здесь.
        </p>
      </div>
    )
  }

  if (selected) {
    const selectedActive = isSubagentActive(selected.status)
    const stats = formatRunStats(selected)
    const taskMessage = createSubagentTaskMessage(selected)
    const assistantMessage = selectedAssistantMessage ?? buildSubagentAssistantMessage(selected, [])
    const uiState = getOrCreateUiState(uiStatesRef.current, `${sessionId}:${selected.id}`)
    const worktreeSummary = selected.resultData?.worktreeSummary as
      | { changedFiles?: string[]; patchPath?: string }
      | undefined
    const hasFooterMeta = !selectedActive && (Boolean(selected.checks?.length) || Boolean(worktreeSummary?.changedFiles?.length))

    return (
      <div className="relative m-2 mt-0 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[20px] bg-canvas">
        <div className="shrink-0 px-4 pb-2.5 pt-3">
          <div className="flex min-h-[34px] items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <button
                type="button"
                onClick={() => setSelectedId(null)}
                aria-label="Назад к списку субагентов"
                title="К списку"
                className="inline-flex h-[34px] shrink-0 items-center gap-1.5 rounded-full bg-control px-3 text-[13.5px] font-medium text-primary hover:bg-control-hover active:scale-95 border-none shadow-none focus-visible:outline-none cursor-pointer transition-colors"
              >
                <ArrowLeft size={15} strokeWidth={1.9} />
                <span>К списку</span>
              </button>
              <div className="flex h-[34px] min-w-0 items-center gap-2 rounded-full bg-surface px-3">
                <span className="shrink-0 text-[13.5px] font-medium text-primary">
                  {ROLE_LABEL[selected.role]}
                </span>
                <span aria-hidden="true" className="text-secondary">·</span>
                <span className="truncate text-[13.5px] text-secondary">
                  <ActivityLabel text={STATUS_LABEL[selected.status]} shining={selectedActive} />
                </span>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {stats && <span className="hidden sm:inline text-[12.5px] leading-[18px] text-secondary">{stats}</span>}
              {controls(selected)}
            </div>
          </div>

          {visibleItems.length > 1 && (
            <div
              role="tablist"
              aria-label="Переключение субагентов"
              className="mt-2.5 flex items-center gap-1.5 overflow-x-auto no-scrollbar rounded-[16px] bg-surface-secondary p-1"
            >
              {visibleItems.map((item, index) => {
                const isCurrent = item.id === selected.id
                const itemActive = isSubagentActive(item.status)
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={isCurrent}
                    onClick={() => setSelectedId(item.id)}
                    title={item.task}
                    className={`inline-flex h-8 max-w-[220px] shrink-0 items-center gap-1.5 rounded-full px-3 text-[13px] font-medium border-none shadow-none focus-visible:outline-none cursor-pointer transition-colors ${
                      isCurrent
                        ? 'bg-control text-primary'
                        : 'text-secondary hover:bg-hover hover:text-primary'
                    }`}
                  >
                    {itemActive && (
                      <span
                        aria-hidden="true"
                        className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary animate-pulse"
                      />
                    )}
                    <span className="truncate">{formatSwitchChipLabel(item.task, index, commonPrefixLength)}</span>
                  </button>
                )
              })}
            </div>
          )}
        </div>

        <div
          ref={feedRef}
          onScroll={handleFeedScroll}
          className="min-h-0 flex-1 overflow-y-auto px-5 pb-6 pt-2 select-text no-scrollbar"
        >
          <div className="flex w-full flex-col gap-3.5">
            <ChatMessageItem message={taskMessage} folderPath={folderPath} />
            {loadingEventsId === selected.id && !(assistantMessage.blocks?.length) ? (
              <div className="py-1 text-[15px] leading-[22px] text-secondary animate-pulse">
                Загружаю ход работы…
              </div>
            ) : (
              <ChatMessageItem message={assistantMessage} folderPath={folderPath} uiState={uiState} />
            )}

            {hasFooterMeta && (
              <section className="rounded-[16px] bg-surface-secondary px-4 py-3 border-none shadow-none">
                {!!selected.checks?.length && (
                  <div>
                    <h3 className="mb-1.5 text-[12px] font-semibold uppercase tracking-wide text-secondary">
                      Проверки
                    </h3>
                    <ul className="flex flex-col gap-1">
                      {selected.checks.map((check, index) => (
                        <li key={`${check.toolName}:${index}`} className="text-[13.5px] leading-[20px] text-secondary">
                          {check.passed ? '✓' : '·'} {check.toolName}
                          {check.command ? ` (${check.command})` : ''}
                          {check.stale ? ' · устарела' : ''}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {!!worktreeSummary?.changedFiles?.length && (
                  <div className={selected.checks?.length ? 'mt-2.5' : ''}>
                    <h3 className="mb-1 text-[12px] font-semibold uppercase tracking-wide text-secondary">
                      Изменённые файлы ({worktreeSummary.changedFiles.length})
                    </h3>
                    <p className="text-[13.5px] leading-[20px] text-secondary break-words">
                      {worktreeSummary.changedFiles.join(', ')}
                    </p>
                  </div>
                )}
              </section>
            )}
          </div>
        </div>

        {!followingScroll && (
          <button
            type="button"
            onClick={scrollToBottom}
            aria-label="Прокрутить вниз"
            className="absolute bottom-4 right-4 inline-flex h-[34px] items-center gap-1.5 rounded-full bg-control px-3.5 text-[13px] font-medium text-primary hover:bg-control-hover active:scale-95 border-none shadow-none focus-visible:outline-none cursor-pointer transition-colors"
          >
            <ArrowDown size={14} />
            Вниз
          </button>
        )}
      </div>
    )
  }

  const renderCard = (item: SubagentSnapshot): React.ReactElement => {
    const active = isSubagentActive(item.status)
    const stats = formatRunStats(item)
    const preview = active
      ? item.activity || 'Запускается…'
      : item.error || item.summary || item.activity
    return (
      <li key={item.id}>
        <div
          role="button"
          tabIndex={0}
          onClick={() => setSelectedId(item.id)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              setSelectedId(item.id)
            }
          }}
          aria-label={`Открыть: ${ROLE_LABEL[item.role]} — ${item.task}`}
          className="group flex min-w-0 flex-col gap-2 rounded-[18px] bg-surface-secondary p-4 text-left transition-colors hover:bg-surface focus-visible:outline-none cursor-pointer border-none shadow-none"
        >
          <div className="flex min-w-0 items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className="inline-flex shrink-0 items-center rounded-full bg-control px-2.5 py-0.5 text-[12.5px] font-medium text-primary">
                {ROLE_LABEL[item.role]}
              </span>
              <span className="truncate text-[13.5px] leading-[19px] text-secondary">
                <ActivityLabel text={STATUS_LABEL[item.status]} shining={active} />
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {stats && <span className="text-[12.5px] leading-[18px] text-secondary">{stats}</span>}
              {controls(item)}
              <ChevronRight
                size={15}
                className="shrink-0 text-secondary transition-transform group-hover:translate-x-0.5 group-hover:text-primary"
                aria-hidden="true"
              />
            </div>
          </div>

          <p className="line-clamp-2 text-[15px] font-medium leading-[22px] text-primary break-words">
            {item.task}
          </p>

          {preview && (
            <div className="min-w-0 truncate text-[14px] leading-[20px] text-secondary">
              {active ? <ActivityLabel text={preview} shining /> : preview}
            </div>
          )}
        </div>
      </li>
    )
  }

  return (
    <div className="m-2 mt-0 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[20px] bg-canvas">
      <div className="shrink-0 px-5 pb-3 pt-4">
        <h2 className="text-[19px] font-semibold leading-[25px] text-primary">Субагенты</h2>
        <p className="mt-1 text-[14px] leading-[20px] text-secondary">
          {activeCount
            ? `${activeCount} ${activeCount === 1 ? 'выполняется' : 'выполняются'} · всего ${visibleItems.length}`
            : `Активных запусков нет · всего ${visibleItems.length}`}
        </p>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4 no-scrollbar">
        {activeItems.length > 0 && (
          <section aria-label="Активные субагенты">
            <h3 className="px-1.5 pb-2 pt-1 text-[12.5px] font-semibold uppercase tracking-wide text-secondary">
              Активные
            </h3>
            <ul className="flex flex-col gap-2.5">{activeItems.map(renderCard)}</ul>
          </section>
        )}
        {recentItems.length > 0 && (
          <section aria-label="Недавние субагенты" className={activeItems.length ? 'mt-5' : ''}>
            <h3 className="px-1.5 pb-2 pt-1 text-[12.5px] font-semibold uppercase tracking-wide text-secondary">
              Недавние
            </h3>
            <ul className="flex flex-col gap-2.5">{recentItems.map(renderCard)}</ul>
          </section>
        )}
      </div>
    </div>
  )
}
