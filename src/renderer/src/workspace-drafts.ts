const editors = new Set<() => string | undefined>()

export function trackEditor(draftOwner: () => string | undefined): () => void {
  editors.add(draftOwner)
  return () => editors.delete(draftOwner)
}

export function hasEditorChanges(owner?: string): boolean {
  for (const draftOwner of editors) {
    const current = draftOwner()
    if (current !== undefined && (owner === undefined || current === owner)) return true
  }
  return false
}
