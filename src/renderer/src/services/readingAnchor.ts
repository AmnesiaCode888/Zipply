import { messageFor } from './timelineRecords'

export interface ReadingAnchor {
  turn: number
  entry: number
  offset: number
  message?: string
}

export function asAnchor(value: Partial<ReadingAnchor> | undefined): ReadingAnchor | undefined {
  if (!value || !Number.isSafeInteger(value.turn) || !Number.isSafeInteger(value.entry) ||
      !Number.isFinite(value.offset) || value.message !== undefined && typeof value.message !== 'string') return
  return { turn: value.turn!, entry: value.entry!, offset: value.offset!, message: value.message }
}

/** Chat height changes when a file opens, streamed text arrives or older
 * turns become visible. Pin an actual entry at reading height, not a fraction
 * of the entire scroll range. A user scroll or a send always takes priority. */
export function bindReadingAnchor(feed: HTMLElement, list: HTMLElement) {
  let anchor: ReadingAnchor | undefined
  let node: Element | undefined
  let pinnedAt = 0

  function clear(): void {
    node = anchor = undefined
    pinnedAt = 0
  }

  function capture(): void {
    if (feed.scrollTop >= -1 || !list.childElementCount) return clear()
    const frame = feed.getBoundingClientRect()
    if (!frame.height) return
    const style = getComputedStyle(feed)
    const center = frame.top + (frame.height + parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)) / 2
    // Direct turn bounds stay available even when Chromium skips rendering
    // descendants outside the viewport.
    const turns = list.children
    let low = 0, high = turns.length - 1
    while (low < high) {
      const mid = (low + high) >>> 1
      if (turns[mid].getBoundingClientRect().bottom < center) low = mid + 1
      else high = mid
    }
    const turn = turns[low]
    if (!turn?.childElementCount) return clear()
    let entry = 0
    while (entry < turn.childElementCount - 1 && turn.children[entry].getBoundingClientRect().bottom < center) entry++
    node = turn.children[entry]
    anchor = {turn: low, entry, offset: node.getBoundingClientRect().top - frame.top, message: messageFor(node)?.id}
    pinnedAt = feed.scrollTop
  }

  function align(): void {
    if (!node || !anchor || !list.contains(node) || feed.scrollTop >= -1) return
    if (Math.abs(feed.scrollTop - pinnedAt) > 1) return capture()
    const frame = feed.getBoundingClientRect()
    if (!frame.height) return
    const delta = node.getBoundingClientRect().top - frame.top - anchor.offset
    if (Math.abs(delta) > .5) {
      feed.scrollTop += delta
      pinnedAt = feed.scrollTop
    }
  }

  const size = new ResizeObserver(align)
  size.observe(list)
  size.observe(feed)
  feed.addEventListener('scroll', () => {
    if (!node || Math.abs(feed.scrollTop - pinnedAt) > 1) capture()
  }, {passive:true})

  return {
    clear,
    snapshot(): ReadingAnchor | undefined {
      if (!node || Math.abs(feed.scrollTop - pinnedAt) > 1) capture()
      return anchor
    },
    restore(point?: ReadingAnchor): void {
      clear()
      if (feed.scrollTop >= -1) return
      if (!point) return capture()
      let match: Element | undefined = list.children[point.turn]?.children[point.entry]
      if (point.message && (!match || messageFor(match)?.id !== point.message)) {
        match = [...list.querySelectorAll('.chat-entry')].find(item => messageFor(item)?.id === point.message)
      }
      if (!match) return capture()
      node = match
      anchor = point
      pinnedAt = feed.scrollTop
      align()
    }
  }
}
