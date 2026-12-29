type Draft = { owner: string; hasChanges: () => boolean }
const editors = new Map<string, Draft>()

export function trackEditor(id: string, owner: string, hasChanges: () => boolean): void {
  editors.set(id, { owner, hasChanges })
}

export function forgetEditor(id: string): void {
  editors.delete(id)
}

export function hasEditorChanges(owner?: string): boolean {
  for (const draft of editors.values()) {
    if ((!owner || draft.owner === owner) && draft.hasChanges()) return true
  }
  return false
}
