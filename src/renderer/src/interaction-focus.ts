/** Restore a disappearing control only if focus still belongs to this task. */
export function focusAfterAnswer(card: HTMLElement) {
  const within = card.contains(document.activeElement)
  return (retry?: HTMLElement): void => {
    if (!within || !card.isConnected || card.closest('[hidden], [inert]') ||
        (document.activeElement !== document.body && !card.contains(document.activeElement))) return
    const next = [...document.querySelectorAll<HTMLElement>('.chat-messages .approval-card[data-status="pending"]')]
      .find(node => node !== card && node.ariaBusy !== 'true')
    const target = retry ?? next?.querySelector<HTMLElement>('button:enabled:not(.question-card .approval-btn-reject), input:enabled') ??
      document.querySelector<HTMLElement>('.composer-input')
    target?.focus({ preventScroll: true })
    if (retry || next) target?.scrollIntoView({ block: 'nearest' })
  }
}
