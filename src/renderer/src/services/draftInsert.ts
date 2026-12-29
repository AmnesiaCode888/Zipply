type Receiver = (sessionId: string, text: string) => boolean
let receive: Receiver | undefined

/** The composer owns the draft. A tool can suggest text only for its owner,
 * while that draft is active, and never submit it. */
export function bindDraftInsert(receiver: Receiver): void {
  receive = receiver
}

export function addToDraft(sessionId: string, text: string): boolean {
  const clean = text.replace(/\r\n?/g, '\n').trimEnd()
  return Boolean(clean.trim() && receive?.(sessionId, clean))
}

export function revealChat(): void {
  if (matchMedia('(max-width: 629px)').matches) {
    document.querySelector<HTMLButtonElement>('#window-workspace[aria-expanded=true]')?.click()
  }
}
