type Position = { start: number; end: number; top: number; left: number }
type Edit = {
  start: number
  removed: string
  added: string
  before: Position
  after: Position
  kind: string
  time: number
}

/** Chromium's document-level undo list can drop a textarea when it is reparented
 * or adopted by another window. Keep a bounded, private delta history with the
 * editor. Saving does not reset it. Closing the editor releases it. */
export function bindEditorHistory(editor: HTMLTextAreaElement): void {
  const undo: Edit[] = []
  const redo: Edit[] = []
  let previous = editor.value
  let stored = 0
  let applying = false
  let composing = false
  let before: Position | undefined

  const position = (): Position => ({
    start: editor.selectionStart, end: editor.selectionEnd, top: editor.scrollTop, left: editor.scrollLeft
  })
  const size = (change: Edit): number => change.added.length + change.removed.length
  function apply(reverse: boolean): void {
    const source = reverse ? undo : redo
    const edit = source.at(-1)
    if (!edit || previous !== editor.value || editor.readOnly || editor.disabled) return
    const { start } = edit
    const insert = reverse ? edit.removed : edit.added
    const remove = reverse ? edit.added : edit.removed
    const cursor = reverse ? edit.before : edit.after
    const value = previous.slice(0, start) + insert + previous.slice(start + remove.length)
    source.pop()
    edit.time = -Infinity
    if (reverse) { stored -= size(edit); redo.push(edit) }
    else { stored += size(edit); undo.push(edit) }
    before = undefined
    applying = true
    try {
      editor.value = previous = value
      editor.setSelectionRange(cursor.start, cursor.end)
      editor.scrollTop = cursor.top
      editor.scrollLeft = cursor.left
      editor.dispatchEvent(new InputEvent('input', {
        bubbles: true, inputType: reverse ? 'historyUndo' : 'historyRedo'
      }))
    } finally { applying = false }
  }

  function record(kind: string): void {
    const after = position()
    const value = editor.value
    if (value === previous) { before = undefined; return }
    // A replacement may include repeated characters. Prefer the actual edit
    // location over a similar suffix elsewhere on the same line.
    const max = Math.min(previous.length, value.length, before?.start ?? Infinity)
    let start = 0
    while (start < max && previous.charCodeAt(start) === value.charCodeAt(start)) start++
    let end = previous.length
    let to = value.length
    while (end > (before?.end ?? start) && to > start && previous.charCodeAt(end-1) === value.charCodeAt(to-1)) {
      end--
      to--
    }
    const removed = previous.slice(start, end)
    const added = value.slice(start, to)
    const time = performance.now()
    const last = undo.at(-1)
    const contiguous = last && before && before.start === before.end && before.start === last.after.end &&
      last.kind === kind && time - last.time < 900
    if (contiguous && kind === 'insertText' && !removed && last.start + last.added.length === start) {
      last.added += added
      last.time = time
      last.after = after
    } else if (contiguous && kind === 'deleteContentBackward' && !added && last.start === end) {
      last.removed = removed + last.removed
      last.start = start
      last.time = time
      last.after = after
    } else {
      undo.push({ start, removed, added, kind, before: before ?? { ...after, start, end }, after, time })
    }
    stored += removed.length + added.length
    while (undo.length > 1 && (stored > 2_000_000 || undo.length > 1000)) stored -= size(undo.shift()!)
    redo.length = 0
    previous = value
    before = undefined
  }

  editor.addEventListener('keydown', event => {
    if (composing || event.isComposing || event.defaultPrevented || event.altKey || !(event.metaKey || event.ctrlKey)) return
    if (event.code !== 'KeyZ' && event.code !== 'KeyY') return
    event.preventDefault()
    apply(event.code === 'KeyZ' && !event.shiftKey)
  })
  editor.addEventListener('compositionstart', () => { composing = true; before = position() })
  editor.addEventListener('compositionend', () => { composing = false; record('composition') })
  editor.addEventListener('beforeinput', event => {
    if (applying || composing) return
    if (event.cancelable && ['historyUndo', 'historyRedo'].includes(event.inputType)) {
      event.preventDefault()
      apply(event.inputType === 'historyUndo')
    } else before = position()
  })
  editor.addEventListener('input', event => {
    if (!applying && !composing) record((event as InputEvent).inputType || 'replace')
  })
}
