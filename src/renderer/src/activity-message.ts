import { reducedMotion } from './motion-preference'
import { lineWipe } from './line-wipe'
import { renderInlineMarkdown } from './markdown'

const resizeDuration = 300
const revealDelay = 90

function size(bounds: DOMRect): Keyframe {
  return { inlineSize: `${bounds.width}px`, blockSize: `${bounds.height}px` }
}

export function createActivityMessage(
  initialText: string,
  renderContent: (text: string) => Node = renderInlineMarkdown,
  options: { animateResize?: boolean } = {}
): {
  element: HTMLSpanElement
  setIcon: (iconClass: string) => void
  rewrite: (text: string, updateLayout?: () => void) => Promise<void>
} {
  const animateResize = options.animateResize !== false
  const element = document.createElement('span')
  element.className = 'activity-message'
  const icon = document.createElement('span')
  icon.className = 'activity-icon'
  icon.ariaHidden = 'true'
  let visibleIcon = document.createElement('span')
  visibleIcon.className = 'pack-icon icon-thinking'
  visibleIcon.dataset.visible = ''
  let nextIcon = document.createElement('span')
  nextIcon.className = 'pack-icon'
  icon.append(visibleIcon, nextIcon)

  const copy = document.createElement('span')
  copy.className = 'activity-message-copy'
  copy.replaceChildren(renderContent(initialText))
  element.append(icon, copy)

  function setIcon(iconClass: string): void {
    if (visibleIcon.classList.contains(iconClass)) return

    nextIcon.className = `pack-icon ${iconClass}`
    nextIcon.dataset.visible = ''
    delete visibleIcon.dataset.visible
    const previousIcon = visibleIcon
    visibleIcon = nextIcon
    nextIcon = previousIcon
  }

  let active: { previous: HTMLSpanElement; animations: Animation[] } | undefined

  const clear = (): void => {
    if (!active) return
    active.animations.forEach(animation => animation.cancel())
    active.previous.remove()
    active = undefined
  }

  async function rewrite(nextText: string, updateLayout?: () => void): Promise<void> {
    if (copy.textContent === nextText && !updateLayout) return
    const replace = (): void => {
      updateLayout?.()
      copy.replaceChildren(renderContent(nextText))
    }

    if (!element.isConnected || document.hidden || reducedMotion.matches) {
      clear()
      replace()
      return
    }

    const before = element.getBoundingClientRect()
    const oldInset = getComputedStyle(element).paddingInlineStart
    const oldCopy = copy.getBoundingClientRect()
    const oldText = copy.textContent
    clear()
    replace()
    const after = element.getBoundingClientRect()
    const newInset = getComputedStyle(element).paddingInlineStart
    const newCopy = copy.getBoundingClientRect()
    const style = getComputedStyle(copy)
    const lineHeight = Number.parseFloat(style.lineHeight) || 24

    const previous = document.createElement('span')
    previous.className = 'activity-message-copy activity-message-previous'
    previous.setAttribute('aria-hidden', 'true')
    previous.textContent = oldText
    previous.style.insetInlineStart = oldInset
    previous.style.inlineSize = `${oldCopy.width}px`
    element.append(previous)

    const animations: Animation[] = []
    if (animateResize) {
      animations.push(
        element.animate(
          [
            { ...size(before), paddingInlineStart: oldInset },
            { ...size(after), paddingInlineStart: newInset }
          ],
          { duration: resizeDuration, easing: style.getPropertyValue('--chat-motion-ease').trim() || 'ease-out' }
        )
      )
    }
    const erase = previous.animate(lineWipe(oldCopy.height, lineHeight), {
      direction: 'reverse',
      duration: revealDelay,
      easing: 'ease-in-out',
      fill: 'forwards'
    })
    const revealFrames = lineWipe(newCopy.height, lineHeight).map(frame =>
      animateResize ? { ...frame, inlineSize: `${newCopy.width}px` } : frame
    )
    const reveal = copy.animate(
      revealFrames,
      { delay: revealDelay, duration: resizeDuration - revealDelay, fill: 'backwards' }
    )
    animations.push(erase, reveal)
    const update = { previous, animations }
    active = update

    await Promise.allSettled(update.animations.map(animation => animation.finished))
    if (active === update) clear()
  }

  return { element, setIcon, rewrite }
}
