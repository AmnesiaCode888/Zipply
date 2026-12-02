import type { AgentUsage } from '../../shared/agentEvents'
import {
  isSubagentActiveStatus,
  normalizeSubagentSnapshot,
  type NormalizedSubagentSnapshot,
  type SubagentActivity,
  type SubagentSnapshot,
  type SubagentStatus
} from '../../shared/subagents'
import {
  createStageView,
  setTime,
  syncAdjacentTimes,
  type TimelineActionRow
} from './chat-timeline'
import { renderMarkdown } from './markdown'
import { handleMarkdownClick } from './markdown-actions'

const STATUS_LABELS: Record<SubagentStatus, string> = {
  queued: 'Ожидает',
  running: 'Работает',
  waiting_reply: 'Ожидает ответа',
  completed: 'Завершён',
  failed: 'Ошибка',
  cancelled: 'Остановлен',
  interrupted: 'Прерван'
}

const SUBAGENT_TOOL_ICON_MAP: Record<string, string> = {
  read_file: 'icon-document',
  list_dir: 'icon-folder',
  find_files: 'icon-search',
  grep_files: 'icon-search',
  context_search: 'icon-search',
  expand_chunk: 'icon-document',
  related_context: 'icon-branch',
  session_recall: 'icon-context',
  stage_message: 'icon-thinking'
}

const SNAPSHOTS = new WeakMap<HTMLElement, NormalizedSubagentSnapshot>()
const STOP_HANDLERS = new WeakMap<HTMLElement, () => void>()
const EPOCH_MS_THRESHOLD = 1_000_000_000_000
const reducedMotion = typeof window !== 'undefined'
  ? window.matchMedia('(prefers-reduced-motion: reduce)')
  : ({ matches: false } as MediaQueryList)

export function getSubagentSnapshot(card: HTMLElement): NormalizedSubagentSnapshot | undefined {
  return SNAPSHOTS.get(card)
}

export function triggerSubagentStop(card: HTMLElement): void {
  STOP_HANDLERS.get(card)?.()
}

function resolveSubagentToolIcon(activity: SubagentActivity): string {
  if (activity.status === 'error') return 'icon-close'
  if (activity.toolIcon?.trim()) return `icon-${activity.toolIcon.trim()}`
  if (activity.toolName && SUBAGENT_TOOL_ICON_MAP[activity.toolName]) return SUBAGENT_TOOL_ICON_MAP[activity.toolName]
  return 'icon-code'
}

function splitActionText(activity: SubagentActivity): { label: string; target?: string } {
  if (activity.label) return { label: activity.label, ...(activity.target ? { target: activity.target } : {}) }
  const sep = activity.text.indexOf(' · ')
  if (sep > 0) return { label: activity.text.slice(0, sep), target: activity.text.slice(sep + 3) }
  return { label: activity.text }
}

function formatUsage(usage?: AgentUsage, elapsedMs?: number): string {
  const parts: string[] = []
  if (usage && usage.totalTokens > 0) {
    const approx = usage.estimated || usage.complete === false ? '≈' : ''
    const total = usage.totalTokens >= 1000
      ? `${(usage.totalTokens / 1000).toFixed(1).replace(/\.0$/, '')}k`
      : String(usage.totalTokens)
    parts.push(`${approx}${total} ток.`)
  }
  if (typeof elapsedMs === 'number' && elapsedMs >= 1000) {
    parts.push(`${Math.round(elapsedMs / 1000)}с`)
  }
  return parts.join(' · ')
}

function resolveTimestampDate(value?: number): Date | undefined {
  return typeof value === 'number' && value >= EPOCH_MS_THRESHOLD ? new Date(value) : undefined
}

export interface SubagentCardController {
  element: HTMLElement
  bubble: HTMLElement
  stamp: HTMLTimeElement
  update: (agent: SubagentSnapshot) => void
  getSnapshot: () => NormalizedSubagentSnapshot
  stop: () => void
}

export function createSubagentView(
  initial: SubagentSnapshot,
  onStop?: () => void,
  interrupted = false
): SubagentCardController {
  const initialNorm = normalizeSubagentSnapshot(initial, { interrupted })
  const initialDate = resolveTimestampDate(initialNorm.updatedAt ?? initialNorm.createdAt) ?? new Date()
  const initialActive = isSubagentActiveStatus(initialNorm.status)
  const initialGoal = initialNorm.task || initialNorm.name || STATUS_LABELS[initialNorm.status]

  const stageView = createStageView(initialGoal, initialActive ? 'working' : 'done', initialDate)
  const element = stageView.stageItem
  element.classList.add('subagent-card')
  element.tabIndex = -1
  stageView.status?.remove()

  const header = document.createElement('div')
  header.className = 'subagent-header'

  const avatar = document.createElement('span')
  avatar.className = 'subagent-avatar'
  avatar.setAttribute('aria-hidden', 'true')

  const titleLine = document.createElement('div')
  titleLine.className = 'subagent-title-line'
  const nameEl = document.createElement('span')
  nameEl.className = 'subagent-name'
  const roleSep = document.createElement('span')
  roleSep.className = 'subagent-role-sep'
  roleSep.ariaHidden = 'true'
  roleSep.textContent = '·'
  const roleEl = document.createElement('span')
  roleEl.className = 'subagent-role'
  titleLine.append(nameEl, roleSep, roleEl)

  const stopBtn = document.createElement('button')
  stopBtn.type = 'button'
  stopBtn.className = 'subagent-stop'
  stopBtn.textContent = 'Остановить'
  const triggerStop = (): void => {
    if (!onStop || stopBtn.hidden || stopBtn.disabled) return
    stopBtn.disabled = true
    onStop()
  }
  stopBtn.addEventListener('click', triggerStop)
  if (onStop) STOP_HANDLERS.set(element, triggerStop)
  header.append(avatar, titleLine, stopBtn)
  stageView.card.prepend(header)

  const answerWrap = document.createElement('div')
  answerWrap.className = 'subagent-answer'
  answerWrap.hidden = true
  const resultBody = document.createElement('div')
  resultBody.className = 'subagent-result-body chat-message-assistant'
  resultBody.addEventListener('click', handleMarkdownClick)
  const resultMore = document.createElement('button')
  resultMore.type = 'button'
  resultMore.className = 'subagent-result-more'
  resultMore.hidden = true
  answerWrap.append(resultBody, resultMore)
  stageView.card.append(answerWrap)

  const stateEl = document.createElement('span')
  stateEl.className = 'subagent-status'
  stateEl.setAttribute('role', 'status')
  const usageEl = document.createElement('span')
  usageEl.className = 'subagent-usage'
  usageEl.hidden = true

  const footer = stageView.stamp.parentElement
  footer?.insertBefore(stateEl, stageView.stamp)
  footer?.insertBefore(usageEl, stageView.stamp)

  const toggleBtn = stageView.card.querySelector<HTMLButtonElement>('.activity-toggle')
  const actionRows = new Map<string, { row: TimelineActionRow; lastSig: string }>()

  let currentSnapshot = initialNorm
  let lastToolIcon = ''
  let lastStageTitle = initialGoal
  let lastStageState: 'working' | 'done' = initialActive ? 'working' : 'done'
  let rewriteQueue: Promise<void> = Promise.resolve()
  let resultExpanded = false
  let lastResultText = ''
  let resultAnimation: Animation | undefined

  const syncStageIcon = (): void => {
    if (!isSubagentActiveStatus(currentSnapshot.status)) return
    const expanded = toggleBtn?.getAttribute('aria-expanded') === 'true'
    stageView.message.setIcon(expanded && lastToolIcon ? lastToolIcon : 'icon-thinking')
  }

  toggleBtn?.addEventListener('click', () => {
    syncStageIcon()
  })

  const syncResultClamp = (animate = false): void => {
    const isLong = lastResultText.length > 220 || lastResultText.split('\n').length > 3
    resultMore.hidden = !isLong
    const shouldAnimate = animate && !reducedMotion.matches && resultBody.isConnected
    const from = shouldAnimate ? resultBody.getBoundingClientRect().height : 0
    resultAnimation?.cancel()
    resultAnimation = undefined
    if (isLong && !resultExpanded) {
      resultBody.dataset.clamped = 'true'
      resultMore.textContent = 'Показать полностью'
    } else {
      delete resultBody.dataset.clamped
      resultMore.textContent = 'Свернуть'
    }
    if (!shouldAnimate) return
    const to = resultBody.getBoundingClientRect().height
    if (Math.abs(to - from) < 0.5) return
    const anim = resultBody.animate(
      [
        { blockSize: `${from}px`, maxHeight: 'none', overflow: 'clip' },
        { blockSize: `${to}px`, maxHeight: 'none', overflow: 'clip' }
      ],
      { duration: 200, easing: 'cubic-bezier(0.36, 0.04, 0.25, 1)' }
    )
    resultAnimation = anim
    anim.addEventListener('finish', () => {
      if (resultAnimation === anim) resultAnimation = undefined
    }, { once: true })
  }

  resultMore.addEventListener('click', () => {
    resultExpanded = !resultExpanded
    syncResultClamp(true)
  })

  resultBody.addEventListener('click', event => {
    if (resultBody.dataset.clamped === 'true' && !(event.target instanceof Element && event.target.closest('a, button'))) {
      resultExpanded = true
      syncResultClamp(true)
    }
  })

  const enqueueStageRewrite = (nextTitle: string, nextState: 'working' | 'done', date?: Date): void => {
    const cleanTitle = nextTitle.trim() || lastStageTitle
    if (cleanTitle === lastStageTitle && nextState === lastStageState) {
      if (date) setTime(stageView.stamp, date)
      return
    }
    lastStageTitle = cleanTitle
    lastStageState = nextState
    rewriteQueue = rewriteQueue.then(
      () => stageView.rewrite(cleanTitle, nextState, date),
      () => stageView.rewrite(cleanTitle, nextState, date)
    )
  }

  const syncToolActivity = (activity: SubagentActivity): void => {
    const { label, target } = splitActionText(activity)
    const iconClass = resolveSubagentToolIcon(activity)
    const sig = `${label}\0${target || ''}\0${iconClass}\0${activity.status || ''}`
    let entry = actionRows.get(activity.id)
    if (!entry) {
      const row = stageView.addAction({ label, target }, iconClass)
      entry = { row, lastSig: '' }
      actionRows.set(activity.id, entry)
    }
    if (entry.lastSig === sig) return
    const prevParts = entry.lastSig.split('\0')
    entry.lastSig = sig
    entry.row.setStreaming(activity.status === 'running')
    if (activity.status) entry.row.element.dataset.toolStatus = activity.status
    else delete entry.row.element.dataset.toolStatus
    if (prevParts[0] !== label || prevParts[1] !== (target || '') || prevParts[2] !== iconClass) {
      void entry.row.rewrite({ label: activity.status === 'error' ? `Ошибка: ${label}` : label, target }, iconClass)
    }
  }

  const update = (nextRaw: SubagentSnapshot): void => {
    const agent = normalizeSubagentSnapshot(nextRaw, { interrupted })
    currentSnapshot = agent
    SNAPSHOTS.set(element, agent)
    element.dataset.agentId = agent.id
    element.dataset.role = agent.role
    element.dataset.status = agent.status
    avatar.dataset.color = String(agent.color)

    nameEl.textContent = agent.name
    roleEl.textContent = agent.roleLabel
    roleEl.hidden = !agent.roleLabel
    roleSep.hidden = !agent.roleLabel || !agent.name

    const active = isSubagentActiveStatus(agent.status)
    stopBtn.hidden = !onStop || !active || interrupted
    if (active) stopBtn.disabled = false

    const toolActivities = agent.activities.filter(item => item.kind === 'tool')
    for (const act of toolActivities) syncToolActivity(act)

    const lastTool = toolActivities.at(-1)
    lastToolIcon = lastTool ? resolveSubagentToolIcon(lastTool) : ''

    stageView.counter.setCount(stageView.actions.querySelectorAll('.activity-action').length)

    const goalTitle = agent.task || agent.name || STATUS_LABELS[agent.status]
    const stampDate = resolveTimestampDate(agent.updatedAt ?? agent.createdAt)
    enqueueStageRewrite(goalTitle, active ? 'working' : 'done', stampDate)
    syncStageIcon()

    const showStatus = agent.status !== 'completed'
    stateEl.hidden = !showStatus
    stateEl.textContent = STATUS_LABELS[agent.status]
    const usageText = active ? formatUsage(agent.usage, agent.elapsedMs) : ''
    usageEl.hidden = !usageText
    usageEl.textContent = usageText

    if (stampDate) setTime(stageView.stamp, stampDate)
    const entry = element.closest<HTMLElement>('.chat-entry')
    if (entry) syncAdjacentTimes(entry, stageView.stamp)

    const resultText = (agent.result || '').trim()
    answerWrap.hidden = !resultText
    if (resultText && resultText !== lastResultText) {
      lastResultText = resultText
      resultBody.replaceChildren(renderMarkdown(resultText))
      syncResultClamp()
    } else if (!resultText) {
      lastResultText = ''
    }

    element.dispatchEvent(new CustomEvent('zipply-subagent-update', { bubbles: true }))
  }

  update(initial)
  return {
    element,
    bubble: stageView.card,
    stamp: stageView.stamp,
    update,
    getSnapshot: () => structuredClone(currentSnapshot),
    stop: triggerStop
  }
}
