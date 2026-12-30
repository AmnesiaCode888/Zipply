import { setPausedNotice } from './limitNotice'

// The server re-prices the rejected step. A percentage, including a rounded
// zero, cannot tell us whether this particular task can continue.
export function watchFunding(
  session: string,
  request: string,
  row: HTMLElement,
  button: HTMLButtonElement
): void {
  const check = window.api?.provider?.checkFunding
  if (!check) return
  const label = document.createElement('span')
  label.setAttribute('role', 'status')
  row.classList.add('funding-pause')
  row.prepend(label)
  button.textContent = 'Продолжить'
  button.title = 'Продолжить с сохранённого шага'
  let timer: ReturnType<typeof setTimeout>
  let pending = false
  let ready = false
  let busy = false
  let reset = 0
  function display() {
    button.hidden = !ready
    row.toggleAttribute('data-funding-blocked', !ready)
    row.toggleAttribute('data-funding-ready', ready)
    const time =
      reset > Date.now()
        ? new Date(reset).toLocaleString('ru-RU', {
            day: 'numeric',
            month: 'long',
            hour: '2-digit',
            minute: '2-digit',
          })
        : ''
    label.textContent = ready
      ? 'Можно продолжить работу'
      : busy
        ? 'Ждём завершения другого запроса'
        : time
          ? 'Лимиты закончились до ' + time
          : 'Лимиты закончились'
    if (row.isConnected) setPausedNotice(request, !ready && !busy)
    window.dispatchEvent(new Event('zipply:funding-change'))
  }
  function stop() {
    clearTimeout(timer)
    window.removeEventListener('focus', refresh)
    window.removeEventListener('zipply:limits-update', refresh)
    setPausedNotice(request, false)
  }
  async function refresh() {
    if (pending) return
    clearTimeout(timer)
    if (!row.parentElement || row.parentElement.nextElementSibling) return stop()
    if (row.isConnected && !document.hidden) {
      pending = true
      const result = await check!(session, request).catch(() => null)
      pending = false
      if (!row.parentElement || row.parentElement.nextElementSibling || result?.decision === 'stale') {
        row.remove()
        stop()
        window.dispatchEvent(new Event('zipply:funding-change'))
        return
      }
      if (result) {
        busy = result.decision === 'busy'
        ready = result.decision === 'ready'
        reset = result.resetsAt ?? 0
        display()
      }
      if (ready) return stop()
    }
    const wait = busy ? 5000 : reset > Date.now() ? Math.min(60000, reset - Date.now() + 200) : 60000
    timer = setTimeout(refresh, wait)
  }
  display()
  window.addEventListener('focus', refresh)
  window.addEventListener('zipply:limits-update', refresh)
  void refresh()
}
