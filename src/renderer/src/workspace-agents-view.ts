import { isSubagentActiveStatus, type SubagentStatus } from '../../shared/subagents'
import { controlIcon } from './control-icon'
import { getSubagentSnapshot, triggerSubagentStop } from './subagent-view'

const STATUS_LABELS: Record<SubagentStatus, string> = {
  queued: 'Ожидает',
  running: 'Работает',
  waiting_reply: 'Ожидает ответа',
  completed: 'Завершён',
  failed: 'Ошибка',
  cancelled: 'Остановлен',
  interrupted: 'Прерван'
}

const reducedMotion = typeof window !== 'undefined'
  ? window.matchMedia('(prefers-reduced-motion: reduce)')
  : ({ matches: false } as MediaQueryList)

function formatTokens(total: number, estimated: boolean): string {
  if (total <= 0) return ''
  const approx = estimated ? '≈' : ''
  const num = total >= 1000 ? `${(total / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(total)
  return `${approx}${num} ток.`
}

export function mountWorkspaceAgentsView(body: HTMLElement) {
  const root = document.createElement('div')
  root.className = 'workspace-agents-view'
  const summary = document.createElement('div')
  summary.className = 'workspace-agents-summary'
  summary.hidden = true
  const list = document.createElement('div')
  list.className = 'workspace-agents-list zipply-scroll'
  root.append(summary, list)
  body.append(root)

  const feed = document.querySelector<HTMLElement>('.chat-messages')
  let rafId = 0

  const render = (): void => {
    rafId = 0
    const cards = [...(feed?.querySelectorAll<HTMLElement>('.subagent-card') || [])]
    const fragment = document.createDocumentFragment()

    if (!cards.length) {
      summary.hidden = true
      summary.textContent = ''
      const empty = document.createElement('p')
      empty.className = 'workspace-agents-empty'
      empty.textContent = 'Сабагенты этого чата появятся здесь.'
      fragment.append(empty)
      list.replaceChildren(fragment)
      return
    }

    let activeCount = 0
    let totalTokens = 0
    let anyEstimated = false

    for (const card of cards) {
      const snap = getSubagentSnapshot(card)
      const status: SubagentStatus = snap?.status ?? (card.dataset.status as SubagentStatus || 'completed')
      const active = isSubagentActiveStatus(status)
      if (active) activeCount++
      if (snap?.usage) {
        totalTokens += snap.usage.totalTokens || 0
        if (snap.usage.estimated || snap.usage.complete === false) anyEstimated = true
      }

      const row = document.createElement('div')
      row.className = 'workspace-agent-item'
      row.dataset.status = status

      const mainBtn = document.createElement('button')
      mainBtn.type = 'button'
      mainBtn.className = 'workspace-agent-main'

      const avatar = document.createElement('span')
      avatar.className = 'subagent-avatar workspace-agent-avatar'
      avatar.setAttribute('aria-hidden', 'true')
      avatar.dataset.color = String(snap?.color ?? card.querySelector<HTMLElement>('.subagent-avatar')?.dataset.color ?? 0)
      avatar.dataset.role = snap?.role ?? card.dataset.role ?? 'explorer'

      const copy = document.createElement('span')
      copy.className = 'workspace-agent-copy'

      const head = document.createElement('span')
      head.className = 'workspace-agent-head'
      const title = document.createElement('strong')
      title.className = 'workspace-agent-name'
      title.textContent = snap?.name || card.querySelector('.subagent-name')?.textContent || 'Сабагент'
      const roleSep = document.createElement('span')
      roleSep.className = 'workspace-agent-role-sep'
      roleSep.ariaHidden = 'true'
      roleSep.textContent = '·'
      const role = document.createElement('span')
      role.className = 'workspace-agent-role'
      role.textContent = snap?.roleLabel || card.querySelector('.subagent-role')?.textContent || ''
      roleSep.hidden = !role.textContent
      const state = document.createElement('span')
      state.className = 'workspace-agent-status'
      state.textContent = STATUS_LABELS[status] || status

      const taskText = snap?.task || card.querySelector('.subagent-task-preview')?.textContent || ''
      const lastActivity = snap?.activities.at(-1)
      const activityText = snap?.currentActivity || lastActivity?.text || ''
      const lineText = activityText || taskText
      if (taskText) mainBtn.title = taskText

      const usage = document.createElement('span')
      usage.className = 'workspace-agent-usage'
      usage.textContent = snap?.usage ? formatTokens(snap.usage.totalTokens, Boolean(snap.usage.estimated || snap.usage.complete === false)) : ''
      head.append(title, roleSep, role, state, usage)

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

      copy.append(head, foot)
      mainBtn.append(avatar, copy)
      mainBtn.addEventListener('click', () => {
        card.scrollIntoView({ block: 'center', behavior: reducedMotion.matches ? 'auto' : 'smooth' })
        const toggle = card.querySelector<HTMLElement>('.subagent-toggle') ?? card.querySelector<HTMLElement>('.activity-toggle')
        const focusTarget = toggle ?? card
        focusTarget.focus({ preventScroll: true })
      })

      row.append(mainBtn)
      if (active) {
        const stopBtn = document.createElement('button')
        stopBtn.type = 'button'
        stopBtn.className = 'workspace-agent-stop'
        stopBtn.textContent = 'Стоп'
        stopBtn.addEventListener('click', event => {
          event.stopPropagation()
          stopBtn.disabled = true
          triggerSubagentStop(card)
        })
        row.append(stopBtn)
      }
      fragment.append(row)
    }

    const tokenSummary = formatTokens(totalTokens, anyEstimated)
    const parts = [`Агентов: ${cards.length}`]
    if (activeCount > 0) parts.push(`В работе: ${activeCount}`)
    if (tokenSummary) parts.push(tokenSummary)
    summary.textContent = parts.join(' · ')
    summary.hidden = false
    list.replaceChildren(fragment)
  }

  const scheduleRender = (): void => {
    if (rafId) return
    rafId = requestAnimationFrame(render)
  }

  const observer = new MutationObserver(scheduleRender)
  if (feed) {
    observer.observe(feed, { subtree: true, childList: true })
    feed.addEventListener('zipply-subagent-update', scheduleRender)
  }
  render()

  return {
    destroy: () => {
      if (rafId) cancelAnimationFrame(rafId)
      observer.disconnect()
      feed?.removeEventListener('zipply-subagent-update', scheduleRender)
      root.remove()
    }
  }
}
