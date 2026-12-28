import { diffLines } from 'diff'

type Edit = { from: number; to: number; text: string }

function edits(base: string, version: string): Edit[] | undefined {
  const changes = diffLines(base, version, { maxEditLength: 1024, timeout: 50 })
  if (!changes) return undefined
  const result: Edit[] = []
  let offset = 0
  let edit: Edit | undefined
  for (const change of changes) {
    if (!change.added && !change.removed) {
      offset += change.value.length
      edit = undefined
      continue
    }
    if (!edit) {
      edit = { from: offset, to: offset, text: '' }
      result.push(edit)
    }
    if (change.removed) {
      offset += change.value.length
      edit.to = offset
    } else {
      edit.text += change.value
    }
  }
  return result
}

export function mergeWorkspaceText(base: string, local: string, disk: string): string | null {
  if (local === disk || disk === base) return local
  if (local === base) return disk
  const localEdits = edits(base, local)
  const diskEdits = edits(base, disk)
  if (!localEdits || !diskEdits) return null
  const combined = [...localEdits, ...diskEdits].sort((a, b) => a.from - b.from)
  const parts: string[] = []
  let previous: Edit | undefined
  let offset = 0
  for (const edit of combined) {
    if (previous?.from === edit.from && previous.to === edit.to && previous.text === edit.text) continue
    if (previous && (edit.from < previous.to || edit.from === previous.from)) return null
    parts.push(base.slice(offset, edit.from), edit.text)
    offset = edit.to
    previous = edit
  }
  parts.push(base.slice(offset))
  return parts.join('')
}
