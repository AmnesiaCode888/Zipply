import { reducedMotion } from './motion-preference'
import {
  type GreetingPeriod,
  greetingForTime,
  greetingPeriodForTime,
  nextConversationalGreeting,
  nextGreetingDelayMs,
  nextThinkingDurationMs
} from './chat-greetings'
import { lineWipe } from './line-wipe'

const rewriteDuration = 360
const revealDelay = 130

const greeting = document.querySelector<HTMLParagraphElement>('#chat-welcome-text')
const messages = document.querySelector<HTMLElement>('.chat-messages')

function createThinkingDots(): HTMLSpanElement {
  const dots = document.createElement('span')
  dots.className = 'chat-welcome-dots'
  dots.setAttribute('aria-label', 'Думаю…')

  for (let i = 0; i < 3; i++) {
    const dot = document.createElement('span')
    dot.className = 'chat-welcome-dot'
    dot.style.setProperty('--dot-index', String(i))
    dot.textContent = '.'
    dots.append(dot)
  }

  return dots
}

if (greeting) {
  const copy = document.createElement('span')
  copy.className = 'chat-welcome-copy'
  copy.textContent = greeting.textContent ?? ''
  greeting.replaceChildren(copy)

  const recent = new Set<string>()
  let activePeriod: GreetingPeriod = greetingPeriodForTime(new Date())
  let currentPhrase = ''
  let phase: 'showing' | 'thinking' = 'showing'
  let isFirstTransition = true
  let timer: number | undefined
  let activeRewrite: { previous: HTMLSpanElement; animations: Animation[] } | undefined

  const isEmptyChat = (): boolean => !messages || messages.childElementCount === 0
  const isWorkspaceSectionActive = (): boolean => (document.body.dataset.section ?? 'workspace') === 'workspace'
  const isActiveVisible = (): boolean => isEmptyChat() && !document.hidden && isWorkspaceSectionActive()

  const clearTimer = (): void => {
    window.clearTimeout(timer)
    timer = undefined
  }

  const clearRewrite = (): void => {
    if (!activeRewrite) return
    activeRewrite.animations.forEach(animation => animation.cancel())
    activeRewrite.previous.remove()
    activeRewrite = undefined
  }

  const setImmediate = (content: string | (() => Node)): void => {
    clearRewrite()
    if (typeof content === 'string') copy.textContent = content
    else copy.replaceChildren(content())
  }

  const rewriteTo = async (content: string | (() => Node)): Promise<void> => {
    if (typeof content === 'string' && phase === 'showing' && copy.textContent === content) return

    if (
      !greeting.isConnected
      || !isActiveVisible()
      || reducedMotion.matches
    ) {
      setImmediate(content)
      return
    }

    const before = greeting.getBoundingClientRect()
    const oldCopy = copy.getBoundingClientRect()
    if (oldCopy.width === 0 || oldCopy.height === 0) {
      setImmediate(content)
      return
    }

    const previous = copy.cloneNode(true) as HTMLSpanElement
    previous.className = 'chat-welcome-previous'
    previous.setAttribute('aria-hidden', 'true')
    previous.style.inlineSize = `${oldCopy.width}px`

    clearRewrite()
    if (typeof content === 'string') copy.textContent = content
    else copy.replaceChildren(content())

    const after = greeting.getBoundingClientRect()
    const newCopy = copy.getBoundingClientRect()
    if (newCopy.width === 0 || newCopy.height === 0) {
      previous.remove()
      return
    }

    const style = getComputedStyle(copy)
    const lineHeight = Number.parseFloat(style.lineHeight) || 38
    const easing = style.getPropertyValue('--chat-motion-ease').trim() || 'cubic-bezier(0.25, 0.15, 0.38, 1)'

    greeting.append(previous)

    const resize = greeting.animate(
      [{ blockSize: `${before.height}px` }, { blockSize: `${after.height}px` }],
      { duration: rewriteDuration, easing }
    )
    const erase = previous.animate(lineWipe(oldCopy.height, lineHeight), {
      direction: 'reverse',
      duration: revealDelay,
      easing: 'ease-in-out',
      fill: 'forwards'
    })
    const reveal = copy.animate(lineWipe(newCopy.height, lineHeight), {
      delay: revealDelay,
      duration: rewriteDuration - revealDelay,
      fill: 'backwards'
    })

    const update = { previous, animations: [resize, erase, reveal] }
    activeRewrite = update

    await Promise.allSettled(update.animations.map(animation => animation.finished))
    if (activeRewrite === update) clearRewrite()
  }

  const recordPhrase = (phrase: string): void => {
    currentPhrase = phrase
    if (recent.size > 120) {
      recent.clear()
    }
    recent.add(phrase)
  }

  const scheduleNext = (): void => {
    clearTimer()
    if (!isEmptyChat()) return

    if (phase === 'showing') {
      const delay = nextGreetingDelayMs(Math.random, { isFirst: isFirstTransition })
      timer = window.setTimeout(() => {
        timer = undefined
        if (!isEmptyChat()) return
        if (document.hidden) {
          scheduleNext()
          return
        }
        isFirstTransition = false
        phase = 'thinking'
        greeting.dataset.state = 'thinking'
        void rewriteTo(createThinkingDots)
        scheduleNext()
      }, delay)
      return
    }

    timer = window.setTimeout(() => {
      timer = undefined
      if (!isEmptyChat()) return
      const now = new Date()
      activePeriod = greetingPeriodForTime(now)
      const nextPhrase = nextConversationalGreeting(now, {
        current: currentPhrase,
        recent
      })
      if (recent.has(nextPhrase)) {
        recent.clear()
      }
      recordPhrase(nextPhrase)
      phase = 'showing'
      delete greeting.dataset.state
      void rewriteTo(nextPhrase)
      scheduleNext()
    }, nextThinkingDurationMs())
  }

  const showOpeningFor = (now: Date, animate: boolean): void => {
    activePeriod = greetingPeriodForTime(now)
    const opening = greetingForTime(now)
    recordPhrase(opening)
    phase = 'showing'
    isFirstTransition = true
    delete greeting.dataset.state
    if (animate) void rewriteTo(opening)
    else setImmediate(opening)
    scheduleNext()
  }

  const handleWake = (): void => {
    if (!isActiveVisible()) return
    const now = new Date()
    const nextPeriod = greetingPeriodForTime(now)
    if (nextPeriod !== activePeriod) {
      showOpeningFor(now, true)
      return
    }
    if (timer === undefined) scheduleNext()
  }

  const pauseWelcome = (): void => {
    clearTimer()
    if (phase === 'thinking') {
      phase = 'showing'
      delete greeting.dataset.state
      setImmediate(currentPhrase)
    } else {
      clearRewrite()
    }
  }

  window.addEventListener('focus', handleWake)
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      pauseWelcome()
      return
    }
    handleWake()
  })
  window.addEventListener('zipply:section-change', event => {
    const section = (event as CustomEvent<{ section?: string }>).detail?.section
    if (section !== 'workspace') {
      pauseWelcome()
      return
    }
    handleWake()
  })

  if (messages) {
    let wasEmpty = isEmptyChat()
    const observer = new MutationObserver(() => {
      const empty = isEmptyChat()
      if (!empty) {
        wasEmpty = false
        clearTimer()
        clearRewrite()
        delete greeting.dataset.state
        return
      }
      if (!wasEmpty) {
        wasEmpty = true
        showOpeningFor(new Date(), false)
      }
    })
    observer.observe(messages, { childList: true })
  }

  showOpeningFor(new Date(), false)
}
