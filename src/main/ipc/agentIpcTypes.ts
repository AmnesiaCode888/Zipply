export function requireMainFrame(event: { senderFrame: unknown; sender: { mainFrame: unknown } }): void {
  if (event.senderFrame !== event.sender.mainFrame) {
    throw new Error('Недопустимый источник запроса.')
  }
}
