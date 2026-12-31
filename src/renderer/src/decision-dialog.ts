export interface Decision {
  title: string
  detail: string
  confirm: string
  subject?: string
  variant?: 'delete-chat'
  danger?: boolean
  signal?: AbortSignal
  ownerDocument?: Document
  paths?: readonly string[]
}
/** Use the platform modal focus loop. Only the named button grants permission. */
export function askDecision(options: Decision): Promise<boolean> {
  const document = options.ownerDocument ?? window.document
  const { signal } = options
  if (signal?.aborted || document.querySelector('.decision-dialog[open]')) return Promise.resolve(false)
  const dialog = document.createElement('dialog')
  dialog.className = 'decision-dialog'
  if (options.variant) dialog.dataset.variant = options.variant
  dialog.setAttribute('aria-labelledby', 'decision-title')
  dialog.setAttribute('aria-describedby', 'decision-detail')
  const title = document.createElement('h2')
  title.id = 'decision-title'
  title.textContent = options.title
  const description = document.createElement('p')
  description.id = 'decision-detail'
  description.textContent = options.detail
  const buttons = document.createElement('footer')
  const cancel = document.createElement('button')
  cancel.type = 'button'
  cancel.autofocus = true
  cancel.textContent = 'Отмена'
  const confirm = document.createElement('button')
  confirm.type = 'button'
  confirm.className = options.danger ? 'decision-danger' : 'decision-allow'
  confirm.textContent = options.confirm
  buttons.append(cancel, confirm)
  dialog.append(title)
  if (options.subject) {
    const subject = document.createElement('code')
    subject.textContent = options.subject
    dialog.append(subject)
  }
  dialog.append(description)
  if (options.paths?.length) {
    const list = document.createElement('ul')
    list.className = 'decision-paths zipply-scroll'
    list.ariaLabel = 'Затрагиваемые файлы'
    list.tabIndex = 0
    for (const path of options.paths) {
      const row = document.createElement('li')
      row.textContent = path
      list.append(row)
    }
    dialog.append(list)
  }
  dialog.append(buttons)
  document.body.append(dialog)
  return new Promise(resolve => {
    const finish = (): void => {
      signal?.removeEventListener('abort', dismiss)
      document.defaultView?.removeEventListener('pagehide', dismiss)
      dialog.removeEventListener('close', finish)
      dialog.remove()
      resolve(dialog.returnValue === 'accept' && !signal?.aborted)
    }
    const dismiss = (): void => {
      dialog.close()
      finish()
    }
    signal?.addEventListener('abort', dismiss, { once: true })
    document.defaultView?.addEventListener('pagehide', dismiss, { once: true })
    dialog.addEventListener('close', finish, { once: true })
    dialog.addEventListener('keydown', event => { if (event.key === 'Escape') event.stopPropagation() })
    cancel.addEventListener('click', dismiss)
    confirm.addEventListener('click', () => {
      dialog.close('accept')
      finish()
    })
    dialog.showModal()
  })
}
