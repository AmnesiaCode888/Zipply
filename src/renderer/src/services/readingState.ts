import { appStorage } from './appStorage'
import { restoreStageExpansion } from '../chat-timeline'
import { restoreSubagent } from '../subagent-view'
import { asAnchor, bindReadingAnchor, type ReadingAnchor } from './readingAnchor'

interface ReadingPosition {
  top: number
  anchor?: ReadingAnchor
  opened: string[]
  cards: string[]
  results: string[]
  closedPlans: string[]
}

const key = 'zipply_reading_v1'
const capacity = 100
const stringIds = (input: unknown): string[] => Array.isArray(input)
  ? input.filter((id: unknown) => typeof id === 'string').slice(-250) : []

/** UI state never enters the conversation history or a model request. The
 * reverse flex feed has a negative scrollTop and zero means follow the tail. */
export function bindReadingState(feed: HTMLElement, list: HTMLElement) {
  const views = new Map<string, ReadingPosition>()
  const pin = bindReadingAnchor(feed, list)
  try {
    const saved: unknown = JSON.parse(appStorage.getItem(key) ?? '[]')
    if (Array.isArray(saved)) for (const pair of saved.slice(-capacity)) {
      if (!Array.isArray(pair)) continue
      const [id, state] = pair
      if (typeof id !== 'string' || !Number.isFinite(state?.top) || !Array.isArray(state.opened)) continue
      views.set(id, {
        top: Math.min(0, state.top), opened: stringIds(state.opened),
        anchor: asAnchor(state.anchor),
        cards: stringIds(state.cards), results: stringIds(state.results), closedPlans: stringIds(state.closedPlans)
      })
    }
  } catch { /* Missing or outdated view data must not prevent history loading. */ }

  let current = ''
  let timer: number | undefined
  function save(): void {
    window.clearTimeout(timer)
    timer = undefined
    if (current) {
      const expanded = (query: string): string[] =>
        Array.from(list.querySelectorAll<HTMLElement>('.activity-stage[data-block-id]' + query))
          .map(row => row.dataset.blockId!).slice(-250)
      const opened = expanded(':has(.activity-toggle[aria-expanded=true])')
      const cards = expanded('.subagent-card[data-card-expanded=true]')
      const results = expanded('.subagent-card[data-result-expanded]')
      const closedPlans = expanded(':has(.agent-plan:not([open]), .agent-plan[data-closing])')
      views.delete(current)
      if (opened.length || cards.length || closedPlans.length || feed.scrollTop < -1) {
        views.set(current, { top: feed.scrollTop, anchor: pin.snapshot(), opened, cards, results, closedPlans })
      }
      if (views.size > capacity) views.delete(views.keys().next().value!)
    }
    try { appStorage.setItem(key, JSON.stringify([...views])) } catch { /* retain in-memory view */ }
  }

  function schedule(): void {
    window.clearTimeout(timer)
    timer = window.setTimeout(save, 280)
  }
  feed.addEventListener('scroll', schedule, { passive: true })
  list.addEventListener('zipply:stage-toggle', schedule)
  window.addEventListener('beforeunload', save)
  return {
    leave() {
      if (current && (timer !== undefined || feed.scrollTop < -1)) save()
      pin.clear()
      current = ''
    },
    restore(id: string, top: number) {
      current = id
      const position = views.get(id)
      if (position && (position.opened.length || position.cards.length || position.closedPlans.length)) {
        const expanded = new Set(position.opened)
        const cards = new Set(position.cards)
        const results = new Set(position.results)
        const plans = new Set(position.closedPlans)
        for (const stage of list.querySelectorAll<HTMLElement>('.activity-stage[data-block-id]')) {
          if (plans.has(stage.dataset.blockId!)) {
            const plan = stage.querySelector<HTMLDetailsElement>('.agent-plan')
            if (plan) plan.open = false
          }
          if (cards.has(stage.dataset.blockId!)) restoreSubagent(stage, results.has(stage.dataset.blockId!))
          if (expanded.has(stage.dataset.blockId!)) restoreStageExpansion(stage)
        }
      }
      feed.scrollTop = position?.top ?? top
      pin.restore(position?.anchor)
    },
    forget(id: string) {
      if (id === current) {
        current = ''
        pin.clear()
      }
      if (views.delete(id)) schedule()
    }
  }
}
