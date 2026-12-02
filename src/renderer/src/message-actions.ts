import type { CheckpointChangedFile, CheckpointFileAction, CheckpointPreview } from '../../shared/workspaceChanges'

export interface MessageActionsContext {
  sessionId: string
  folderPath?: string
  hasActiveTurn: boolean
}

export interface MessageActionsOptions {
  feedList: HTMLElement
  getContext: () => MessageActionsContext
  onRevertChat: (turn: HTMLElement, rawText: string) => void
}

const copyTimers = new WeakMap<HTMLButtonElement, number>()

const ACTION_LABELS: Record<CheckpointFileAction, string> = {
  restore: 'восстановить',
  delete: 'удалить',
  recreate: 'вернуть'
}

async function copyMessageText(button: HTMLButtonElement): Promise<void> {
  const entry = button.closest('.chat-entry')
  if (!entry) return

  const userEl = entry.querySelector<HTMLElement>('.chat-message-user')
  const assistantEl = entry.querySelector<HTMLElement>('.chat-message-assistant')
  const text = userEl
    ? (userEl.dataset.rawText ?? userEl.textContent ?? '')
    : (assistantEl?.dataset.markdown ?? assistantEl?.textContent ?? '')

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
  if (copied && icon) {
    icon.classList.remove('icon-copy')
    icon.classList.add('icon-complete')
  }

  copyTimers.set(button, window.setTimeout(() => {
    delete button.dataset.copyState
    button.title = 'Скопировать'
    button.ariaLabel = 'Скопировать сообщение'
    if (icon) {
      icon.classList.remove('icon-complete')
      icon.classList.add('icon-copy')
    }
    copyTimers.delete(button)
  }, 1800))
}

function renderChangedFilesList(files: CheckpointChangedFile[]): HTMLUListElement {
  const list = document.createElement('ul')
  list.className = 'revert-confirm-files'
  const visible = files.slice(0, 6)
  for (const file of visible) {
    const item = document.createElement('li')
    item.className = 'revert-confirm-file'

    const pathEl = document.createElement('span')
    pathEl.className = 'revert-confirm-file-path'
    pathEl.textContent = file.path
    pathEl.title = file.path

    const badge = document.createElement('span')
    badge.className = `revert-confirm-file-action revert-action-${file.action}`
    badge.textContent = ACTION_LABELS[file.action]

    item.append(pathEl, badge)
    list.append(item)
  }
  if (files.length > 6) {
    const more = document.createElement('li')
    more.className = 'revert-confirm-more'
    more.textContent = `и ещё ${files.length - 6}`
    list.append(more)
  }
  return list
}

function getOrCreateDialog(): HTMLDialogElement {
  let dialog = document.querySelector<HTMLDialogElement>('dialog.revert-confirm-dialog')
  if (dialog) return dialog
  dialog = document.createElement('dialog')
  dialog.className = 'revert-confirm-dialog'
  dialog.addEventListener('click', event => {
    if (event.target === dialog) dialog!.close()
  })
  document.body.append(dialog)
  return dialog
}

function showRevertDialog({
  preview,
  hasCheckpoint,
  onRestoreBoth,
  onChatOnly
}: {
  preview?: CheckpointPreview
  hasCheckpoint: boolean
  onRestoreBoth: () => Promise<string | undefined>
  onChatOnly: () => void
}): void {
  const dialog = getOrCreateDialog()
  dialog.replaceChildren()

  const hasFileChanges = Boolean(hasCheckpoint && preview?.available && preview.changedFiles.length > 0)

  const title = document.createElement('h3')
  title.className = 'revert-confirm-title'
  title.textContent = 'Вернуться к этому сообщению?'

  const desc = document.createElement('p')
  desc.className = 'revert-confirm-desc'
  desc.textContent = hasFileChanges
    ? 'Вернуть файлы в состояние до этого сообщения? Сообщение и всё после него будут убраны из переписки, а текст вернётся в поле ввода.'
    : 'Сообщение и всё после него будут убраны из переписки, а текст вернётся в поле ввода.'

  dialog.append(title, desc)

  if (hasFileChanges && preview) {
    dialog.append(renderChangedFilesList(preview.changedFiles))
  } else if (hasCheckpoint && preview?.available) {
    const note = document.createElement('p')
    note.className = 'revert-confirm-note'
    note.textContent = 'Изменений в файлах с этого момента нет.'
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

  const buttons: HTMLButtonElement[] = [cancelBtn]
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
    restoreBothBtn.textContent = 'Вернуть чат и файлы'
    restoreBothBtn.addEventListener('click', () => {
      errorEl.hidden = true
      errorEl.textContent = ''
      for (const btn of buttons) btn.disabled = true
      restoreBothBtn.textContent = 'Восстанавливаю…'
      void onRestoreBoth().then(err => {
        if (!err) {
          dialog.close()
          return
        }
        for (const btn of buttons) btn.disabled = false
        restoreBothBtn.textContent = 'Вернуть чат и файлы'
        errorEl.textContent = err
        errorEl.hidden = false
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
  if (typeof dialog.showModal === 'function') dialog.showModal()
  else dialog.setAttribute('open', '')
}

export function initMessageActions({
  feedList,
  getContext,
  onRevertChat
}: MessageActionsOptions): void {
  feedList.addEventListener('click', event => {
    if (!(event.target instanceof Element)) return
    const button = event.target.closest<HTMLButtonElement>('button.chat-message-action-btn')
    if (!button) return

    const action = button.dataset.messageAction
    if (action === 'copy') {
      void copyMessageText(button)
      return
    }

    if (action === 'revert') {
      const turn = button.closest<HTMLElement>('.chat-turn')
      const userEl = turn?.querySelector<HTMLElement>('.chat-message-user')
      if (!turn || !userEl) return
      const rawText = userEl.dataset.rawText ?? userEl.textContent ?? ''
      const checkpointId = turn.dataset.checkpointId
      const ctx = getContext()

      void (async () => {
        let preview: CheckpointPreview | undefined
        if (checkpointId && ctx.folderPath && window.api?.changes?.previewCheckpoint) {
          try {
            const res = await window.api.changes.previewCheckpoint(ctx.sessionId, ctx.folderPath, checkpointId)
            if (res.data) preview = res.data
          } catch {
            // Fall back to chat-only revert
          }
        }

        const hasCheckpoint = Boolean(checkpointId && ctx.folderPath && window.api?.changes?.restoreCheckpoint)
        showRevertDialog({
          preview,
          hasCheckpoint,
          onRestoreBoth: async () => {
            if (!checkpointId || !ctx.folderPath || !window.api?.changes?.restoreCheckpoint) {
              return 'Снимок файлов недоступен.'
            }
            try {
              const res = await window.api.changes.restoreCheckpoint(ctx.sessionId, ctx.folderPath, checkpointId)
              if (res.error) return res.error
              onRevertChat(turn, rawText)
              return undefined
            } catch (err) {
              return err instanceof Error ? err.message : 'Не удалось восстановить файлы.'
            }
          },
          onChatOnly: () => {
            onRevertChat(turn, rawText)
          }
        })
      })()
    }
  })
}
