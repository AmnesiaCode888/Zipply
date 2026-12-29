import { showContextMenu } from './context-menu'
import { reducedMotion } from './motion-preference'
import { deliverReply } from './services/interactionReply'
import type { AgentUsage } from '../../shared/agentEvents'
import {
  isSubagentActiveStatus,
  normalizeSubagentSnapshot,
  type NormalizedSubagentSnapshot,
  type SubagentActivity,
  type SubagentSnapshot,
  type SubagentStatus
} from '../../shared/subagents'
import { anchorChatFeedScroll } from './chat-scroll-anchor'
import {
  createStageView,
  setTime,
  syncAdjacentTimes,
  type TimelineActionRow
} from './chat-timeline'
import { renderMarkdown } from './markdown'
import { handleMarkdownClick } from './markdown-actions'

export const subagentStatus: Record<SubagentStatus, string> = {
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
  stage_message: 'icon-thinking',
  tool_search: 'icon-search'
}

const SNAPSHOTS = new WeakMap<HTMLElement, NormalizedSubagentSnapshot>()
const STOP_HANDLERS = new WeakMap<HTMLElement, () => void>()
const DISCLOSURES = new WeakMap<HTMLElement, (result: boolean) => void>()

export function restoreSubagent(card: HTMLElement, result: boolean): void {
  DISCLOSURES.get(card)?.(result)
}

const EPOCH_MS_THRESHOLD = 1_000_000_000_000
let nextSubagentBodyId = 1

export function getSubagentSnapshot(card: HTMLElement): NormalizedSubagentSnapshot | undefined {
  return SNAPSHOTS.get(card)
}

export function triggerSubagentStop(card: HTMLElement): void {
  STOP_HANDLERS.get(card)?.()
}

function resolveSubagentToolIcon(activity: SubagentActivity): string {
  if (activity.status === 'error') return 'icon-close'
  if (activity.toolIcon?.trim()) return `icon-${activity.toolIcon.trim()}`
  if (activity.toolName?.startsWith('mcp__')) return 'icon-plugins'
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
  onStop?: () => unknown,
  interrupted = false
): SubagentCardController {
  const initialNorm = normalizeSubagentSnapshot(initial, { interrupted })
  const initialDate = resolveTimestampDate(initialNorm.updatedAt ?? initialNorm.createdAt) ?? new Date()
  const initialActive = isSubagentActiveStatus(initialNorm.status)
  const initialGoal = initialNorm.task || initialNorm.name || subagentStatus[initialNorm.status]

  const stageView = createStageView(initialGoal, initialActive ? 'working' : 'done', initialDate)
  const element = stageView.stageItem
  element.classList.add('subagent-card')
  element.dataset.cardExpanded = 'false'
  element.tabIndex = -1
  stageView.status?.remove()

  const bodyWrap = document.createElement('div')
  bodyWrap.className = 'subagent-body'
  bodyWrap.id = `subagent-body-${nextSubagentBodyId++}`
  bodyWrap.inert = true
  const bodyInner = document.createElement('div')
  bodyInner.className = 'subagent-body-inner'
  bodyWrap.append(bodyInner)

  const header = document.createElement('div')
  header.className = 'subagent-header'

  const toggleHeaderBtn = document.createElement('button')
  toggleHeaderBtn.type = 'button'
  toggleHeaderBtn.className = 'subagent-toggle'
  toggleHeaderBtn.setAttribute('aria-controls', bodyWrap.id)
  toggleHeaderBtn.setAttribute('aria-expanded', 'false')

  const avatar = document.createElement('span')
  avatar.className = 'subagent-avatar'
  avatar.setAttribute('aria-hidden', 'true')

  const titleLine = document.createElement('span')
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
  toggleHeaderBtn.append(avatar, titleLine)

  const stopBtn = document.createElement('button')
  stopBtn.type = 'button'
  stopBtn.className = 'subagent-stop'
  stopBtn.textContent = 'Остановить'
  const announceChange = (): void => {
    element.dispatchEvent(new CustomEvent('zipply-subagent-update', { bubbles: true }))
  }
  const triggerStop = (event?: Event): void => {
    event?.stopPropagation()
    if (!onStop || !element.isConnected || stopBtn.hidden || stopBtn.disabled) return
    stopBtn.disabled = true
    element.dataset.stop = 'pending'
    stopBtn.textContent = 'Остановка…'
    stopBtn.ariaLabel = stopBtn.textContent + ' · ' + currentSnapshot.name
    stopBtn.title = ''
    announceChange()
    void deliverReply(onStop).then(result => {
      if (!isSubagentActiveStatus(currentSnapshot.status)) return
      if (result.state === 'failed') {
        element.dataset.stop = 'failed'
        stopBtn.disabled = false
        stopBtn.textContent = 'Повторить'
        stopBtn.ariaLabel = stopBtn.textContent + ' · ' + currentSnapshot.name
        stopBtn.title = result.message || 'Не удалось остановить'
        stateEl.textContent = 'Сбой остановки'
      } else if (result.state === 'expired') {
        element.dataset.stop = 'expired'
        stopBtn.hidden = true
        stateEl.textContent = 'Запрос закрыт'
      }
      announceChange()
    })
  }
  stopBtn.addEventListener('click', triggerStop)
  if (onStop) STOP_HANDLERS.set(element, () => triggerStop())

  const chevron = document.createElement('span')
  chevron.className = 'ui-icon pack-icon icon-chevron subagent-chevron'
  chevron.setAttribute('aria-hidden', 'true')

  header.append(toggleHeaderBtn, stopBtn, chevron)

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

  bodyInner.append(...Array.from(stageView.card.childNodes), answerWrap)
  stageView.card.append(header, bodyWrap)

  const stateEl = document.createElement('span')
  stateEl.className = 'subagent-status'
  stateEl.setAttribute('role', 'status')
  const usageEl = document.createElement('span')
  usageEl.className = 'subagent-usage'
  usageEl.hidden = true

  const footer = stageView.stamp.parentElement
  footer?.insertBefore(stateEl, stageView.stamp)
  const reportMenu = (event: MouseEvent): void => {
    if (!element.closest('.chat-messages')) return
    event.preventDefault()
    showContextMenu(event, [{
      icon: 'icon-agents', label: 'Открыть отчёт во вкладке',
      action: () => { window.dispatchEvent(new CustomEvent('zipply:open-agent', { detail: element })) }
    }], toggleHeaderBtn)
  }
  stateEl.addEventListener('contextmenu', reportMenu)
  toggleHeaderBtn.addEventListener('contextmenu', reportMenu)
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
  let bodyAnimation: Animation | undefined
  let bodyTargetHeight = 0

  const isCardExpanded = (): boolean => element.dataset.cardExpanded === 'true'

  const resizeBody = (from: number, to: number, disclosure = false): Animation | undefined => {
    if (!disclosure && Math.abs(to - bodyTargetHeight) < 0.5) return bodyAnimation
    bodyAnimation?.cancel()
    bodyAnimation = undefined
    bodyTargetHeight = to
    if (reducedMotion.matches || Math.abs(to - from) < 0.5) return undefined

    const animation = bodyWrap.animate([{ blockSize: `${from}px` }, { blockSize: `${to}px` }], {
      duration: disclosure ? 170 : 220,
      easing: disclosure ? 'cubic-bezier(0.42, 0, 0.58, 1)' : 'cubic-bezier(0.22, 1, 0.36, 1)'
    })
    bodyAnimation = animation
    animation.addEventListener('finish', () => {
      if (bodyAnimation === animation) bodyAnimation = undefined
    }, { once: true })
    return animation
  }

  const animateBodyChange = (mutate: () => void): void => {
    if (!isCardExpanded() || !bodyWrap.isConnected || reducedMotion.matches) {
      mutate()
      return
    }
    const from = bodyWrap.getBoundingClientRect().height
    mutate()
    resizeBody(from, bodyInner.getBoundingClientRect().height)
  }

  const setCardExpanded = (expanded: boolean, from = bodyWrap.getBoundingClientRect().height): Animation | undefined => {
    element.dataset.cardExpanded = String(expanded)
    toggleHeaderBtn.setAttribute('aria-expanded', String(expanded))
    element.dispatchEvent(new CustomEvent('zipply:stage-toggle', { bubbles: true }))
    bodyWrap.inert = !expanded
    return resizeBody(from, expanded ? bodyInner.getBoundingClientRect().height : 0, true)
  }

  toggleHeaderBtn.addEventListener('click', () => {
    anchorChatFeedScroll(header, () => setCardExpanded(!isCardExpanded()))
  })

  header.addEventListener('click', event => {
    if (event.target instanceof Element && (event.target.closest('.subagent-stop') || event.target.closest('.subagent-toggle'))) return
    toggleHeaderBtn.click()
  })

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

  const setResultExpanded = (expanded: boolean): void => {
    resultExpanded = expanded
    element.toggleAttribute('data-result-expanded', expanded)
    syncResultClamp(true)
    element.dispatchEvent(new CustomEvent('zipply:stage-toggle', { bubbles: true }))
  }
  DISCLOSURES.set(element, result => {
    element.dataset.cardExpanded = 'true'
    toggleHeaderBtn.ariaExpanded = 'true'
    bodyWrap.inert = false
    if (result && !resultExpanded) {
      resultExpanded = true
      element.toggleAttribute('data-result-expanded', true)
      syncResultClamp()
    }
  })
  resultMore.addEventListener('click', () => {
    setResultExpanded(!resultExpanded)
  })

  resultBody.addEventListener('click', event => {
    if (resultBody.dataset.clamped === 'true' && !(event.target instanceof Element && event.target.closest('a, button'))) {
      setResultExpanded(true)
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
    if (!active) delete element.dataset.stop
    stopBtn.hidden = !onStop || !active || interrupted || element.dataset.stop === 'expired'
    stopBtn.disabled = element.dataset.stop === 'pending'
    stopBtn.ariaLabel = stopBtn.textContent + ' · ' + agent.name

    const toolActivities = agent.activities.filter(item => item.kind === 'tool')
    for (const act of toolActivities) syncToolActivity(act)

    const lastTool = toolActivities.at(-1)
    lastToolIcon = lastTool ? resolveSubagentToolIcon(lastTool) : ''

    stageView.counter.setCount(stageView.actions.querySelectorAll('.activity-action').length)

    const goalTitle = agent.task || agent.name || subagentStatus[agent.status]
    const stampDate = resolveTimestampDate(agent.updatedAt ?? agent.createdAt)
    enqueueStageRewrite(goalTitle, active ? 'working' : 'done', stampDate)
    syncStageIcon()

    const showStatus = agent.status !== 'completed'
    stateEl.hidden = !showStatus
    stateEl.textContent = element.dataset.stop === 'failed' ? 'Сбой остановки' :
      element.dataset.stop === 'expired' ? 'Запрос закрыт' : subagentStatus[agent.status]
    toggleHeaderBtn.ariaLabel = [agent.name, agent.roleLabel, subagentStatus[agent.status]].filter(Boolean).join(' · ')
    const usageText = active ? formatUsage(agent.usage, agent.elapsedMs) : ''
    usageEl.hidden = !usageText
    usageEl.textContent = usageText

    if (stampDate) setTime(stageView.stamp, stampDate)
    const entry = element.closest<HTMLElement>('.chat-entry')
    if (entry) syncAdjacentTimes(entry, stageView.stamp)

    const resultText = (agent.result || '').trim()
    const nextHidden = !resultText
    const resultChanged = Boolean(resultText && resultText !== lastResultText)
    if (answerWrap.hidden !== nextHidden || resultChanged || (!resultText && lastResultText)) {
      animateBodyChange(() => {
        answerWrap.hidden = nextHidden
        if (resultChanged) {
          lastResultText = resultText
          resultBody.replaceChildren(renderMarkdown(resultText))
          syncResultClamp()
        } else if (!resultText) {
          lastResultText = ''
        }
      })
    }

    announceChange()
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
