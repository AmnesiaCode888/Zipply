import { bindResizeDrag } from './panel-resize'
import type { WorkspaceTab } from './workspace-tab-state'

export interface WorkspaceCard {
  tab: WorkspaceTab
  title: string
  element: HTMLElement
}

export const workspaceTransition = { duration: 210, easing: 'cubic-bezier(0.42, 0, 0.24, 1)' } as const

interface SplitBounds {
  height: number
  upperHeight: number
  minimum: number
}

const weight = (tab: WorkspaceTab): number => Math.max(tab.weight, 0.001)

export function bindWorkspaceCardStack(stack: HTMLElement, save: () => void) {
  let cards: WorkspaceCard[] = []
  let dividers: { upper: WorkspaceCard; lower: WorkspaceCard; element: HTMLElement; sync: () => void; cancel: () => boolean }[] = []

  const cancelResize = (): void => dividers.forEach(divider => divider.cancel())
  const applyWeights = (): void => {
    const total = cards.reduce((sum, { tab }) => sum + weight(tab), 0)
    for (const { tab, element } of cards) {
      element.style.setProperty('--workspace-card-weight', String(weight(tab) / total * cards.length))
    }
  }

  const createDivider = (upper: WorkspaceCard, lower: WorkspaceCard) => {
    const element = document.createElement('div')
    element.className = 'workspace-splitter'
    element.role = 'separator'
    element.tabIndex = 0
    element.ariaOrientation = 'horizontal'
    element.ariaLabel = `Высота панели «${upper.title}»`
    element.setAttribute('aria-controls', upper.element.id)

    const measure = (): SplitBounds => {
      const upperHeight = upper.element.getBoundingClientRect().height
      const height = upperHeight + lower.element.getBoundingClientRect().height
      const gap = element.getBoundingClientRect().height
      const available = stack.getBoundingClientRect().height - gap * (cards.length - 1)
      const cardMinimum = parseFloat(getComputedStyle(stack).getPropertyValue('--workspace-card-min-height'))
      return { height, upperHeight, minimum: Math.max(0, Math.min(cardMinimum, available / cards.length)) }
    }

    const updateValue = ({ height, minimum }: SplitBounds, upperHeight: number): void => {
      if (height <= 0) return
      const minimumPercent = Math.round(minimum * 100 / height)
      const value = Math.round(upperHeight * 100 / height)
      element.ariaValueMin = String(minimumPercent)
      element.ariaValueMax = String(100 - minimumPercent)
      element.ariaValueNow = String(value)
      element.ariaValueText = `${value}% высоты пары`
    }

    const resize = (bounds: SplitBounds, requestedHeight: number, combinedWeight: number): boolean => {
      const maximum = bounds.height - bounds.minimum
      const range = maximum - bounds.minimum
      if (range < 1) return false
      const height = Math.max(bounds.minimum, Math.min(maximum, requestedHeight))
      if (Math.abs(height - bounds.upperHeight) < 0.02) return false
      upper.tab.weight = combinedWeight * (height - bounds.minimum) / range
      lower.tab.weight = combinedWeight - upper.tab.weight
      applyWeights()
      updateValue(bounds, height)
      return true
    }

    const gesture = bindResizeDrag(element, event => {
      const bounds = measure()
      if (bounds.height - 2 * bounds.minimum < 1) return
      const startY = event.clientY
      const previousUpper = upper.tab.weight
      const previousLower = lower.tab.weight
      const combined = weight(upper.tab) + weight(lower.tab)
      const restore = () => {
        upper.tab.weight = previousUpper
        lower.tab.weight = previousLower
        applyWeights()
        updateValue(bounds, bounds.upperHeight)
      }
      stack.dataset.splitting = ''
      stack.ownerDocument.body.toggleAttribute('data-sizing-stack', true)
      return {
        move(event) {
          if (!resize(bounds, bounds.upperHeight + event.clientY - startY, combined)) restore()
        },
        finish(commit) {
          if (!commit) restore()
          else if (upper.tab.weight !== previousUpper || lower.tab.weight !== previousLower) save()
          delete stack.dataset.splitting
          stack.ownerDocument.body.removeAttribute('data-sizing-stack')
        }
      }
    })

    element.addEventListener('keydown', event => {
      if (event.key === 'Escape' && gesture.cancel()) {
        event.preventDefault()
        return
      }
      if (gesture.active) return
      const bounds = measure()
      let next: number
      switch (event.key) {
        case 'ArrowUp': next = bounds.upperHeight - 16; break
        case 'ArrowDown': next = bounds.upperHeight + 16; break
        case 'Home': next = bounds.minimum; break
        case 'End': next = bounds.height - bounds.minimum; break
        default: return
      }
      event.preventDefault()
      if (resize(bounds, next, weight(upper.tab) + weight(lower.tab))) save()
    })

    return {
      upper,
      lower,
      element,
      cancel: gesture.cancel,
      sync() {
        if (gesture.active) return
        const bounds = measure()
        updateValue(bounds, bounds.upperHeight)
      }
    }
  }

  window.addEventListener('resize', cancelResize)
  new ResizeObserver(() => {
    if (stack.clientHeight === 0) cancelResize()
    else dividers.forEach(divider => divider.sync())
  }).observe(stack)

  const render = (nextCards: WorkspaceCard[]): void => {
    cancelResize()
    cards = nextCards
    dividers = cards.slice(1).map((lower, index) => {
      const upper = cards[index]
      return dividers.find(divider => divider.upper === upper && divider.lower === lower) ?? createDivider(upper, lower)
    })
    stack.hidden = cards.length === 0
    stack.style.setProperty('--workspace-open-count', String(cards.length || 1))
    const nodes = cards.flatMap(({ element }, index) => {
      const divider = dividers[index]
      return divider ? [element, divider.element] : [element]
    })
    const wanted = new Set(nodes)
    for (const child of Array.from(stack.children)) {
      if (!wanted.has(child as HTMLElement)) child.remove()
    }
    nodes.forEach((node, index) => {
      const current = stack.children[index]
      if (current !== node) stack.insertBefore(node, current ?? null)
    })
    applyWeights()
    dividers.forEach(divider => divider.sync())
  }

  const animatePresence = (card: WorkspaceCard, opening: boolean): Animation[] => {
    cancelResize()
    const index = cards.indexOf(card)
    if (index === -1 || stack.clientHeight === 0) return []
    const style = getComputedStyle(stack)
    const gap = parseFloat(style.getPropertyValue('--workspace-gap'))
    const minimum = Math.max(0, Math.min(
      parseFloat(style.getPropertyValue('--workspace-card-min-height')),
      (stack.clientHeight - gap * (cards.length - 1)) / cards.length
    ))
    const animate = (element: HTMLElement, frames: Keyframe[]): Animation => {
      element.getAnimations().filter(animation => animation.id === 'workspace-card-presence').forEach(animation => animation.cancel())
      return element.animate(opening ? frames.reverse() : frames, {
        ...workspaceTransition, fill: opening ? 'none' : 'forwards', id: 'workspace-card-presence'
      })
    }
    const cardStyle = getComputedStyle(card.element)
    const animations = [animate(card.element, [
      { flexGrow: cardStyle.flexGrow, flexBasis: cardStyle.flexBasis.endsWith('px') ? cardStyle.flexBasis : `${minimum}px` },
      { flexGrow: 0, flexBasis: '0px' }
    ])]
    const divider = dividers[index] ?? dividers[index - 1]
    if (divider) animations.push(animate(divider.element, [{ flexBasis: `${gap}px` }, { flexBasis: '0px' }]))
    return animations
  }

  return { render, collapse: (card: WorkspaceCard) => animatePresence(card, false), expand: (card: WorkspaceCard) => animatePresence(card, true) }
}
