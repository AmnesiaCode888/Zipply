import { isSubagentActiveStatus } from '../../shared/subagents'
import { controlIcon } from './control-icon'
import { getSubagentSnapshot, subagentStatus, triggerSubagentStop } from './subagent-view'
import { createAgentReport, jumpToAgent } from './subagent-report'
import { getActiveWorkspaceContext } from './services/workspaceContext'

type Options = { owner: string; tab: object }
type Position = { block?: string; list: number; report: number; expanded: boolean }
const positions = new WeakMap<object, Position>()

function formatTokens(total: number, estimated: boolean): string {
  if (total <= 0) return ''
  const approx = estimated ? '≈' : ''
  const num = total >= 1000 ? `${(total / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(total)
  return `${approx}${num} ток.`
}

export function mountWorkspaceAgentsView(body: HTMLElement, options?: Options) {
  const root = document.createElement('div')
  root.className = 'workspace-agents-view'
  const summary = document.createElement('div')
  summary.className = 'workspace-agents-summary'
  summary.hidden = true
  const list = document.createElement('div')
  list.className = 'workspace-agents-list zipply-scroll'
  const report = options ? createAgentReport(options.owner) : undefined
  const position = options ? positions.get(options.tab) : undefined
  let selected = position?.block
  const rows = new Map<HTMLElement, { row: HTMLElement; snapshot: ReturnType<typeof getSubagentSnapshot>; stop?: string }>()
  root.append(summary, list)
  if (report) {
    report.root.hidden = true
    root.append(report.root)
  }
  body.append(root)

  const feed = document.querySelector<HTMLElement>('.chat-messages')
  let rafId = 0
  let disposed = false
  let restoring = Boolean(position)
  const valid = (): boolean => !disposed && (!options || options.owner === getActiveWorkspaceContext().sessionId)
  const select = (card: HTMLElement, focus = false): void => {
    if (!valid() || !feed?.contains(card)) return
    if (!report) { jumpToAgent(card); return }
    selected = card.dataset.blockId
    restoring = false
    render()
    if (focus) {
      const row = rows.get(card)?.row.querySelector<HTMLButtonElement>('.workspace-agent-main')
      row?.focus({ preventScroll: true })
      row?.scrollIntoView({ block: 'nearest' })
    }
  }

  const render = (): void => {
    cancelAnimationFrame(rafId)
    rafId = 0
    if (!valid()) return
    const cards = [...(feed?.querySelectorAll<HTMLElement>('.subagent-card') || [])]
    for (const [card, item] of rows) {
      if (feed?.contains(card)) continue
      item.row.remove()
      rows.delete(card)
    }

    if (!cards.length) {
      if (report) report.root.hidden = true
      if (list.querySelector('.workspace-agents-empty')) return
      summary.hidden = true
      summary.textContent = ''
      const empty = document.createElement('p')
      empty.className = 'workspace-agents-empty'
      empty.textContent = 'Здесь появятся субагенты этой задачи.'
      list.replaceChildren(empty)
      return
    }
    list.querySelector('.workspace-agents-empty')?.remove()
    if (report) {
      const card = cards.find(c => c.dataset.blockId === selected) ??
        cards.find(c => isSubagentActiveStatus(getSubagentSnapshot(c)?.status ?? 'completed')) ?? cards[0]
      const snapshot = getSubagentSnapshot(card)
      selected = card.dataset.blockId
      report.root.hidden = !snapshot
      if (snapshot) report.update(card, snapshot)
    }

    let activeCount = 0
    let totalTokens = 0
    let anyEstimated = false

    let index = 0
    for (const card of cards) {
      const snap = getSubagentSnapshot(card)
      if (!snap) continue
      const status = snap.status
      const active = isSubagentActiveStatus(status)
      if (active) activeCount++
      if (snap?.usage) {
        totalTokens += snap.usage.totalTokens || 0
        if (snap.usage.estimated || snap.usage.complete === false) anyEstimated = true
      }
      const stop = card.dataset.stop
      const previous = rows.get(card)
      const picked = Boolean(report && selected === card.dataset.blockId)
      if (previous?.snapshot === snap && previous.stop === stop) {
        const { row } = previous
        if (row !== list.children[index]) list.insertBefore(row, list.children[index] ?? null)
        if (report) {
          row.toggleAttribute('data-selected', picked)
          row.querySelector<HTMLButtonElement>('.workspace-agent-main')!.ariaPressed = String(picked)
        }
        index++
        continue
      }
      const focus = previous?.row.contains(document.activeElement)
      const wasStop = document.activeElement?.classList.contains('workspace-agent-stop')
      const row = document.createElement('div')
      row.className = 'workspace-agent-item'
      row.dataset.status = status
      row.toggleAttribute('data-selected', picked)

      const mainBtn = document.createElement('button')
      mainBtn.type = 'button'
      mainBtn.className = 'workspace-agent-main'
      if (report) mainBtn.ariaPressed = String(picked)

      const avatar = document.createElement('span')
      avatar.className = 'subagent-avatar workspace-agent-avatar'
      avatar.setAttribute('aria-hidden', 'true')
      avatar.dataset.color = String(snap.color)
      avatar.dataset.role = snap.role
      if (report) avatar.classList.add('pack-icon', snap.role === 'explorer' ? 'icon-search' :
        snap.role === 'reviewer' ? 'icon-plan' : snap.role === 'auditor' ? 'icon-document' : 'icon-terminal')

      const copy = document.createElement('span')
      copy.className = 'workspace-agent-copy'

      const head = document.createElement('span')
      head.className = 'workspace-agent-head'
      const title = document.createElement('strong')
      title.className = 'workspace-agent-name'
      title.textContent = snap.name || 'Субагент'
      const roleSep = document.createElement('span')
      roleSep.className = 'workspace-agent-role-sep'
      roleSep.ariaHidden = 'true'
      roleSep.textContent = '·'
      const role = document.createElement('span')
      role.className = 'workspace-agent-role'
      role.textContent = snap.roleLabel
      roleSep.hidden = !role.textContent
      const state = document.createElement('span')
      state.className = 'workspace-agent-status'
      state.textContent = stop === 'failed' ? 'Сбой остановки' : stop === 'pending' ? 'Остановка…'
        : stop === 'expired' ? 'Запрос закрыт' : subagentStatus[status] || status

      const taskText = snap.task
      const lastActivity = snap.activities.at(-1)
      const activityText = snap?.currentActivity || lastActivity?.text || ''
      const lineText = activityText || taskText
      if (taskText) mainBtn.title = taskText

      const usage = document.createElement('span')
      usage.className = 'workspace-agent-usage'
      usage.textContent = snap?.usage ? formatTokens(snap.usage.totalTokens, Boolean(snap.usage.estimated || snap.usage.complete === false)) : ''
      head.append(title, roleSep, role, state)
      if (!report) head.append(usage)

      const foot = document.createElement('span')
      foot.className = 'workspace-agent-foot'
      const activity = document.createElement('span')
      activity.className = 'workspace-agent-activity'
      if (lastActivity?.kind === 'message' && /^[←→] /.test(activityText)) {
        const outgoing = activityText.startsWith('→')
        activity.append(controlIcon(outgoing ? 'arrow-right' : 'arrow-left'), ' ', activityText.slice(2))
        activity.title = (outgoing ? 'Отправлено · ' : 'Получено · ') + activityText.slice(2)
      } else {
        activity.textContent = lineText
      }
      foot.append(activity)
      if (report && usage.textContent) foot.append(usage)

      copy.append(head, foot)
      mainBtn.append(avatar, copy)
      mainBtn.addEventListener('click', () => select(card))

      row.append(mainBtn)
      if (active && card.querySelector('.subagent-stop:not([hidden])')) {
        const stopBtn = document.createElement('button')
        stopBtn.type = 'button'
        stopBtn.className = 'workspace-agent-stop'
        stopBtn.disabled = stop === 'pending'
        stopBtn.textContent = stop === 'failed' ? 'Повторить' : 'Стоп'
        stopBtn.ariaLabel = stopBtn.textContent + ' · ' + snap.name
        stopBtn.addEventListener('click', event => {
          event.stopPropagation()
          if (!valid() || !feed?.contains(card)) return
          stopBtn.disabled = true
          triggerSubagentStop(card)
        })
        row.append(stopBtn)
      }
      rows.set(card, { row, snapshot: snap, stop })
      previous?.row.remove()
      list.insertBefore(row, list.children[index++] ?? null)
      if (focus) {
        const button = wasStop && row.querySelector<HTMLButtonElement>('.workspace-agent-stop:enabled')
        const target = button || mainBtn
        target.focus({ preventScroll: true })
      }
    }

    const tokenSummary = formatTokens(totalTokens, anyEstimated)
    const parts = [`Агентов: ${cards.length}`]
    if (activeCount > 0) parts.push(`В работе: ${activeCount}`)
    if (tokenSummary) parts.push(tokenSummary)
    summary.textContent = parts.join(' · ')
    summary.hidden = false
    if (restoring && position && report) {
      restoring = false
      list.scrollTop = position.list
      const details = report.root.querySelector('details')
      if (details) details.open = position.expanded
      report.root.scrollTop = position.report
    }
  }

  const scheduleRender = (): void => {
    if (rafId) return
    rafId = requestAnimationFrame(render)
  }

  const observer = new MutationObserver(changes => {
    if (changes.some(change => [...change.addedNodes, ...change.removedNodes]
      .some(item => item instanceof Element && (item.matches('.subagent-card') || item.querySelector('.subagent-card'))))) {
      scheduleRender()
    }
  })
  if (feed) {
    observer.observe(feed, { subtree: true, childList: true })
    feed.addEventListener('zipply-subagent-update', scheduleRender)
  }
  render()

  return {
    reveal: (card: HTMLElement) => select(card, true),
    destroy: () => {
      disposed = true
      if (report && options) positions.set(options.tab, {
        block: selected, list: list.scrollTop, report: report.root.scrollTop,
        expanded: Boolean(report.root.querySelector('details')?.open)
      })
      report?.destroy()
      rows.clear()
      if (rafId) cancelAnimationFrame(rafId)
      observer.disconnect()
      feed?.removeEventListener('zipply-subagent-update', scheduleRender)
      root.remove()
    }
  }
}
