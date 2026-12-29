import { controlIcon } from './control-icon'
import {
  type AttachmentKind,
  type ChatAttachment,
  type UserMessageSegment
} from '../../shared/attachments'
import { formatByteSize } from '../../shared/formatBytes'
import {
  applyVoiceSegmentInsertion,
  buildContextualModelParts,
  segmentsToPlainText,
  segmentsToPromptText,
  voiceInsertionText
} from './composer-segments'
import { resolveTargetFileIcon } from './file-icons'

export { buildContextualModelParts, segmentsToPlainText, segmentsToPromptText }

export interface ComposerAttachmentItem {
  id: string
  name: string
  kind: AttachmentKind
  mime?: string
  size?: number
  previewUrl?: string
  attachment?: ChatAttachment
  status: 'uploading' | 'ready' | 'error'
  error?: string
  warning?: string
  file?: File
  rawBytes?: Uint8Array
}

export interface ComposerDraftSnapshot {
  segments: UserMessageSegment[]
  items: ComposerAttachmentItem[]
}

export interface ComposerEditorOptions {
  inputEl: HTMLElement
  trayEl: HTMLElement
  onChange: () => void
  onOpenImage?: (itemId: string) => void
  onOpenAttachment?: (itemId: string) => void
  onDeleteAttachment?: (item: ComposerAttachmentItem) => void
}

function createBadgeIcon(name: string, kind: AttachmentKind, className: string): HTMLElement {
  const resolved = resolveTargetFileIcon(name)
  if (resolved?.url) {
    const img = document.createElement('img')
    img.className = className
    img.src = resolved.url
    img.alt = ''
    img.draggable = false
    return img
  }
  const span = document.createElement('span')
  const fallback = kind === 'image' || kind === 'video'
    ? 'icon-image'
    : kind === 'sqlite'
      ? 'icon-data'
      : kind === 'archive'
        ? 'icon-folder'
        : resolved?.fallbackClass ?? 'icon-document'
  span.className = `${className} ui-icon pack-icon ${fallback}`
  span.ariaHidden = 'true'
  return span
}

function formatShortMeta(item: ComposerAttachmentItem): string {
  if (item.status === 'uploading') return 'Загрузка…'
  if (item.status === 'error') return item.error || 'Ошибка'
  if (item.warning) return item.warning
  const parts: string[] = []
  const dot = item.name.lastIndexOf('.')
  if (dot > 0 && dot < item.name.length - 1) {
    parts.push(item.name.slice(dot + 1).toUpperCase())
  }
  if (typeof item.size === 'number') parts.push(formatByteSize(item.size))
  return parts.join(' · ') || 'Файл'
}

export function createComposerEditor(options: ComposerEditorOptions) {
  const { inputEl, trayEl, onChange, onOpenImage, onOpenAttachment, onDeleteAttachment } = options
  const items = new Map<string, ComposerAttachmentItem>()
  const cardById = new Map<string, HTMLElement>()
  let savedRange: Range | null = null
  let dictationRange: Range | undefined

  const getRawEditorTextOnly = (): string => {
    let text = ''
    let hasContent = false
    const walk = (node: Node): void => {
      if (node.nodeType === Node.TEXT_NODE) {
        const chunk = (node.textContent ?? '').replace(/\r\n?/g, '\n')
        if (chunk) hasContent = true
        text += chunk
        return
      }
      if (node instanceof HTMLElement) {
        if (node.classList.contains('composer-inline-chip')) {
          hasContent = true
          return
        }
        if (node.tagName === 'BR') {
          text += '\n'
          hasContent = true
          return
        }
        if ((node.tagName === 'DIV' || node.tagName === 'P') && hasContent) {
          text += '\n'
        }
        node.childNodes.forEach(walk)
      }
    }
    inputEl.childNodes.forEach(walk)
    return text
  }

  const readSegments = (): UserMessageSegment[] => {
    const segments: UserMessageSegment[] = []
    const pushText = (chunk: string): void => {
      const normalized = chunk.replace(/\r\n?/g, '\n')
      if (!normalized) return
      const prev = segments[segments.length - 1]
      if (prev && prev.type === 'text') prev.text += normalized
      else segments.push({ type: 'text', text: normalized })
    }
    const walk = (node: Node): void => {
      if (node.nodeType === Node.TEXT_NODE) {
        pushText(node.textContent ?? '')
        return
      }
      if (node instanceof HTMLElement) {
        if (node.classList.contains('composer-inline-chip')) {
          const id = node.dataset.attachmentId
          if (id && items.has(id)) segments.push({ type: 'attachment', attachmentId: id })
          return
        }
        if (node.tagName === 'BR') {
          pushText('\n')
          return
        }
        if (node.tagName === 'DIV' || node.tagName === 'P') {
          if (segments.length > 0) pushText('\n')
        }
        node.childNodes.forEach(walk)
      }
    }
    inputEl.childNodes.forEach(walk)
    return segments
  }

  const isEditorEmpty = (): boolean => {
    if (inputEl.querySelector('.composer-inline-chip')) return false
    return getRawEditorTextOnly().replace(/\r/g, '') === ''
  }

  const syncEmptyState = (): void => {
    const empty = isEditorEmpty()
    if (empty && inputEl.childNodes.length > 0) {
      // Remove browser-inserted trailing <br> in an empty contenteditable.
      const onlyBreaks = Array.from(inputEl.childNodes).every(
        n => (n instanceof HTMLElement && n.tagName === 'BR') || (n.nodeType === Node.TEXT_NODE && !n.textContent)
      )
      if (onlyBreaks) inputEl.replaceChildren()
    }
    inputEl.dataset.empty = String(empty)
  }

  if (!Object.getOwnPropertyDescriptor(inputEl, 'placeholder')) {
    Object.defineProperty(inputEl, 'placeholder', {
      configurable: true,
      get: () => inputEl.getAttribute('placeholder') ?? '',
      set: (val: string) => {
        inputEl.setAttribute('placeholder', String(val ?? ''))
      }
    })
  }
  if (!Object.getOwnPropertyDescriptor(inputEl, 'value')) {
    Object.defineProperty(inputEl, 'value', {
      configurable: true,
      get: () => {
        const list = [...items.values()].map(toAttachment)
        return segmentsToPlainText(readSegments(), list)
      },
      set: (val: string) => {
        setPlainText(String(val ?? ''))
      }
    })
  }

  const toAttachment = (item: ComposerAttachmentItem): ChatAttachment => (
    item.attachment ?? {
      id: item.id,
      name: item.name,
      path: `demo://${item.id}`,
      kind: item.kind,
      ...(item.mime ? { mime: item.mime } : {}),
      ...(item.size !== undefined ? { size: item.size } : {})
    }
  )

  const saveCurrentSelection = (): void => {
    const sel = window.getSelection()
    if (!sel || sel.rangeCount === 0) return
    const range = sel.getRangeAt(0)
    if (inputEl.contains(range.startContainer) && inputEl.contains(range.endContainer)) {
      savedRange = range.cloneRange()
    }
  }

  const buildInlineChip = (item: ComposerAttachmentItem): HTMLSpanElement => {
    const chip = document.createElement('span')
    chip.className = 'composer-inline-chip'
    chip.contentEditable = 'false'
    chip.dataset.attachmentId = item.id
    chip.dataset.kind = item.kind
    chip.title = item.name

    const leading = document.createElement('span')
    leading.className = 'composer-inline-chip-leading'

    if (item.kind === 'image' && item.previewUrl) {
      const thumb = document.createElement('img')
      thumb.className = 'composer-inline-chip-thumb'
      thumb.src = item.previewUrl
      thumb.alt = ''
      thumb.draggable = false
      leading.append(thumb)
    } else if (item.kind === 'video' && item.previewUrl) {
      const thumb = document.createElement('video')
      thumb.className = 'composer-inline-chip-thumb'
      thumb.src = item.previewUrl
      thumb.muted = true
      thumb.playsInline = true
      thumb.preload = 'metadata'
      leading.append(thumb)
    } else {
      leading.append(createBadgeIcon(item.name, item.kind, 'composer-inline-chip-icon'))
    }

    const label = document.createElement('span')
    label.className = 'composer-inline-chip-label'
    label.textContent = item.name

    const removeBtn = document.createElement('button')
    removeBtn.type = 'button'
    removeBtn.className = 'composer-inline-chip-remove'
    removeBtn.tabIndex = -1
    removeBtn.ariaLabel = `Убрать ${item.name} из текста`
    removeBtn.title = 'Убрать из текста'
    const closeIcon = document.createElement('span')
    closeIcon.className = 'ui-icon pack-icon icon-close'
    closeIcon.ariaHidden = 'true'
    removeBtn.append(closeIcon)

    removeBtn.addEventListener('mousedown', event => {
      event.preventDefault()
      event.stopPropagation()
    })
    removeBtn.addEventListener('click', event => {
      event.preventDefault()
      event.stopPropagation()
      chip.remove()
      syncEmptyState()
      onChange()
      inputEl.focus({ preventScroll: true })
    })

    leading.append(removeBtn)
    chip.append(leading, label)
    const notice = item.error || item.warning
    if (notice) chip.title = notice
    return chip
  }

  const renderCardContent = (card: HTMLElement, item: ComposerAttachmentItem): void => {
    card.dataset.attachmentId = item.id
    card.dataset.kind = item.kind
    card.dataset.status = item.status
    const notice = item.error || item.warning

    const body = card.querySelector<HTMLElement>('.composer-file-body') ?? document.createElement('div')
    body.className = 'composer-file-body'
    body.replaceChildren()
    const ready = item.status === 'ready'
    const metaText = formatShortMeta(item)
    const previewHint = 'Двойной щелчок или Alt + Enter открывает файл.'
    body.role = 'button'
    body.tabIndex = ready ? 0 : -1
    body.ariaDisabled = String(!ready)
    body.ariaLabel = ready ? 'Вставить в текст ' + item.name : item.name
    body.ariaDescription = ready ? metaText + '. ' + previewHint : metaText
    body.setAttribute('aria-keyshortcuts', 'Alt+Enter')
    card.title = item.name + ' · ' + metaText + (ready ? '\nВставить в текст. ' + previewHint : '')

    if (item.status !== 'error' && (item.kind === 'image' || item.kind === 'video') && item.previewUrl) {
      if (item.kind === 'video') {
        const thumb = document.createElement('video')
        thumb.className = 'composer-file-thumb'
        thumb.src = item.previewUrl
        thumb.muted = true
        thumb.playsInline = true
        thumb.preload = 'metadata'
        const badge = document.createElement('span')
        badge.className = 'composer-file-video-badge'
        badge.ariaHidden = 'true'
        badge.append(controlIcon('play'))
        body.append(thumb, badge)
      } else {
        const thumb = document.createElement('img')
        thumb.className = 'composer-file-thumb'
        thumb.src = item.previewUrl
        thumb.alt = item.name
        thumb.draggable = false
        body.append(thumb)
      }
    } else {
      const iconWrap = document.createElement('span')
      iconWrap.className = 'composer-file-icon-wrap'
      iconWrap.append(item.status === 'error' ? controlIcon('warning') : createBadgeIcon(item.name, item.kind, 'composer-file-icon'))

      const meta = document.createElement('span')
      meta.className = 'composer-file-meta'
      const nameEl = document.createElement('span')
      nameEl.className = 'composer-file-name'
      nameEl.textContent = item.name
      const subEl = document.createElement('span')
      subEl.className = 'composer-file-sub'
      subEl.textContent = metaText
      if (notice) subEl.setAttribute('role', 'status')
      meta.append(nameEl, subEl)
      body.append(iconWrap, meta)
    }

    if (!body.parentElement) {
      const removeBtn = document.createElement('button')
      removeBtn.type = 'button'
      removeBtn.className = 'composer-file-remove'
      removeBtn.ariaLabel = `Убрать файл ${item.name}`
      removeBtn.title = 'Удалить вложение'
      const icon = document.createElement('span')
      icon.className = 'ui-icon pack-icon icon-close'
      icon.ariaHidden = 'true'
      removeBtn.append(icon)

      removeBtn.addEventListener('click', event => {
        event.stopPropagation()
        const neighbor = card.nextElementSibling ?? card.previousElementSibling
        const nextFocus = neighbor?.querySelector<HTMLButtonElement>('.composer-file-remove') ?? null
        removeAttachmentCompletely(item.id)
        if (nextFocus) nextFocus.focus({ preventScroll: true })
        else inputEl.focus({ preventScroll: true })
      })

      const open = (): void => {
        const current = items.get(item.id)
        if (!current || current.status !== 'ready') return
        if ((current.kind === 'image' || current.kind === 'video') && current.previewUrl) onOpenImage?.(current.id)
        else onOpenAttachment?.(current.id)
      }
      body.addEventListener('keydown', event => {
        if (event.isComposing || !['Enter', ' '].includes(event.key)) return
        event.preventDefault()
        event.stopPropagation()
        if (event.repeat || card.dataset.status !== 'ready') return
        if (event.altKey && event.key === 'Enter') open()
        else insertChipAtCaret(item.id, true)
      })
      // A double-click delivers two click events before dblclick. Undo only
      // the mention from the first click, never an older mention or a selection.
      let undoClick: (() => void) | undefined
      card.addEventListener('click', event => {
        if (!(event.target instanceof Element) || event.target.closest('.composer-file-remove')) return
        if (event.detail > 1 || card.dataset.status !== 'ready') return
        if (event.target.closest('[data-preview-trigger="true"]')) return open()
        undoClick = insertChipAtCaret(item.id, true)
      })
      card.addEventListener('dblclick', event => {
        if (!(event.target instanceof Element) || event.target.closest('.composer-file-remove')) return
        undoClick?.()
        undoClick = undefined
        open()
      })

      card.append(body, removeBtn)
    } else {
      const removeBtn = card.querySelector<HTMLButtonElement>('.composer-file-remove')
      if (removeBtn) removeBtn.ariaLabel = `Убрать файл ${item.name}`
    }
  }

  const refreshInlineChipsFor = (item: ComposerAttachmentItem): void => {
    for (const chip of inputEl.querySelectorAll<HTMLElement>(`.composer-inline-chip[data-attachment-id="${CSS.escape(item.id)}"]`)) {
      chip.replaceWith(buildInlineChip(item))
    }
  }

  const upsertAttachmentItem = (item: ComposerAttachmentItem): void => {
    const existing = items.get(item.id)
    items.set(item.id, item)
    let card = cardById.get(item.id)
    if (!card) {
      card = document.createElement('div')
      card.className = 'composer-file'
      cardById.set(item.id, card)
      renderCardContent(card, item)
      trayEl.append(card)
    } else {
      renderCardContent(card, item)
      if (existing?.previewUrl !== item.previewUrl || existing?.status !== item.status || existing?.warning !== item.warning || existing?.error !== item.error) {
        refreshInlineChipsFor(item)
      }
    }
    syncEmptyState()
    onChange()
  }

  const removeAttachmentCompletely = (id: string, cleanupUpload = true): void => {
    const existing = items.get(id)
    if (!existing) return
    items.delete(id)
    cardById.get(id)?.remove()
    cardById.delete(id)

    for (const chip of inputEl.querySelectorAll(`.composer-inline-chip[data-attachment-id="${CSS.escape(id)}"]`)) {
      chip.remove()
    }
    if (cleanupUpload) {
      if (existing.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(existing.previewUrl)
      onDeleteAttachment?.(existing)
    }
    syncEmptyState()
    onChange()
  }

  const insertChipAtCaret = (id: string, fromTray = false): (() => void) | undefined => {
    const item = items.get(id)
    if (!item) return
    const sel = window.getSelection()
    let range: Range
    if (sel && sel.rangeCount > 0 && inputEl.contains(sel.getRangeAt(0).startContainer)) {
      range = sel.getRangeAt(0).cloneRange()
    } else if (savedRange && inputEl.contains(savedRange.startContainer)) {
      range = savedRange.cloneRange()
    } else {
      range = document.createRange()
      range.selectNodeContents(inputEl)
      range.collapse(false)
    }

    inputEl.focus({ preventScroll: true })
    if (!inputEl.contains(range.endContainer)) {
      range.selectNodeContents(inputEl)
      range.collapse(false)
    }
    if (fromTray) range.collapse(false)
    else range.deleteContents()
    const chip = buildInlineChip(item)
    const space = document.createTextNode(' ')
    const mention = document.createDocumentFragment()
    mention.append(chip, space)
    range.insertNode(mention)

    const after = document.createRange()
    after.setStartAfter(space)
    after.collapse(true)
    if (sel) {
      sel.removeAllRanges()
      sel.addRange(after)
    }
    savedRange = after.cloneRange()
    chip.scrollIntoView({ block: 'nearest' })
    syncEmptyState()
    onChange()
    if (!fromTray) return undefined
    return () => {
      if (!inputEl.contains(chip) || chip.nextSibling !== space || space.data !== ' ') return
      space.remove()
      chip.remove()
      syncEmptyState()
      onChange()
    }
  }

  const setPlainText = (text: string): void => {
    inputEl.replaceChildren()
    if (text) inputEl.append(document.createTextNode(text))
    inputEl.scrollTop = 0
    savedRange = null
    syncEmptyState()
    onChange()
  }

  const appendText = (text: string): void => {
    if (!text) return
    const existing = getRawEditorTextOnly()
    const needsSeparator = Boolean(existing.trim() || inputEl.querySelector('.composer-inline-chip'))
    const prefix = needsSeparator && !existing.endsWith('\n') ? '\n' : ''
    const selection = document.getSelection()
    if (selection) {
      inputEl.focus({ preventScroll: true })
      const range = document.createRange()
      range.selectNodeContents(inputEl)
      range.collapse(false)
      selection.removeAllRanges()
      selection.addRange(range)
      // One native undo restores the entire draft, including inline attachments.
      if (document.execCommand('insertText', false, prefix + text)) {
        inputEl.scrollTop = inputEl.scrollHeight
        return
      }
    }
    const node = document.createTextNode(`${prefix}${text}`)
    inputEl.append(node)
    inputEl.focus({ preventScroll: true })
    const sel = window.getSelection()
    if (sel) {
      const range = document.createRange()
      range.setStartAfter(node)
      range.collapse(true)
      sel.removeAllRanges()
      sel.addRange(range)
      savedRange = range.cloneRange()
    }
    inputEl.scrollTop = inputEl.scrollHeight
    syncEmptyState()
    onChange()
  }

  const restoreDraft = (snapshot: ComposerDraftSnapshot, clearPrevBlobs = false): void => {
    for (const id of [...items.keys()]) {
      removeAttachmentCompletely(id, clearPrevBlobs)
    }
    inputEl.replaceChildren()
    for (const item of snapshot.items) {
      upsertAttachmentItem(item)
    }
    for (const seg of snapshot.segments) {
      if (seg.type === 'text') {
        if (seg.text) inputEl.append(document.createTextNode(seg.text))
      } else {
        const item = items.get(seg.attachmentId)
        if (item) inputEl.append(buildInlineChip(item))
      }
    }
    savedRange = null
    syncEmptyState()
    onChange()
  }

  const clear = (revokeBlobs = false): void => {
    for (const id of [...items.keys()]) {
      removeAttachmentCompletely(id, revokeBlobs)
    }
    inputEl.replaceChildren()
    inputEl.scrollTop = 0
    savedRange = null
    syncEmptyState()
    onChange()
  }

  const removeAdjacentChipOnKey = (direction: 'backward' | 'forward'): boolean => {
    const sel = window.getSelection()
    if (!sel || !sel.isCollapsed || sel.rangeCount === 0) return false
    const range = sel.getRangeAt(0)
    if (!inputEl.contains(range.startContainer)) return false

    const { startContainer, startOffset } = range
    if (startContainer.nodeType === Node.TEXT_NODE) {
      const textLen = startContainer.textContent?.length ?? 0
      if (direction === 'backward' && startOffset === 0) {
        let prev: Node | null = startContainer.previousSibling
        while (prev && prev.nodeType === Node.TEXT_NODE && !prev.textContent) prev = prev.previousSibling
        if (prev instanceof HTMLElement && prev.classList.contains('composer-inline-chip')) {
          prev.remove()
          saveCurrentSelection()
          syncEmptyState()
          onChange()
          return true
        }
      }
      if (direction === 'forward' && startOffset === textLen) {
        let next: Node | null = startContainer.nextSibling
        while (next && next.nodeType === Node.TEXT_NODE && !next.textContent) next = next.nextSibling
        if (next instanceof HTMLElement && next.classList.contains('composer-inline-chip')) {
          next.remove()
          saveCurrentSelection()
          syncEmptyState()
          onChange()
          return true
        }
      }
      return false
    }

    if (startContainer === inputEl) {
      const targetIdx = direction === 'backward' ? startOffset - 1 : startOffset
      const target = inputEl.childNodes[targetIdx]
      if (target instanceof HTMLElement && target.classList.contains('composer-inline-chip')) {
        target.remove()
        saveCurrentSelection()
        syncEmptyState()
        onChange()
        return true
      }
    }
    return false
  }

  inputEl.addEventListener('input', () => {
    saveCurrentSelection()
    syncEmptyState()
    onChange()
  })
  inputEl.addEventListener('keyup', saveCurrentSelection)
  inputEl.addEventListener('mouseup', saveCurrentSelection)
  inputEl.addEventListener('blur', saveCurrentSelection)
  inputEl.addEventListener('keydown', event => {
    if (event.key === 'Backspace' && removeAdjacentChipOnKey('backward')) {
      event.preventDefault()
    } else if (event.key === 'Delete' && removeAdjacentChipOnKey('forward')) {
      event.preventDefault()
    }
  })

  syncEmptyState()

  return {
    upsertAttachmentItem,
    removeAttachmentCompletely,
    insertChipAtCaret,
    getItems: (): ComposerAttachmentItem[] => [...items.values()],
    getItem: (id: string): ComposerAttachmentItem | undefined => items.get(id),
    getPlainText: getRawEditorTextOnly,
    setPlainText,
    appendText,
    getSegments: readSegments,
    hasContent: (): boolean => {
      if (items.size > 0) return true
      return Boolean(getRawEditorTextOnly().trim())
    },
    hasUploading: (): boolean => [...items.values()].some(i => i.status === 'uploading'),
    serialize: () => {
      const segments = readSegments()
      const attachmentList = [...items.values()].map(toAttachment)
      const previewUrls = new Map<string, string>()
      for (const item of items.values()) {
        if (!item.previewUrl) continue
        previewUrls.set(item.id, item.previewUrl)
        previewUrls.set(item.attachment?.path ?? `demo://${item.id}`, item.previewUrl)
      }
      return {
        segments,
        attachments: attachmentList,
        previewUrls,
        plainText: segmentsToPlainText(segments, attachmentList).trim(),
        promptText: segmentsToPromptText(segments, attachmentList),
        modelParts: buildContextualModelParts(segments, attachmentList)
      }
    },
    snapshotDraft: (): ComposerDraftSnapshot => ({
      segments: readSegments(),
      items: [...items.values()]
    }),
    restoreDraft,
    clear,
    captureSelectionSegments: (): { prefix: UserMessageSegment[]; suffix: UserMessageSegment[] } => {
      const sel = window.getSelection()
      const range = sel && sel.rangeCount > 0 && inputEl.contains(sel.getRangeAt(0).startContainer)
        ? sel.getRangeAt(0)
        : (savedRange && inputEl.contains(savedRange.startContainer) ? savedRange : null)

      dictationRange = range && inputEl.contains(range.endContainer) ? range.cloneRange() : undefined
      const full = readSegments()
      if (!range) return { prefix: full, suffix: [] }

      const beforeRange = document.createRange()
      beforeRange.selectNodeContents(inputEl)
      beforeRange.setEnd(range.startContainer, range.startOffset)
      const afterRange = document.createRange()
      afterRange.selectNodeContents(inputEl)
      afterRange.setStart(range.endContainer, range.endOffset)

      const extractFromFrag = (frag: DocumentFragment): UserMessageSegment[] => {
        const result: UserMessageSegment[] = []
        const pushText = (t: string): void => {
          if (!t) return
          const prev = result[result.length - 1]
          if (prev && prev.type === 'text') prev.text += t
          else result.push({ type: 'text', text: t })
        }
        const walk = (node: Node): void => {
          if (node.nodeType === Node.TEXT_NODE) {
            pushText(node.textContent ?? '')
          } else if (node instanceof HTMLElement) {
            if (node.classList.contains('composer-inline-chip')) {
              const id = node.dataset.attachmentId
              if (id && items.has(id)) result.push({ type: 'attachment', attachmentId: id })
              return
            }
            if (node.tagName === 'BR') { pushText('\n'); return }
            node.childNodes.forEach(walk)
          }
        }
        frag.childNodes.forEach(walk)
        return result
      }

      return {
        prefix: extractFromFrag(beforeRange.cloneContents()),
        suffix: extractFromFrag(afterRange.cloneContents())
      }
    },
    applySegments: (nextSegments: readonly UserMessageSegment[], caretAfterText?: string): void => {
      inputEl.replaceChildren()
      for (const seg of nextSegments) {
        if (seg.type === 'text') {
          if (seg.text) inputEl.append(document.createTextNode(seg.text))
        } else {
          const item = items.get(seg.attachmentId)
          if (item) inputEl.append(buildInlineChip(item))
        }
      }
      if (caretAfterText !== undefined) {
        const sel = window.getSelection()
        if (sel) {
          const range = document.createRange()
          range.selectNodeContents(inputEl)
          range.collapse(false)
          sel.removeAllRanges()
          sel.addRange(range)
          savedRange = range.cloneRange()
        }
      } else {
        savedRange = null
      }
      syncEmptyState()
      onChange()
    },
    applyVoiceDictation: (prefix: readonly UserMessageSegment[], suffix: readonly UserMessageSegment[], text: string): void => {
      const selection = document.getSelection()
      const range = dictationRange
      dictationRange = undefined
      if (selection &&
          (!range || (inputEl.contains(range.startContainer) && inputEl.contains(range.endContainer)))) {
        inputEl.focus({ preventScroll: true })
        const insertion = range ?? document.createRange()
        if (!range) { insertion.selectNodeContents(inputEl); insertion.collapse(false) }
        selection.removeAllRanges()
        selection.addRange(insertion)
        // Keep attachments and the browser's undo stack. Only commit the final transcript.
        if (document.execCommand('insertText', false, voiceInsertionText(prefix, suffix, text))) return
      }
      const next = applyVoiceSegmentInsertion(prefix, suffix, text)
      inputEl.replaceChildren()
      for (const seg of next) {
        if (seg.type === 'text') {
          if (seg.text) inputEl.append(document.createTextNode(seg.text))
        } else {
          const item = items.get(seg.attachmentId)
          if (item) inputEl.append(buildInlineChip(item))
        }
      }
      savedRange = null
      inputEl.scrollTop = inputEl.scrollHeight
      syncEmptyState()
      onChange()
    }
  }
}

export type ComposerEditorController = ReturnType<typeof createComposerEditor>
