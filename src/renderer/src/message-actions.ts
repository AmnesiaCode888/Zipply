import type { ChatAttachment, UserMessageSegment } from '../../shared/attachments'
import type { CheckpointChangedFile, CheckpointFileAction, CheckpointPreview } from '../../shared/workspaceChanges'
import { getCachedAttachmentPreviewMap, USER_ENTRY_SELECTOR } from './chat-timeline'
import { normalizeUserEntryPayload, resolveUserEntryCopyText } from './composer-segments'
import { resolveTargetFileIcon } from './file-icons'
import { bindReplyMenus } from './reply-menu'
import { addToDraft } from './services/draftInsert'

export interface MessageActionsContext {
  sessionId: string
  folderPath?: string
  draftRevision: number
}

export interface RevertedUserMessagePayload {
  rawText: string
  attachments: ChatAttachment[]
  segments: UserMessageSegment[]
  previewUrls: Map<string, string>
}

export interface MessageActionsOptions {
  feedList: HTMLElement
  getContext: () => MessageActionsContext
  onRevertChat: (sessionId: string, turn: HTMLElement, payload: RevertedUserMessagePayload) => void
}

const copyTimers = new WeakMap<HTMLButtonElement, number>()

const ACTION_LABELS: Record<CheckpointFileAction, string> = {
  restore: 'восстановить',
  delete: 'удалить',
  recreate: 'вернуть'
}

function userMessageText(userEl: HTMLElement): string {
  const parsed = normalizeUserEntryPayload({
    content: userEl.dataset.rawText ?? userEl.textContent ?? '',
    rawAttachmentsJson: userEl.dataset.attachments,
    rawSegmentsJson: userEl.dataset.segments
  })
  return resolveUserEntryCopyText({
    rawText: userEl.dataset.rawText,
    textContent: userEl.textContent ?? '',
    attachments: parsed.attachments,
    segments: parsed.segments
  })
}

async function copyMessageText(button: HTMLButtonElement): Promise<void> {
  const entry = button.closest('.chat-entry')
  if (!entry) return

  const userEl = entry.querySelector<HTMLElement>('.chat-user-group')
    ?? entry.querySelector<HTMLElement>('.chat-message-user')
  const assistantEl = entry.querySelector<HTMLElement>('.chat-message-assistant')
  const text = userEl ? userMessageText(userEl) : assistantEl?.dataset.markdown ?? assistantEl?.textContent ?? ''

  let copied = false
  try {
    await navigator.clipboard.writeText(text)
    copied = true
  } catch {
    // Clipboard unavailable
  }

  window.clearTimeout(copyTimers.get(button))
  const icon = button.querySelector<HTMLElement>('.ui-icon')
  button.dataset.copyState = copied ? 'copied' : 'error'
  button.title = copied ? 'Скопировано' : 'Не удалось скопировать'
  button.ariaLabel = button.title
  if (icon) {
    icon.classList.remove('icon-copy', 'icon-complete', 'icon-warning')
    icon.classList.add(copied ? 'icon-complete' : 'icon-warning')
  }

  copyTimers.set(button, window.setTimeout(() => {
    delete button.dataset.copyState
    button.title = 'Скопировать'
    button.ariaLabel = 'Скопировать сообщение'
    if (icon) {
      icon.classList.remove('icon-complete', 'icon-warning')
      icon.classList.add('icon-copy')
    }
    copyTimers.delete(button)
  }, 1800))
}

const INITIAL_VISIBLE_FILES = 6

function formatFilesCount(count: number): string {
  const mod100 = count % 100
  const mod10 = count % 10
  if (mod100 >= 11 && mod100 <= 14) return `${count} файлов`
  if (mod10 === 1) return `${count} файл`
  if (mod10 >= 2 && mod10 <= 4) return `${count} файла`
  return `${count} файлов`
}

function splitFilePath(filePath: string): { dir: string; name: string } {
  const normalized = filePath.replace(/\\/gu, '/')
  const lastSlash = normalized.lastIndexOf('/')
  if (lastSlash === -1) return { dir: '', name: filePath }
  return {
    dir: filePath.slice(0, lastSlash + 1),
    name: filePath.slice(lastSlash + 1)
  }
}

function createRevertFileIcon(filePath: string): HTMLElement {
  const resolved = resolveTargetFileIcon(filePath)
  if (resolved?.url) {
    const img = document.createElement('img')
    img.className = 'revert-confirm-file-icon'
    img.src = resolved.url
    img.alt = ''
    img.draggable = false
    return img
  }
  const span = document.createElement('span')
  span.className = `revert-confirm-file-icon pack-icon ${resolved?.fallbackClass ?? 'icon-document'}`
  span.setAttribute('aria-hidden', 'true')
  return span
}

function createRevertFileRow(file: CheckpointChangedFile): HTMLLIElement {
  const item = document.createElement('li')
  item.className = 'revert-confirm-file'

  const icon = createRevertFileIcon(file.path)
  const { dir, name } = splitFilePath(file.path)

  const pathEl = document.createElement('span')
  pathEl.className = 'revert-confirm-file-path'
  pathEl.title = file.path

  const nameEl = document.createElement('span')
  nameEl.className = 'revert-confirm-file-name'
  nameEl.textContent = name
  pathEl.append(nameEl)

  if (dir) {
    const dirEl = document.createElement('span')
    dirEl.className = 'revert-confirm-file-dir'
    dirEl.textContent = dir.replace(/[\\/]$/u, '')
    pathEl.append(dirEl)
  }

  const badge = document.createElement('span')
  badge.className = `revert-confirm-file-action revert-action-${file.action}`
  badge.textContent = ACTION_LABELS[file.action]

  item.append(icon, pathEl, badge)
  return item
}

function renderChangedFilesList(files: CheckpointChangedFile[]): HTMLDivElement {
  const card = document.createElement('div')
  card.className = 'revert-confirm-files-card'

  const header = document.createElement('div')
  header.className = 'revert-confirm-files-header'
  const label = document.createElement('span')
  label.textContent = 'Затронутые файлы'
  const count = document.createElement('span')
  count.className = 'revert-confirm-files-count'
  count.textContent = formatFilesCount(files.length)
  header.append(label, count)

  const list = document.createElement('ul')
  list.className = 'revert-confirm-files zipply-scroll'

  let expanded = false
  const renderRows = (): void => {
    const visible = expanded ? files : files.slice(0, INITIAL_VISIBLE_FILES)
    list.replaceChildren(...visible.map(createRevertFileRow))
  }
  renderRows()

  card.append(header, list)

  if (files.length > INITIAL_VISIBLE_FILES) {
    const moreBtn = document.createElement('button')
    moreBtn.type = 'button'
    moreBtn.className = 'revert-confirm-more-btn'
    const updateMoreLabel = (): void => {
      moreBtn.textContent = expanded
        ? 'Скрыть остальные'
        : `Показать все (+${files.length - INITIAL_VISIBLE_FILES})`
    }
    updateMoreLabel()
    moreBtn.addEventListener('click', () => {
      expanded = !expanded
      renderRows()
      updateMoreLabel()
    })
    card.append(moreBtn)
  }

  return card
}

function getOrCreateDialog(): HTMLDialogElement {
  let dialog = document.querySelector<HTMLDialogElement>('dialog.revert-confirm-dialog')
  if (dialog) return dialog
  dialog = document.createElement('dialog')
  dialog.className = 'revert-confirm-dialog'
  let closeOnBackdrop = false
  dialog.addEventListener('pointerdown', event => {
    closeOnBackdrop = event.target === dialog && event.button === 0
  })
  dialog.addEventListener('pointercancel', () => {
    closeOnBackdrop = false
  })
  dialog.addEventListener('click', event => {
    const shouldClose = closeOnBackdrop && event.target === dialog && event.detail > 0
    closeOnBackdrop = false
    if (shouldClose && dialog!.ariaBusy !== 'true') dialog!.close()
  })
  dialog.addEventListener('cancel', event => {
    if (dialog!.ariaBusy === 'true') event.preventDefault()
  })
  document.body.append(dialog)
  return dialog
}

function showRevertDialog({
  preview,
  hasCheckpoint,
  onRestoreBoth,
  onRefresh,
  onChatOnly,
  onClose
}: {
  preview?: CheckpointPreview
  hasCheckpoint: boolean
  onRestoreBoth: () => Promise<string | undefined>
  onRefresh: () => void
  onChatOnly: () => void
  onClose: () => void
}): void {
  const dialog = getOrCreateDialog()
  dialog.removeAttribute('aria-busy')
  dialog.onclose = () => { if (!dialog.open) onClose() }
  dialog.replaceChildren()

  const hasFileChanges = Boolean(hasCheckpoint && preview?.available && preview.changedFiles.length > 0)

  const header = document.createElement('div')
  header.className = 'revert-confirm-header'

  const iconBox = document.createElement('span')
  iconBox.className = 'revert-confirm-icon-box'
  iconBox.setAttribute('aria-hidden', 'true')
  const revertIcon = document.createElement('span')
  revertIcon.className = 'ui-icon pack-icon icon-revert'
  iconBox.append(revertIcon)

  const headingCopy = document.createElement('div')
  headingCopy.className = 'revert-confirm-heading'

  const title = document.createElement('h3')
  title.className = 'revert-confirm-title'
  title.textContent = 'Вернуться к этому сообщению?'

  const desc = document.createElement('p')
  desc.className = 'revert-confirm-desc'
  desc.textContent = hasFileChanges
    ? 'Вернуть файлы в состояние до этого сообщения? Переписка ниже будет удалена, а текст вернётся в поле ввода.'
    : 'Сообщение и всё после него будут убраны из переписки, а текст вернётся в поле ввода.'

  headingCopy.append(title, desc)
  header.append(iconBox, headingCopy)
  dialog.append(header)

  if (hasFileChanges && preview) {
    dialog.append(renderChangedFilesList(preview.changedFiles))
  } else if (hasCheckpoint && preview?.available && !preview.truncated) {
    const note = document.createElement('p')
    note.className = 'revert-confirm-note'
    note.textContent = 'Изменений в файлах с этого момента нет.'
    dialog.append(note)
  }

  if (hasCheckpoint && !preview?.available) {
    const note = document.createElement('p')
    note.className = 'revert-confirm-note'
    note.textContent = 'Не удалось проверить снимок файлов. Можно вернуться только в чате.'
    dialog.append(note)
  }
  if (preview?.truncated) {
    const note = document.createElement('p')
    note.className = 'revert-confirm-note'
    note.textContent = 'Снимок неполный: некоторые изменения файлов могут отсутствовать в списке. Переписка сохранится после восстановления файлов.'
    dialog.append(note)
  }

  const errorEl = document.createElement('p')
  errorEl.className = 'revert-confirm-error'
  errorEl.setAttribute('role', 'alert')
  errorEl.hidden = true
  dialog.append(errorEl)

  const actions = document.createElement('div')
  actions.className = 'revert-confirm-actions'

  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.className = 'revert-btn revert-btn-cancel'
  cancelBtn.textContent = 'Отмена'
  cancelBtn.addEventListener('click', () => dialog.close())

  const refreshBtn = document.createElement('button')
  refreshBtn.type = 'button'
  refreshBtn.className = 'revert-btn revert-btn-secondary'
  refreshBtn.textContent = 'Обновить список'
  refreshBtn.hidden = !preview?.truncated && Boolean(preview?.available)
  refreshBtn.addEventListener('click', () => {
    refreshBtn.disabled = true
    for (const button of buttons) if (button !== cancelBtn) button.disabled = true
    onRefresh()
  })
  actions.append(refreshBtn)

  const buttons: HTMLButtonElement[] = [cancelBtn, refreshBtn]
  actions.append(cancelBtn)

  if (hasFileChanges) {
    const chatOnlyBtn = document.createElement('button')
    chatOnlyBtn.type = 'button'
    chatOnlyBtn.className = 'revert-btn revert-btn-secondary'
    chatOnlyBtn.textContent = 'Только чат'
    chatOnlyBtn.addEventListener('click', () => {
      dialog.close()
      onChatOnly()
    })

    const restoreBothBtn = document.createElement('button')
    restoreBothBtn.type = 'button'
    restoreBothBtn.className = 'revert-btn revert-btn-primary'
    restoreBothBtn.textContent = preview?.truncated ? 'Восстановить доступные файлы' : 'Вернуть чат и файлы'
    restoreBothBtn.addEventListener('click', () => {
      errorEl.hidden = true
      errorEl.textContent = ''
      dialog.ariaBusy = 'true'
      for (const btn of buttons) btn.disabled = true
      restoreBothBtn.textContent = 'Восстанавливаю…'
      void onRestoreBoth().then(err => {
        if (!dialog.open || !dialog.contains(restoreBothBtn)) return
        dialog.removeAttribute('aria-busy')
        if (!err) {
          dialog.close()
          return
        }
        for (const btn of buttons) btn.disabled = false
        restoreBothBtn.textContent = preview?.truncated ? 'Восстановить доступные файлы' : 'Вернуть чат и файлы'
        errorEl.textContent = err
        errorEl.hidden = false
        refreshBtn.hidden = false
      })
    })

    buttons.push(chatOnlyBtn, restoreBothBtn)
    actions.append(chatOnlyBtn, restoreBothBtn)
  } else {
    const confirmBtn = document.createElement('button')
    confirmBtn.type = 'button'
    confirmBtn.className = 'revert-btn revert-btn-primary'
    confirmBtn.textContent = 'Вернуться'
    confirmBtn.addEventListener('click', () => {
      dialog.close()
      onChatOnly()
    })
    buttons.push(confirmBtn)
    actions.append(confirmBtn)
  }

  dialog.append(actions)
  if (!dialog.open && typeof dialog.showModal === 'function') dialog.showModal()
  else dialog.setAttribute('open', '')
  cancelBtn.focus({ preventScroll: true })
}

export function initMessageActions({
  feedList,
  getContext,
  onRevertChat
}: MessageActionsOptions): () => void {
  bindReplyMenus(feedList)
  // A turn can be moved into storage and reattached on A → B → A. Node identity
  // alone cannot establish that the user is still in the original visit.
  let visit = 0
  const invalidate = (): void => {
    ++visit
    document.querySelector<HTMLDialogElement>('.revert-confirm-dialog[open]')?.close()
  }
  feedList.addEventListener('click', event => {
    if (!(event.target instanceof Element)) return
    const button = event.target.closest<HTMLButtonElement>('button.chat-message-action-btn')
    if (!button) return

    const action = button.dataset.messageAction
    if (action === 'copy') {
      void copyMessageText(button)
      return
    }

    if (action === 'repeat') {
      // Reuse the nearest request as editable text. Never resubmit a tool call.
      let entry = button.closest('.chat-entry')?.previousElementSibling
      while (entry) {
        const request = entry.querySelector<HTMLElement>(USER_ENTRY_SELECTOR)
        if (request) {
          addToDraft(getContext().sessionId, userMessageText(request))
          break
        }
        entry = entry.previousElementSibling
      }
      return
    }

    if (action === 'revert') {
      const turn = button.closest<HTMLElement>('.chat-turn')
      const userEl = turn?.querySelector<HTMLElement>(USER_ENTRY_SELECTOR)
      if (!turn || !userEl) return
      const parsed = normalizeUserEntryPayload({
        content: userEl.dataset.rawText ?? userEl.textContent ?? '',
        rawAttachmentsJson: userEl.dataset.attachments,
        rawSegmentsJson: userEl.dataset.segments
      })
      const checkpointId = turn.dataset.checkpointId
      if (button.ariaBusy === 'true') return
      const ctx = getContext()
      const origin = ++visit
      const tail = feedList.lastElementChild
      const current = (): boolean => {
        const now = getContext()
        return visit === origin && turn.parentElement === feedList && tail === feedList.lastElementChild &&
          ctx.sessionId === now.sessionId && ctx.folderPath === now.folderPath &&
          ctx.draftRevision === now.draftRevision && turn.dataset.checkpointId === checkpointId
      }
      const apply = (): void => {
        if (!current()) return
        ++visit
        onRevertChat(ctx.sessionId, turn, revertPayload)
      }
      const revertPayload: RevertedUserMessagePayload = {
        rawText: userEl.dataset.rawText ?? userEl.textContent ?? '',
        attachments: parsed.attachments,
        segments: parsed.segments,
        previewUrls: getCachedAttachmentPreviewMap(ctx.folderPath)
      }

      const openPreview = async (refresh = false) => {
        if (!current()) return
        button.ariaBusy = 'true'
        let preview: CheckpointPreview | undefined
        if (checkpointId && ctx.folderPath && window.api?.changes?.previewCheckpoint) {
          try {
            const res = await window.api.changes.previewCheckpoint(ctx.sessionId, ctx.folderPath, checkpointId)
            if (res.data) preview = res.data
          } catch {
            // Fall back to chat-only revert
          }
        }

        button.removeAttribute('aria-busy')
        if (refresh && !document.querySelector('.revert-confirm-dialog[open]')) return
        if (!current()) {
          if (origin === visit) invalidate()
          return
        }
        const hasCheckpoint = Boolean(checkpointId && ctx.folderPath && window.api?.changes?.restoreCheckpoint)
        showRevertDialog({
          preview,
          hasCheckpoint,
          onClose: () => { if (visit === origin) ++visit },
          onRestoreBoth: async () => {
            if (!current()) return 'Задача изменилась. Откройте откат заново.'
            if (!checkpointId || !ctx.folderPath || !window.api?.changes?.restoreCheckpoint) {
              return 'Снимок файлов недоступен.'
            }
            try {
              if (!preview?.token) return 'Предпросмотр недоступен. Обновите список.'
              const res = await window.api.changes.restoreCheckpoint(ctx.sessionId, ctx.folderPath, checkpointId, preview.token)
              if (!current()) return 'Задача изменилась. Проверьте результат восстановления файлов.'
              if (res.error) return res.error
              if (!res.data) return 'Не удалось получить результат восстановления.'
              if (res.data.skipped?.length) return `Не восстановлены: ${res.data.skipped.join(', ')}. Обновите список и повторите.`
              if (preview.truncated) return 'Восстановлены доступные файлы. Снимок неполный, переписка сохранена.'
              apply()
              return undefined
            } catch (err) {
              return err instanceof Error ? err.message : 'Не удалось восстановить файлы.'
            }
          },
          onRefresh: () => { void openPreview(true) },
          onChatOnly: apply
        })
      }
      void openPreview()
    }
  })
  return invalidate
}
