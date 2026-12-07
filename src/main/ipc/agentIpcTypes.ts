export interface MainFrameEvent {
  senderFrame: unknown
  sender: { mainFrame: unknown }
}

export function isMainFrame(event: MainFrameEvent): boolean {
  return Boolean(event?.senderFrame && event?.sender && event.senderFrame === event.sender.mainFrame)
}

export function requireMainFrame(event: MainFrameEvent): void {
  if (!isMainFrame(event)) {
    throw new Error('Недопустимый источник запроса.')
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
