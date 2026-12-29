/** A late failure belongs to the chat that wrote the snapshot. A retry only
 * saves current history. It must never submit the composer or rerun a tool. */
export function bindHistoryFeedback(list: HTMLElement, focusInput: () => void) {
  let notice: HTMLElement | undefined
  let message: string | undefined
  const label = document.createElement('span')
  const action = document.createElement('button')
  action.type = 'button'

  let pending: { title: string; busy: boolean; retry: () => void } | undefined
  function render(): void {
    if (!pending && !message) {
      const wasFocused = document.activeElement === action
      notice?.remove()
      notice = undefined
      if (wasFocused) focusInput()
      return
    }
    if (!notice) {
      notice = document.createElement('div')
      notice.className = 'chat-persistence-notice'
      label.setAttribute('role', 'alert')
      notice.append(label, action)
      const composer = list.closest('.chat-workspace')?.querySelector('.composer')
      if (composer) composer.prepend(notice)
      else list.before(notice)
    }
    const next = message ?? ('Не удалось сохранить чат «' + pending?.title + '».')
    if (label.textContent !== next) label.textContent = next
    label.title = next
    const busy = !message && !!pending?.busy
    action.ariaDisabled = String(busy)
    action.textContent = message ? 'Закрыть' : busy ? 'Сохраняю…' : 'Повторить'
  }

  action.addEventListener('click', () => {
    if (message) {
      message = undefined
      render()
    } else if (pending && !pending.busy) pending.retry()
  })
  return {
    showPersistenceError(text: string, detail: unknown): void {
      console.warn(text, detail)
      message = text
      render()
    },
    setPending(value?: typeof pending): void {
      pending = value
      render()
    }
  }
}
