import { fundingMessage, type FundingIssue } from '../../../shared/modelQuote'
import { setPausedNotice } from './limitNotice'
import { createWalletButton } from './topUp'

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
  const wallet = createWalletButton()
  if (wallet) row.append(wallet)
  button.textContent = 'Продолжить'
  button.title = 'Продолжить с сохранённого шага'
  let timer: ReturnType<typeof setTimeout>
  let pending = false
  let ready = false
  let busy = false
  let reset = 0
  let issue: FundingIssue | undefined
  function display() {
    button.hidden = !ready
    if (wallet) wallet.hidden = ready || busy || (issue !== 'insufficient' && issue !== 'empty')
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
    if (ready) label.textContent = 'Можно продолжить работу'
    else if (busy) label.textContent = 'Ждём завершения другого запроса'
    else if (!issue) label.textContent = 'Проверяем баланс…'
    else if (issue === 'limit') label.textContent = time ? 'Лимиты закончились до ' + time : 'Лимиты закончились'
    else label.textContent = fundingMessage(issue) + (time ? ' Лимиты обновятся ' + time + '.' : '')
    if (row.isConnected) setPausedNotice(request, !ready)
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
        issue = result.issue ?? (result.resetsAt ? 'limit' : 'insufficient')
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
