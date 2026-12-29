/** Keep a disclosure header anchored inside `.chat-feed` (`column-reverse`) while its body expands or collapses. */
export function anchorChatFeedScroll(anchorEl: HTMLElement, mutate: () => Animation | undefined): void {
  const feed = anchorEl.closest<HTMLElement>('.chat-feed')
  if (!feed) {
    mutate()
    return
  }

  const beforeTop = anchorEl.getBoundingClientRect().top
  const syncAnchor = (): void => {
    if (!feed.contains(anchorEl)) return
    const afterTop = anchorEl.getBoundingClientRect().top
    const delta = afterTop - beforeTop
    if (Math.abs(delta) > 0.25) {
      feed.scrollTop += delta
    }
  }

  const animation = mutate()
  syncAnchor()

  if (!animation || animation.playState !== 'running') return

  let cancelled = false
  let rafId = 0
  const cleanup = (): void => {
    cancelled = true
    if (rafId) cancelAnimationFrame(rafId)
    feed.removeEventListener('wheel', onUserScroll)
    feed.removeEventListener('touchstart', onUserScroll)
  }
  const onUserScroll = (): void => {
    cleanup()
  }

  feed.addEventListener('wheel', onUserScroll, { passive: true, once: true })
  feed.addEventListener('touchstart', onUserScroll, { passive: true, once: true })

  const step = (): void => {
    if (cancelled || !anchorEl.isConnected) return
    syncAnchor()
    if (animation.playState === 'running') {
      rafId = requestAnimationFrame(step)
    } else {
      cleanup()
    }
  }

  rafId = requestAnimationFrame(step)
  animation.addEventListener('finish', () => {
    if (!cancelled) {
      syncAnchor()
      cleanup()
    }
  }, { once: true })
  animation.addEventListener('cancel', cleanup, { once: true })
}
