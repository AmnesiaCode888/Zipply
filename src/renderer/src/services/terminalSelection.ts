export function dispatchAddTerminalOutputToChat(payload: { text: string; title?: string }): void {
  const clean = payload.text.replace(/\r\n/g, '\n').trimEnd()
  if (!clean.trim()) return
  document.dispatchEvent(
    new CustomEvent('zipply:composer-add-terminal-output', {
      detail: { text: clean, title: payload.title }
    })
  )
}
