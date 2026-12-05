export interface TerminalSelectionSnapshot {
  text: string
  title?: string
  terminalId?: string
}

type TerminalSelectionProvider = () => TerminalSelectionSnapshot | null

const providers = new Set<TerminalSelectionProvider>()

export function registerTerminalSelectionProvider(provider: TerminalSelectionProvider): () => void {
  providers.add(provider)
  return () => providers.delete(provider)
}

export function getActiveTerminalSelection(): TerminalSelectionSnapshot | null {
  for (const provider of providers) {
    try {
      const snap = provider()
      if (snap && snap.text.trim()) return snap
    } catch {
      // Ignore provider errors.
    }
  }
  return null
}

export function dispatchAddTerminalOutputToChat(payload: { text: string; title?: string }): void {
  const clean = payload.text.replace(/\r\n/g, '\n').trimEnd()
  if (!clean.trim()) return
  document.dispatchEvent(
    new CustomEvent('zipply:composer-add-terminal-output', {
      detail: { text: clean, title: payload.title }
    })
  )
}
